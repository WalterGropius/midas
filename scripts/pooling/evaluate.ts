// Prints the tables of docs/research/…-pooling.md from an exported record, so
// the numbers can be reproduced without a database (PREREGISTRATION.md, A and
// B). The same functions run in the engine's report and its fit task.
//
//   npm run record:export -- out/record.json
//   node --import tsx scripts/pooling/evaluate.ts out/record.json
import { readFileSync } from 'node:fs';
import { eventCount, FIT_RULES, fitPooling, poolCases, poolingTable, swarmCost } from '../../packages/core/src/index';
import { config } from '../../apps/engine/src/config';
import { decode, type RecordFile } from '../../apps/engine/src/record-export';

const record = JSON.parse(readFileSync(process.argv[2], 'utf8')) as RecordFile;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- rows of a file, in the shapes the functions name
const rows = (name: keyof RecordFile['tables']) => (record.tables[name] ?? []).map(decode) as any[];
const opts = { trim: config.intel.trim, defaultSlope: config.intel.extremize };
const cases = poolCases({ samples: rows('calibrationSample'), signals: rows('signal'), forecasts: rows('agentForecast') });

console.log(`${cases.length} swarm forecasts on ${eventCount(cases)} resolved events; exported ${record.exportedAt}`);
if (eventCount(cases) < FIT_RULES.minEvents) console.log(`No test yet: the first is made at ${FIT_RULES.minEvents} events.`);

const n = (x: number) => x.toFixed(4);
console.log('\n| Table | Setting | Bucket | Events | Brier | Market | Difference [95%] |\n|---|---|---|---|---|---|---|');
for (const r of poolingTable(cases, opts)) {
  console.log(`| ${r.table} | ${r.setting} | ${r.bucket} | ${r.events} | ${n(r.brier)} | ${n(r.marketBrier)} | ${n(r.diff)} ${r.low === undefined || r.high === undefined ? '(too few events)' : `[${n(r.low)}, ${n(r.high)}]`} |`);
}

console.log('\n| Fit | Value | Against | Held-out events | Gain [95%] | Passed |\n|---|---|---|---|---|---|');
for (const f of fitPooling(cases, { ...opts, weightsInUse: new Map(), tested: new Map(), tries: { pool: 0, extremize: 0, blend: 0 } })) {
  console.log(`| ${f.key} | ${JSON.stringify(f.value)} | ${f.against} | ${f.test.events} | ${n(f.test.gain)} [${n(f.test.low)}, ${n(f.test.high)}] | ${f.inUse ? 'yes' : 'no'} |`);
}

console.log('\n| Cost | Questions | USD per question |\n|---|---|---|');
for (const c of swarmCost({ usage: rows('llmUsage'), signals: rows('signal'), forecasts: rows('agentForecast') })) console.log(`| ${c.scope}: ${c.who} | ${c.questions} | ${n(c.usdPerQuestion)} |`);
