// L2: the Flash swarm. K diverse forecasters answer the same question
// independently and BLIND to the market price; the shared context goes first
// (one cached prefix for all K calls) and each agent's style goes last. Their
// answers are combined by formula — never by another LLM.
import {
  aggregateDeltas,
  aggregateForecasts,
  applyPlatt,
  clampProb,
  deltaFromShift,
  DEFAULT_INTEL,
  DEFAULT_RISK,
  poolLearned,
  priceAt,
  type ForecastSnapshot,
} from '@midas/core';
import type { Agent, AgentForecastInput, Market, NewsItem, SignalInput } from '@midas/stdb-bindings/types';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { generateJson, geminiAvailable } from '../llm/gemini';
import { altModelFor, generateJsonAlt } from '../llm/alt';
import { FORECAST_SCHEMA, FORECASTER_SYSTEM, type ForecastOut } from '../llm/prompts';
import { usage } from '../llm/usage';
import { logger } from '../log';
import { keys, type MemoryContext } from '../memory/graph';
import { task, UsageSum, type Handler, type TaskInput } from '../ledger/types';
import { input } from '../util/inputs';
import { msFromTs, ref } from '../util/time';
import { hoursToResolution, marketBlock, newsBlock, operatorNotes, sessionsForMarket, untrusted } from './common';
import { consensusCalibrator, marketTrust, poolWeights } from '../learn/pooling';
import { READINESS_MARKET, READINESS_MODEL } from '../trade/readiness';

const log = logger('swarm');

export interface SwarmPayload {
  newsId: string;
  conditionId: string;
  relevance?: number;
  upP?: number;
  downP?: number;
  urgency?: number;
  entityKeys?: string[];
}

/** Everything a forecaster sees, in cache-friendly order (stable → volatile). */
export function sharedPrefix(market: Market, news: NewsItem, mem: MemoryContext, notes: string): string {
  const lessons = mem.lessons.slice(0, 6).map(l => `- ${l.label}: ${l.summary.slice(0, 240)}`);
  return [
    marketBlock(market),
    '',
    newsBlock(news),
    '',
    'MEMORY (retrieved; hints to verify, not facts):',
    // written by models that read outside text, so it is as untrusted as the news itself
    mem.text ? untrusted('memory', mem.text) : '(nothing relevant in memory yet)',
    lessons.length ? `\nLESSONS FROM PAST MISTAKES:\n${untrusted('lessons', lessons.join('\n'))}` : '',
    notes ? `\nOPERATOR CONTEXT:\n${notes}` : '',
  ]
    .filter(s => s !== undefined)
    .join('\n');
}

export function agentSuffix(a: Pick<Agent, 'persona' | 'instructions'>): string {
  return `STYLE — ${a.persona}:\n${a.instructions}\n\nAnswer as JSON.`;
}

export function pickAgents(ctx: EngineCtx, market: Market, k: number, tier = 'flash'): Agent[] {
  const cat = `${market.category} ${market.question}`.toLowerCase();
  const nicheHit = (a: Agent) =>
    a.niche === 'general' ||
    (a.niche === 'politics' && /elect|president|senate|congress|vote|party|minister|parliament/.test(cat)) ||
    (a.niche === 'economics' && /fed|rate|inflation|cpi|gdp|jobs|recession|ecb|economy/.test(cat)) ||
    (a.niche === 'crypto' && /bitcoin|btc|eth|crypto|solana|token|etf/.test(cat));
  return [...ctx.conn.db.agent.status.filter('active')]
    .filter(a => a.tier === tier)
    .sort((a, b) => Number(nicheHit(b)) - Number(nicheHit(a)) || b.weight - a.weight)
    .slice(0, k);
}

/** Price at the moment the news broke — the reference point for its reaction. */
export function priceAtNews(ctx: EngineCtx, conditionId: string, newsMs: number): number {
  const bars = ctx.hub.bars1m(conditionId, newsMs - 3 * 3_600_000);
  return priceAt(bars, newsMs) ?? ctx.hub.price(conditionId)?.mid ?? 0.5;
}

const proCalls = new Map<string, number[]>();

