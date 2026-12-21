// Builds sim-mod.ts: a side-effect-free copy of docs/explainer/roi-sim.ts with hooks. The repo is not touched.
import { readFileSync, writeFileSync } from 'node:fs';
const R = process.cwd(); // run from the repo root
let s = readFileSync(`${R}/docs/explainer/roi-sim.ts`, 'utf8');
const rep = (a, b) => {
  if (!s.includes(a)) throw new Error('anchor missing: ' + a);
  s = s.replace(a, b);
};
rep(`'@midas/core'`, `'${R}/packages/core/src/index.ts'`);
rep(`new URL('./market-sample.json', import.meta.url)`, `'${R}/docs/explainer/market-sample.json'`);
s = s.slice(0, s.indexOf('const scenarios = run('));
rep(
  `interface Scenario {`,
  `export const OPTS: { cap: number; cpd: number; hold: number } = { cap: Infinity, cpd: 2.5, hold: 15 };
export const LOG: { stakeFrac: number[]; pnlFrac: number[]; value: number[]; killDay: number[] } = { stakeFrac: [], pnlFrac: [], value: [], killDay: [] };
interface Scenario {`
);
rep(`expo(rng, HOLD.mean)`, `expo(rng, OPTS.hold)`);
rep(`poisson(rng, CANDIDATES_PER_DAY)`, `poisson(rng, OPTS.cpd)`);
rep(`        killed = true;\n`, `        killed = true;\n        LOG.killDay.push(day);\n`);
rep(`  openDay: number;\n}`, `  openDay: number;\n  reaction?: boolean;\n}`);
// strategy budget as in decide.ts: cap x equity minus capital committed to that strategy
rep(
  `Math.min(limits.usd, DEPTH_SHARE * depthUsd, MAX_ORDER_USD)`,
  `Math.min(limits.usd, DEPTH_SHARE * depthUsd, MAX_ORDER_USD, Math.max(0, OPTS.cap * eq - positions.filter(q => !!q.reaction === reaction).reduce((a, q) => a + q.stake, 0)))`
);
rep(
  `      positions.push({\n`,
  `      { const po = settle(sizing.shares); LOG.stakeFrac.push(sizing.costUsd / eq); LOG.pnlFrac.push((po - sizing.costUsd) / eq); LOG.value.push(reaction ? 0 : 1); }\n      positions.push({\n        reaction,\n`
);
s += `\nexport { simulate, run, SCENARIOS, PATHS, DAYS, BANKROLL };\n`;
writeFileSync(new URL('./sim-mod.ts', import.meta.url), s);
