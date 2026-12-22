// The control surface fails closed: no token means no writes, malformed input
// changes nothing, and a halt can be engaged from anywhere but lifted only by
// an admin.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { roleFor, secretMatches } from '../src/connectors/control';
import { startHttp } from '../src/connectors/http';
import { handle } from '../src/connectors/telegram';
import { buildServer } from '../src/mcp';

const CONTROL = 'control-secret';
const ADMIN = 'admin-secret';

function fakeEngine() {
  const calls: { name: string; args: any }[] = [];
  const alerts: string[] = [];
  const news: any[] = [];
  const state = { reducerError: '' };
  const reducer = (name: string) => async (args: any) => {
    if (state.reducerError && name === 'setSessionStatus') throw new Error(state.reducerError);
    calls.push({ name, args });
  };
  const ctx: any = {
    conn: {
      db: {
        session: { id: { find: (id: bigint) => (id === 1n ? { id } : undefined) }, iter: () => [] },
        agentTask: { iter: () => [] },
        globalFlag: { key: { find: () => undefined } },
      },
      reducers: { setFlag: reducer('setFlag'), setSessionStatus: reducer('setSessionStatus'), logActivities: reducer('logActivities') },
    },
    alerts: { send: async (_k: string, text: string) => void alerts.push(text) },
  };
  const ingest: any = { accept: async (items: any[]) => (news.push(...items), items.length) };
  const flags = () => calls.filter(c => c.name === 'setFlag').map(c => c.args);
  const activity = () => calls.filter(c => c.name === 'logActivities').flatMap(c => c.args.items.map((i: any) => i.message));
  return { ctx, ingest, calls, alerts, news, state, flags, activity };
}

let engine: ReturnType<typeof fakeEngine>;
let server: http.Server;
let base: string;
const saved = { ...config.connectors };

beforeEach(async () => {
  Object.assign(config.connectors, { controlToken: CONTROL, adminToken: ADMIN, httpPort: 0, telegramToken: 't', telegramChats: ['123456789'] });
  engine = fakeEngine();
  server = startHttp(() => engine.ctx, () => engine.ingest);
  if (!server.listening) await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  Object.assign(config.connectors, saved);
  server.closeAllConnections();
  await new Promise(r => server.close(r));
});

async function post(path: string, body: unknown, token: string | undefined = CONTROL) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

const WRITES: [string, unknown][] = [
  ['/api/news', { title: 'A headline' }],
  ['/api/alert', { text: 'An alert' }],
  ['/api/sessions/1/status', { status: 'paused' }],
  ['/api/halt', { on: true }],
  ['/api/halt', { on: false }],
];

describe('control tokens', () => {
  it('compares whole secrets and never matches an empty one', () => {
    expect(secretMatches('abc', 'abc')).toBe(true);
    expect(secretMatches('abcd', 'abc')).toBe(false);
    expect(secretMatches('', '')).toBe(false);
  });

  it('gives nobody the admin role when both secrets are the same, or the control token is unset', () => {
    expect([roleFor(CONTROL), roleFor(ADMIN), roleFor('x'), roleFor('')]).toEqual(['control', 'admin', undefined, undefined]);
    config.connectors.adminToken = CONTROL;
    expect(roleFor(CONTROL)).toBe('control');
    config.connectors.adminToken = '';
    expect(roleFor('')).toBeUndefined();
    Object.assign(config.connectors, { controlToken: '', adminToken: ADMIN });
    expect(roleFor(ADMIN)).toBeUndefined();
  });
});

