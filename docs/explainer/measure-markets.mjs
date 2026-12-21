// Samples the markets MIDAS could trade right now, so the scenario model draws
// real quotes instead of invented ones: price, spread, taker fee, tick, minimum
// order and visible depth, kept together per market because they are correlated.
//
//   node docs/explainer/measure-markets.mjs     # rewrites market-sample.json
//
// Universe: the 1,000 busiest open markets (Gamma, by 24 h volume), kept when
// the value strategy's own price and time filters would (15–85¢, ≥ 72 h out)
// and the spread is inside the balanced preset's 5¢ limit. Busy markets are
// tighter and deeper than the rest, so the sample flatters execution slightly.
import { writeFileSync } from 'node:fs';

const GAMMA = 'https://gamma-api.polymarket.com';
const CLOB = 'https://clob.polymarket.com';
const PAGES = 10;

async function json(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${url} → ${res.status}`);
  return res.json();
}

const pages = await Promise.all(
  Array.from({ length: PAGES }, (_, i) => json(`${GAMMA}/markets?active=true&closed=false&limit=100&offset=${i * 100}&order=volume24hr&ascending=false`))
);
const listed = [...new Map(pages.flat().map(m => [m.conditionId, m])).values()];
const now = Date.now();
const eligible = listed.filter(m => {
  const mid = (m.bestBid + m.bestAsk) / 2;
  return m.acceptingOrders && mid >= 0.15 && mid <= 0.85 && Date.parse(m.endDate) - now >= 72 * 3_600_000;
});

const rows = [];
let noBook = 0;
let wide = 0;
let moved = 0;
const queue = [...eligible];
await Promise.all(
  Array.from({ length: 8 }, async () => {
    for (let m = queue.pop(); m; m = queue.pop()) {
      const book = await json(`${CLOB}/book?token_id=${JSON.parse(m.clobTokenIds)[0]}`).catch(() => undefined);
      const asks = (book?.asks ?? []).map(l => [Number(l.price), Number(l.size)]).sort((a, b) => a[0] - b[0]);
      const bids = (book?.bids ?? []).map(l => [Number(l.price), Number(l.size)]).sort((a, b) => b[0] - a[0]);
      if (!asks.length || !bids.length) { noBook++; continue; }
      const spread = asks[0][0] - bids[0][0];
      // the book is fresher than the listing: apply the price band to what is really quoted
      const mid = (asks[0][0] + bids[0][0]) / 2;
      if (mid < 0.15 || mid > 0.85) { moved++; continue; }
      if (!(spread > 0) || spread > 0.05 + 1e-9) { wide++; continue; }
      rows.push({
        mid: +mid.toFixed(4),
        spread: +spread.toFixed(4),
        fee: m.feesEnabled ? (m.feeSchedule?.rate ?? 0) : 0,
        tick: Number(m.orderPriceMinTickSize) || 0.01,
        minShares: Number(m.orderMinSize) || 5,
        // USD offered within 2¢ of the best ask: what decide.ts takes at most 20% of
        depthUsd: Math.round(asks.filter(l => l[0] <= asks[0][0] + 0.02 + 1e-9).reduce((s, l) => s + l[0] * l[1], 0)),
      });
    }
  })
);
if (rows.length < 50) throw new Error(`only ${rows.length} usable markets: sample not written`);

const q = (key, p) => rows.map(r => r[key]).sort((a, b) => a - b)[Math.floor(p * (rows.length - 1))];
const summary = {
  spread: [0.1, 0.5, 0.9].map(p => q('spread', p)),
  depthUsd: [0.1, 0.5, 0.9].map(p => q('depthUsd', p)),
  feeShare: Object.fromEntries([...new Set(rows.map(r => r.fee))].sort().map(f => [f, +(rows.filter(r => r.fee === f).length / rows.length).toFixed(3)])),
};
const out = { measuredAt: new Date(now).toISOString(), source: 'gamma-api.polymarket.com/markets + clob.polymarket.com/book', listed: listed.length, eligible: eligible.length, noBook, moved, wide, n: rows.length, summary };
rows.sort((a, b) => a.mid - b.mid);
writeFileSync(new URL('./market-sample.json', import.meta.url), JSON.stringify(out, null, 1).replace(/\n}$/, `,\n "rows": [\n${rows.map(r => '  ' + JSON.stringify(r)).join(',\n')}\n ]\n}\n`));
console.log(JSON.stringify(out, null, 1));
