// MIDAS engine — boot sequence.
//
// Stateless by design: all state is in SpacetimeDB, so any process can die
// and another resumes. Roles:
//   leader  — markets, ingest, portfolio, scoring, scheduling, connectors
//   worker  — executes ledger tasks (scale horizontally)
//   all     — both (default; one container on Modal is enough to start)
import { config } from './config';
import { ActivityBuffer, type EngineCtx } from './ctx';
import { ensurePopulation } from './agents/population';
import { Alerts } from './connectors/alerts';
import { startHttp } from './connectors/http';
import { startTelegram } from './connectors/telegram';
import { scanArb } from './intel/arb';
import { scanCatalysts } from './intel/catalysts';
import { deliberate } from './intel/deliberate';
import { forecastPaths } from './intel/forecast';
import { premiumBids, premiumScan } from './intel/premium';
import { scanStructural } from './intel/structural';
import { scanOptionsImplied } from './intel/options-implied';
import { scanViolations } from './intel/violations';
import { ShadowBook } from './intel/shadowbook';
import { scoreCandidates } from './intel/shadow-candidates';
import { equityLinks, equityOrders, equityScan, equityScore } from './equities/run';
import { Ingest } from './intel/ingest';
import { swarm } from './intel/swarm';
import { triage } from './intel/triage';
import { calibrateAll } from './learn/calibrate';
import { learnConfirmWeights } from './learn/confirm-weights';
import { fitPool } from './learn/pooling';
import { feedMonitor } from './feeds/health';
import { evidenceTrial } from './learn/evidence-trial';
import { coachReflexes, evolveAgents } from './learn/evolve';
import { reflect } from './learn/reflect';
import { scoreDecisions } from './learn/decision-score';
import { scoreReactions, scoreResolutions } from './learn/score';
import { schedule } from './ledger/scheduler';
import type { Handler } from './ledger/types';
import { LedgerWorker } from './ledger/worker';
import { usage } from './llm/usage';
import { logger } from './log';
import { MarketHub } from './market/hub';
import { dream } from './memory/dream';
import { GraphMemory } from './memory/graph';
import { compileWiki } from './memory/wiki';
import { ReflexEngine } from './s1/reflexes';
import { activeProviderName } from './s1/systemone';
import { connectStdb, ensureEngineRole } from './stdb';
import { digest } from './report';
import { decide } from './trade/decide';
import { bindSessionLeases } from './trade/lease';
import { markAll } from './trade/portfolio';
import { reconcilerFor } from './trade/reconcile';
import { every } from './util/async';
import { geminiAvailable, llmBackend } from './llm/gemini';
import { polymarketLive } from './venues/polymarket';

const log = logger('engine');

const HANDLERS: Record<string, Handler> = {
  triage,
  swarm,
  deliberate,
  decide,
  reflect,
  calibrate: calibrateAll,
  'pool-fit': fitPool,
  forecast: forecastPaths,
  structural: scanStructural,
  catalysts: scanCatalysts,
  violations: scanViolations,
  'options-implied': scanOptionsImplied,
  'shadow-score': scoreCandidates,
  'premium-scan': premiumScan,
  'premium-bids': premiumBids,
  'equity-links': equityLinks,
  'equity-scan': equityScan,
  'equity-score': equityScore,
  'equity-orders': equityOrders,
  wiki: compileWiki,
  dream,
  evolve: evolveAgents,
  'evidence-trial': evidenceTrial,
  coach: coachReflexes,
  'decision-score': scoreDecisions,
  arb: scanArb,
  digest,
  'confirm-weights': learnConfirmWeights,
};