export function proBudgetOk(ctx: EngineCtx, conditionId: string): boolean {
  const sessions = sessionsForMarket(ctx, conditionId);
  const hourAgo = Date.now() - 3_600_000;
  return sessions.some(s => {
    const k = s.id.toString();
    const calls = (proCalls.get(k) ?? []).filter(t => t > hourAgo);
    proCalls.set(k, calls);
    return calls.length < s.intel.proCallsPerHour && usage.spentForSession(s.id) < s.intel.dailyLlmBudgetUsd;
  });
}

export function noteProCall(ctx: EngineCtx, conditionId: string) {
  for (const s of sessionsForMarket(ctx, conditionId)) {
    const k = s.id.toString();
    proCalls.set(k, [...(proCalls.get(k) ?? []), Date.now()]);
  }
}

const complete = (f: ForecastOut) => [f.probYes, f.shift, f.halfLifeMin, f.confidence].every(Number.isFinite);

/**
 * Forecasters who say the text tried to steer them were not answering the
 * question, so their numbers are dropped. When at least half say so, the text
 * itself is the problem and the rest are not trusted either: undefined.
 */
export function dropInjected<T extends { out: { injectionSuspected?: boolean } }>(answers: T[]): T[] | undefined {
  const clean = answers.filter(a => a.out.injectionSuspected !== true);
  return answers.length > 0 && 2 * clean.length <= answers.length ? undefined : clean;
}

