'use client';

import { useDeferredValue, useMemo, type ReactNode } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '@midas/stdb-bindings';
import { FORWARD_KILL, HELD_BID, OPTIONS_IMPLIED, PREMIUM, type Interval } from '@midas/core';
import { Empty } from '@/components/ui';
import { fixed, int, pct, points, signedPct, usd } from '@/lib/format';
import { useNow } from '@/lib/stdb';
import { DataTable, RecordCard, Subscribing, Verdict } from './parts';
import { carryShadow, heldBidShadow, optionsShadow, premiumShadow, SECTION_KIND, violationShadow } from './sections';

const premiumQuery = tables.shadowCandidate.where(r => r.kind.eq(PREMIUM));
const carryQuery = tables.shadowCandidate.where(r => r.kind.eq('carry'));
const violationQuery = tables.shadowCandidate.where(r => r.kind.eq('violation'));
const scanQuery = tables.fittedParam.where(r => r.kind.eq('scan-window'));
const optionsQuery = tables.fittedParam.where(r => r.kind.eq(OPTIONS_IMPLIED));

/** Rules watched at real prices without an order. PnL colours are left out on purpose: nobody earned or lost any of it. */
export function ShadowTab() {
  return (
    <div className="space-y-4">
      <p className="text-xs text-ink-2">No order was placed for anything on this tab. Each test had its pass and stop rule fixed before its first row, and a pass earns a closer look, not money.</p>
      <PremiumCard />
      <HeldBidCard />
      <CarryCard />
      <ViolationsCard />
      <OptionsCard />
    </div>
  );
}

const signedCents = (x: number) => `${x < 0 ? '−' : '+'}${Math.abs(100 * x).toFixed(2)}¢`;
const Nothing = ({ children }: { children: string }) => <span className="font-sans text-xs text-muted">{children}</span>;

/** The mean over its interval, or why there is none. */
function Spread({ of: i, format }: { of?: Pick<Interval, 'mean' | 'low' | 'high' | 'n' | 'clusters'>; format: (x: number) => string }) {
  if (!i || i.n === 0) return <Nothing>none yet</Nothing>;
  return (
    <>
      <span className="text-ink">{format(i.mean)}</span>
      <span className="block text-[11px] text-muted">
        {i.clusters < 2 ? 'one event, no interval' : `95%: ${format(i.low)} to ${format(i.high)}`}, n={i.n}
      </span>
    </>
  );
}

function PremiumCard() {
  const [candidates, ready] = useTable(premiumQuery);
  const now = useNow(600_000);
  const rows = useMemo(() => premiumShadow(candidates, now), [candidates, now]);
  const all = rows[0];
  return (
    <RecordCard
      title="Long-dated premium · hypothetical"
      kind={SECTION_KIND.premium}
      basis="Buying NO at the ask really quoted when each market was found, paid out by the venue. Do people overpay for YES on far-off questions?"
    >
      {!ready ? (
        <Subscribing />
      ) : !all ? (
        <Empty title="No market found yet">Open yes/no markets with a far end date are written down as the engine finds them.</Empty>
      ) : (
        <div className="space-y-2.5">
          <Verdict>{all.verdict}</Verdict>
          <DataTable
            caption="Markets in the long-dated premium record by group"
            rows={rows}
            rowKey={r => r.group}
            minWidth={820}
            cols={[
              { head: 'Group', cell: r => r.group },
              { head: 'Markets', num: true, cell: r => int(r.n) },
              { head: 'Events', num: true, cell: r => int(r.events) },
              { head: 'Resolved', num: true, cell: r => int(r.scored) },
              { head: 'Cost over mid', num: true, title: 'Median of ask minus midpoint plus fee. The backtest assumed 1¢ and the fee.', cell: r => (r.medianCost === undefined ? '—' : signedCents(r.medianCost)) },
              { head: 'Net per share, end passed', num: true, title: 'Markets past their published end; those not ruled yet count as lost', cell: r => <Spread of={r.dueNet} format={signedCents} /> },
              { head: 'Net per share, resolved', num: true, title: 'Leans to losses, because YES resolves early', cell: r => <Spread of={r.scoredNet} format={signedCents} /> },
            ]}
          />
          <p className="text-xs text-muted">
            Entries {FORWARD_KILL.agedDays} days or older: {int(all.aged.n)}
            {all.aged.n > 0 && `, of which ${pct(all.aged.yesRate)} already paid YES against a mean price of ${pct(all.aged.meanYes)}`}. {all.scoredNet.n > 0 && ` Per dollar locked for a year, the resolved ones made ${signedPct(all.scoredPerDollarYear.mean)}.`} The “resolved” column leans to losses, because YES resolves early. The verdict is about all groups together.
          </p>
        </div>
      )}
    </RecordCard>
  );
}