async function main() {
  log.info('starting', { version: config.version, role: config.role, worker: config.workerId, stdb: `${config.stdb.uri}/${config.stdb.database}` });
  // The control API comes up first so Modal's web_server health check passes
  // while we connect; it answers 503 on /api until the context is ready.
  let ctxRef: EngineCtx | undefined;
  let ingestRef: Ingest | undefined;
  startHttp(() => ctxRef, () => ingestRef);

  const stdb = await connectStdb();
  await ensureEngineRole(stdb);
  usage.attach(stdb.conn); // before any model call: budgets start at the day's real spend
  const activity = new ActivityBuffer();
  const ctx: EngineCtx = {
    conn: stdb.conn,
    identity: stdb.identity,
    reflexes: new ReflexEngine(stdb.conn),
    hub: new MarketHub(stdb.conn),
    graph: new GraphMemory(stdb.conn),
    alerts: new Alerts(),
    activity: item => activity.push(item),
  };
  ctxRef = ctx;
  await ctx.reflexes.ensureDefaults();
  await ensurePopulation(ctx.conn);
  bindSessionLeases(ctx.conn); // before any task runs: sizing is exclusive across workers
  if (!geminiAvailable()) log.warn('no Gemini access (set GEMINI_API_KEY or AI_GATEWAY_API_KEY): swarm/Pro/wiki/evolution are idle');
  log.info('providers', { gemini: llmBackend() ?? 'none', s1: activeProviderName() });

  const stops: (() => void)[] = [];
  const L = config.loops;

  if (config.role !== 'worker') {
    const ingest = new Ingest(ctx);
    ingestRef = ingest;
    stops.push(
      every('markets', L.marketRefreshSec * 1000, () => ctx.hub.refresh()),
      every('bars', 60_000, () => ctx.hub.flushBars(), { immediate: false }),
      every('poll-books', 30_000, () => ctx.hub.pollNonStreamed(), { immediate: false }),
      every('ingest', config.feeds.pollSec * 1000, async () => {
        await ingest.pollOnce();
      }),
      every('portfolio', L.markSec * 1000, () => markAll(ctx), { immediate: false }),
      every('score', L.scoreEverySec * 1000, async () => {
        await scoreReactions(ctx);
        await scoreResolutions(ctx);
      }, { immediate: false }),
      every('schedule', 60_000, () => schedule(ctx), { immediate: false }),
      startTelegram(ctx, ingest)
    );
    stops.push(reconcilerFor(ctx, polymarketLive).start());
    // not a ledger task: its trade tape has to be watched by one process without a break
    if (config.shadow.markets > 0) {
      const shadow = new ShadowBook(ctx);
      stops.push(every('shadow', 60_000, () => shadow.tick(), { immediate: false }), () => shadow.close());
    }
  }

  let worker: LedgerWorker | undefined;
  if (config.role !== 'leader') {
    worker = new LedgerWorker(ctx, HANDLERS);
    worker.start();
    stops.push(() => worker!.stop());
  }

  // flush buffers + heartbeat
  stops.push(
    every('flush', 15_000, async () => {
      await activity.flush(ctx.conn);
      await ctx.reflexes.flush();
      await usage.flush(ctx.conn);
    }, { immediate: false }),
    every('heartbeat', L.heartbeatSec * 1000, async () => {
      await ctx.conn.reducers.heartbeat({
        workerId: config.workerId,
        version: config.version,
        status: 'ok',
        inflight: worker?.inflightCount() ?? 0,
        info: JSON.stringify({
          role: config.role,
          s1: activeProviderName(),
          gemini: llmBackend() ?? false,
          timesfm: Boolean(config.modal.url),
          live: config.live.enabled,
          liveClient: polymarketLive.configured() ? polymarketLive.status() : undefined,
          done: worker?.completed ?? 0,
          failed: worker?.failed ?? 0,
          spentToday: Number(usage.spent().toFixed(4)),
        }),
      });
    })
  );

  // feed health: only the process that polls has anything to write
  stops.push(every('feed-health', 60_000, () => feedMonitor.flush(ctx), { immediate: false }));

  const shutdown = async (sig: string) => {
    log.info('shutting down', { sig });
    for (const s of stops) s();
    try {
      await activity.flush(ctx.conn);
      await ctx.reflexes.flush();
      await usage.flush(ctx.conn);
    } catch {
      /* best effort */
    }
    ctx.hub.stream.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  log.info('engine up', { watched: ctx.hub.watched().size, sessions: Number(ctx.conn.db.session.count()) });
}

main().catch(err => {
  log.error('fatal', { err: String((err as Error)?.stack ?? err) });
  process.exit(1);
});
