// Why this exists: "consistency arbitrage is the best-evidenced edge" is a
// claim about 2024–25. This asks what is left of it TODAY for a taker with our
// latency: one cross-section of every open Polymarket event, counting
// violations that are executable at the quoted asks/bids after taker fees.
//   A. exhaustive neg-risk events: Σ YES asks + fees < 1 (YES basket), or
//      Σ YES bids − fees > 1 (NO basket, bought at 1 − bid).
//   B. ladders outside neg-risk: markets in one event whose questions differ
//      only by a number or a date and are nested by logic ("above 100k" ⊇
//      "above 110k"; "by June" ⊇ "by March"). A violation is
//      bid(subset) − ask(superset) > fees: buy superset YES + subset NO for
//      less than the $1 the pair must pay.
// Screening uses Gamma's bestBid/bestAsk; every candidate is then re-priced on
// a CLOB book fetched at that moment (memory is a hint), walking depth.
// Read-only: no orders, no keys. The nesting direction of a ladder is inferred
// from wording, and a pair is only reported, never traded: CLAUDE.md requires
// an adapter to vouch for structure before money is staked on it.
//
// This is the one-off of 2026-12-21, kept as run. The engine repeats the
// question every five minutes for a week (apps/engine/src/intel/violations.ts)
// and corrects this script: the `<n>` it puts in place of a number matches its
// own tests for `<` and `>`, so every threshold ladder read as pointing both
// ways and was dropped. Its result covers deadline ladders only.
//
// Usage: NODE_USE_ENV_PROXY=1 node scripts/strategy/scan-consistency.mjs [out.json] [--pages 60]
import { writeFileSync } from 'node:fs';
const GAMMA = 'https://gamma-api.polymarket.com', CLOB = 'https://clob.polymarket.com';
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const PAGES = Number(arg('pages', '60'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getJson(url, tries = 4) {
  for (let i = 0; ; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(45_000), headers: { 'user-agent': 'research-client' } }); if (!r.ok) throw new Error(String(r.status)); return await r.json(); }
    catch (e) { if (i >= tries - 1) throw e; await sleep(400 * 2 ** i); }
  }
}
const arr = v => { try { return Array.isArray(v) ? v : JSON.parse(v ?? '[]'); } catch { return []; } };
const fee = (rate, p) => rate * p * (1 - p); // per share, takers only
const quote = m => ({ bid: Number(m.bestBid), ask: Number(m.bestAsk), rate: m.feesEnabled === false ? 0 : Number(m.feeSchedule?.rate ?? 0) });
const live = m => m.active && !m.closed && m.acceptingOrders !== false && Number(m.bestAsk) > 0 && Number(m.bestAsk) <= 1 && Number(m.bestBid) >= 0;

// ---- collect every open event, busiest first ---------------------------------
// Gamma refuses offsets past ~2,000, so several orderings are unioned.
const seenIds = new Set(), events = [];
for (const order of ['volume24hr&ascending=false', 'liquidity&ascending=false', 'startDate&ascending=false', 'endDate&ascending=true', 'volume&ascending=false']) {
  for (let p = 0; p < PAGES; p++) {
    let page;
    try { page = await getJson(`${GAMMA}/events?closed=false&active=true&limit=100&offset=${p * 100}&order=${order}`); }
    catch (e) { break; }
    for (const e of page) if (!seenIds.has(e.id)) { seenIds.add(e.id); events.push(e); }
    if (page.length < 100) break;
  }
  console.error(`${order}: ${events.length} events so far`);
}
const fetchedAt = new Date().toISOString();
console.error(`${events.length} open events`);

// ---- A. neg-risk sums -------------------------------------------------------------
const negRisk = [];
for (const e of events) {
  if (!e.negRisk) continue;
  const all = e.markets ?? [];
  const open = all.filter(live);
  if (open.length < 2) continue;
  // exhaustive only if not augmented and every listed outcome is open or already resolved NO
  const dangling = all.filter(m => !live(m) && !(m.closed && Number(arr(m.outcomePrices)[0]) <= 0.01)).length;
  const exhaustive = !e.negRiskAugmented && dangling === 0;
  const q = open.map(quote);
  const sumAsk = q.reduce((s, x) => s + x.ask, 0), sumBid = q.reduce((s, x) => s + x.bid, 0);
  const feeYes = q.reduce((s, x) => s + fee(x.rate, x.ask), 0), feeNo = q.reduce((s, x) => s + fee(x.rate, 1 - x.bid), 0);
  negRisk.push({ toks: open.map(m => arr(m.clobTokenIds)[0]), rates: q.map(x => x.rate), id: e.id, title: e.title, k: open.length, exhaustive, sumAsk, sumBid, yesEdge: 1 - sumAsk - feeYes, noEdge: sumBid - 1 - feeNo, vol24: Number(e.volume24hr ?? 0) });
}

