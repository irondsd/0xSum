import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import type { Address } from 'viem';
import { NATIVE_TOKENS, type SupportedChain } from '@/config/chains';
import { TOKEN_ADDRESSES } from '@/config/tokens';
import { normalizeTokenSymbol } from '@/utils/normalizeTokenSymbol';
import type { TokenDelta, TransactionRow, TransactionsResponse } from '@/types/transactions';

const ALCHEMY_NETWORKS: Record<number, string> = {
  1: 'eth-mainnet',
  42161: 'arb-mainnet',
  8453: 'base-mainnet',
};

const PAGE_SIZE = 15;
// raw records fetched per stream (account × chain × direction) per round
const MAX_COUNT = 250;
const MAX_ADDRESSES = 10;
// extra fetch rounds when emittable activity is sparse
const MAX_ROUNDS = 3;
// free tier throughput is limited per second across all networks
const RATE_LIMIT_BATCH = 4;
const RATE_LIMIT_INTERVAL_MS = 1100;
const MAX_ATTEMPTS = 4;
const REQUEST_TIMEOUT_MS = 10_000;
// don't start extra rounds once the response has taken this long
const TIME_BUDGET_MS = 25_000;
const LATEST_BLOCK = 999999999;

export const maxDuration = 60;

// Only chains with both a known-token list and an Alchemy network are scanned
const TX_CHAINS = Object.keys(TOKEN_ADDRESSES)
  .map(Number)
  .filter((chainId) => chainId in ALCHEMY_NETWORKS) as SupportedChain[];

// Alchemy ANDs fromAddress and toAddress, so each direction is its own request
const DIRECTIONS = ['fromAddress', 'toAddress'] as const;
type Direction = (typeof DIRECTIONS)[number];

type AlchemyTransfer = {
  blockNum: string;
  hash: string;
  from: string;
  to: string | null;
  asset: string | null;
  category: 'external' | 'internal' | 'erc20';
  rawContract: { value: string | null; decimal: string | null };
  metadata: { blockTimestamp: string };
};

type AlchemyResponse = {
  result?: { transfers: AlchemyTransfer[]; pageKey?: string };
  error?: { code: number; message: string };
};

type Transfer = {
  chainId: SupportedChain;
  blockNumber: number;
  timestamp: number;
  hash: string;
  account: Address;
  symbol: string;
  decimals: number;
  delta: bigint;
};

type StreamResult = {
  chainId: SupportedChain;
  // a full page means there may be older records we haven't seen yet
  full: boolean;
  oldestTimestamp: number;
  oldestBlock: number;
  transfers: Transfer[];
  // upstream error or timeout: the chain is skipped this round, but must not
  // be treated as exhausted
  failed?: boolean;
};

