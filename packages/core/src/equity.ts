// Rules-based equity research: two playbooks whose every signal can be scored
// later against realized prices, plus the sizing and scoring they share.
//
//   customer momentum — a supplier's stock is slow to price news about its
//     major customers (Cohen & Frazzini 2008, "Economic Links and Predictable
//     Returns"). The signal is the revenue-share-weighted return of the
//     customers minus the supplier's own return: the part not yet priced.
//   IPO base breakout — first-day pops accrue to allocation holders, buying at
//     the open underperforms on average, IPOs lag for 1–3 years (Ritter) and
//     lock-up expiry (~180 days) brings supply. So the rule never buys on
//     listing day: it waits for a base, enters only on a confirmed close above
//     it and at or above the offer price, stops at the base low and leaves
//     before the lock-up expires.
//
// Point in time: a daily bar carries its session date at 00:00 UTC in `tMs`
// and is treated as known only one day later (`tMs + DAY_MS <= asOfMs`), which
// is after the US close in every season. A signal is scored from the first
// bar dated strictly after it, so a score can never use the bar that produced
// the signal. Both choices can cost a day; neither can see the future.
//
// Nothing here knows about a broker. These functions propose, manage and score;
// the engine decides whether anything is ever sent anywhere.

export const DAY_MS = 86_400_000;

export interface DailyBar {
  /** session date at 00:00 UTC */
  tMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** shares; undefined or 0 = not available */
  volume?: number;
}

const pos = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0;
const validBar = (b: DailyBar) =>
  Number.isFinite(b.tMs) && pos(b.open) && pos(b.high) && pos(b.low) && pos(b.close) && b.high >= b.low;
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Well-formed bars whose session had closed by `asOfMs`, ascending, one per date. */
export function visibleBars(bars: readonly DailyBar[], asOfMs: number): DailyBar[] {
  const out = bars.filter(b => validBar(b) && b.tMs + DAY_MS <= asOfMs).sort((a, b) => a.tMs - b.tMs);
  return out.filter((b, i) => i === 0 || b.tMs !== out[i - 1].tMs);
}

/** Close-to-close return over the last `lookback` sessions known at `asOfMs`. */
export function trailingReturn(bars: readonly DailyBar[], asOfMs: number, lookback = 21): number | undefined {
  const v = visibleBars(bars, asOfMs);
  if (!(lookback >= 1) || v.length < lookback + 1) return undefined;
  return v[v.length - 1].close / v[v.length - 1 - lookback].close - 1;
}

/** Standard deviation of daily close-to-close returns over the last `lookback` sessions. */
export function dailyVolatility(bars: readonly DailyBar[], asOfMs: number, lookback = 20): number | undefined {
  const v = visibleBars(bars, asOfMs);
  if (!(lookback >= 2) || v.length < lookback + 1) return undefined;
  const r: number[] = [];
  for (let i = v.length - lookback; i < v.length; i++) r.push(v[i].close / v[i - 1].close - 1);
  const mean = r.reduce((s, x) => s + x, 0) / r.length;
  return Math.sqrt(r.reduce((s, x) => s + (x - mean) ** 2, 0) / (r.length - 1));
}

/** Mean of close × volume over the last `lookback` sessions; undefined when volume is missing. */
export function avgDailyDollarVolume(bars: readonly DailyBar[], asOfMs: number, lookback = 20): number | undefined {
  const v = visibleBars(bars, asOfMs).slice(-lookback);
  if (v.length < lookback || !v.every(b => pos(b.volume))) return undefined;
  return v.reduce((s, b) => s + b.close * (b.volume as number), 0) / v.length;
}

/** Returns needed before even a cautious volatility means anything: the five sessions of an IPO base and the breakout. */
const MIN_NEW_LISTING_RETURNS = 5;

export interface SizingRisk {
  dailyVol: number;
  avgDailyDollarVolume: number;
  /** measured on fewer than 20 returns, so both numbers are deliberately pessimistic */
  newListing: boolean;
}

/**
 * Volatility and dollar volume for sizing. A name with 20 daily returns is
 * measured the usual way. A new listing has fewer, and the IPO playbook usually
 * decides then, on a breakout it will not chase later. So it is sized on what
 * there is, at the bad end of the uncertainty: the 95% upper bound of the
 * standard deviation given that few returns (2.4 times the estimate after 5
 * returns, 1.4 times after 19), and the thinnest day since listing day, whose
 * own volume is allocations being flipped. Undefined when that is unknown too.
 */
