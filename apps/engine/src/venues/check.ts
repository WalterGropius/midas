// `npm run venues:check` — does each venue still answer in the shape the
// adapters parse? Venues retire endpoints and rename fields without notice
// (Polymarket's price history became a 410, Kalshi's cent fields vanished) and
// an adapter that reads a missing field as "empty" fails silently. This hits
// each public read path once, through the adapters themselves, and exits 1 on
// any mismatch. It needs the network, so it is not part of `npm test`.
import { config } from '../config';
import { fetchJson, retry } from '../util/async';
import { cpmmProb } from './manifold';
import { kalshiFeeRate } from './kalshi';
import { kalshi, manifold, polymarket, type Book, type Venue, type VenueMarket } from './index';

type Raw = Record<string, any>;
interface Result {
  venue: string;
  check: string;
  ok: boolean;
  detail: string;
}

/** Problems with a normalized book; empty when it is sound. */
export function bookProblems(b: Book): string[] {
  const out: string[] = [];
  const sorted = (xs: { price: number }[], dir: number) => xs.every((x, i) => i === 0 || dir * (x.price - xs[i - 1].price) >= 0);
  if (!sorted(b.bids, -1)) out.push('bids not best-first');
  if (!sorted(b.asks, 1)) out.push('asks not best-first');
  if ([...b.bids, ...b.asks].some(l => !(l.price > 0 && l.price < 1 && l.size > 0))) out.push('level outside (0,1) or without size');
  if (b.bids[0] && b.asks[0] && b.bids[0].price >= b.asks[0].price) out.push('crossed');
  if (b.bids.length + b.asks.length === 0) out.push('empty on both sides');
  return out;
}

/** Problems with a normalized live market. */
export function marketProblems(m: VenueMarket): string[] {
  const out: string[] = [];
  if (!m.question) out.push('no question');
  if (!m.active || m.closed) out.push('listed as open but maps to inactive');
  if (m.resolvedYes !== undefined) out.push('open but resolved');
  if (!(m.tickSize > 0 && m.tickSize <= 0.1)) out.push(`tick ${m.tickSize}`);
  if (!(m.feeRate >= 0 && m.feeRate < 0.5)) out.push(`fee ${m.feeRate}`);
  if (!Number.isFinite(Date.parse(m.endDate))) out.push('no end date');
  if (!(m.lastPrice >= 0 && m.lastPrice <= 1)) out.push(`last price ${m.lastPrice}`);
  return out;
}

const results: Result[] = [];

async function check(venue: string, name: string, fn: () => Promise<{ problems: string[]; detail: string }>) {
  try {
    const { problems, detail } = await fn();
    results.push({ venue, check: name, ok: problems.length === 0, detail: problems.length ? problems.join('; ') : detail });
  } catch (err) {
    results.push({ venue, check: name, ok: false, detail: String(err).slice(0, 240) });
  }
}

const get = <T>(url: string) => retry(() => fetchJson<T>(url), { attempts: 5, baseMs: 1_000, label: 'venues:check' });
const need = (o: Raw | undefined, fields: string[]) => fields.filter(f => o?.[f] === undefined).map(f => `field ${f} missing`);

/** Everything that goes through the shared Venue surface. */
async function common(v: Venue, id: string) {
  let m: VenueMarket | undefined;
  await check(v.id, 'market', async () => {
    m = (await v.getMarkets([id]))[0];
    return m ? { problems: marketProblems(m), detail: `${id.slice(0, 44)} fee=${m.feeRate} tick=${m.tickSize}` } : { problems: ['market not returned'], detail: '' };
  });
  if (!m) return;
  const market = m;
  for (const outcome of ['YES', 'NO'] as const) {
    await check(v.id, `book ${outcome}`, async () => {
      const b = await v.getBook(market, outcome);
      return { problems: bookProblems(b), detail: `${b.bids.length} bids / ${b.asks.length} asks, best ${b.bids[0]?.price.toFixed(4) ?? '–'} / ${b.asks[0]?.price.toFixed(4) ?? '–'}` };
    });
  }
  await check(v.id, 'price history', async () => {
    const h = await v.priceHistory(market, { minutes: 3 * 24 * 60, fidelityMin: 60 });
    return { problems: h.length ? [] : ['no points in 3 days'], detail: `${h.length} points` };
  });
}

async function checkPolymarket() {
  const rows = await get<Raw[]>(`${config.polymarket.gammaUrl}/markets?limit=5&active=true&closed=false&order=volume24hr&ascending=false`);
  const raw = rows[0];
  await check('polymarket', 'gamma fields', async () => ({
    problems: need(raw, ['conditionId', 'outcomes', 'outcomePrices', 'clobTokenIds', 'orderPriceMinTickSize', 'orderMinSize', 'feeSchedule', 'bestBid', 'bestAsk']),
    detail: 'present',
  }));
  await common(polymarket, String(raw?.conditionId));
  await check('polymarket', 'outcome group', async () => {
    const [id] = await polymarket.topGroupIds!(1);
    const g = id ? await polymarket.outcomeGroup!(id) : undefined;
    return { problems: g?.mutuallyExclusive ? [] : ['no neg-risk group found'], detail: `event ${id}: ${g?.markets.length} outcomes, exhaustive=${g?.exhaustive}` };
  });
}

