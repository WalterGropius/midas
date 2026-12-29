// Self-evolution on two slow timescales, both run as ratchets:
//
//   evolveAgents — GEPA-style: pick a parent from the Pareto front of
//     per-market log scores against the market's own price, let Gemini Pro
//     rewrite its STYLE from its worst and best markets (reflective mutation),
//     replay parent and child on held-out markets with point-in-time memory,
//     keep the child only if a paired bootstrap over markets, events and days
//     says it is better, at a bar that rises with every rewrite tried
//     (learn/trials.ts). The held-out split is time-based and never shown to
//     the mutator.
//
//   coachReflexes — the skateboarder loop: System 1 reacts in milliseconds;
//     System 2 (Pro) studies its misfires and rewrites the reflex's question.
//     The rewrite is replayed on stored state snapshots through the same
//     decision model and kept only if Brier improves; the firing threshold is
//     retuned numerically for utility.
import {
  applyPlatt,
  brier,
  chooseReplacements,
  clampProb,
  logScoreGain,
  mulberry32,
  ratchetAccept,
  reflexProb,
  sampleParent,
  thresholdUtility,
  tuneThreshold,
  utcDay,
  type Candidate,
  type EvidenceRule,
  type RatchetResult,
  type Utility,
} from '@midas/core';
import type { Agent, CalibrationSample, Signal } from '@midas/stdb-bindings/types';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { geminiAvailable, generateJson } from '../llm/gemini';
import {
  COACH_SCHEMA,
  COACH_SYSTEM,
  FORECAST_SCHEMA,
  FORECASTER_SYSTEM,
  MUTATE_SCHEMA,
  MUTATE_SYSTEM,
  type CoachOut,
  type ForecastOut,
  type MutateOut,
} from '../llm/prompts';
import { logger } from '../log';
import { keys } from '../memory/graph';
import { untrusted } from '../intel/common';
import { agentSuffix, sharedPrefix } from '../intel/swarm';
import { decide as s1decide } from '../s1/systemone';
import { resolveCarrySamples } from '../s1/carry-reflex';
import { rowToDef, SELECTION_BIASED } from '../s1/reflexes';
import { limiter, safeJson } from '../util/async';
import { msFromTs } from '../util/time';
import { UsageSum, type Handler } from '../ledger/types';
import { agentFitness, groundTruth, pricesAtForecast } from './score';
import { priorTrials, recordTrials } from './trials';

const log = logger('evolve');

export interface Case {
  signal: Signal;
  /** the market's price when the forecast was made */
  benchmark: number;
  /** resolution, or the realized price two hours after the news */
  y: number;
}

/** Markets a trial learns from and is judged on; both sides together. */
const MAX_CASES = 90;
export const MAX_HELD_OUT = 30;
/** the reflex coach's ratchet: 95% confidence on at least 20 held-out cases */
export const MIN_HELD_OUT = 20;
/**
 * Every rewrite of a forecaster is one more try at the same question, whichever
 * parent it came from: a family per parent would start counting afresh with
 * each child that is kept.
 */
export const AGENT_FAMILY = 'evolution:forecaster';
/** A reflex keeps its key through every rewrite, so its own count is the whole search. */
export const reflexFamily = (key: string) => `evolution:reflex:${key}`;
const AGENT_METRIC = 'log loss vs market';
const REFLEX_METRIC = 'Brier (replayed)';

/** nats per market: what knowing 55% is worth when the market says 50% */
export const MIN_GAIN = 0.005;

const eventOf = (ctx: EngineCtx, conditionId: string) => ctx.hub.market(conditionId)?.eventId || conditionId;

/** A ratchet verdict as a ledger row. The ratchet has already counted the family; the ledger repeats the sum. */
const trialOf = (v: RatchetResult, variant: string, detail: unknown) => ({
  variant,
  n: v.n,
  clusters: v.clusters,
  effect: v.meanImprovement,
  pValue: v.pValue,
  passedRaw: v.keepRaw,
  detail,
});