// ---- B. ladders ---------------------------------------------------------------------
const MONTHS = 'january|february|march|april|may|june|july|august|september|october|november|december';
const dateRe = new RegExp(`\\b(${MONTHS})\\s+(\\d{1,2})(?:,?\\s*(\\d{4}))?`, 'i');
function key(q) {
  const d = dateRe.exec(q);
  if (d) {
    const t = Date.parse(`${d[1]} ${d[2]}, ${d[3] ?? '2026'} UTC`);
    const tpl = q.replace(dateRe, '<D>').toLowerCase();
    // a plain year after the date is part of the date, not a threshold
    return /\d/.test(tpl.replace(/<d>,?\s*\d{4}/, '')) ? undefined : { tpl: tpl.replace(/<d>,?\s*\d{4}/, '<d>'), x: t, kind: 'date' };
  }
  const nums = q.match(/\$?\d[\d,]*(?:\.\d+)?\s?(?:k|m|b|bn|t|%|°[cf])?/gi) ?? [];
  if (nums.length !== 1) return undefined;
  const raw = nums[0].toLowerCase().replace(/[$,\s]/g, '');
  const mult = /k$/.test(raw) ? 1e3 : /m$/.test(raw) ? 1e6 : /(b|bn)$/.test(raw) ? 1e9 : /t$/.test(raw) ? 1e12 : 1;
  const x = parseFloat(raw) * mult;
  return Number.isFinite(x) ? { tpl: q.replace(nums[0], '<N>').toLowerCase(), x, kind: 'number' } : undefined;
}
// which way the set shrinks as x grows: +1 → larger x is the SUBSET (lower probability)
function nesting(tpl, kind) {
  if (kind === 'date') return /\b(by|before|by end of|on or before)\s+<d>/.test(tpl) ? -1 : /\b(after|not before)\s+<d>/.test(tpl) ? +1 : 0;
  if (/\b(between|exactly|range|from <n>|<n>\s*(-|–|to)\s)/.test(tpl)) return 0;
  const up = /\b(above|over|exceed|greater than|more than|at least|reach|hit|higher than|or more|or higher|\+)\b|>|≥|↑/.test(tpl);
  const down = /\b(below|under|less than|fewer than|at most|dip to|drop to|fall to|lower than|or less|or lower|or fewer)\b|<|≤|↓/.test(tpl);
  return up && !down ? +1 : down && !up ? -1 : 0;
}
const ladders = [], pairs = [];
for (const e of events) {
  if (e.negRisk) continue; // buckets, handled in A
  const groups = new Map();
  for (const m of (e.markets ?? []).filter(live)) {
    if (arr(m.outcomes).length !== 2 || !/^yes$/i.test(arr(m.outcomes)[0] ?? '')) continue;
    const k = key(String(m.question ?? '')); if (!k) continue;
    const dir = nesting(k.tpl, k.kind); if (!dir) continue;
    // A deadline in a title carries no year ("by February 28" may be next year):
    // the market's own end date orders a date ladder, never the parsed text.
    const x = k.kind === 'date' ? Date.parse(m.endDate) : k.x; if (!Number.isFinite(x)) continue;
    const g = groups.get(k.tpl) ?? { dir, kind: k.kind, ms: [] }; g.ms.push({ m, x }); groups.set(k.tpl, g);
  }
  for (const [tpl, g] of groups) {
    if (g.ms.length < 2) continue;
    g.ms.sort((a, b) => a.x - b.x);
    ladders.push({ event: e.id, title: e.title, tpl, kind: g.kind, rungs: g.ms.length });
    for (let i = 0; i < g.ms.length; i++) for (let j = i + 1; j < g.ms.length; j++) {
      if (g.ms[i].x === g.ms[j].x) continue;
      // dir +1: larger x is the subset → superset = i, subset = j ; dir −1: the reverse
      const [sup, sub] = g.dir > 0 ? [g.ms[i], g.ms[j]] : [g.ms[j], g.ms[i]];
      const a = quote(sup.m), b = quote(sub.m);
      const cost = a.ask + (1 - b.bid) + fee(a.rate, a.ask) + fee(b.rate, 1 - b.bid);
      pairs.push({ event: e.id, title: e.title, sup: sup.m.question, sub: sub.m.question, supAsk: a.ask, subBid: b.bid, edge: 1 - cost,
        supTok: arr(sup.m.clobTokenIds)[0], subNoTok: arr(sub.m.clobTokenIds)[1], rates: [a.rate, b.rate], adjacent: j === i + 1 });
    }
  }
}