export function sizingRisk(bars: readonly DailyBar[], asOfMs: number): SizingRisk | undefined {
  const vol = dailyVolatility(bars, asOfMs);
  if (vol !== undefined) {
    const adv = avgDailyDollarVolume(bars, asOfMs);
    return pos(vol) && adv !== undefined ? { dailyVol: vol, avgDailyDollarVolume: adv, newListing: false } : undefined;
  }
  const v = visibleBars(bars, asOfMs);
  const n = v.length - 1;
  const later = v.slice(1);
  const seen = n >= MIN_NEW_LISTING_RETURNS ? dailyVolatility(bars, asOfMs, n) : undefined;
  if (!pos(seen) || !later.every(b => pos(b.volume))) return undefined;
  const df = n - 1;
  // 5% quantile of chi-square (Wilson–Hilferty; within 3% of the exact value from df = 4 up)
  const chi = df * (1 - 2 / (9 * df) - 1.645 * Math.sqrt(2 / (9 * df))) ** 3;
  return { dailyVol: seen * Math.sqrt(df / chi), avgDailyDollarVolume: Math.min(...later.map(b => b.close * (b.volume as number))), newListing: true };
}

// ───────────────────────── customer momentum ─────────────────────────

export interface SupplyLink {
  supplier: string;
  customer: string;
  /** share of the supplier's revenue, 0..1; undefined = not disclosed */
  revenueShare?: number;
  /** when the link became public (the filing), not the fiscal period it describes */
  asOfMs: number;
  /** where it came from, e.g. a filing accession number */
  source: string;
}

export const CUSTOMER_MOMENTUM_DEFAULTS = {
  /** sessions of trailing return; one month, as in the paper's monthly sort */
  lookbackDays: 21,
  /** a link older than ~18 months says little about today's revenue */
  maxLinkAgeMs: 548 * DAY_MS,
  /** smallest customer-minus-own gap worth a candidate */
  minGap: 0.03,
  /** own return at or above this fraction of the customer return = already priced */
  caughtUpFraction: 0.5,
  /** how many names a ranking may propose */
  topN: 5,
};

export type CustomerMomentumParams = typeof CUSTOMER_MOMENTUM_DEFAULTS;

export interface CustomerLeg {
  customer: string;
  weight: number;
  ret: number;
  asOfMs: number;
  source: string;
}

export interface CustomerMomentum {
  supplier: string;
  /** weighted return of the customers that have both a fresh link and a return */
  customerReturn: number | undefined;
  ownReturn: number | undefined;
  /** customerReturn − ownReturn */
  gap: number | undefined;
  legs: CustomerLeg[];
  /** newest link known at asOfMs, fresh or not */
  newestLinkMs: number;
  /** customers with a fresh link but no return */
  missing: string[];
}

export type ReturnsByTicker = Readonly<Record<string, number | undefined>>;

/**
 * One row per supplier with at least one link known at `asOfMs`. Only the
 * newest link per (supplier, customer) counts. Weights are revenue shares when
 * every usable link discloses one, equal otherwise — a mix of known and
 * guessed shares would let the guess dominate.
 */