/** One case per market — its latest scorable signal — oldest first. */
export function skillCases(ctx: EngineCtx, n = MAX_CASES): Case[] {
  const prices = pricesAtForecast(ctx);
  const byMarket = new Map<string, Case>();
  for (const s of ctx.conn.db.signal.iter()) {
    if (s.layer !== 'swarm') continue;
    const benchmark = prices.get(s.ref);
    const y = benchmark === undefined ? undefined : groundTruth(ctx, s);
    if (benchmark === undefined || y === undefined) continue;
    const seen = byMarket.get(s.conditionId);
    if (!seen || seen.signal.createdAt.microsSinceUnixEpoch < s.createdAt.microsSinceUnixEpoch) byMarket.set(s.conditionId, { signal: s, benchmark, y });
  }
  return [...byMarket.values()].sort((a, b) => Number(a.signal.createdAt.microsSinceUnixEpoch - b.signal.createdAt.microsSinceUnixEpoch)).slice(-n);
}

/**
 * Older markets to learn from, newer ones to be judged on. Markets of one
 * event settle together, so an event the mutator has seen is not held out.
 */
export function splitCases(ctx: EngineCtx, cases: Case[]): { train: Case[]; heldOut: Case[] } {
  const event = (c: Case) => eventOf(ctx, c.signal.conditionId);
  const cut = Math.floor(cases.length * 0.66);
  const train = cases.slice(0, cut);
  const seen = new Set(train.map(event));
  return { train, heldOut: cases.slice(cut).filter(c => !seen.has(event(c))).slice(-MAX_HELD_OUT) };
}

function forecastOf(ctx: EngineCtx, agentId: bigint, c: Case) {
  for (const f of ctx.conn.db.agentForecast.signalId.filter(c.signal.id)) if (f.agentId === agentId) return f;
  return undefined;
}

/** Loss of one agent on one market: how far it fell short of the market's price, in nats. */
function lossFor(ctx: EngineCtx, agentId: bigint, c: Case): number | undefined {
  const f = forecastOf(ctx, agentId, c);
  return f && -logScoreGain(f.probYes, c.benchmark, c.y);
}

/**
 * What a forecaster would have been shown when the news broke. Memory is read
 * as of then and the time left is counted from then. Operator notes carry no
 * date, so a replay leaves them out rather than show today's.
 */
export function replayPrefix(ctx: EngineCtx, c: Case, rules?: readonly EvidenceRule[]): string | undefined {
  const news = ctx.conn.db.newsItem.id.find(c.signal.newsId);
  const market = ctx.hub.market(c.signal.conditionId);
  if (!news || !market) return undefined;
  const newsMs = msFromTs(news.publishedAt);
  const eventKey = keys.event(news.id);
  const ev = ctx.graph.node(eventKey);
  const mem = ctx.graph.context({
    entityKeys: news.entities.map(e => keys.entity(e)),
    marketKey: keys.market(market.conditionId),
    embedding: ev && ev.embedding.length ? ev.embedding : undefined,
    asOfMs: newsMs,
    excludeKeys: [eventKey],
    rules,
  });
  const days = (Date.parse(market.endDate) - newsMs) / 86_400_000;
  const left = !Number.isFinite(days) ? 'unknown' : days < 0 ? 'past end date' : days < 2 ? `${(days * 24).toFixed(1)} hours` : `${days.toFixed(1)} days`;
  // marketBlock counts from the clock on the wall, so it is given no date to count to
  return sharedPrefix({ ...market, endDate: '' }, news, mem, '').replace('ENDS: unknown (time left: unknown)', () => `ENDS: ${market.endDate || 'unknown'} (time left: ${left})`);
}

/** Re-run one forecaster on a past case, with memory as it was at the time. */
export async function replay(ctx: EngineCtx, persona: string, instructions: string, c: Case, usage: UsageSum, prefix = replayPrefix(ctx, c)): Promise<number | undefined> {
  if (prefix === undefined) return undefined;
  const r = await generateJson<ForecastOut>({
    route: 'evolve-replay',
    tier: 'flash',
    system: FORECASTER_SYSTEM,
    prefix,
    suffix: agentSuffix({ persona, instructions }),
    schema: FORECAST_SCHEMA,
    thinking: 'low',
  });
  usage.add(r);
  if (!Number.isFinite(r.data.probYes)) return undefined;
  // the same clamp a live forecast gets before it is stored
  return -logScoreGain(clampProb(r.data.probYes, 0.03), c.benchmark, c.y);
}