// Per-chain pagination state. `endblock` is the upper bound (inclusive) for the
// next fetch; `exclude` holds row ids already emitted at exactly that block so
// re-fetching the boundary block doesn't duplicate them.
type ChainCursor = { endblock: number; exclude: string[]; done?: boolean };
type Cursor = Record<string, ChainCursor>;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function initialCursor(): Cursor {
  return Object.fromEntries(TX_CHAINS.map((chainId) => [chainId, { endblock: LATEST_BLOCK, exclude: [] }]));
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

function decodeCursor(raw: string): Cursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf-8')) as Cursor;
    for (const chainId of TX_CHAINS) {
      const c = parsed[chainId];
      if (!c || typeof c.endblock !== 'number' || !Array.isArray(c.exclude)) return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function fetchTransfers(
  chainId: SupportedChain,
  account: Address,
  direction: Direction,
  endblock: number,
  attempt = 1,
): Promise<{ transfers: AlchemyTransfer[]; pageKey?: string }> {
  const apiKey = process.env.ALCHEMY_API_KEY;
  if (!apiKey) throw new Error('ALCHEMY_API_KEY is not set');

  const res = await fetch(`https://${ALCHEMY_NETWORKS[chainId]}.g.alchemy.com/v2/${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'alchemy_getAssetTransfers',
      params: [
        {
          fromBlock: '0x0',
          toBlock: endblock === LATEST_BLOCK ? 'latest' : `0x${endblock.toString(16)}`,
          [direction]: account,
          category: ['external', 'internal', 'erc20'],
          // only applies to erc20 transfers, native ones are returned regardless
          contractAddresses: TOKEN_ADDRESSES[chainId],
          excludeZeroValue: true,
          withMetadata: true,
          order: 'desc',
          maxCount: `0x${MAX_COUNT.toString(16)}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => null)) as AlchemyResponse | null;

  if ((res.status === 429 || body?.error?.code === 429) && attempt < MAX_ATTEMPTS) {
    await sleep(RATE_LIMIT_INTERVAL_MS * attempt);
    return fetchTransfers(chainId, account, direction, endblock, attempt + 1);
  }
  if (!res.ok || !body?.result) throw new Error(`Alchemy HTTP ${res.status}: ${body?.error?.message ?? 'no result'}`);
  return body.result;
}

// Run tasks in small batches spaced out to respect the free tier throughput
async function throttledAll<T>(tasks: (() => Promise<T>)[]): Promise<T[]> {
  const results: T[] = [];
  for (let i = 0; i < tasks.length; i += RATE_LIMIT_BATCH) {
    const started = Date.now();
    results.push(...(await Promise.all(tasks.slice(i, i + RATE_LIMIT_BATCH).map((task) => task()))));
    if (i + RATE_LIMIT_BATCH < tasks.length) {
      const wait = RATE_LIMIT_INTERVAL_MS - (Date.now() - started);
      if (wait > 0) await sleep(wait);
    }
  }
  return results;
}

const toTimestamp = (tx: AlchemyTransfer) => Math.floor(Date.parse(tx.metadata.blockTimestamp) / 1000);

function toTransfers(
  txs: AlchemyTransfer[],
  chainId: SupportedChain,
  account: Address,
  direction: Direction,
): Transfer[] {
  const native = NATIVE_TOKENS[chainId];

  return txs.flatMap((tx) => {
    // a self-send nets to zero
    if (!tx.rawContract.value || tx.from === tx.to) return [];

    const isToken = tx.category === 'erc20';
    const value = BigInt(tx.rawContract.value);
    return {
      chainId,
      blockNumber: Number(tx.blockNum),
      timestamp: toTimestamp(tx),
      hash: tx.hash,
      account,
      symbol: isToken ? normalizeTokenSymbol(tx.asset ?? '') : native.symbol.toLowerCase(),
      decimals: isToken ? Number(tx.rawContract.decimal ?? 18) : native.decimals,
      delta: direction === 'toAddress' ? value : -value,
    };
  });
}

async function fetchStream(
  chainId: SupportedChain,
  account: Address,
  direction: Direction,
  endblock: number,
): Promise<StreamResult> {
  try {
    const { transfers: txs, pageKey } = await fetchTransfers(chainId, account, direction, endblock);

    const oldest = txs[txs.length - 1];
    return {
      chainId,
      full: !!pageKey && !!oldest,
      oldestTimestamp: oldest ? toTimestamp(oldest) : 0,
      oldestBlock: oldest ? Number(oldest.blockNum) : 0,
      transfers: toTransfers(txs, chainId, account, direction),
    };
  } catch (error) {
    console.warn(`transactions: ${direction} for ${account} on chain ${chainId} failed:`, error);
    return { chainId, full: false, oldestTimestamp: 0, oldestBlock: 0, transfers: [], failed: true };
  }
}

// Combine per-token transfers of the same transaction into one row per account
function buildRows(transfers: Transfer[]): TransactionRow[] {
  const groups = new Map<string, Transfer[]>();
  for (const t of transfers) {
    const id = `${t.chainId}:${t.hash}:${t.account.toLowerCase()}`;
    const group = groups.get(id);
    if (group) group.push(t);
    else groups.set(id, [t]);
  }

  const rows: TransactionRow[] = [];
  for (const [id, group] of groups) {
    const bySymbol = new Map<string, { decimals: number; delta: bigint }>();
    for (const t of group) {
      const entry = bySymbol.get(t.symbol);
      if (entry) entry.delta += t.delta;
      else bySymbol.set(t.symbol, { decimals: t.decimals, delta: t.delta });
    }

    const deltas: TokenDelta[] = [...bySymbol.entries()]
      .filter(([, { delta }]) => delta !== 0n)
      .map(([symbol, { decimals, delta }]) => ({ symbol, decimals, value: delta.toString() }));
    if (!deltas.length) continue;

    const [first] = group;
    rows.push({
      id,
      chainId: first.chainId,
      hash: first.hash,
      blockNumber: first.blockNumber,
      timestamp: first.timestamp,
      account: first.account,
      deltas,
    });
  }

  return rows;
}

export async function GET(req: NextRequest) {
  const addressesParam = req.nextUrl.searchParams.get('addresses');
  const addresses = (addressesParam?.split(',').filter(Boolean) ?? []) as Address[];
  if (!addresses.length || addresses.length > MAX_ADDRESSES || addresses.some((a) => !/^0x[0-9a-fA-F]{40}$/.test(a))) {
    return NextResponse.json({ error: 'Invalid addresses' }, { status: 400 });
  }

  const cursorParam = req.nextUrl.searchParams.get('cursor');
  let cursor = cursorParam ? decodeCursor(cursorParam) : initialCursor();
  if (!cursor) {
    return NextResponse.json({ error: 'Invalid cursor' }, { status: 400 });
  }

  const emitted: TransactionRow[] = [];
  const emittedIds = new Set<string>();

  const startedAt = Date.now();

  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const activeChains = TX_CHAINS.filter((chainId) => !cursor![chainId].done);
      if (!activeChains.length || emitted.length >= PAGE_SIZE) break;
      if (round > 0 && Date.now() - startedAt > TIME_BUDGET_MS) break;

      const fetched = await throttledAll(
        activeChains.flatMap((chainId) =>
          addresses.flatMap((account) =>
            DIRECTIONS.map((direction) => () => fetchStream(chainId, account, direction, cursor![chainId].endblock)),
          ),
        ),
      );

      // With one direction missing a swap would look like a plain transfer, so
      // drop the whole chain for this round and retry it on the next page
      const failedChains = new Set(fetched.filter((s) => s.failed).map((s) => s.chainId));
      if (activeChains.every((chainId) => failedChains.has(chainId))) {
        // keep what earlier rounds produced
        if (emitted.length) break;
        throw new Error('all upstream requests failed');
      }
      const streams = fetched.filter((s) => !failedChains.has(s.chainId));

      const rows = buildRows(streams.flatMap((s) => s.transfers)).filter(
        (row) => !cursor![row.chainId].exclude.includes(row.id) && !emittedIds.has(row.id),
      );

      // Rows are only safe to emit if every stream that still has unfetched
      // history has been fetched at least that far back; otherwise ordering
      // across accounts/chains could be wrong. The frontier itself is excluded:
      // a transaction there may have been cut off by the page boundary.
      const frontier = Math.max(0, ...streams.filter((s) => s.full).map((s) => s.oldestTimestamp));
      const sorted = rows
        .filter((row) => row.timestamp > frontier)
        .sort(
          (a, b) =>
            b.timestamp - a.timestamp ||
            a.chainId - b.chainId ||
            a.hash.localeCompare(b.hash) ||
            a.account.localeCompare(b.account),
        );

      const roundEmitted = sorted.slice(0, PAGE_SIZE - emitted.length);
      for (const row of roundEmitted) {
        emitted.push(row);
        emittedIds.add(row.id);
      }

      // Advance per-chain cursors past everything emitted this round
      const nextCursor: Cursor = { ...cursor };
      let progressed = false;
      for (const chainId of activeChains) {
        if (failedChains.has(chainId)) continue;
        const prev = cursor[chainId];
        const chainStreams = streams.filter((s) => s.chainId === chainId);
        const chainRows = rows.filter((row) => row.chainId === chainId);
        const chainEmitted = chainRows.filter((row) => emittedIds.has(row.id));

        // blocks the next fetch must still cover: unfinished streams resume from
        // their oldest fetched block, unemitted rows must be re-fetched later
        const candidates = [
          ...chainStreams.filter((s) => s.full).map((s) => s.oldestBlock),
          ...chainRows.filter((row) => !emittedIds.has(row.id)).map((row) => row.blockNumber),
        ];

        if (!candidates.length) {
          nextCursor[chainId] = { ...prev, done: true };
          continue;
        }

        const endblock = Math.max(...candidates);
        const exclude = [
          ...(prev.endblock === endblock ? prev.exclude : []),
          ...chainEmitted.filter((row) => row.blockNumber <= endblock).map((row) => row.id),
        ];
        if (endblock !== prev.endblock || chainEmitted.length > 0) progressed = true;
        nextCursor[chainId] = { endblock, exclude };
      }

      // Safety valve: identical cursor and nothing emitted means another round
      // would fetch the exact same data — stop instead of looping forever.
      if (!progressed && roundEmitted.length === 0) {
        // transient upstream trouble: return what we have, retry on next page
        if (failedChains.size) break;
        for (const chainId of activeChains) nextCursor[chainId] = { ...nextCursor[chainId], done: true };
      }

      cursor = nextCursor;
    }
  } catch (error) {
    console.error('Failed to fetch transactions:', error);
    return NextResponse.json({ error: 'Failed to fetch transactions' }, { status: 502 });
  }

  const hasMore = TX_CHAINS.some((chainId) => !cursor![chainId].done);
  const response: TransactionsResponse = {
    rows: emitted,
    nextCursor: hasMore ? encodeCursor(cursor) : null,
  };

  return NextResponse.json(response);
}