describe('HTTP control API', () => {
  it('refuses every write without a valid token, and with no token configured', async () => {
    for (const [path, body] of WRITES) {
      expect((await post(path, body, '')).status, path).toBe(401);
      expect((await post(path, body, 'wrong')).status, path).toBe(401);
    }
    config.connectors.controlToken = '';
    for (const [path, body] of WRITES) for (const t of ['', CONTROL, ADMIN]) expect((await post(path, body, t)).status, path).toBe(401);
    expect(engine.calls).toEqual([]);
    expect(engine.news).toEqual([]);
  });

  it('answers malformed bodies with 400 and changes nothing', async () => {
    const bad: [string, unknown][] = [
      ['/api/halt', '{not json'],
      ['/api/halt', ''],
      ['/api/halt', {}],
      ['/api/halt', { on: 'false' }],
      ['/api/halt', { on: 0 }],
      ['/api/halt', [true]],
      ['/api/halt', { on: true, role: 'admin' }],
      ['/api/sessions/1/status', {}],
      ['/api/sessions/1/status', { status: 'archived' }],
      ['/api/sessions/1/status', { status: 'pending_approval' }],
      ['/api/sessions/1/status', { status: ['running'] }],
      ['/api/sessions/1/status', { status: 'running', reason: 5 }],
      ['/api/sessions/1/status', { status: 'running', mode: 'live' }],
      ['/api/sessions/1/status', { status: 'running', risk: { maxPositionPct: 1 } }],
      ['/api/sessions/99999999999999999999/status', { status: 'paused' }],
      ['/api/news', { title: 42 }],
      ['/api/news', { title: 'abc' }],
      ['/api/news', { title: 'A headline', publishedAt: 'soon' }],
      ['/api/news', { items: 'A headline' }],
      ['/api/news', { items: [{ title: 'A headline' }, { title: null }] }],
      ['/api/alert', { text: { a: 1 } }],
      ['/api/alert', { source: 'tv' }],
    ];
    for (const [path, body] of bad) for (const t of [CONTROL, ADMIN]) expect((await post(path, body, t)).status, `${path} ${JSON.stringify(body)}`).toBe(400);
    expect(engine.calls).toEqual([]);
    expect(engine.news).toEqual([]);
  });

  it('engages a halt with the control token but lifts it only with the admin token', async () => {
    expect(await post('/api/halt', { on: true, via: 'MCP' })).toEqual({ status: 200, json: { ok: true, haltAll: true } });
    expect((await post('/api/halt', { on: false })).status).toBe(403);
    expect(engine.flags()).toEqual([{ key: 'halt_all', value: 'true' }]);
    expect((await post('/api/halt', { on: false }, ADMIN)).status).toBe(200);
    expect(engine.flags()).toHaveLength(2);
    expect(engine.flags()[1]).toEqual({ key: 'halt_all', value: 'false' });
    // who did what is on record, refusals included
    expect(engine.activity()).toEqual([
      'global halt ENGAGED by control API (control token, MCP)',
      'release of the global halt REFUSED for control API (control token)',
      'global halt RELEASED by control API (admin token)',
    ]);
  });

  it('sets a session status, and reports a missing session or a refusal by the module', async () => {
    expect((await post('/api/sessions/1/status', { status: 'paused' })).status).toBe(200);
    expect(engine.calls[0]).toEqual({ name: 'setSessionStatus', args: { sessionId: 1n, status: 'paused', reason: 'via control API' } });
    expect((await post('/api/sessions/2/status', { status: 'paused' })).status).toBe(404);
    engine.state.reducerError = 'live session not approved by an admin';
    expect(await post('/api/sessions/1/status', { status: 'running' })).toEqual({ status: 409, json: { error: 'live session not approved by an admin' } });
  });

  it('accepts news and alerts', async () => {
    expect(await post('/api/news', { items: [{ title: 'First item' }, { title: 'Second item', source: 's' }] })).toEqual({ status: 202, json: { queued: 2 } });
    expect((await post('/api/alert', { message: 'BTC crossed', source: 'tradingview' })).status).toBe(202);
    expect(engine.news.map(n => [n.feed, n.source, n.title])).toEqual([
      ['api', 'api', 'First item'],
      ['api', 's', 'Second item'],
      ['alert', 'tradingview', 'BTC crossed'],
    ]);
  });
});

describe('MCP server', () => {
  async function client() {
    const sent: { method: string; path: string; body: unknown }[] = [];
    const s = buildServer(async (method, path, body) => (sent.push({ method, path, body }), '{}'));
    const c = new Client({ name: 'test', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([s.connect(a), c.connect(b)]);
    return { c, sent };
  }
  const halt = async (c: Client, args: Record<string, unknown>) => {
    try {
      return Boolean((await c.callTool({ name: 'midas_halt', arguments: args })).isError);
    } catch {
      return true;
    }
  };

  it('engages the halt', async () => {
    const { c, sent } = await client();
    expect(await halt(c, {})).toBe(false);
    expect(await halt(c, { on: true })).toBe(false);
    expect(sent.map(s => s.body)).toEqual([
      { on: true, via: 'MCP' },
      { on: true, via: 'MCP' },
    ]);
  });

  it('refuses a release without contacting the engine, and says so in the description', async () => {
    const { c, sent } = await client();
    for (const on of [false, 'false', null, 0]) expect(await halt(c, { on })).toBe(true);
    expect(sent).toEqual([]);
    const { tools } = await c.listTools();
    expect(tools.find(t => t.name === 'midas_halt')?.description).toMatch(/only ENGAGE/);
    // no other tool offers a way around it
    expect(tools.map(t => t.name).sort()).toEqual(['midas_halt', 'midas_push_news', 'midas_set_session_status', 'midas_status']);
  });
});

describe('Telegram commands', () => {
  const chat = 123456789;
  const replies: string[] = [];
  const say = async (text: string) => {
    replies.length = 0;
    vi.stubGlobal('fetch', async (_url: string, init: any) => {
      replies.push(JSON.parse(init.body).text);
      return { json: async () => ({ ok: true, result: {} }) };
    });
    await handle(engine.ctx, engine.ingest, chat, text);
    return replies[0];
  };

  it('halts, but never lifts a halt', async () => {
    expect(await say('/halt')).toMatch(/halt ON/);
    expect(await say('/unhalt')).toMatch(/needs an admin/);
    expect(engine.flags()).toEqual([{ key: 'halt_all', value: 'true' }]);
    expect(engine.activity()).toEqual(['global halt ENGAGED by Telegram chat …6789', 'release of the global halt REFUSED for Telegram chat …6789']);
  });

  it('refuses every write while no control token is configured', async () => {
    config.connectors.controlToken = '';
    for (const cmd of ['/pause 1', '/resume 1', '/stop 1', '/kill 1', '/halt', '/unhalt', '/news Something happened']) {
      expect(await say(cmd), cmd).toMatch(/MIDAS_CONTROL_TOKEN is not set/);
    }
    expect(engine.calls).toEqual([]);
    expect(engine.news).toEqual([]);
  });

  it('checks its arguments', async () => {
    expect(await say('/pause one')).toMatch(/usage/);
    expect(await say('/pause 2')).toMatch(/no session #2/);
    expect(await say('/news ab')).toMatch(/title/);
    expect(await say('/pause 1')).toMatch(/→ paused/);
    expect(engine.calls.map(c => c.name)).toEqual(['setSessionStatus']);
  });
});