export function customerMomentum(
  links: readonly SupplyLink[],
  returns: ReturnsByTicker,
  asOfMs: number,
  params: Partial<CustomerMomentumParams> = {}
): CustomerMomentum[] {
  const p = { ...CUSTOMER_MOMENTUM_DEFAULTS, ...params };
  const ret = (t: string) => (Object.hasOwn(returns, t) && Number.isFinite(returns[t]) ? (returns[t] as number) : undefined);
  const newest = new Map<string, SupplyLink>();
  for (const l of links) {
    if (!l.supplier || !l.customer || l.supplier === l.customer) continue;
    if (!Number.isFinite(l.asOfMs) || l.asOfMs > asOfMs) continue;
    const key = `${l.supplier}\u0000${l.customer}`;
    const prev = newest.get(key);
    if (!prev || l.asOfMs > prev.asOfMs) newest.set(key, l);
  }
  const bySupplier = new Map<string, SupplyLink[]>();
  for (const l of newest.values()) bySupplier.set(l.supplier, [...(bySupplier.get(l.supplier) ?? []), l]);

  const out: CustomerMomentum[] = [];
  for (const [supplier, all] of bySupplier) {
    const fresh = all.filter(l => asOfMs - l.asOfMs <= p.maxLinkAgeMs);
    const usable = fresh.filter(l => ret(l.customer) !== undefined);
    const shares = usable.every(l => pos(l.revenueShare) && (l.revenueShare as number) <= 1);
    const total = usable.reduce((s, l) => s + (shares ? (l.revenueShare as number) : 1), 0);
    const legs = usable
      .map(l => ({
        customer: l.customer,
        weight: (shares ? (l.revenueShare as number) : 1) / total,
        ret: ret(l.customer) as number,
        asOfMs: l.asOfMs,
        source: l.source,
      }))
      .sort((a, b) => b.weight - a.weight || a.customer.localeCompare(b.customer));
    const customerReturn = legs.length ? legs.reduce((s, l) => s + l.weight * l.ret, 0) : undefined;
    const ownReturn = ret(supplier);
    out.push({
      supplier,
      customerReturn,
      ownReturn,
      gap: customerReturn !== undefined && ownReturn !== undefined ? customerReturn - ownReturn : undefined,
      legs,
      newestLinkMs: Math.max(...all.map(l => l.asOfMs)),
      missing: fresh.filter(l => !usable.includes(l)).map(l => l.customer).sort(),
    });
  }
  return out.sort((a, b) => a.supplier.localeCompare(b.supplier));
}

export interface CustomerMomentumCandidate extends CustomerMomentum {
  strategy: 'customer-momentum';
  direction: 'long';
  /** 1 = largest gap among the rows that pass every other rule; 0 = not ranked */
  rank: number;
  /** blockers: a candidate with any reason is recorded but never traded */
  reasons: string[];
}

/**
 * Long candidates, best gap first. Every supplier comes back — the blocked
 * ones with the reasons — so the ledger can later show what the rules
 * rejected and whether rejecting it was right.
 */
export function selectCustomerMomentum(
  rows: readonly CustomerMomentum[],
  asOfMs: number,
  params: Partial<CustomerMomentumParams> = {}
): CustomerMomentumCandidate[] {
  const p = { ...CUSTOMER_MOMENTUM_DEFAULTS, ...params };
  const cands = rows.map((row): CustomerMomentumCandidate => {
    const reasons: string[] = [];
    if (row.newestLinkMs > asOfMs) reasons.push('link dated after asOf');
    else if (asOfMs - row.newestLinkMs > p.maxLinkAgeMs) {
      reasons.push(`stale links: newest is ${Math.round((asOfMs - row.newestLinkMs) / DAY_MS)} days old`);
    } else if (row.customerReturn === undefined) {
      reasons.push(`no return for any linked customer${row.missing.length ? ` (${row.missing.join(', ')})` : ''}`);
    }
    if (row.ownReturn === undefined) reasons.push('no own return');
    if (row.customerReturn !== undefined && row.ownReturn !== undefined && row.gap !== undefined) {
      if (!(row.customerReturn > 0)) reasons.push(`customer return ${pct(row.customerReturn)} is not positive`);
      else if (row.ownReturn >= p.caughtUpFraction * row.customerReturn) {
        reasons.push(`already priced: own ${pct(row.ownReturn)} vs customers ${pct(row.customerReturn)}`);
      }
      if (row.gap < p.minGap) reasons.push(`gap ${pct(row.gap)} < ${pct(p.minGap)}`);
    }
    return { ...row, strategy: 'customer-momentum', direction: 'long', rank: 0, reasons };
  });
  const order = (a: CustomerMomentumCandidate, b: CustomerMomentumCandidate) =>
    (b.gap ?? -Infinity) - (a.gap ?? -Infinity) || a.supplier.localeCompare(b.supplier);
  cands
    .filter(c => c.reasons.length === 0)
    .sort(order)
    .forEach((c, i) => {
      c.rank = i + 1;
      if (c.rank > p.topN) c.reasons.push(`rank ${c.rank} > top ${p.topN}`);
    });
  return cands.sort((a, b) => Number(a.reasons.length > 0) - Number(b.reasons.length > 0) || order(a, b));
}

