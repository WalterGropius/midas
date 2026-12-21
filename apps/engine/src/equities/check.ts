// `npm run equities:check -- FN SWKS …` — what the equity sources return right
// now: which price source answered for the benchmark and each supplier, and
// every customer name in the latest filings with the ticker it resolved to, or
// none. A person marks the resolved lines right or wrong; that is the measured
// precision. Needs the network, plus MIDAS_SEC_USER_AGENT for the filings.
import { config } from '../config';
import { fetchCustomerLinks, loadTickerIndex } from './edgar';
import { loadBars } from './prices';

async function main() {
  const e = config.equities;
  const args = process.argv.slice(2).map(t => t.toUpperCase());
  const suppliers = args.length ? args : e.suppliers;
  console.log(`equities:check ${new Date().toISOString()}`);
  let missing = 0;
  for (const t of [e.benchmark, ...suppliers]) {
    const { series, tried } = await loadBars(t);
    if (!series) missing++;
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    console.log(
      series
        ? `ok   ${t.padEnd(6)} ${series.source} ${series.bars.length} bars ${day(series.bars[0].tMs)} … ${day(series.bars.at(-1)!.tMs)} close ${series.bars.at(-1)!.close.toFixed(2)}`
        : `NONE ${t.padEnd(6)} ${tried.map(x => `${x.source}: ${x.reason}`).join('; ')}`
    );
  }
  if (!e.secUserAgent) {
    console.log('filings skipped: MIDAS_SEC_USER_AGENT is not set (the SEC asks for a contact)');
  } else {
    const opts = { userAgent: e.secUserAgent };
    const index = await loadTickerIndex(opts);
    for (const t of suppliers) {
      const ex = await fetchCustomerLinks(t, { ...opts, index }).catch(err => void console.log(`NONE ${t} ${String(err).slice(0, 160)}`));
      if (!ex) continue;
      const pct = (s?: number) => (s === undefined ? '?' : `${(s * 100).toFixed(1)}%`);
      for (const l of ex.links) console.log(`link ${t.padEnd(6)} "${l.customerName}" → ${l.customer} (${index.byTicker.get(l.customer)?.title}) ${pct(l.revenueShare)} ${l.form} ${l.filingDate}`);
      for (const m of [...ex.unresolved, ...(ex.quarterly?.unresolved ?? [])]) console.log(`open ${t.padEnd(6)} "${m.name}" ${pct(m.revenueShare)}`);
    }
  }
  process.exitCode = missing ? 1 : 0;
}

if (process.argv[1] && /equities[\\/]check\.ts$/.test(process.argv[1])) await main();