function HeldBidCard() {
  const [quotes, quotesReady] = useTable(tables.shadowQuote);
  const [candidates, candidatesReady] = useTable(premiumQuery);
  const now = useNow(600_000);
  const d = useDeferredValue(useMemo(() => ({ quotes, candidates }), [quotes, candidates]));
  const rows = useMemo(() => heldBidShadow(d.quotes, d.candidates, now), [d, now]);
  const held = rows[0];
  return (
    <RecordCard
      title="Held NO bid · hypothetical fills"
      kind={SECTION_KIND['held-bid']}
      basis="One bid resting on NO in the same markets, filled from the real trade tape behind the real queue, beside the reward policies of the same days."
    >
      {!quotesReady || !candidatesReady ? (
        <Subscribing />
      ) : !held ? (
        <Empty title="No bid held yet" />
      ) : (
        <div className="space-y-2.5">
          {held.verdict && <Verdict>{held.verdict}</Verdict>}
          <DataTable
            caption="Hypothetical fills and markouts by quoting policy"
            rows={rows}
            rowKey={r => r.policy}
            minWidth={860}
            cols={[
              { head: 'Policy', cell: r => (r.policy === HELD_BID.policy ? `${r.policy} (held bid)` : r.policy) },
              { head: 'Quotes', num: true, cell: r => int(r.quotes) },
              { head: 'Filled', num: true, cell: r => `${int(r.filled)} in ${int(r.marketsFilled)} markets` },
              { head: 'Fill rate', num: true, title: 'Held bids count once they are 14 days old, the others over the last day', cell: r => (r.fillRate === undefined ? <Nothing>too early</Nothing> : `${pct(r.fillRate, 0)} of ${int(r.fillRateOf)}`) },
              { head: 'After 1 min', num: true, cell: r => <Spread of={r.markoutOneMin} format={signedCents} /> },
              { head: 'After 5 min', num: true, cell: r => <Spread of={r.markoutFiveMin} format={signedCents} /> },
              { head: 'After 30 min', num: true, cell: r => <Spread of={r.markoutThirtyMin} format={signedCents} /> },
            ]}
          />
          <p className="text-xs text-muted">
            After a fill, minus means the price moved against the bid.{' '}
            {held.settled && held.settled.n > 0
              ? `Held to resolution, a filled share made ${signedCents(held.settled.mean)}${held.settled.clusters < 2 ? '' : ` (95%: ${signedCents(held.settled.low)} to ${signedCents(held.settled.high)})`} on ${int(held.settled.clusters)} events${held.overTaker ? `, ${signedCents(held.overTaker.mean)} against taking the offer (95%: ${signedCents(held.overTaker.low)} to ${signedCents(held.overTaker.high)})` : ''}.`
              : 'No filled bid has reached its end date yet.'}
          </p>
        </div>
      )}
    </RecordCard>
  );
}

const CARRY_GROUP = { verified: 'settled', 'not-verified': 'still contested', unsure: 'unsure, or no model answered' };

function CarryCard() {
  const [candidates, ready] = useTable(carryQuery);
  const now = useNow(600_000);
  const r = useMemo(() => carryShadow(candidates, now), [candidates, now]);
  return (
    <RecordCard
      title="Carry reflex on favourites · no trades"
      kind={SECTION_KIND.carryVerified}
      basis="Can the reflex tell a settled favourite at 95–99¢ from one that will still lose? Grouped by its answer before the fact, scored from resolutions only. Nothing was bought."
    >
      {!ready ? (
        <Subscribing />
      ) : !r ? (
        <Empty title="No favourite recorded yet" />
      ) : (
        <div className="space-y-2.5">
          <Verdict>{r.verdict}</Verdict>
          <DataTable
            caption="Loss rate of favourites by what the reflex said"
            rows={r.groups}
            rowKey={g => g.grp}
            minWidth={760}
            cols={[
              { head: 'Reflex said', cell: g => CARRY_GROUP[g.grp] },
              { head: 'Found', num: true, cell: g => int(g.found) },
              { head: 'Resolved', num: true, cell: g => `${int(g.n)} on ${int(g.events)} events` },
              { head: 'Lost', num: true, cell: g => (g.n ? <span className="text-ink">{pct(g.lossRate, 2)}</span> : '—') },
              { head: 'Price implied', num: true, cell: g => (g.n ? pct(g.impliedLossRate, 2) : '—') },
              { head: 'Difference', num: true, title: 'Minus means fewer losses than the price expected', cell: g => (g.n ? <Spread of={{ mean: g.diff, low: g.low, high: g.high, n: g.n, clusters: g.events }} format={x => points(x, 2)} /> : <Nothing>none resolved</Nothing>) },
              { head: 'Disputed', num: true, cell: g => int(g.disputed) },
            ]}
          />
        </div>
      )}
    </RecordCard>
  );
}