// ───────────────────────── IPO base breakout ─────────────────────────

export interface IpoRecord {
  ticker: string;
  /** first trading day, 00:00 UTC */
  listDateMs: number;
  offerPrice: number;
  /** calendar days from listing to lock-up expiry; default in IPO_DEFAULTS */
  lockupDays?: number;
}

export const IPO_DEFAULTS = {
  /** sessions, listing day included, that form the base; no entry before they are complete */
  baseDays: 5,
  /** breakout volume must be at least this multiple of the average since listing day */
  volumeMult: 1.25,
  /** sessions (after listing day) needed before a volume average means anything */
  minVolumeDays: 3,
  /** calendar days to lock-up expiry when the record does not say */
  lockupDays: 180,
  /** leave this many sessions before the lock-up expires */
  exitDaysBeforeLockup: 5,
};

export type IpoParams = typeof IPO_DEFAULTS;

export interface IpoDecision {
  /**
   * wait = nothing to do yet; enter = buy at the next open; skip = this IPO is
   * dead for the playbook; hold / exit = only when a position was passed in.
   */
  action: 'wait' | 'enter' | 'hold' | 'exit' | 'skip';
  reasons: string[];
  baseHigh?: number;
  baseLow?: number;
  /** stop for a position entered on this decision: the base low */
  stopPrice?: number;
  /** leave at or after this time whatever the price */
  timeExitMs?: number;
  /** close of the bar that triggered the decision */
  refPrice?: number;
}

/**
 * Stateless: the same record, bars and `asOfMs` always give the same decision.
 * Pass `position` once a paper position exists to get hold / exit instead.
 */
export function evaluateIpo(
  ipo: IpoRecord,
  bars: readonly DailyBar[],
  asOfMs: number,
  params: Partial<IpoParams> = {},
  position?: { entryMs: number }
): IpoDecision {
  const p = { ...IPO_DEFAULTS, ...params };
  if (!pos(ipo.offerPrice) || !Number.isFinite(ipo.listDateMs)) {
    return { action: 'skip', reasons: ['no offer price or listing date'] };
  }
  if (!(p.baseDays >= 2)) return { action: 'skip', reasons: ['base must span at least 2 sessions'] };
  const listDay = Math.floor(ipo.listDateMs / DAY_MS) * DAY_MS;
  const v = visibleBars(bars, asOfMs).filter(b => b.tMs >= listDay);
  const lockupDays = pos(ipo.lockupDays) ? ipo.lockupDays : p.lockupDays;
  // Future sessions are unknown here, so "N sessions before" is taken in
  // calendar days at 7 per 5 sessions — early rather than late.
  const timeExitMs = listDay + lockupDays * DAY_MS - Math.ceil((p.exitDaysBeforeLockup * 7) / 5) * DAY_MS;

  if (v.length < p.baseDays) {
    return {
      action: 'wait',
      reasons: [v.length === 0 ? 'no completed session yet: never buy on listing day' : `base forming: ${v.length} of ${p.baseDays} sessions`],
      timeExitMs,
    };
  }
  const base = v.slice(0, p.baseDays);
  const after = v.slice(p.baseDays);
  const baseHigh = Math.max(...base.map(b => b.high));
  const baseLow = Math.min(...base.map(b => b.low));
  const last = v[v.length - 1];
  const common = { baseHigh, baseLow, stopPrice: baseLow, timeExitMs, refPrice: last.close };

  if (position) {
    const held = v.filter(b => b.tMs > position.entryMs);
    const hit = held.find(b => b.low <= baseLow);
    if (hit) return { action: 'exit', reasons: [`stop: low ${hit.low} on ${day(hit.tMs)} reached base low ${baseLow}`], ...common };
    if (asOfMs >= timeExitMs) return { action: 'exit', reasons: [`time: lock-up expiry in under ${p.exitDaysBeforeLockup} sessions`], ...common };
    return { action: 'hold', reasons: [], ...common };
  }

  if (asOfMs >= timeExitMs) return { action: 'skip', reasons: ['too close to lock-up expiry'], ...common };
  const failed = after.find(b => b.close < baseLow);
  if (failed) return { action: 'skip', reasons: [`base failed: close ${failed.close} below base low ${baseLow} on ${day(failed.tMs)}`], ...common };
  if (after.length === 0) return { action: 'wait', reasons: ['base complete; waiting for a close above it'], ...common };

  const first = after.find(b => b.close > baseHigh);
  if (!first) return { action: 'wait', reasons: [`no close above base high ${baseHigh} yet`], ...common };
  if (first !== last) return { action: 'skip', reasons: [`breakout was on ${day(first.tMs)}; not chasing`], ...common };

  const reasons: string[] = [];
  if (last.close < ipo.offerPrice) reasons.push(`close ${last.close} below offer price ${ipo.offerPrice}`);
  // Listing-day volume is the allocation being flipped; it would make every later day look quiet.
  const prior = v.slice(1, -1);
  if (pos(last.volume) && prior.length >= p.minVolumeDays && prior.every(b => pos(b.volume))) {
    const avg = prior.reduce((s, b) => s + (b.volume as number), 0) / prior.length;
    if (last.volume < p.volumeMult * avg) {
      reasons.push(`breakout volume ${(last.volume / avg).toFixed(2)}× average (< ${p.volumeMult}×)`);
    }
  }
  if (reasons.length) return { action: 'skip', reasons, ...common };
  return { action: 'enter', reasons: [], ...common };
}