function describeCase(ctx: EngineCtx, c: Case, agentId: bigint): string {
  const news = ctx.conn.db.newsItem.id.find(c.signal.newsId);
  const market = ctx.hub.market(c.signal.conditionId);
  const f = forecastOf(ctx, agentId, c);
  const outcome = c.y === 0 || c.y === 1 ? `RESOLVED ${c.y ? 'YES' : 'NO'}` : `PRICE TWO HOURS AFTER THE NEWS: ${(100 * c.y).toFixed(0)}%`;
  return `- NEWS: ${news?.title ?? '?'}\n  MARKET: ${market?.question ?? '?'}\n  YOU SAID: ${f ? (100 * f.probYes).toFixed(0) : '?'}% YES; THE MARKET SAID: ${(100 * c.benchmark).toFixed(0)}%; ${outcome}\n  YOUR REASONING: ${f?.rationale ?? ''}`;
}

const meanOf = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / Math.max(1, xs.length);

export const evolveAgents: Handler = async ctx => {
  if (!geminiAvailable()) return { result: { skipped: 'no model' } };
  const split = splitCases(ctx, skillCases(ctx));
  const train = split.train;
  // Every try raises the bar for the next, so one is only worth making on
  // markets no earlier try was judged on. Asked before any model is paid.
  const judgedToMs = Math.max(0, ...[...ctx.conn.db.strategyTrial.iter()].filter(t => t.family === AGENT_FAMILY).map(t => safeJson<{ about?: { judgedToMs?: number } }>(t.detail, {}).about?.judgedToMs ?? 0));
  const heldOut = split.heldOut.filter(c => msFromTs(c.signal.createdAt) > judgedToMs);
  if (heldOut.length < MIN_HELD_OUT) return { result: { skipped: `need ≥${MIN_HELD_OUT} held-out markets no trial has used, have ${heldOut.length}` } };
  const agents = [...ctx.conn.db.agent.status.filter('active')].filter(a => a.tier === 'flash');
  const rng = mulberry32(Date.now() & 0xffffffff);

  // a market an agent said nothing about is one it cannot win; one nobody spoke on is no case
  const table = train.map(c => agents.map(a => lossFor(ctx, a.id, c))).filter(row => row.some(x => x !== undefined));
  const cands: Candidate[] = agents.map((a, i) => ({ id: a.id.toString(), caseLosses: table.map(row => row[i] ?? Infinity) }));
  const parentId = sampleParent(rng, cands);
  const parent = agents.find(a => a.id.toString() === parentId);
  if (!parent) return { result: { skipped: 'no parent on the Pareto front' } };

  const scored = train
    .map(c => ({ c, loss: lossFor(ctx, parent.id, c) }))
    .filter((x): x is { c: Case; loss: number } => x.loss !== undefined)
    .sort((a, b) => b.loss - a.loss);
  if (scored.length < 8) return { result: { skipped: 'parent has too few scored markets' } };
  const usage = new UsageSum();
  const mut = await generateJson<MutateOut>({
    route: 'mutate',
    tier: 'pro',
    system: MUTATE_SYSTEM,
    prefix: `CURRENT STYLE — ${parent.persona}:\n${parent.instructions}\n\nTRACK RECORD: log score ${(-meanOf(scored.map(x => x.loss))).toFixed(4)} nats per market better than the market's own price (negative = worse), over ${scored.length} markets.`,
    suffix: `WORST CASES:\n${untrusted('cases', scored.slice(0, 5).map(x => describeCase(ctx, x.c, parent.id)).join('\n'))}\n\nBEST CASES:\n${untrusted('cases', scored.slice(-3).map(x => describeCase(ctx, x.c, parent.id)).join('\n'))}`,
    schema: MUTATE_SCHEMA,
    thinking: 'medium',
  });
  usage.add(mut);

  // paired replay on held-out markets (both genomes see identical inputs)
  const gate = limiter(4);
  const pairs = await Promise.all(
    heldOut.map(c =>
      gate(async () => {
        try {
          const [pl, cl] = await Promise.all([
            replay(ctx, parent.persona, parent.instructions, c, usage),
            replay(ctx, mut.data.persona, mut.data.instructions, c, usage),
          ]);
          return pl !== undefined && cl !== undefined ? { pl, cl, event: eventOf(ctx, c.signal.conditionId), day: utcDay(msFromTs(c.signal.createdAt)) } : undefined;
        } catch {
          return undefined;
        }
      })
    )
  );
  const ok = pairs.filter((x): x is NonNullable<typeof x> => Boolean(x));
  const legacy = [...ctx.conn.db.evolutionTrial.iter()].filter(t => t.metric === AGENT_METRIC && t.nEval >= MIN_HELD_OUT);
  const verdict = ratchetAccept(
    ok.map(x => x.pl),
    ok.map(x => x.cl),
    rng,
    { minImprovement: MIN_GAIN, confidence: 0.95, minN: MIN_HELD_OUT, priorTrials: priorTrials(ctx.conn, AGENT_FAMILY, legacy), events: ok.map(x => x.event), days: ok.map(x => x.day) }
  );
  // counted before it is acted on; a replay that mostly failed judged nothing and is no trial
  if (verdict.n >= MIN_HELD_OUT) await recordTrials(ctx.conn, AGENT_FAMILY, 'evolution', [trialOf(verdict, `agent:${parent.id} ${mut.data.persona}`, { metric: AGENT_METRIC, reason: verdict.reason, judgedToMs: Math.max(...heldOut.map(c => msFromTs(c.signal.createdAt))) })], { legacy });
  const baseline = meanOf(ok.map(x => x.pl));
  const candidate = meanOf(ok.map(x => x.cl));

  let childId = 0n;
  if (verdict.keep) {
    await ctx.conn.reducers.upsertAgents({
      agents: [
        {
          id: 0n,
          name: `${parent.name.split('~')[0]}~g${parent.generation + 1}`,
          generation: parent.generation + 1,
          parentId: parent.id,
          status: 'active',
          tier: parent.tier,
          niche: parent.niche,
          persona: mut.data.persona.slice(0, 120),
          instructions: mut.data.instructions,
          temperature: parent.temperature,
          styleTags: parent.styleTags,
          weight: parent.weight,
          nScored: 0,
          brier: parent.brier,
          logLoss: parent.logLoss,
          reactionMae: parent.reactionMae,
          directionHit: parent.directionHit,
          lineageNote: mut.data.rationale.slice(0, 1500),
        },
      ],
    });
    childId = [...ctx.conn.db.agent.iter()].filter(a => a.parentId === parent.id).sort((a, b) => Number(b.id - a.id))[0]?.id ?? 0n;
    const active = [...ctx.conn.db.agent.status.filter('active')].filter(a => a.tier === 'flash');
    const retire = chooseReplacements(
      active.map(a => ({ id: a.id.toString(), niche: a.niche })),
      agentFitness(ctx, active),
      { parentId: parent.id.toString(), childId: childId.toString(), maxActive: config.intel.maxActiveAgents }
    );
    for (const id of retire) {
      const a = ctx.conn.db.agent.id.find(BigInt(id));
      if (a) await retireAgent(ctx, a);
    }
  }
  await ctx.conn.reducers.recordTrial({
    trial: {
      subject: `agent:${parent.id}`,
      agentId: childId,
      parentId: parent.id,
      generation: parent.generation + 1,
      baselineScore: baseline,
      candidateScore: candidate,
      nEval: ok.length,
      decision: verdict.keep ? 'kept' : 'reverted',
      mutation: `${mut.data.persona}: ${mut.data.instructions}\n\nwhy: ${mut.data.rationale}\n\nverdict: ${verdict.reason} (alone: ${verdict.keepRaw ? 'pass' : 'fail'}, better with p=${verdict.pBetter.toFixed(2)}; ${verdict.clusters} events)`,
      metric: AGENT_METRIC,
    },
  });
  if (verdict.keep) await ctx.alerts.send('evolution', `Evolution kept a new forecaster from ${parent.name}: log score vs the market ${(-baseline).toFixed(4)} → ${(-candidate).toFixed(4)} nats on ${ok.length} held-out markets`);
  log.info('evolution trial', { parent: parent.name, keep: verdict.keep, baseline: baseline.toFixed(4), candidate: candidate.toFixed(4), n: ok.length });
  return { result: { parent: parent.name, verdict }, usage: usage.get() };
};

