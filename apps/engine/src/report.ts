// CLI: the results so far, one block per strategy.
//   npm run report
// It answers one question — is any of this making money on paper? — from the
// ledger alone: realized PnL is net of fees on both sides, open positions are
// shown at their mark, and estimates (reward income) are labelled as such and
// never added to a result.
import { connectStdb, type Conn } from './stdb';
import { readiness } from './trade/readiness';

const usd = (x: number) => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`;
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;

interface Row {
  closed: number;
  wins: number;
  realized: number;
  open: number;
  unrealized: number;
  markets: Set<string>;
}

export function buildReport(conn: Conn): string {
  const out: string[] = [];
  const byKey = new Map<string, Row>();
  for (const p of conn.db.position.iter()) {
    const k = `${p.mode} / ${p.strategy}`;
    const r = byKey.get(k) ?? { closed: 0, wins: 0, realized: 0, open: 0, unrealized: 0, markets: new Set<string>() };
    r.markets.add(p.conditionId);
    r.realized += p.realizedPnlUsd;
    if (p.closed) {
      r.closed++;
      if (p.realizedPnlUsd > 0) r.wins++;
    } else {
      r.open++;
      // cost carries the entry fees
      r.unrealized += p.shares * p.markPrice - p.costUsd;
    }
    byKey.set(k, r);
  }
  out.push('PREDICTION MARKETS — positions by mode / strategy');
  if (byKey.size === 0) out.push('  no positions yet');
  for (const [k, r] of [...byKey].sort()) {
    out.push(
      `  ${k.padEnd(18)} closed ${String(r.closed).padStart(4)} (${r.closed ? pct(r.wins / r.closed) : '–'} won)  realized ${usd(r.realized).padStart(10)}  open ${String(r.open).padStart(3)} at ${usd(r.unrealized).padStart(9)}  markets ${r.markets.size}`
    );
  }

  out.push('', 'SESSIONS');
  for (const s of conn.db.session.iter()) {
    out.push(`  #${s.id} ${s.name.slice(0, 30).padEnd(30)} ${s.mode.padEnd(5)} ${s.status.padEnd(9)} equity ${usd(s.equityUsd)} of ${usd(s.bankrollUsd)}  fees ${usd(s.feesPaidUsd)}`);
  }

  const r = readiness(conn);
  out.push('', `LIVE READINESS — ${r.ready ? 'READY' : 'not ready'}`);
  out.push(`  resolved markets ${r.resolved} (${r.forecastRows} forecasts)  Brier model ${r.brierModel.toFixed(4)} vs market ${r.brierMarket.toFixed(4)}  ECE ${r.ece.toFixed(3)}`);
  out.push(`  closed trades ${r.tradeCount} on ${r.tradedMarkets} markets  PnL 5% bound ${usd(r.pnlLow)} closed, ${usd(r.pnlLowWithOpen)} with open positions`);
  for (const why of r.reasons) out.push(`  - ${why}`);

  const opps = [...conn.db.opportunity.iter()];
  const rewards = opps.filter(o => o.kind === 'reward').sort((a, b) => b.score - a.score);
  out.push('', 'LIQUIDITY REWARDS — estimated income of a modelled quote (not a result; fills are not modelled)');
  if (rewards.length === 0) out.push('  no scan yet');
  for (const o of rewards.slice(0, 8)) out.push(`  ${usd(o.score).padStart(8)}/day on ${usd(o.capitalUsd).padStart(8)}  ${o.title.slice(0, 70)}${o.reasons.length ? `  [${o.reasons[0].slice(0, 50)}]` : ''}`);
  const carries = opps.filter(o => o.kind === 'carry');
  out.push('', `CARRY CANDIDATES — ${carries.filter(o => o.ok).length} pass the screen of ${carries.length} listed`);
  for (const o of carries.filter(o => o.ok).sort((a, b) => b.score - a.score).slice(0, 8)) out.push(`  ${pct(o.score).padStart(7)}/yr  ${o.title.slice(0, 80)}`);

  out.push('', 'EQUITIES — shadow signals, scored against realized prices net of costs');
  const links = [...conn.db.equityLink.iter()];
  out.push(`  supplier → customer links: ${links.filter(l => l.customer).length} resolved, ${links.filter(l => !l.customer).length} awaiting a ticker`);
  for (const strategy of ['supply', 'ipo']) {
    const sig = [...conn.db.equitySignal.iter()].filter(s => s.strategy === strategy);
    const acted = sig.filter(s => s.direction !== 0);
    const scored = acted.filter(s => s.realizedReturn !== undefined);
    const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
    const excess = scored.map(s => s.excessReturn).filter((x): x is number => x !== undefined);
    out.push(
      `  ${strategy.padEnd(7)} recorded ${sig.length}, actionable ${acted.length}, scored ${scored.length}` +
        (scored.length ? `: mean return ${pct(mean(scored.map(s => s.realizedReturn!)))}, vs benchmark ${excess.length ? pct(mean(excess)) : 'n/a'}, ${pct(scored.filter(s => s.realizedReturn! > 0).length / scored.length)} positive` : '')
    );
  }
  out.push('', 'A strategy has shown an edge only when its record is long enough for the interval to exclude zero.');
  return out.join('\n');
}

if (process.argv[1]?.endsWith('report.ts')) {
  connectStdb()
    .then(({ conn }) => {
      console.log(buildReport(conn));
      process.exit(0);
    })
    .catch(err => {
      console.error(String(err));
      process.exit(1);
    });
}