// ───────────────────────── dollar sizing ─────────────────────────

export const EQUITY_SIZING_DEFAULTS = {
  /** equity fraction a position may move on a one-standard-deviation day */
  dailyRiskFrac: 0.0025,
  /** per-name notional cap as a fraction of equity */
  maxNameFrac: 0.05,
  /** gross notional cap across all names as a fraction of equity */
  maxGrossFrac: 1,
  /** never more than this fraction of average daily dollar volume */
  maxAdvFrac: 0.01,
};

export type EquitySizingParams = typeof EQUITY_SIZING_DEFAULTS;

export interface EquitySizeInput {
  equity: number;
  /** price the order is expected to fill near */
  price: number;
  /** standard deviation of daily returns, e.g. 0.02 */
  dailyVol: number;
  avgDailyDollarVolume: number;
  /** gross notional already held across all names */
  grossExposure: number;
}

export interface EquitySize {
  /** whole shares; 0 = do not trade */
  shares: number;
  notional: number;
  /** which limit set the size */
  binding: 'vol-target' | 'name-cap' | 'gross-cap' | 'adv-cap' | 'none';
  reasons: string[];
}

export function sizeEquityPosition(input: EquitySizeInput, params: Partial<EquitySizingParams> = {}): EquitySize {
  const p = { ...EQUITY_SIZING_DEFAULTS, ...params };
  const none = (reason: string): EquitySize => ({ shares: 0, notional: 0, binding: 'none', reasons: [reason] });
  for (const k of ['equity', 'price', 'dailyVol', 'avgDailyDollarVolume'] as const) {
    if (!pos(input[k])) return none(`${k} is not a positive number`);
  }
  if (!Number.isFinite(input.grossExposure) || input.grossExposure < 0) return none('grossExposure is not a non-negative number');
  for (const k of ['dailyRiskFrac', 'maxNameFrac', 'maxGrossFrac', 'maxAdvFrac'] as const) {
    if (!pos(p[k])) return none(`${k} is not a positive number`);
  }
  const caps: [EquitySize['binding'], number][] = [
    ['vol-target', (input.equity * p.dailyRiskFrac) / input.dailyVol],
    ['name-cap', input.equity * p.maxNameFrac],
    ['gross-cap', input.equity * p.maxGrossFrac - input.grossExposure],
    ['adv-cap', input.avgDailyDollarVolume * p.maxAdvFrac],
  ];
  const [binding, dollars] = caps.reduce((a, b) => (b[1] < a[1] ? b : a));
  if (!Number.isFinite(dollars)) return none('size is not finite');
  if (dollars <= 0) return none(`${binding} leaves no room`);
  const shares = Math.floor(dollars / input.price);
  if (!Number.isSafeInteger(shares) || shares < 1) return none(`${binding} allows less than one share`);
  return { shares, notional: shares * input.price, binding, reasons: [] };
}