async function retireAgent(ctx: EngineCtx, a: Agent) {
  await ctx.conn.reducers.upsertAgents({
    agents: [
      {
        id: a.id,
        name: a.name,
        generation: a.generation,
        parentId: a.parentId,
        status: 'retired',
        tier: a.tier,
        niche: a.niche,
        persona: a.persona,
        instructions: a.instructions,
        temperature: a.temperature,
        styleTags: a.styleTags,
        weight: 0,
        nScored: a.nScored,
        brier: a.brier,
        logLoss: a.logLoss,
        reactionMae: a.reactionMae,
        directionHit: a.directionHit,
        lineageNote: `${a.lineageNote}\nretired by selection`,
      },
    ],
  });
}

// ─────────────────────────────── reflex coach ───────────────────────────────

const UTILITY: Record<string, Utility> = {
  // missing a market-moving headline costs more than an extra swarm call
  'news.relevance': { tp: 1, fp: -0.15, fn: -1, tn: 0 },
  'news.direction': { tp: 1, fp: -1, fn: -0.3, tn: 0 },
  'news.urgency': { tp: 1, fp: -0.5, fn: -0.5, tn: 0 },
  'position.exit': { tp: 1, fp: -0.5, fn: -1, tn: 0 },
  // a missed reversal loses the whole stake; a false alarm forgoes a few cents
  'carry.settled': { tp: 1, fp: -0.05, fn: -1, tn: 0 },
};
const utilityOf = (key: string): Utility => UTILITY[key] ?? { tp: 1, fp: -1, fn: -1, tn: 0 };

