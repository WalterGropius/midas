// Does a change to what forecasters are shown help? The two rules in
// EVIDENCE_RULES (hide speculation-only headlines from memory; show the
// market's running notes) are off until this replay keeps them.
//
// One forecaster answers held-out questions twice, with and without the rule,
// from memory as it was when the news broke, and is scored on what happened
// next. Only questions whose prompt the rule changes are asked: on the others
// both answers are the same draw and the difference is noise. Every question
// is judged at most once per rule, so running this daily is not a daily chance
// to get lucky on the same cases.
import { EVIDENCE_RULES, eventDayBootstrap, mulberry32, ratchetAccept, utcDay, type EvidenceRule } from '@midas/core';
import type { EngineCtx } from '../ctx';
import { UsageSum, type Handler } from '../ledger/types';
import { geminiAvailable } from '../llm/gemini';
import { logger } from '../log';
import { evidenceRuleKey } from '../memory/graph';
import { limiter, safeJson } from '../util/async';
import { msFromTs } from '../util/time';
import { MAX_HELD_OUT, MIN_GAIN, MIN_HELD_OUT, replay, replayPrefix, skillCases, type Case } from './evolve';
import { priorTrials, recordTrials } from './trials';

const log = logger('evidence');

/** Every rule about what forecasters are shown is one more try at the same question. */
const FAMILY = 'evolution:evidence';

export interface TrialCase {
  c: Case;
  event: string;
  without: string;
  withRule: string;
}

/** Questions this rule has not been judged on and whose prompt it changes: one per event, oldest first. */
export function trialCases(ctx: EngineCtx, rule: EvidenceRule, afterMs: number): TrialCase[] {
  const kept = ctx.graph.keptRules().filter(r => r !== rule);
  const out = new Map<string, TrialCase>();
  for (const c of skillCases(ctx)) {
    if (msFromTs(c.signal.createdAt) <= afterMs) continue;
    const event = ctx.hub.market(c.signal.conditionId)?.eventId || c.signal.conditionId;
    if (out.has(event)) continue;
    const without = replayPrefix(ctx, c, kept);
    const withRule = replayPrefix(ctx, c, [...kept, rule]);
    if (without !== undefined && withRule !== undefined && without !== withRule) out.set(event, { c, event, without, withRule });
  }
  return [...out.values()].slice(0, MAX_HELD_OUT);
}

export const evidenceTrial: Handler = async ctx => {
  if (!geminiAvailable()) return { result: { skipped: 'no model' } };
  const agent = [...ctx.conn.db.agent.status.filter('active')].filter(a => a.tier === 'flash').sort((a, b) => b.weight - a.weight)[0];
  if (!agent) return { result: { skipped: 'no active forecaster' } };
  const usage = new UsageSum();
  const report: Record<string, string> = {};
  for (const rule of EVIDENCE_RULES) {
    const key = evidenceRuleKey(rule);
    const before = ctx.conn.db.fittedParam.key.find(key);
    if (before?.inUse) {
      report[rule] = 'in use';
      continue;
    }
    const cases = trialCases(ctx, rule, safeJson<{ judgedToMs?: number }>(before?.detail ?? '{}', {}).judgedToMs ?? 0);
    if (cases.length < MIN_HELD_OUT) {
      report[rule] = `collecting: ${cases.length}/${MIN_HELD_OUT} new questions it would change`;
      continue;
    }
    const gate = limiter(4);
    const pairs = await Promise.all(
      cases.map(x =>
        gate(async () => {
          try {
            const [base, cand] = await Promise.all([x.without, x.withRule].map(prefix => replay(ctx, agent.persona, agent.instructions, x.c, usage, prefix)));
            return base !== undefined && cand !== undefined ? { event: x.event, atMs: msFromTs(x.c.signal.createdAt), base, cand } : undefined;
          } catch {
            return undefined;
          }
        })
      )
    );
    const ok = pairs.filter((x): x is NonNullable<typeof x> => x !== undefined);
    // model calls failed: the questions were not judged, so they stay available
    if (ok.length < MIN_HELD_OUT) {
      report[rule] = `only ${ok.length} replays answered; will retry`;
      continue;
    }
    const at = ok.map(x => utcDay(x.atMs));
    const verdict = ratchetAccept(
      ok.map(x => x.base),
      ok.map(x => x.cand),
      mulberry32(Number(cases[0].c.signal.id)),
      { minImprovement: MIN_GAIN, confidence: 0.95, minN: MIN_HELD_OUT, priorTrials: priorTrials(ctx.conn, FAMILY), events: ok.map(x => x.event), days: at }
    );
    const gain = eventDayBootstrap(ok.map((x, i) => ({ market: x.event, event: x.event, day: at[i], value: x.base - x.cand })));
    await recordTrials(ctx.conn, FAMILY, 'evolution', [
      { variant: rule, n: verdict.n, clusters: verdict.clusters, effect: verdict.meanImprovement, low: gain.low, high: gain.high, pValue: verdict.pValue, passedRaw: verdict.keepRaw, detail: { metric: 'log loss vs market', reason: verdict.reason } },
    ]);
    const mean = (f: (x: (typeof ok)[number]) => number) => ok.reduce((s, x) => s + f(x), 0) / ok.length;
    await ctx.conn.reducers.upsertFittedParams({
      rows: [
        {
          key,
          kind: 'evidence',
          value: JSON.stringify({ on: verdict.keep }),
          n: ok.length,
          clusters: verdict.clusters,
          low: gain.low,
          high: gain.high,
          inUse: verdict.keep,
          detail: JSON.stringify({ judgedToMs: Math.max(...cases.map(x => msFromTs(x.c.signal.createdAt))), gainNats: gain.mean, pBetter: verdict.pBetter, reason: verdict.reason }),
        },
      ],
    });
    await ctx.conn.reducers.recordTrial({
      trial: {
        subject: key,
        agentId: agent.id,
        parentId: 0n,
        generation: 0,
        baselineScore: mean(x => x.base),
        candidateScore: mean(x => x.cand),
        nEval: ok.length,
        decision: verdict.keep ? 'kept' : 'reverted',
        mutation: `${rule}: ${verdict.reason} (p=${verdict.pBetter.toFixed(2)}, gain ${gain.mean.toFixed(4)} nats [${gain.low.toFixed(4)}, ${gain.high.toFixed(4)}])`,
        metric: 'log loss vs market',
      },
    });
    report[rule] = `${verdict.keep ? 'kept' : 'reverted'}: ${verdict.reason}`;
    log.info('evidence rule judged', { rule, keep: verdict.keep, n: ok.length, gain: gain.mean.toFixed(4) });
  }
  return { result: report, usage: usage.get() };
};