export const swarm: Handler = async (ctx, _task, p: SwarmPayload) => {
  const news = ctx.conn.db.newsItem.id.find(BigInt(p.newsId));
  const market = ctx.hub.market(p.conditionId);
  if (!news || !market) return { result: { skipped: 'missing news or market' } };
  if (!market.active || market.resolved) return { result: { skipped: 'market inactive' } };
  if (!geminiAvailable()) return { result: { skipped: 'no Gemini access (GEMINI_API_KEY or AI_GATEWAY_API_KEY)' } };

  const sessions = sessionsForMarket(ctx, market.conditionId);
  if (sessions.length === 0) return { result: { skipped: 'no running session watches this market' } };
  const k = Math.max(...sessions.map(s => s.intel.swarmSize), DEFAULT_INTEL.swarmSize);

  const eventKey = keys.event(news.id);
  const eventNode = ctx.graph.node(eventKey);
  const embedding = eventNode && eventNode.embedding.length > 0 ? eventNode.embedding : undefined;
  const mem = ctx.graph.context({
    entityKeys: p.entityKeys ?? [],
    marketKey: keys.market(market.conditionId),
    embedding,
    excludeKeys: [eventKey],
  });
  const prefix = sharedPrefix(market, news, mem, operatorNotes(ctx, market.conditionId));
  const agents = pickAgents(ctx, market, k);
  if (agents.length === 0) return { result: { skipped: 'no active agents' } };

  const usageSum = new UsageSum();
  const ask = async (a: Agent, i: number) => {
      const t0 = Date.now();
      const call = { system: FORECASTER_SYSTEM, prefix, suffix: agentSuffix(a), schema: FORECAST_SCHEMA, sessionId: sessions[0].id };
      const flash = () => generateJson<ForecastOut>({ ...call, route: 'swarm', tier: 'flash', thinking: 'low' });
      try {
        const alt = altModelFor(i);
        // the second family is a bonus: when it fails, its seat is asked on Flash and the swarm stays whole
        const r = alt
          ? await generateJsonAlt<ForecastOut>({ ...call, route: 'swarm-alt', model: alt })
              .then(x => (complete(x.data) ? x : Promise.reject(new Error('incomplete forecast'))))
              .catch(err => {
                log.warn('second model family failed; asking Flash instead', { model: alt, err: String(err) });
                return flash();
              })
          : await flash();
        usageSum.add(r);
        // one name for Flash, whichever way it was reached
        return { agent: a, out: r.data, model: r.model.replace(/^google\//, ''), latencyMs: Date.now() - t0 };
      } catch (err) {
        log.warn('forecaster failed', { agent: a.name, err: String(err) });
        return undefined;
      }
  };
  // Warm the implicit cache with one call, then fan out: concurrent requests
  // cannot reuse a prefix that no finished request has written yet.
  const first = config.intel.warmCacheFirst ? await ask(agents[0], 0) : undefined;
  const rest = await Promise.all(agents.slice(config.intel.warmCacheFirst ? 1 : 0).map((a, j) => ask(a, j + (config.intel.warmCacheFirst ? 1 : 0))));
  const answers = config.intel.warmCacheFirst ? [first, ...rest] : rest;
  // A forecast with a missing field would turn the whole signal into NaN.
  const answered = answers.filter((x): x is NonNullable<typeof x> => x !== undefined && complete(x.out));
  // One survivor is not a consensus: its "disagreement" of zero would pass
  // every agreement check. Fail the task so the ledger retries the swarm.
  const quorum = Math.min(agents.length, Math.max(2, Math.ceil(agents.length / 2)));
  if (answered.length < quorum) throw new Error(`only ${answered.length}/${agents.length} forecasters answered (quorum ${quorum})`);
  const ok = dropInjected(answered);
  const flagged = answered.filter(x => x.out.injectionSuspected === true).length;
  if (!ok) {
    ctx.activity({ sessionId: 0n, level: 'warn', kind: 'swarm', message: `injection_suspected: ${flagged} of ${answered.length} forecasters say the text of news ${news.id} (${news.source}) addresses the model; no signal for ${market.question.slice(0, 90)}`, refId: `news:${news.id}|${market.conditionId}` });
    return { result: { skipped: 'injection_suspected', flagged, answered: answered.length }, usage: usageSum.get() };
  }

  // ── combine by formula
  const newsMs = msFromTs(news.publishedAt);
  const p0 = priceAtNews(ctx, market.conditionId, newsMs);
  const pooled = aggregateForecasts(
    ok.map(x => ({ prob: clampProb(x.out.probYes, 0.03), weight: x.agent.weight })),
    { trim: config.intel.trim, extremize: 1 }
  );
  // weights fitted on resolved questions, once they have beaten this pool on later ones; the disagreement stays everyone's
  const weights = poolWeights(ctx, ok.map(x => x.model));
  const pool = weights ? poolLearned(ok.map(x => ({ model: x.model, prob: clampProb(x.out.probYes, 0.03) })), weights, config.intel.trim) : pooled.prob;
  const fair = clampProb(applyPlatt(pool, consensusCalibrator(ctx, weights !== undefined)), 0.03);
  const shifts = aggregateDeltas(ok.map(x => ({ delta: x.out.shift, weight: x.agent.weight })));
  const halfLife = [...ok.map(x => x.out.halfLifeMin)].sort((a, b) => a - b)[Math.floor(ok.length / 2)] ?? 15;
  let expectedDelta = deltaFromShift(p0, shifts.median);
  // compounding experience: realized reactions to similar past news
  if (mem.prior.effN >= 2) {
    const w = mem.prior.effN / (mem.prior.effN + 6);
    expectedDelta = w * mem.prior.mean + (1 - w) * expectedDelta;
  }
  const signalRef = ref('sig');
  await ctx.conn.reducers.insertSignal({
    signal: input<SignalInput>({
      ref: signalRef,
      newsId: news.id,
      conditionId: market.conditionId,
      layer: 'swarm',
      expectedDelta,
      deltaQ10: deltaFromShift(p0, shifts.q10),
      deltaQ90: deltaFromShift(p0, shifts.q90),
      halfLifeMin: Math.max(0.5, halfLife),
      probYes: fair,
      probMarket: p0,
      confidence: ok.reduce((s, x) => s + x.out.confidence, 0) / ok.length,
      disagreement: pooled.disagreement,
      nAgents: ok.length,
      rationale: ok
        .slice(0, 3)
        .map(x => `${x.agent.name}: ${x.out.rationale}`)
        .join(' | ')
        .slice(0, 3800),
      analogCount: mem.prior.n,
      analogMeanDelta: mem.prior.mean,
      evidenceSource: 'none',
      costUsd: usageSum.costUsd,
    }),
    forecasts: ok.map(x => input<AgentForecastInput>({
      agentId: x.agent.id,
      probYes: clampProb(x.out.probYes, 0.03),
      expectedDelta: deltaFromShift(p0, x.out.shift),
      halfLifeMin: x.out.halfLifeMin,
      confidence: x.out.confidence,
      rationale: x.out.rationale,
      latencyMs: x.latencyMs,
      model: x.model,
    })),
  });
  // Evidence for later. The raw pooled probability trains the calibrator. The
  // readiness gate compares what the system would trade on (the calibrated
  // fair value) with the price a trader could get at that same moment — not
  // the pre-news price, which has not seen the headline the model just read.
  const refId = `${signalRef}|${market.conditionId}`;
  const sample = (component: string, prob: number, state = '') => ({ component, version: 0, refId, prob, answer: '', state, outcome: undefined });
  const hrs = hoursToResolution(market);
  // what the weight fits need and nobody can look up afterwards (learn/pooling.ts)
  const snapshot: ForecastSnapshot = {
    liquidityUsd: market.liquidity,
    hoursLeft: hrs,
    weights: Object.fromEntries(ok.map(x => [x.agent.id.toString(), Number(x.agent.weight.toFixed(4))])),
  };
  const quote = ctx.hub.fresh(market.conditionId) ? ctx.hub.price(market.conditionId) : undefined;
  const nowMid = quote?.mid;
  // The middle of a book nobody quotes is not a price (many such sit at 50%), and
  // beating it proves nothing: the live gate only sees markets that could be traded.
  const benchmark = quote && Number.isFinite(quote.mid) && quote.ask - quote.bid <= DEFAULT_RISK.maxSpread ? quote.mid : undefined;
  await ctx.conn.reducers.addCalibrationSamples({
    samples: [
      sample('consensus:resolution', pool),
      ...(benchmark !== undefined ? [sample(READINESS_MODEL, fair), sample(READINESS_MARKET, benchmark, JSON.stringify(snapshot))] : []),
    ],
  });

  // ── escalate to the Pro supervisor, or go straight to decisions
  const mid = nowMid ?? p0;
  const trust = marketTrust(ctx, market, 'swarm', Math.max(...sessions.map(s => s.risk.modelTrust)));
  const blendedEdge = Math.abs(fair - mid) * trust;
  const reasons: string[] = [];
  const intel = sessions.map(s => s.intel);
  if (pooled.disagreement > Math.min(...intel.map(i => i.escalateDisagreement))) reasons.push('disagreement');
  if (shifts.agreement < 0.6 && Math.abs(shifts.median) > 0.1) reasons.push('split direction');
  if (blendedEdge > Math.min(...intel.map(i => i.escalateEdge))) reasons.push('edge');
  if (hrs !== undefined && hrs < 72 && Math.abs(expectedDelta) > 0.02) reasons.push('near resolution');
  if ((p.urgency ?? 0) >= 0.66 && Math.abs(expectedDelta) >= 0.03) reasons.push('urgent');
  let escalate = reasons.length >= 2;
  if (reasons.length === 1) {
    const f = await ctx.reflexes
      .fire(
        ['route.escalate'],
        {
          text: `${marketBlock(market)}\n${newsBlock(news)}\nFORECASTERS:\n${untrusted('forecasters', ok.map(x => `- ${x.agent.name}: p=${x.out.probYes.toFixed(2)} shift=${x.out.shift} — ${x.out.rationale}`).join('\n'))}`,
          features: { disagreement: pooled.disagreement, edge: blendedEdge },
        },
        `${signalRef}`
      )
      .catch(() => undefined);
    escalate = f?.['route.escalate']?.fire ?? false;
  }
  const followups: TaskInput[] = [];
  if (escalate && proBudgetOk(ctx, market.conditionId)) {
    noteProCall(ctx, market.conditionId);
    followups.push(
      task('deliberate', `deliberate:${news.id}:${market.conditionId}`, { signalRef, entityKeys: p.entityKeys ?? [], reasons }, { priority: 80, maxAttempts: 2 })
    );
  } else {
    for (const s of sessions) followups.push(task('decide', `decide:${signalRef}:${s.id}`, { signalRef, sessionId: s.id.toString(), mode: 'signal' }, { sessionId: s.id, priority: 70 }));
  }
  log.info('swarm', {
    market: market.slug || market.conditionId.slice(0, 10),
    agents: ok.length,
    fair: fair.toFixed(3),
    mid: mid.toFixed(3),
    delta: expectedDelta.toFixed(3),
    dis: pooled.disagreement.toFixed(2),
    escalate: escalate ? reasons.join('+') : 'no',
  });
  return {
    result: { signalRef, fair, expectedDelta, disagreement: pooled.disagreement, lessonKeys: mem.lessonKeys, escalate, reasons, flagged },
    followups,
    usage: usageSum.get(),
  };
};