// ── scoreboard: does an accepted rewrite keep its gain?
// Each rewrite leaves three evolution_trial rows: the Brier replay it was judged
// on, the utility per case on the same held-out cases (question in use →
// rewrite), and, once enough later cases have resolved, the utility per case
// the question in use since then earned live. The last two are marked
// 'measured', not 'kept', so nobody counts one accepted rewrite three times.
export const HELD_OUT_UTILITY = 'utility per case (held-out)';
export const LIVE_UTILITY = 'utility per case (live)';
const MIN_LIVE = 40;

interface TrialRow {
  id: bigint;
  subject: string;
  metric: string;
  generation: number;
  baselineScore: number;
  candidateScore: number;
  mutation: string;
  createdAt: { microsSinceUnixEpoch: bigint };
}

/** Live rows now due: first `MIN_LIVE` cases of the version in use since a rewrite was judged, once per rewrite. */
export function liveUtilityTrials(
  trials: readonly TrialRow[],
  samplesOf: (key: string) => readonly { p: number; y: number; version: number; at: bigint }[],
  thresholdOf: (key: string) => number | undefined
) {
  const reported = new Set(trials.filter(t => t.metric === LIVE_UTILITY).map(t => /^trial (\d+)/.exec(t.mutation)?.[1]));
  const out = [];
  for (const t of trials) {
    if (t.metric !== HELD_OUT_UTILITY || reported.has(String(t.id))) continue;
    const key = t.subject.replace(/^reflex:/, '');
    const verdict = t.mutation.startsWith('kept') ? 'kept' : 'reverted';
    const threshold = thresholdOf(key);
    const live = samplesOf(key)
      .filter(s => s.version === t.generation && s.at > t.createdAt.microsSinceUnixEpoch)
      .sort((a, b) => Number(a.at - b.at))
      .slice(0, MIN_LIVE);
    if (threshold === undefined || live.length < MIN_LIVE) continue;
    out.push({
      subject: t.subject,
      agentId: 0n,
      parentId: 0n,
      generation: t.generation,
      // what the version in use promised on the held-out cases → what it earned
      baselineScore: verdict === 'kept' ? t.candidateScore : t.baselineScore,
      candidateScore: thresholdUtility(live, utilityOf(key), threshold) / live.length,
      nEval: live.length,
      decision: 'measured',
      mutation: `trial ${t.id}: live result of version ${t.generation} after this rewrite was ${verdict}`,
      metric: LIVE_UTILITY,
    });
  }
  return out;
}

