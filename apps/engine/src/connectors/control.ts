// Commands shared by every inbound connector (HTTP API, Telegram, future MCP).
// Each one becomes a SpacetimeDB reducer call, so every channel shares the
// same permissions and audit trail as the UI.
//
// Writes fail closed: input is checked here once for every channel, nothing is
// written while MIDAS_CONTROL_TOKEN is unset, and a global halt is one-way —
// anyone allowed to command the engine may engage it, only an admin lifts it.
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import type { Ingest } from '../intel/ingest';
import { usage } from '../llm/usage';
import { logger } from '../log';
import { activeProviderName } from '../s1/systemone';
import { haltAll } from '../stdb';
import { readiness } from '../trade/readiness';
import { polymarketLive } from '../venues/polymarket';

export function status(ctx: EngineCtx) {
  const sessions = [...ctx.conn.db.session.iter()]
    .filter(s => s.status !== 'archived')
    .map(s => ({
      id: s.id.toString(),
      name: s.name,
      status: s.status,
      mode: s.mode,
      equityUsd: Number(s.equityUsd.toFixed(2)),
      pnlPct: Number((((s.equityUsd - s.bankrollUsd) / s.bankrollUsd) * 100).toFixed(2)),
      exposureUsd: Number(s.exposureUsd.toFixed(2)),
    }));
  const tasks: Record<string, number> = {};
  for (const t of ctx.conn.db.agentTask.iter()) tasks[t.status] = (tasks[t.status] ?? 0) + 1;
  const r = readiness(ctx.conn);
  return {
    haltAll: haltAll(ctx.conn),
    systemOne: activeProviderName(),
    llmSpendTodayUsd: Number(usage.spent().toFixed(4)),
    watchedMarkets: ctx.hub.watched().size,
    liveClient: polymarketLive.configured() ? polymarketLive.status() : undefined,
    sessions,
    tasks,
    liveReadiness: { ready: r.ready, reasons: r.reasons, resolved: r.resolved, brierModel: r.brierModel, brierMarket: r.brierMarket },
  };
}

const log = logger('control');

/** A command refused before anything was written; `status` is the HTTP code to answer with. */
export class ControlError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 403 | 404 | 409
  ) {
    super(message);
  }
}

/** 'control' may operate the engine; 'admin' may also lift a halt. */
export type ControlRole = 'control' | 'admin';

/** Constant-time comparison; hashing first hides the secret's length as well. */
export function secretMatches(got: string, secret: string): boolean {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  const same = timingSafeEqual(digest(got), digest(secret));
  return same && secret !== '';
}

/** What a bearer token may do. No control token configured means no access at all. */
export function roleFor(token: string): ControlRole | undefined {
  const { controlToken, adminToken } = config.connectors;
  const control = secretMatches(token, controlToken);
  const admin = secretMatches(token, adminToken);
  if (!controlToken) return undefined;
  // One secret used for both would hand every agent the admin role.
  if (admin && adminToken !== controlToken) return 'admin';
  return control ? 'control' : undefined;
}

/** For channels that do not carry the token themselves (Telegram). */
export function writesEnabled(): boolean {
  return config.connectors.controlToken !== '';
}

function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const r = schema.safeParse(input);
  if (r.success) return r.data;
  const why = r.error.issues.slice(0, 3).map(i => `${i.path.join('.') || 'body'}: ${i.message}`);
  throw new ControlError(why.join('; '), 400);
}

/** The statuses a command may ask for. Mode, live approval and risk limits have no command at all. */
export const COMMAND_STATUSES = ['running', 'paused', 'stopped', 'killed'] as const;

const U64_MAX = 2n ** 64n - 1n;
const SessionId = z.string().regex(/^\d{1,20}$/, 'must be a session number').refine(s => BigInt(s) <= U64_MAX, 'out of range');
const StatusBody = z.strictObject({ status: z.enum(COMMAND_STATUSES), reason: z.string().max(500).optional() });
const HaltBody = z.strictObject({ on: z.boolean(), via: z.string().max(40).optional() });
const NewsItem = z.object({
  title: z.string().refine(t => t.trim().length > 3, 'must be at least 4 characters'),
  summary: z.string().optional(),
  url: z.string().optional(),
  source: z.string().optional(),
  publishedAt: z.string().refine(s => Number.isFinite(Date.parse(s)), 'must be a date').optional(),
});
const NewsList = z.object({ items: z.array(NewsItem).min(1).max(200) });
const AlertBody = z.object({ text: z.string().optional(), message: z.string().optional(), source: z.string().optional() });

export type NewsInput = z.infer<typeof NewsItem>;

export function parseNews(body: unknown): NewsInput[] {
  if (body !== null && typeof body === 'object' && 'items' in body) return parse(NewsList, body).items;
  return [parse(NewsItem, body)];
}

export function parseAlert(body: unknown): NewsInput {
  const b = parse(AlertBody, body);
  const text = (b.text ?? b.message ?? '').trim();
  if (text.length < 4) throw new ControlError('text required', 400);
  return { title: text.slice(0, 300), summary: text, source: b.source ?? 'alert' };
}

export const parseHalt = (body: unknown) => parse(HaltBody, body);

export async function setStatus(ctx: EngineCtx, sessionId: unknown, body: unknown, who: string) {
  const id = BigInt(parse(SessionId, sessionId));
  const { status: next, reason } = parse(StatusBody, body);
  if (!ctx.conn.db.session.id.find(id)) throw new ControlError(`no session #${id}`, 404);
  try {
    await ctx.conn.reducers.setSessionStatus({ sessionId: id, status: next, reason: reason ?? `via ${who}` });
  } catch (err) {
    // the module has the last word, e.g. a live session no admin approved cannot be started
    throw new ControlError(String((err as Error)?.message ?? err), 409);
  }
  return next;
}

/** The halt itself never waits for, or fails with, its log line. */
async function noteHalt(ctx: EngineCtx, message: string) {
  try {
    await ctx.conn.reducers.logActivities({ items: [{ sessionId: 0n, level: 'warn', kind: 'halt', message, refId: '' }] });
  } catch (err) {
    log.error('halt not recorded in the activity log', { message, err: String(err) });
  }
  await ctx.alerts.send('risk', message);
}

export async function engageHalt(ctx: EngineCtx, who: string) {
  await ctx.conn.reducers.setFlag({ key: 'halt_all', value: 'true' });
  await noteHalt(ctx, `global halt ENGAGED by ${who}`);
}

export const RELEASE_REFUSED = 'lifting the global halt needs an admin: use the Command page in the UI, or POST /api/halt with MIDAS_ADMIN_TOKEN';

export async function releaseHalt(ctx: EngineCtx, who: string, role: ControlRole) {
  if (role !== 'admin') {
    await noteHalt(ctx, `release of the global halt REFUSED for ${who}`);
    throw new ControlError(RELEASE_REFUSED, 403);
  }
  await ctx.conn.reducers.setFlag({ key: 'halt_all', value: 'false' });
  await noteHalt(ctx, `global halt RELEASED by ${who}`);
}

export async function pushNews(ingest: Ingest, items: NewsInput[], via: string): Promise<number> {
  return ingest.accept(
    items.map(i => ({
      feed: via,
      source: (i.source ?? via).slice(0, 40),
      title: i.title.trim().slice(0, 480),
      summary: (i.summary ?? '').slice(0, 3000),
      url: i.url ?? '',
      publishedMs: i.publishedAt ? Date.parse(i.publishedAt) : Date.now(),
    }))
  );
}
