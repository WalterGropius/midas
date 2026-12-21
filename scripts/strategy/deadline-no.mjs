// Why this exists: the pooled calibration run (calibration-by-age.mjs) passed
// its own rule but the pass came from untradable midpoints (thin markets,
// neg-risk groups whose mids sum far above 1). One slice survived those
// controls: long-dated markets, where YES looked overpriced. That slice was
// found by looking, and its horizon was measured to the CLOSING time, which
// leaks the outcome (a deadline market that resolves YES closes early). This
// file is the honest re-test, fixed on 2026-12-21 before any new data was
// fetched:
//
//   Rule   buy NO at the first 12-hour midpoint ≥ 48 h after open, when
//          • the market is a standalone Yes/No market (not neg-risk), not sports
//          • YES mid is in [0.10, 0.90]
//          • the PUBLISHED end date is ≥ 45 days after entry
//          • ≥ 3 distinct prices were printed before entry (it has traded)
//          • final volume ≥ $5,000 (known only afterwards — a stated bias;
//            P06 found a final-volume floor selects upsets, which works
//            AGAINST buying NO on a favourite-NO market only partly)
//   Return per share: p − payout − fee rate·p(1−p) − half-spread (1¢; 3¢ shown).
//   Samples: (a) markets not in the exploratory file (pass it as --exclude),
//            split into the earlier half-year and the same half-year.
//   Verdict: "edge" only if the NET interval at 1¢ excludes zero in BOTH
//            fresh halves. Secondary rows (deadline wording, category) are
//            reported but decide nothing.
//   Intervals: 95%, whole events resampled, 2,000 draws, seed 42. They do NOT
//   cover a common shock across events (one quiet half-year makes every
//   "will X happen by…" market resolve NO together) — hence two periods.
//
// Usage: node scripts/strategy/deadline-no.mjs fresh.jsonl --exclude explored.jsonl [--split 2026-06-15]
import { readFileSync } from 'node:fs';
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const load = f => readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => !r.meta);
const seen = new Set(arg('exclude') ? load(arg('exclude')).map(r => r.id) : []);
const SPLIT = Date.parse(arg('split', '2026-06-15') + 'T00:00:00Z');
const H = 3_600_000, DAY = 24 * H;

const obs = []; const drop = { explored: 0, negRisk: 0, sports: 0, noEntry: 0, price: 0, horizon: 0, untraded: 0, volume: 0 };
for (const r of load(process.argv[2])) {
  if (seen.has(r.id)) { drop.explored++; continue; }
  if (r.negRisk) { drop.negRisk++; continue; }
  if (r.cat === 'sports') { drop.sports++; continue; }
  const i = r.tape.findIndex(([t]) => t >= r.startMs + 48 * H);
  if (i < 0 || r.tape[i][0] >= r.closedMs - 12 * H) { drop.noEntry++; continue; }
  const [t, p] = r.tape[i];
  if (!(p >= 0.1 && p <= 0.9)) { drop.price++; continue; }
  if (r.endMs - t < 45 * DAY) { drop.horizon++; continue; }
  if (new Set(r.tape.slice(0, i + 1).map(x => x[1])).size < 3) { drop.untraded++; continue; }
  if (r.vol < 5000) { drop.volume++; continue; }
  const rate = Number.isFinite(r.feeRate) ? r.feeRate : 0.05;
  obs.push({ event: r.event, cat: r.cat, q: r.q, p, y: r.payoutYes, fee: rate * p * (1 - p), early: r.endMs < SPLIT, pubDays: (r.endMs - t) / DAY, heldDays: (r.closedMs - t) / DAY });
}
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function boot(rows, f) {
  if (!rows.length) return 'n = 0';
  const by = new Map(); for (const r of rows) by.set(r.event, [...(by.get(r.event) ?? []), r]);
  const cl = [...by.values()].map(rs => ({ s: rs.reduce((a, r) => a + f(r), 0), n: rs.length }));
  const mean = cl.reduce((a, c) => a + c.s, 0) / rows.length, rand = rng(42), xs = [];
  for (let d = 0; d < 2000; d++) { let s = 0, m = 0; for (let k = 0; k < cl.length; k++) { const c = cl[(rand() * cl.length) | 0]; s += c.s; m += c.n; } xs.push(s / m); }
  xs.sort((a, b) => a - b); const x = v => (v * 100).toFixed(2);
  return `${String(rows.length).padStart(4)} / ${String(cl.length).padStart(4)}   ${x(mean)} [${x(xs[50])}, ${x(xs[1950])}]`;
}
const gross = r => r.p - r.y, net = h => r => r.p - r.y - r.fee - h;
const deadline = r => /\b(by|before)\b/i.test(r.q);
console.log(JSON.stringify({ usable: obs.length, drop }));
for (const [name, rows] of [['EARLIER half-year (end date before split)', obs.filter(o => o.early)], ['SAME half-year, unexplored windows', obs.filter(o => !o.early)], ['both', obs]]) {
  console.log(`\n${name}                    markets / events   points [95%]`);
  console.log('  buy NO gross           ', boot(rows, gross));
  console.log('  buy NO NET, 1¢ spread  ', boot(rows, net(0.01)), '   ← decides');
  console.log('  buy NO NET, 3¢ spread  ', boot(rows, net(0.03)));
  console.log('  YES rate / mean price  ', rows.length ? `${(rows.reduce((s, r) => s + r.y, 0) / rows.length).toFixed(3)} / ${(rows.reduce((s, r) => s + r.p, 0) / rows.length).toFixed(3)}` : '-');
  console.log('  secondary: deadline wording, net 1¢', boot(rows.filter(deadline), net(0.01)));
  console.log('  secondary: other wording, net 1¢   ', boot(rows.filter(r => !deadline(r)), net(0.01)));
  for (const c of [...new Set(rows.map(r => r.cat))].sort()) console.log(`  secondary: ${c.padEnd(12)} net 1¢`, boot(rows.filter(r => r.cat === c), net(0.01)));
  const m = rows.map(r => r.pubDays).sort((a, b) => a - b), h = rows.map(r => r.heldDays).sort((a, b) => a - b);
  if (rows.length) console.log(`  median days to published end ${m[m.length >> 1].toFixed(0)}, actually held ${h[h.length >> 1].toFixed(0)}; mean net return on NO stake per year at 1¢: ${(rows.reduce((s, r) => s + (net(0.01)(r) / (1 - r.p + 0.01)) * (365 / Math.max(1, r.heldDays)), 0) / rows.length * 100).toFixed(0)}%`);
}