async function recordLiveUtility(ctx: EngineCtx): Promise<number> {
  const due = liveUtilityTrials(
    [...ctx.conn.db.evolutionTrial.iter()].filter(t => t.subject.startsWith('reflex:')),
    key => {
      const c = ctx.reflexes.calibratorFor(key);
      return [...ctx.conn.db.calibrationSample.component.filter(`reflex:${key}`)]
        .filter(s => s.outcome !== undefined)
        .map(s => ({ p: applyPlatt(s.prob, c), y: s.outcome!, version: s.version, at: s.createdAt.microsSinceUnixEpoch }));
    },
    key => ctx.conn.db.reflex.key.find(key)?.threshold
  );
  for (const trial of due) await ctx.conn.reducers.recordTrial({ trial });
  return due.length;
}

function parseState(snapshot: string): string | Record<string, unknown> {
  try {
    const v = JSON.parse(snapshot);
    return typeof v === 'object' && v ? v : snapshot;
  } catch {
    return snapshot;
  }
}

/**
 * A gate that is only ever labelled on the pairs it let through cannot have
 * its threshold tuned from those labels: the sample says nothing about what
 * it turned away. Its threshold moves by hand, with evidence.
 */
export function thresholdRetunable(key: string): boolean {
  return !SELECTION_BIASED.has(key);
}

