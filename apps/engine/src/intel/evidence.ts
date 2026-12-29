// Which search tool the supervisor uses on a market. Normally whichever comes
// with the configured backend. While an experiment runs (MIDAS_EVIDENCE_EXPERIMENT)
// and both tools are reachable, a coin fixed per market decides instead, so
// that later the two can be compared on questions neither of them picked. The
// experiment's dates live in `fitted_param`: any engine, and the report, can
// tell which forecasts belong to it.
import { assignSource, EXPERIMENT_PREFIX, parseExperiment, type SourceExperiment } from '@midas/core';
import { config } from '../config';
import { logger } from '../log';
import type { Conn } from '../stdb';

const log = logger('evidence');

/** The two tools, when each could serve any call; undefined when there is no choice to randomize. */
export function searchSources(): string[] | undefined {
  const { gemini, gateway } = config;
  const both = gemini.via === 'auto' && gemini.apiKey && gateway.apiKey && gateway.search !== 'none';
  return both ? ['gemini-grounding', gateway.search] : undefined;
}

const save = (conn: Conn, x: SourceExperiment) =>
  conn.reducers.upsertFittedParams({
    rows: [
      {
        key: EXPERIMENT_PREFIX + x.id,
        kind: 'evidence',
        value: JSON.stringify({ sources: x.sources, fromMs: x.fromMs, toMs: x.toMs }),
        n: 0,
        clusters: 0,
        low: undefined,
        high: undefined,
        inUse: false,
        detail: '{}',
      },
    ],
  });

/** The backend this market's search must use, or undefined to leave the default alone. */
export async function searchVia(conn: Conn, conditionId: string, nowMs = Date.now()): Promise<'direct' | 'gateway' | undefined> {
  const id = config.evidence.experiment;
  const known = [...conn.db.fittedParam.iter()].map(parseExperiment).filter((x): x is SourceExperiment => x !== undefined);
  // switched off or renamed early: forecasts made from here on are not randomized and must not count
  for (const x of known) if (x.id !== id && x.toMs > nowMs) await save(conn, { ...x, toMs: nowMs });
  const sources = searchSources();
  if (!id || !sources) return undefined;
  let x = known.find(k => k.id === id);
  if (!x) {
    x = { id, sources, fromMs: nowMs, toMs: nowMs + config.evidence.days * 86_400_000 };
    await save(conn, x);
    log.info('search-source experiment started', { id, sources, until: new Date(x.toMs).toISOString() });
  }
  if (nowMs >= x.toMs || x.sources.join() !== sources.join()) return undefined;
  return assignSource(id, conditionId, sources) === 'gemini-grounding' ? 'direct' : 'gateway';
}
