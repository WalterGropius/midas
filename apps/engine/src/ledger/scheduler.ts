// The heartbeat of the slow loops: enqueue periodic tasks with time-bucketed
// dedupe keys, so any number of leaders can run without double-scheduling.
import { SCAN_EVERY_MIN } from '@midas/core';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { catalystKey } from '../intel/catalysts';
import { equitiesEnabled, equityOrdersDue } from '../equities/run';
import { optionsImpliedDue } from '../intel/options-implied';
import { violationsDue } from '../intel/violations';
import { awaitingPayout } from '../intel/shadow-candidates';
import { digestDay } from '../report';
import { task, type TaskInput } from './types';

function bucket(minutes: number): number {
  return Math.floor(Date.now() / (minutes * 60_000));
}

export async function schedule(ctx: EngineCtx) {
  const l = config.loops;
  const tasks: TaskInput[] = [];
  const watched = ctx.hub.watched().size;
  if (watched > 0) {
    tasks.push(task('forecast', `forecast:${bucket(l.forecastEveryMin)}`, {}, { priority: 30, maxAttempts: 1 }));
  }
  // baskets are found beyond the watched markets too, so any trading session is reason enough to scan
  const trading = [...ctx.conn.db.session.iter()].some(s => s.status === 'running');
  if (watched > 0 || (trading && config.arb.universe > 0)) {
    tasks.push(task('arb', `arb:${bucket(Math.max(1, config.arb.everyMin))}`, {}, { priority: 20, maxAttempts: 1 }));
  }
  if (config.structural.pages > 0) {
    tasks.push(task('structural', `structural:${bucket(Math.max(5, config.structural.everyMin))}`, {}, { priority: 4, maxAttempts: 1 }));
  }
  if (watched > 0 && config.catalysts.everyMin > 0) {
    tasks.push(task('catalysts', catalystKey(ctx.hub.watched(), bucket(Math.max(5, config.catalysts.everyMin))), {}, { priority: 25, maxAttempts: 2 }));
  }
  // two measurements that stop by themselves once they have an answer
  if (violationsDue(ctx.conn)) {
    tasks.push(task('violations', `violations:${bucket(SCAN_EVERY_MIN)}`, {}, { priority: 4, maxAttempts: 1 }));
  }
  if (optionsImpliedDue(ctx.conn)) {
    tasks.push(task('options-implied', `options-implied:${bucket(60)}`, {}, { priority: 4, maxAttempts: 1 }));
  }
  if (config.premium.perScan > 0) {
    tasks.push(task('premium-scan', `premium-scan:${bucket(Math.max(5, config.premium.everyMin))}`, {}, { priority: 3, maxAttempts: 1 }));
    tasks.push(task('premium-bids', `premium-bids:${bucket(60)}`, {}, { priority: 3, maxAttempts: 1 }));
  }
  if (awaitingPayout(ctx.conn).length > 0) tasks.push(task('shadow-score', `shadow-score:${bucket(60)}`, {}, { priority: 3, maxAttempts: 1 }));
  // equities move once a day: read filings daily, scan and score a few times so a late close is caught
  if (equitiesEnabled()) {
    tasks.push(task('equity-links', `equity-links:${bucket(24 * 60)}`, {}, { priority: 2, maxAttempts: 1 }));
    tasks.push(task('equity-scan', `equity-scan:${bucket(6 * 60)}`, {}, { priority: 2, maxAttempts: 1 }));
    tasks.push(task('equity-score', `equity-score:${bucket(12 * 60)}`, {}, { priority: 2, maxAttempts: 1 }));
  }
  if (equityOrdersDue(ctx)) {
    tasks.push(task('equity-orders', `equity-orders:${bucket(60)}`, {}, { priority: 6, maxAttempts: 1 }));
  }
  tasks.push(task('calibrate', `calibrate:${bucket(l.calibrateEveryMin)}`, {}, { priority: 10, maxAttempts: 1 }));
  tasks.push(task('pool-fit', `pool-fit:${bucket(12 * 60)}`, {}, { priority: 2, maxAttempts: 1 }));
  tasks.push(task('dream', `dream:${bucket(l.dreamEveryMin)}`, {}, { priority: 1, maxAttempts: 1 }));
  tasks.push(task('evolve', `evolve:${bucket(l.evolveEveryMin)}`, {}, { priority: 5, maxAttempts: 1 }));
  tasks.push(task('evidence-trial', `evidence-trial:${bucket(24 * 60)}`, {}, { priority: 3, maxAttempts: 1 }));
  tasks.push(task('coach', `coach:${bucket(l.coachEveryMin)}`, {}, { priority: 5, maxAttempts: 1 }));
  tasks.push(task('confirm-weights', `confirm-weights:${bucket(l.confirmWeightsEveryMin)}`, {}, { priority: 3, maxAttempts: 1 }));
  tasks.push(task('decision-score', `decision-score:${bucket(l.decisionScoreEveryMin)}`, {}, { priority: 3, maxAttempts: 1 }));
  for (const s of ctx.conn.db.session.iter()) {
    if (s.status !== 'running' && s.status !== 'paused') continue;
    tasks.push(task('wiki', `wiki:${s.id}:${bucket(l.wikiEveryMin)}`, { sessionId: s.id.toString() }, { sessionId: s.id, priority: 3, maxAttempts: 1 }));
  }
  // one attempt and one key per UTC day: however many engines run, the digest is sent at most once
  const day = digestDay(Date.now());
  if (day !== undefined && ctx.alerts.configured()) tasks.push(task('digest', `digest:${day}`, {}, { priority: 1, maxAttempts: 1 }));
  await ctx.conn.reducers.enqueueTasks({ tasks });
}