export const coachReflexes: Handler = async ctx => {
  const usage = new UsageSum();
  const report: Record<string, unknown> = {
    carryResolved: await resolveCarrySamples(ctx),
    liveScored: await recordLiveUtility(ctx),
  };
  // pick the reflex with the most room to improve
  const ranked = [...ctx.conn.db.reflex.iter()]
    .filter(r => r.enabled && r.nResolved >= 40)
    .sort((a, b) => b.brier - a.brier);
  const r = ranked[0];
  if (!r) return { result: { ...report, skipped: 'no reflex with ≥40 resolved samples' } };
  const def = rowToDef(r);
  const samples = [...ctx.conn.db.calibrationSample.component.filter(`reflex:${r.key}`)]
    .filter((s): s is CalibrationSample & { outcome: number } => s.outcome !== undefined && s.version === r.version && s.state.length > 0)
    .sort((a, b) => Number(a.createdAt.microsSinceUnixEpoch - b.createdAt.microsSinceUnixEpoch));
  if (samples.length < 40) return { result: { ...report, skipped: `${r.key}: ${samples.length} usable samples` } };
  // Tuning and judging use different cases: the older part teaches (it picks
  // the threshold and shows the coach its misfires), the newest part judges.
  // A change tested on the cases it was written from always looks better.
  const holdN = Math.min(48, Math.floor(samples.length / 2));
  const train = samples.slice(0, samples.length - holdN);
  const heldOut = samples.slice(-holdN);

  // 1. numeric half: retune the firing threshold on the probabilities the reflex fires on live
  const cal = ctx.reflexes.calibratorFor(r.key);
  const calibrate = (s: CalibrationSample & { outcome: number }) => ({ p: applyPlatt(s.prob, cal), y: s.outcome });
  const util = utilityOf(r.key);
  const tuned = tuneThreshold(train.map(calibrate), util);
  // judged on the held-out cases, against the threshold in use now
  const judge = heldOut.map(calibrate);
  const utilityTuned = thresholdUtility(judge, util, tuned.threshold);
  const utilityNow = thresholdUtility(judge, util, r.threshold);
  report.threshold = { from: r.threshold, to: tuned.threshold, heldOutUtility: utilityTuned, heldOutUtilityNow: utilityNow };

  // 2. linguistic half: Pro rewrites the question from misfires, once enough
  // cases have resolved since the last rewrite was judged (see evolveAgents)
  let candidate: CoachOut | undefined;
  const lastTrial = [...ctx.conn.db.strategyTrial.iter()].filter(t => t.family === reflexFamily(r.key)).reduce((m, t) => (t.createdAt.microsSinceUnixEpoch > m ? t.createdAt.microsSinceUnixEpoch : m), 0n);
  const unjudged = heldOut.filter(s => (s.resolvedAt ?? s.createdAt).microsSinceUnixEpoch > lastTrial);
  if (geminiAvailable() && unjudged.length >= MIN_HELD_OUT) {
    const fp = train.filter(s => s.prob >= r.threshold && s.outcome < 0.5).slice(-6);
    const fn = train.filter(s => s.prob < r.threshold && s.outcome >= 0.5).slice(-6);
    const misfires = (xs: typeof train) => (xs.length ? untrusted('states', xs.map(s => `- p=${s.prob.toFixed(2)} :: ${s.state.slice(0, 500)}`).join('\n')) : '- none');
    const res = await generateJson<CoachOut>({
      route: 'coach',
      tier: 'pro',
      system: COACH_SYSTEM,
      prefix: `REFLEX ${r.key} (type ${r.qtype}, version ${r.version}, threshold ${r.threshold})\nQUESTION: ${r.instructions}\n${r.criteriaKeys.length ? `OPTIONS:\n${r.criteriaKeys.map((k, i) => `- ${k}: ${r.criteriaText[i]}`).join('\n')}` : ''}\nRECORD: Brier ${r.brier.toFixed(3)}, hit rate ${(100 * r.hitRate).toFixed(0)}%, n=${r.nResolved}`,
      suffix: `FIRED BUT WRONG (false positives):\n${misfires(fp)}\n\nDID NOT FIRE BUT SHOULD HAVE (false negatives):\n${misfires(fn)}`,
      schema: COACH_SCHEMA,
      thinking: 'medium',
    });
    usage.add(res);
    candidate = res.data;
  }

  let decision = 'threshold-only';
  let baselineScore = 0;
  let candidateScore = 0;
  let nEval = 0;
  let version = r.version;
  let instructions = r.instructions;
  let criteriaText = r.criteriaText;
  let heldOutUtility: { now: number; rewrite: number } | undefined;
  if (candidate && candidate.instructions.trim()) {
    const candText = candidate.criteriaText.length === r.criteriaText.length ? candidate.criteriaText : r.criteriaText;
    const gate = limiter(8);
    const pairs = await Promise.all(
      unjudged.map(s =>
        gate(async () => {
          try {
            const state = parseState(s.state);
            const { answers } = await s1decide({
              state,
              questions: {
                current: { def },
                candidate: { def, instructions: candidate!.instructions, criteriaText: candText },
              },
            });
            const pNow = reflexProb(def, answers.current);
            const pNew = reflexProb(def, answers.candidate);
            return { event: s.eventId || eventOf(ctx, s.refId.slice(s.refId.indexOf('|') + 1)), day: utcDay(msFromTs(s.createdAt)), y: s.outcome, pNow, pNew, base: brier(clampProb(pNow, 1e-4), s.outcome), cand: brier(clampProb(pNew, 1e-4), s.outcome) };
          } catch {
            return undefined;
          }
        })
      )
    );
    const ok = pairs.filter((x): x is NonNullable<typeof x> => Boolean(x));
    const legacy = [...ctx.conn.db.evolutionTrial.iter()].filter(t => t.subject === `reflex:${r.key}` && t.metric === REFLEX_METRIC && t.nEval >= MIN_HELD_OUT);
    const verdict = ratchetAccept(
      ok.map(x => x.base),
      ok.map(x => x.cand),
      mulberry32(Date.now() & 0xffffffff),
      { minImprovement: 0.005, confidence: 0.95, minN: MIN_HELD_OUT, priorTrials: priorTrials(ctx.conn, reflexFamily(r.key), legacy), events: ok.map(x => x.event), days: ok.map(x => x.day) }
    );
    if (verdict.n >= MIN_HELD_OUT) await recordTrials(ctx.conn, reflexFamily(r.key), 'evolution', [trialOf(verdict, candidate.instructions, { metric: REFLEX_METRIC, reason: verdict.reason })], { legacy });
    nEval = ok.length;
    baselineScore = ok.reduce((a, x) => a + x.base, 0) / Math.max(1, ok.length);
    candidateScore = ok.reduce((a, x) => a + x.cand, 0) / Math.max(1, ok.length);
    decision = verdict.keep ? 'kept' : 'reverted';
    if (verdict.keep) {
      version = r.version + 1;
      instructions = candidate.instructions;
      criteriaText = candText;
    }
    // as it would act live: same calibrator, same threshold, only the question differs
    if (ok.length) {
      const c = ctx.reflexes.calibratorFor(r.key);
      const mean = (p: (x: (typeof ok)[number]) => number) => thresholdUtility(ok.map(x => ({ p: applyPlatt(p(x), c), y: x.y })), util, r.threshold) / ok.length;
      heldOutUtility = { now: mean(x => x.pNow), rewrite: mean(x => x.pNew) };
    }
    report.rewrite = { verdict, baselineScore, candidateScore, heldOutUtility };
  }
  const thresholdImproved = thresholdRetunable(r.key) && utilityTuned > utilityNow + 0.05 * Math.abs(utilityNow) + 1e-9 && Math.abs(tuned.threshold - r.threshold) >= 0.05;
  if (decision === 'kept' || thresholdImproved) {
    await ctx.conn.reducers.upsertReflexes({
      reflexes: [
        {
          key: r.key,
          qtype: r.qtype,
          instructions,
          criteriaKeys: r.criteriaKeys,
          criteriaText,
          // a rewritten question starts from its own calibration; keep the threshold then
          threshold: decision === 'kept' ? r.threshold : tuned.threshold,
          provider: r.provider,
          version,
          candidateInstructions: '',
          candidateThreshold: 0,
          enabled: r.enabled,
          coachNote: `${decision === 'kept' ? `rewrite kept (Brier ${baselineScore.toFixed(3)} → ${candidateScore.toFixed(3)}): ${candidate?.rationale ?? ''}` : `threshold ${r.threshold.toFixed(2)} → ${tuned.threshold.toFixed(2)}`}`.slice(0, 1900),
        },
      ],
    });
  }
  await ctx.conn.reducers.recordTrial({
    trial: {
      subject: `reflex:${r.key}`,
      agentId: 0n,
      parentId: 0n,
      generation: version,
      baselineScore,
      candidateScore,
      nEval,
      decision: decision === 'threshold-only' ? (thresholdImproved ? 'kept' : 'reverted') : decision,
      mutation: candidate ? `${candidate.instructions}\n\nwhy: ${candidate.rationale}` : `threshold → ${tuned.threshold.toFixed(2)}`,
      metric: REFLEX_METRIC,
    },
  });
  if (heldOutUtility && candidate) {
    await ctx.conn.reducers.recordTrial({
      trial: {
        subject: `reflex:${r.key}`,
        agentId: 0n,
        parentId: 0n,
        generation: version,
        baselineScore: heldOutUtility.now,
        candidateScore: heldOutUtility.rewrite,
        nEval,
        decision: 'measured',
        mutation: `${decision}: ${candidate.instructions}`,
        metric: HELD_OUT_UTILITY,
      },
    });
  }
  log.info('coached reflex', { key: r.key, decision, threshold: `${r.threshold}→${tuned.threshold}` });
  return { result: { key: r.key, decision, ...report }, usage: usage.get() };
};
