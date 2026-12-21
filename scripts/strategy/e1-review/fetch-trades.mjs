// Why this exists: the E1 rule enters at a 12-hour "midpoint". This pulls the
// whole taker tape (/v2/trades?condition=, newest first, no time filter) for a
// hash-ordered sample of rule markets so the review can measure what takers
// actually PAID for NO around the entry time and how much had traded before it.
// Keeps only what is needed: [tsSec, outcomeIsYes, sideIsBuy, price, size].
// Usage: NODE_USE_ENV_PROXY=1 node scripts/strategy/e1-review/fetch-trades.mjs ids.json trades.jsonl [--max-pages 40]
import { readFileSync, createWriteStream } from 'node:fs';
import { tradesUrl } from './trades-url.mjs';
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const ids = JSON.parse(readFileSync(process.argv[2], 'utf8')), MAXP = Number(arg('max-pages', '40'));
const RUN_START = Date.now(); // fixes the page size for the run: the API caches by URL for 300 s (trades-url.mjs)
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getJson(url, tries = 5) {
  for (let i = 0; ; i++) {
    try { const res = await fetch(url, { signal: AbortSignal.timeout(45_000), headers: { 'user-agent': 'research-client' } }); if (!res.ok) throw new Error(`${res.status}`); return await res.json(); }
    catch (e) { if (i >= tries - 1) throw e; await sleep(500 * 2 ** i); }
  }
}
function pool(n) { let a = 0; const q = []; const next = () => { if (a < n && q.length) { a++; q.shift()(); } }; return fn => new Promise((res, rej) => { q.push(() => fn().then(res, rej).finally(() => { a--; next(); })); next(); }); }
const out = createWriteStream(process.argv[3]), gate = pool(10); let n = 0, cut = 0, failed = 0;
await Promise.all(ids.map(({ id, yesToken }) => gate(async () => {
  try {
    const rows = []; let cursor = '', complete = false;
    for (let p = 0; p < MAXP; p++) {
      const res = await getJson(tradesUrl(id, cursor, RUN_START));
      for (const t of res.data ?? []) rows.push([t.timestamp, t.token_id === yesToken ? 1 : 0, t.side === 'BUY' ? 1 : 0, t.price, t.size]);
      cursor = res.pagination?.has_more ? res.pagination.next_cursor : '';
      if (!cursor) { complete = true; break; }
    }
    if (!complete) cut++; // tape longer than MAXP pages: the oldest trades (entry time) are missing
    out.write(JSON.stringify({ id, complete, trades: rows }) + '\n');
  } catch { failed++; }
  if (++n % 50 === 0) console.error(`${n}/${ids.length} (cut ${cut}, failed ${failed})`);
})));
out.end(); console.error(`done ${n}, cut ${cut}, failed ${failed}`);
