// Prices and books of many Polymarket tokens at once, for the read-only
// measurements that look at thousands of markets. Verified 2026-12-29: both
// routes are POST, need no key, and refuse more than 500 entries a request
// ("Payload exceeds the limit"); tokens without a book are missing from the
// answer; `/prices` gives the best bid as BUY and the best ask as SELL, "0"
// when that side is empty. Published limit: 500 requests per 10 s each.
import type { BookLevel } from '@midas/core';
import { config } from '../config';
import { logger } from '../log';
import { fetchJson, limiter, retry } from '../util/async';
import type { Book } from './types';

const log = logger('polymarket-batch');

const PRICE_ENTRIES = 500;
const BOOKS = 100;
const PARALLEL = 4;

export interface BestPrices {
  /** absent = nobody bids */
  bid?: number;
  /** absent = nobody offers */
  ask?: number;
}

async function inChunks<T, R>(items: T[], size: number, path: string, body: (chunk: T[]) => unknown, take: (chunk: T[], res: R) => void): Promise<void> {
  const gate = limiter(PARALLEL);
  const chunks = Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
  let failed = 0;
  await Promise.all(
    chunks.map(chunk =>
      gate(async () => {
        try {
          const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body(chunk)), timeoutMs: 20_000 };
          take(chunk, await retry(() => fetchJson<R>(`${config.polymarket.clobUrl}${path}`, init), { label: `clob${path}`, attempts: 2 }));
        } catch (err) {
          failed++;
          log.debug('chunk failed', { path, err: String(err) });
        }
      })
    )
  );
  if (failed > 0) log.warn('part of a batch failed; those tokens are unknown', { path, failed, of: chunks.length });
}

/** Best bid and ask per token. A token missing from the result could not be asked, which is not the same as having no quotes. */
export async function bestPrices(tokenIds: Iterable<string>): Promise<Map<string, BestPrices>> {
  const out = new Map<string, BestPrices>();
  const price = (x: unknown) => (Number(x) > 0 && Number(x) < 1 ? Number(x) : undefined);
  await inChunks<string, Record<string, { BUY?: string; SELL?: string }>>(
    [...new Set(tokenIds)],
    PRICE_ENTRIES / 2,
    '/prices',
    chunk => chunk.flatMap(id => [{ token_id: id, side: 'BUY' }, { token_id: id, side: 'SELL' }]),
    (chunk, res) => {
      for (const id of chunk) out.set(id, { bid: price(res[id]?.BUY), ask: price(res[id]?.SELL) });
    }
  );
  return out;
}

const levels = (raw: { price: string; size: string }[] | undefined): BookLevel[] => (raw ?? []).map(l => ({ price: Number(l.price), size: Number(l.size) })).filter(l => l.size > 0);

interface RawBook {
  asset_id: string;
  bids?: { price: string; size: string }[];
  asks?: { price: string; size: string }[];
  min_order_size?: string;
}

/** Full books, best price first. Missing = no book, or the request failed. */
export async function fetchBooks(tokenIds: Iterable<string>): Promise<Map<string, Book>> {
  const out = new Map<string, Book>();
  await inChunks<string, RawBook[]>([...new Set(tokenIds)], BOOKS, '/books', chunk => chunk.map(id => ({ token_id: id })), (_, res) => {
    for (const b of res) {
      out.set(String(b.asset_id), {
        bids: levels(b.bids).sort((x, y) => y.price - x.price),
        asks: levels(b.asks).sort((x, y) => x.price - y.price),
        tsMs: Date.now(),
        minOrderSize: Number(b.min_order_size) || undefined,
      });
    }
  });
  return out;
}