// ───────────────────────── shadow scoring ─────────────────────────

export interface EquitySignal {
  ticker: string;
  signalMs: number;
  direction: 'long' | 'short';
  /** sessions held, the entry session counted as the first */
  horizonDays: number;
  /** optional protective stop */
  stopPrice?: number;
}

export interface ShadowScore {
  entryMs: number;
  entryPrice: number;
  exitMs: number;
  exitPrice: number;
  exit: 'horizon' | 'stop';
  sessions: number;
  /** direction-signed, before costs */
  grossReturn: number;
  /** grossReturn minus the cost on entry and on exit */
  netReturn: number;
  /** buy-and-hold benchmark, entry-session open to exit-session close */
  benchmarkReturn?: number;
  /** netReturn − direction × benchmarkReturn */
  excessReturn?: number;
}

export interface ShadowOptions {
  /** cost per side in basis points (spread + slippage + fees) */
  costBps?: number;
  benchmarkBars?: readonly DailyBar[];
  /** a calendar gap longer than this inside the window means bars are missing */
  maxGapDays?: number;
}

/**
 * What the signal would have earned: in at the open of the first session
 * dated after the signal, out at the close of the horizon session or at the
 * stop. A gap through the stop fills at the open, not at the stop. Returns
 * undefined unless the whole window is covered by bars known at `asOfMs` —
 * a score is never built from missing data.
 */
export function scoreShadow(
  signal: EquitySignal,
  bars: readonly DailyBar[],
  asOfMs: number,
  opts: ShadowOptions = {}
): ShadowScore | undefined {
  const costBps = opts.costBps ?? 5;
  const maxGapMs = (opts.maxGapDays ?? 6) * DAY_MS;
  const h = signal.horizonDays;
  if (!Number.isInteger(h) || h < 1 || !Number.isFinite(signal.signalMs) || !(costBps >= 0)) return undefined;
  if (signal.stopPrice !== undefined && !pos(signal.stopPrice)) return undefined;
  // Unfiltered on purpose: a malformed bar inside the window must refuse the score, not vanish.
  const sorted = bars.filter(b => Number.isFinite(b.tMs) && b.tMs + DAY_MS <= asOfMs).sort((a, b) => a.tMs - b.tMs);
  const i = sorted.findIndex(b => b.tMs > signal.signalMs);
  if (i < 0 || i + h > sorted.length) return undefined;
  const win = sorted.slice(i, i + h);
  if (!win.every(validBar)) return undefined;
  if (win[0].tMs - signal.signalMs > maxGapMs) return undefined;
  for (let k = 1; k < win.length; k++) {
    const gap = win[k].tMs - win[k - 1].tMs;
    if (gap <= 0 || gap > maxGapMs) return undefined;
  }
  const dir = signal.direction === 'long' ? 1 : -1;
  const entry = win[0];
  let exitBar = win[win.length - 1];
  let exitPrice = exitBar.close;
  let exit: ShadowScore['exit'] = 'horizon';
  const stop = signal.stopPrice;
  if (stop !== undefined) {
    for (const b of win) {
      const gapped = dir > 0 ? b.open <= stop : b.open >= stop;
      const touched = dir > 0 ? b.low <= stop : b.high >= stop;
      if (gapped || touched) {
        exitBar = b;
        exitPrice = gapped ? b.open : stop;
        exit = 'stop';
        break;
      }
    }
  }
  const grossReturn = dir * (exitPrice / entry.open - 1);
  const netReturn = grossReturn - (2 * costBps) / 10_000;
  const score: ShadowScore = {
    entryMs: entry.tMs,
    entryPrice: entry.open,
    exitMs: exitBar.tMs,
    exitPrice,
    exit,
    sessions: win.indexOf(exitBar) + 1,
    grossReturn,
    netReturn,
  };
  if (opts.benchmarkBars) {
    const bench = opts.benchmarkBars.filter(b => b.tMs + DAY_MS <= asOfMs);
    const b0 = bench.find(b => b.tMs === entry.tMs);
    const b1 = bench.find(b => b.tMs === exitBar.tMs);
    if (b0 && b1 && validBar(b0) && validBar(b1)) {
      score.benchmarkReturn = b1.close / b0.open - 1;
      score.excessReturn = netReturn - dir * score.benchmarkReturn;
    }
  }
  return score;
}