// ---- re-price candidates on fresh books ----------------------------------------
async function asks(token) { // ascending by price
  const b = await getJson(`${CLOB}/book?token_id=${token}`);
  return (b.asks ?? []).map(l => ({ p: Number(l.price), s: Number(l.size) })).sort((x, y) => x.p - y.p);
}
async function walkPair(c) {
  const [A, B] = await Promise.all([asks(c.supTok), asks(c.subNoTok)]);
  let i = 0, j = 0, ra = A[0]?.s ?? 0, rb = B[0]?.s ?? 0, sets = 0, profit = 0, first;
  while (i < A.length && j < B.length) {
    const unit = 1 - (A[i].p + B[j].p + fee(c.rates[0], A[i].p) + fee(c.rates[1], B[j].p));
    first ??= unit;
    if (unit <= 0) break;
    const n = Math.min(ra, rb); sets += n; profit += n * unit; ra -= n; rb -= n;
    if (ra <= 1e-9) { i++; ra = A[i]?.s ?? 0; } if (rb <= 1e-9) { j++; rb = B[j]?.s ?? 0; }
  }
  return { freshEdge: first ?? null, sets, profitUsd: profit };
}
const cand = pairs.filter(p => p.edge > 0).sort((a, b) => b.edge - a.edge);
const checked = [];
for (const c of cand.slice(0, 60)) { try { checked.push({ ...c, ...(await walkPair(c)) }); } catch (e) { checked.push({ ...c, error: e.message }); } }

async function walkBasket(n) {
  const books = await Promise.all(n.toks.map(asks));
  const idx = books.map(() => 0), rem = books.map(b => b[0]?.s ?? 0); let sets = 0, profit = 0, first;
  for (;;) {
    if (books.some((b, i) => idx[i] >= b.length)) break;
    const unit = 1 - books.reduce((s, b, i) => s + b[idx[i]].p + fee(n.rates[i], b[idx[i]].p), 0);
    first ??= unit; if (unit <= 0) break;
    const take = Math.min(...rem); sets += take; profit += take * unit;
    rem.forEach((r, i) => { rem[i] = r - take; if (rem[i] <= 1e-9) { idx[i]++; rem[i] = books[i][idx[i]]?.s ?? 0; } });
  }
  return { freshEdge: first ?? null, sets, profitUsd: profit };
}
const baskets = [];
for (const n of negRisk.filter(n => n.exhaustive && n.yesEdge > 0)) { try { baskets.push({ id: n.id, title: n.title, k: n.k, quoteEdge: n.yesEdge, ...(await walkBasket(n)) }); } catch (e) { baskets.push({ id: n.id, error: e.message }); } }
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
const ex = negRisk.filter(n => n.exhaustive);
const summary = {
  fetchedAt, events: events.length,
  negRisk: { events: negRisk.length, exhaustive: ex.length,
    yesBasketsAtQuote: ex.filter(n => n.yesEdge > 0).length, yesBasketsOnFreshBook: baskets.filter(b => b.sets > 0).length, yesBasketProfitUsdAtDepth: baskets.reduce((s, b) => s + (b.profitUsd ?? 0), 0), noBasketsAtQuote: negRisk.filter(n => n.noEdge > 0).length,
    overround: { p10: q(ex.map(n => n.sumAsk - 1), 0.1), median: q(ex.map(n => n.sumAsk - 1), 0.5), p90: q(ex.map(n => n.sumAsk - 1), 0.9) },
    underround: { p10: q(ex.map(n => 1 - n.sumBid), 0.1), median: q(ex.map(n => 1 - n.sumBid), 0.5), p90: q(ex.map(n => 1 - n.sumBid), 0.9) } },
  ladders: { ladders: ladders.length, events: new Set(ladders.map(l => l.event)).size, pairs: pairs.length, adjacentPairs: pairs.filter(p => p.adjacent).length,
    violationsAtQuote: cand.length, eventsWithViolation: new Set(cand.map(c => c.event)).size,
    confirmedOnFreshBook: checked.filter(c => c.sets > 0).length, profitUsdAtDepth: checked.reduce((s, c) => s + (c.profitUsd ?? 0), 0),
    nearMiss: { within1c: pairs.filter(p => p.edge > -0.01).length, within2c: pairs.filter(p => p.edge > -0.02).length } },
};
console.log(JSON.stringify(summary, null, 2));
console.log('YES baskets:', JSON.stringify(baskets, null, 1));
console.log('NO baskets at quote:', JSON.stringify(negRisk.filter(n => n.noEdge > 0).map(({ toks, rates, ...n }) => n).slice(0, 15)));
console.log('ladder candidates:', JSON.stringify(checked.slice(0, 25).map(({ supTok, subNoTok, ...c }) => c), null, 1));
if (process.argv[2] && !process.argv[2].startsWith('--')) writeFileSync(process.argv[2], JSON.stringify({ summary, baskets, negRisk: negRisk.map(({ toks, rates, ...n }) => n), ladders, pairs: pairs.map(({ supTok, subNoTok, ...p }) => p), checked }, null, 1));
