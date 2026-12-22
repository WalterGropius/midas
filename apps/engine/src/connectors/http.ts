// Engine control API (served on Modal as the web endpoint of the engine).
//   GET  /health                         — liveness, no auth
//   GET  /api/status                     — sessions, queue, spend, readiness
//   GET  /api/report                     — results and estimates, one section per strategy
//   POST /api/news      {title, summary?, url?, source?} | {items:[…]}
//   POST /api/alert     {text | message, source?}   (TradingView-style webhooks)
//   POST /api/sessions/:id/status  {status, reason?}
//   POST /api/halt      {on: boolean}               (on: false needs the admin token)
// Every /api route requires `Authorization: Bearer $MIDAS_CONTROL_TOKEN` (or
// $MIDAS_ADMIN_TOKEN). With no control token configured every /api route is off.
import http from 'node:http';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import type { Ingest } from '../intel/ingest';
import { logger } from '../log';
import { buildReportData } from '../report';
import { jsonStringify } from '../util/async';
import { ControlError, engageHalt, parseAlert, parseHalt, parseNews, pushNews, releaseHalt, roleFor, setStatus, status, type ControlRole } from './control';

const log = logger('http');
const started = Date.now();

function roleOf(req: http.IncomingMessage): ControlRole | undefined {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
  return roleFor(m?.[1] ?? '');
}

async function body(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 256_000) throw new ControlError('body too large', 400);
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ControlError('body must be JSON', 400);
  }
}

function send(res: http.ServerResponse, code: number, data: unknown) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  });
  res.end(jsonStringify(data));
}

export function startHttp(getCtx: () => EngineCtx | undefined, getIngest: () => Ingest | undefined) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const ctx = getCtx();
    const ingest = getIngest();
    try {
      if (req.method === 'OPTIONS') return send(res, 204, {});
      if (url.pathname === '/health' || url.pathname === '/') {
        return send(res, 200, { ok: true, service: 'midas-engine', role: config.role, worker: config.workerId, uptimeSec: Math.round((Date.now() - started) / 1000) });
      }
      if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });
      const role = roleOf(req);
      if (!role) return send(res, 401, { error: 'unauthorized (set MIDAS_CONTROL_TOKEN and send it as a Bearer token)' });
      if (!ctx) return send(res, 503, { error: 'engine not ready' });

      if (req.method === 'GET' && url.pathname === '/api/status') return send(res, 200, status(ctx));
      if (req.method === 'GET' && url.pathname === '/api/report') return send(res, 200, buildReportData(ctx.conn));
      if (req.method === 'POST' && url.pathname === '/api/news') {
        if (!ingest) return send(res, 409, { error: 'this worker does not ingest (MIDAS_ROLE=worker)' });
        const n = await pushNews(ingest, parseNews(await body(req)), 'api');
        return send(res, 202, { queued: n });
      }
      if (req.method === 'POST' && url.pathname === '/api/alert') {
        if (!ingest) return send(res, 409, { error: 'this worker does not ingest' });
        const n = await pushNews(ingest, [parseAlert(await body(req))], 'alert');
        return send(res, 202, { queued: n });
      }
      const m = url.pathname.match(/^\/api\/sessions\/(\d+)\/status$/);
      if (req.method === 'POST' && m) {
        await setStatus(ctx, m[1], await body(req), 'control API');
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/halt') {
        const b = parseHalt(await body(req));
        // `via` is the caller's own label: it names the client in the log and grants nothing
        const who = `control API (${role} token${b.via ? `, ${b.via.replace(/[^\w .-]/g, '')}` : ''})`;
        if (b.on) await engageHalt(ctx, who);
        else await releaseHalt(ctx, who, role);
        return send(res, 200, { ok: true, haltAll: b.on });
      }
      return send(res, 404, { error: 'not found' });
    } catch (err) {
      log.warn('request failed', { path: url.pathname, err: String(err) });
      if (err instanceof ControlError) return send(res, err.status, { error: err.message });
      return send(res, 500, { error: String((err as Error)?.message ?? err) });
    }
  });
  server.listen(config.connectors.httpPort, () => log.info('control API listening', { port: config.connectors.httpPort, writes: Boolean(config.connectors.controlToken) }));
  return server;
}