// ───────────────────────── order lifecycle ─────────────────────────
//
// One set of rules for the broker's paper account and for the simulation:
// decisions are taken on completed sessions and orders go in for the next open.
// Only who fills them differs, so the two records can be compared.

export const EQUITY_EXECUTION_DEFAULTS = {
  /** a simulated fill is this much worse than the open, on each side */
  slippageBps: 5,
  /** fees on each side; the SEC's fee on sales is 0.206 bp (since 2026-04-04), rounded well up */
  feeBps: 1,
  /** an entry that found no session for this long is dropped, not chased (covers long weekends) */
  maxEntryWaitDays: 6,
};

export type EquityExecutionParams = typeof EQUITY_EXECUTION_DEFAULTS;

/** What the lifecycle reads from an order row. */
export interface EquityOrderState {
  ref: string;
  /** the entry and every exit of one round trip share it */
  signalRef: string;
  symbol: string;
  side: string; // 'BUY' | 'SELL'
  mode: string; // 'paper' | 'sim'
  qty: number;
  status: string;
  filledQty: number;
  filledAvgPrice: number;
  feeUsd: number;
  exitReason: string;
  submittedMs: number;
}

const ORDER_DONE = new Set(['filled', 'cancelled', 'rejected', 'expired']);
/** True once nothing more can happen to the order. */
export const equityOrderDone = (o: { status: string }) => ORDER_DONE.has(o.status);

export interface EquityPosition<O extends EquityOrderState = EquityOrderState> {
  entry: O;
  /** oldest first; each one was for everything still held at the time */
  exits: O[];
  /** an order that can still fill; nothing new is decided while there is one */
  working?: O;
  /** shares held now, in today's shares if a split came between entry and exit */
  openQty: number;
  /** something is held or may still fill */
  live: boolean;
  /** sales − purchases − fees: a result only once the position is no longer live */
  cashUsd: number;
}

/** Round trips from their order rows. The rows are the only state there is. */
export function equityPositions<O extends EquityOrderState>(orders: Iterable<O>): EquityPosition<O>[] {
  const bySignal = new Map<string, O[]>();
  for (const o of orders) bySignal.set(o.signalRef, [...(bySignal.get(o.signalRef) ?? []), o]);
  const out: EquityPosition<O>[] = [];
  for (const rows of bySignal.values()) {
    const entry = rows.find(o => o.side === 'BUY');
    if (!entry) continue;
    const exits = rows.filter(o => o.side === 'SELL').sort((a, b) => a.submittedMs - b.submittedMs || a.ref.localeCompare(b.ref));
    const last = exits.at(-1);
    const openQty = last ? last.qty - last.filledQty : entry.filledQty;
    const working = rows.find(o => !equityOrderDone(o));
    const cashUsd = rows.reduce((s, o) => s + (o.side === 'SELL' ? 1 : -1) * o.filledQty * o.filledAvgPrice - o.feeUsd, 0);
    out.push({ entry, exits, working, openQty, live: openQty > 0 || working !== undefined, cashUsd });
  }
  return out;
}

/**
 * Dollars committed across live positions: held shares at cost or at the last
 * close, whichever is more, plus what a working entry may still buy. NaN when a
 * working entry has no price, which the sizer refuses.
 */
export function equityExposure(positions: Iterable<EquityPosition>, lastClose: (symbol: string) => number | undefined): number {
  let usd = 0;
  for (const p of positions) {
    if (!p.live) continue;
    const close = lastClose(p.entry.symbol);
    if (p.openQty > 0) usd += p.openQty * Math.max(p.entry.filledAvgPrice, close ?? 0);
    if (p.working === p.entry) usd += (p.entry.qty - p.entry.filledQty) * (close ?? NaN);
  }
  return usd;
}

// US sessions run 09:30–16:00 New York, so they open at 13:30 UTC at the
// earliest and close at 20:00 UTC at the earliest.
const EARLIEST_OPEN_MS = 13.5 * 3_600_000;
const EARLIEST_CLOSE_MS = 20 * 3_600_000;

/**
 * Whether an order could have filled in this session. The broker fills until
 * the close; a simulated order only gets opens that came after it.
 */