async function checkKalshi() {
  const base = config.venues.kalshiUrl;
  const page = await get<{ events: Raw[] }>(`${base}/events?status=open&limit=200&with_nested_markets=true`);
  const live = page.events.flatMap(e => (e.markets ?? []) as Raw[]).filter(m => m.status === 'active');
  const raw = live.sort((a, b) => Number(b.volume_24h_fp) - Number(a.volume_24h_fp))[0];
  await check('kalshi', 'market fields', async () => ({
    problems: need(raw, ['ticker', 'event_ticker', 'market_type', 'status', 'yes_bid_dollars', 'yes_ask_dollars', 'yes_bid_size_fp', 'yes_ask_size_fp', 'last_price_dollars', 'volume_24h_fp', 'price_ranges', 'close_time']),
    detail: 'present',
  }));
  await common(kalshi, `kalshi:${raw?.ticker}`);
  await check('kalshi', 'fee structures', async () => {
    const { series } = await get<{ series: Raw[] }>(`${base}/series`);
    const odd = [...new Set(series.filter(s => kalshiFeeRate(s.fee_type, s.fee_multiplier) === undefined).map(s => `${s.fee_type}×${s.fee_multiplier}`))];
    return { problems: odd.length ? [`unknown fee structure ${odd.join(', ')}`] : series.length ? [] : ['no series'], detail: `${series.length} series, all quadratic` };
  });
  await check('kalshi', 'settled market', async () => {
    const { markets } = await get<{ markets: Raw[] }>(`${base}/markets?status=settled&mve_filter=exclude&limit=1`);
    const [m] = await kalshi.getMarkets([`kalshi:${markets[0]?.ticker}`]);
    return { problems: m?.resolvedYes === undefined ? ['settled market maps to unresolved'] : [], detail: `${m?.marketId} → ${m?.resolvedYes}` };
  });
  await check('kalshi', 'outcome group', async () => {
    const ev = page.events.find(e => e.mutually_exclusive && (e.markets ?? []).filter((m: Raw) => m.status === 'active').length > 2);
    const g = ev && (await kalshi.outcomeGroup!(ev.event_ticker));
    return { problems: !g ? ['no exclusive event mapped'] : g.exhaustive ? ['must never be exhaustive'] : [], detail: `${g?.eventId}: ${g?.markets.length} outcomes` };
  });
}

async function checkManifold() {
  const [raw] = await get<Raw[]>(`${config.venues.manifoldUrl}/search-markets?term=&filter=open&contractType=BINARY&sort=24-hour-vol&limit=1`);
  await check('manifold', 'pool formula', async () => {
    const problems = need(raw, ['id', 'pool', 'p', 'probability', 'mechanism', 'closeTime']);
    const gap = Math.abs(cpmmProb(raw?.pool?.YES, raw?.pool?.NO, raw?.p) - raw?.probability);
    if (!(gap < 1e-6)) problems.push(`probability differs from the cpmm-1 formula by ${gap}`);
    return { problems, detail: `matches the quoted probability within ${gap.toExponential(1)}` };
  });
  await common(manifold, `manifold:${raw?.id}`);
  await check('manifold', 'trades free of fees', async () => {
    const bets = await get<Raw[]>(`${config.venues.manifoldUrl}/bets?limit=1000`);
    const paid = bets.filter(b => Object.values((b.fees ?? {}) as Record<string, number>).some(f => Number(f) !== 0)).length;
    return { problems: paid ? [`${paid} of ${bets.length} recent trades paid a fee`] : [], detail: `${bets.length} recent trades` };
  });
  await check('manifold', 'settled market', async () => {
    const rows = await get<Raw[]>(`${config.venues.manifoldUrl}/search-markets?term=&filter=resolved&contractType=BINARY&limit=50`);
    const yes = rows.find(r => r.resolution === 'YES' || r.resolution === 'NO');
    const [m] = yes ? await manifold.getMarkets([`manifold:${yes.id}`]) : [];
    return { problems: m?.resolvedYes === (yes?.resolution === 'YES' ? 1 : 0) ? [] : ['resolution not mapped'], detail: `${yes?.resolution} → ${m?.resolvedYes}` };
  });
}

async function main() {
  const jobs: [string, () => Promise<void>][] = [
    ['polymarket', checkPolymarket],
    ['kalshi', checkKalshi],
    ['manifold', checkManifold],
  ];
  await Promise.all(jobs.map(([venue, run]) => run().catch(err => results.push({ venue, check: 'listing', ok: false, detail: String(err).slice(0, 240) }))));
  results.sort((a, b) => a.venue.localeCompare(b.venue));
  console.log(`venues:check ${new Date().toISOString()}`);
  for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.venue.padEnd(11)} ${r.check.padEnd(20)} ${r.detail}`);
  const bad = results.filter(r => !r.ok).length;
  console.log(bad ? `${bad} mismatch(es)` : 'all venues answer in the expected shape');
  process.exitCode = bad ? 1 : 0;
}

if (process.argv[1] && /venues[\\/]check\.ts$/.test(process.argv[1])) await main();