const STRUCTURE: Record<string, string> = { 'yes-basket': 'all YES of an event', 'no-basket': 'all NO of an event', ladder: 'thresholds out of order' };

function ViolationsCard() {
  const [candidates, ready] = useTable(violationQuery);
  const [params, paramsReady] = useTable(scanQuery);
  const r = useMemo(() => violationShadow(candidates, params), [candidates, params]);
  return (
    <RecordCard
      title="Structural violations · hypothetical"
      kind={SECTION_KIND.violations}
      basis="Prices that contradict each other, found by scanning and never traded. Profit at full depth at the best moment, as if every leg had filled: an upper bound."
    >
      {!ready || !paramsReady ? (
        <Subscribing />
      ) : !r ? (
        <Empty title="No scan yet">The engine scans every few minutes for a week, then stops and answers.</Empty>
      ) : (
        <div className="space-y-2.5">
          <Verdict>{r.verdict}</Verdict>
          {r.groups.length === 0 ? (
            <p className="text-xs text-ink-2">{int(r.scans)} scans found no violation.</p>
          ) : (
            <>
              <DataTable
                caption="Structural violations by type"
                rows={r.groups}
                rowKey={g => g.grp}
                minWidth={680}
                cols={[
                  { head: 'Type', cell: g => STRUCTURE[g.grp] ?? g.grp },
                  { head: 'Opened', num: true, cell: g => int(g.opened) },
                  { head: 'Seen twice', num: true, title: 'In two scans in a row, so somebody with our delay could have acted', cell: g => int(g.persisted) },
                  { head: 'Median open', num: true, cell: g => `${fixed(g.medianMinutes, 0)} min` },
                  { head: 'At most', num: true, title: 'Sum over those seen twice, each at its best moment', cell: g => usd(g.usd) },
                  { head: 'At most, per day', num: true, cell: g => usd(g.usdPerDay) },
                ]}
              />
              <p className="text-xs text-muted">{int(r.scans)} scans. Money counts only what was seen twice in a row.</p>
            </>
          )}
        </div>
      )}
    </RecordCard>
  );
}

function OptionsCard() {
  const [params, ready] = useTable(optionsQuery);
  const now = useNow(600_000);
  const r = useMemo(() => optionsShadow(params, now), [params, now]);
  // pinball loss is a tiny number: shown in hundredths of a cent
  const loss = (x: number) => `${x < 0 ? '−' : '+'}${Math.abs(1e4 * x).toFixed(2)}`;
  const interval = (x: { low: number; high: number }, f: (v: number) => string) => (Number.isFinite(x.low) && Number.isFinite(x.high) ? `${f(x.low)} to ${f(x.high)}` : <Nothing>needs 2 events</Nothing>);
  return (
    <RecordCard
      title="Crypto thresholds against listed options · no trades"
      kind={SECTION_KIND.optionsImplied}
      basis="Do listed options forecast “Bitcoin above X” better than the market itself? Bands stored before the fact, scored on the price four hours later. Expired events only."
    >
      {!ready ? (
        <Subscribing />
      ) : !r ? (
        <Empty title="No comparison recorded yet" />
      ) : (
        <div className="space-y-2.5">
          <Verdict>{r.verdict}</Verdict>
          {r.n > 0 && (
            <>
              <DataTable<{ q: ReactNode; key: string; value: string; interval: ReactNode }>
                caption="Options against the market and a random walk"
                rows={[
                  { key: 'market', q: 'Forecast loss against the market’s own price', value: loss(r.versusMarket.value), interval: interval(r.versusMarket, loss) },
                  { key: 'walk', q: 'Forecast loss against a random walk', value: loss(r.versusWalk.value), interval: interval(r.versusWalk, loss) },
                  { key: 'closed', q: 'Share of the gap the market closed before expiry', value: signedPct(r.closed.value, 0), interval: interval(r.closed, x => signedPct(x, 0)) },
                ]}
                rowKey={x => x.key}
                minWidth={520}
                cols={[
                  { head: 'Question', cell: x => x.q },
                  { head: 'Measured', num: true, cell: x => <span className="text-ink">{x.value}</span> },
                  { head: '95% interval', num: true, cell: x => x.interval },
                ]}
              />
              <p className="text-xs text-muted">
                Loss is pinball loss in hundredths of a cent; minus means the options did better. {int(r.n)} forecasts on {int(r.markets)} markets, {int(r.events)} expired events, {int(r.openEvents)} still open. Mean gap {points(r.meanGap, 2).replace('+', '')}. Prices inside the band: options {pct(r.coverageOptions)}, market {pct(r.coverageMarket)}.
              </p>
            </>
          )}
        </div>
      )}
    </RecordCard>
  );
}