const couldFill = (o: Pick<EquityOrderState, 'mode' | 'submittedMs'>, b: DailyBar) =>
  b.tMs + (o.mode === 'sim' ? EARLIEST_OPEN_MS : EARLIEST_CLOSE_MS) > o.submittedMs;

export type SimulatedFill = { status: 'filled'; tMs: number; price: number; feeUsd: number } | { status: 'expired' };

/** A simulated market order: the first open after it, less slippage and fees. Undefined = still waiting for that session. */
export function simulateFill(
  o: Pick<EquityOrderState, 'mode' | 'side' | 'qty' | 'submittedMs'>,
  bars: readonly DailyBar[],
  asOfMs: number,
  params: Partial<EquityExecutionParams> = {}
): SimulatedFill | undefined {
  const p = { ...EQUITY_EXECUTION_DEFAULTS, ...params };
  const bar = visibleBars(bars, asOfMs).find(b => couldFill(o, b));
  const buy = o.side === 'BUY';
  // an exit waits however long it takes; an entry must not buy on old news
  if (buy && (bar?.tMs ?? asOfMs - DAY_MS) - o.submittedMs > p.maxEntryWaitDays * DAY_MS) return { status: 'expired' };
  if (!bar) return undefined;
  const price = bar.open * (1 + ((buy ? 1 : -1) * p.slippageBps) / 10_000);
  return { status: 'filled', tMs: bar.tMs, price, feeUsd: equityFee(o.qty, price, p) };
}

/** The stated cost of a fill. Paper accounts leave fees out, so it is booked on their fills too. */
export function equityFee(qty: number, price: number, params: Partial<EquityExecutionParams> = {}): number {
  return (qty * price * (params.feeBps ?? EQUITY_EXECUTION_DEFAULTS.feeBps)) / 10_000;
}

/**
 * Shares that one share bought at `fillPrice` has become. Bars are adjusted for
 * splits after the fact and a recorded fill is not, so without this a 10:1
 * split reads as a 90% loss. Differences a session or a dividend can explain
 * count as no split.
 */
export function splitRatio(fillPrice: number, entryBar: DailyBar): number {
  if (!pos(fillPrice) || !validBar(entryBar)) return 1;
  if (fillPrice >= entryBar.low / 1.25 && fillPrice <= entryBar.high * 1.25) return 1;
  const r = fillPrice / entryBar.open;
  if (r < 1) return 1 / Math.round(1 / r);
  return r >= 4 ? Math.round(r) : Math.round(2 * r) / 2;
}

export interface EquityExitDecision {
  /** undefined = keep holding */
  reason?: 'stop' | 'reversed' | 'horizon';
  /** see splitRatio */
  split: number;
}

/**
 * Whether a held position should be sold at the next open.
 *   stop     — a completed session traded at or below the stop. The sale is at
 *              the next open, which can be well below it: that is the real cost
 *              of a stop nobody was watching. On the entry session only the
 *              close is certain to have come after the fill.
 *   reversed — the caller found a newer signal pointing the other way.
 *   horizon  — held for `horizonDays` sessions, or for as many calendar days as
 *              those can take: missing bars must not keep a position forever.
 */
export function evaluateEquityExit(
  p: { entry: Pick<EquityOrderState, 'mode' | 'submittedMs' | 'filledAvgPrice'>; horizonDays: number; stopPrice?: number; reversed?: boolean },
  bars: readonly DailyBar[],
  asOfMs: number
): EquityExitDecision {
  const held = visibleBars(bars, asOfMs).filter(b => couldFill(p.entry, b));
  const split = held.length ? splitRatio(p.entry.filledAvgPrice, held[0]) : 1;
  if (pos(p.stopPrice)) {
    const stop = p.stopPrice / split;
    if (held.some((b, i) => (i === 0 ? b.close : b.low) <= stop)) return { reason: 'stop', split };
  }
  if (p.reversed) return { reason: 'reversed', split };
  const calendarDays = Math.ceil((p.horizonDays * 7) / 5) + EQUITY_EXECUTION_DEFAULTS.maxEntryWaitDays;
  if (held.length >= p.horizonDays || asOfMs - p.entry.submittedMs >= calendarDays * DAY_MS) return { reason: 'horizon', split };
  return { split };
}
