import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assignSource } from '@midas/core';
import { config } from '../src/config';
import { parseExperiment, searchVia } from '../src/intel/evidence';
import { evidenceTrial, trialCases } from '../src/learn/evidence-trial';
import { replayPrefix } from '../src/learn/evolve';
import type { JsonCall } from '../src/llm/gemini';
import { GraphMemory } from '../src/memory/graph';
import { evidenceSection, type EvidenceRow } from '../src/report/evidence';
import type { Conn } from '../src/stdb';
import { READINESS_MARKET } from '../src/trade/readiness';
import { tsFromMs } from '../src/util/time';
import { task } from './helpers/decide-ctx';
import { intelCtx, table, type Row } from './helpers/intel-ctx';

const model = vi.hoisted(() => ({ prefixes: [] as string[], prob: (_p: string): number => 0.5 }));
vi.mock('../src/llm/gemini', () => ({
  geminiAvailable: () => true,
  generateJson: async (call: JsonCall) => {
    model.prefixes.push(call.prefix);
    return { data: { probYes: model.prob(call.prefix) }, model: 'fake', tokensIn: 1, tokensOut: 1, cachedTokens: 0, costUsd: 0, latencyMs: 1 };
  },
}));

const DAY = 86_400_000;
const saved = { gemini: { ...config.gemini }, gateway: { ...config.gateway }, evidence: { ...config.evidence } };
beforeEach(() => {
  config.gemini.apiKey = 'g';
  config.gateway.apiKey = 'v';
  config.evidence.experiment = 'one';
  model.prefixes = [];
});
afterEach(() => {
  Object.assign(config.gemini, saved.gemini);
  Object.assign(config.gateway, saved.gateway);
  Object.assign(config.evidence, saved.evidence);
});

describe('which tool searches', () => {
  const T = Date.UTC(2027, 0, 1);
  it('is left alone unless the experiment is on and both tools are reachable', async () => {
    for (const off of [() => (config.evidence.experiment = ''), () => (config.gemini.apiKey = ''), () => (config.gateway.apiKey = ''), () => (config.gateway.search = 'none'), () => (config.gemini.via = 'direct')]) {
      off();
      const w = intelCtx();
      expect(await searchVia(w.ctx.conn, '0x1', T)).toBeUndefined();
      expect(w.params).toHaveLength(0);
      Object.assign(config.gemini, saved.gemini, { apiKey: 'g' });
      Object.assign(config.gateway, saved.gateway, { apiKey: 'v' });
      config.evidence.experiment = 'one';
    }
  });
  it('is drawn per market for a fixed period, then left alone for good', async () => {
    const { ctx, params } = intelCtx();
    const markets = Array.from({ length: 40 }, (_, i) => `0x${i}`);
    const at = (ms: number) => Promise.all(markets.map(m => searchVia(ctx.conn, m, ms)));
    const drawn = await at(T);
    expect(new Set(drawn)).toEqual(new Set(['direct', 'gateway']));
    expect(await at(T + 59 * DAY)).toEqual(drawn);
    expect(params).toHaveLength(1);
    expect(parseExperiment(params[0] as never)).toEqual({ id: 'one', sources: ['gemini-grounding', 'perplexity'], fromMs: T, toMs: T + 60 * DAY });
    expect(new Set(await at(T + 61 * DAY))).toEqual(new Set([undefined]));
  });
  it('switching it off early ends it, so later unrandomized forecasts cannot count', async () => {
    const { ctx, params } = intelCtx();
    await searchVia(ctx.conn, '0x1', T);
    config.evidence.experiment = '';
    await searchVia(ctx.conn, '0x1', T + DAY);
    expect(parseExperiment(params[0] as never)!.toMs).toBe(T + DAY);
    config.evidence.experiment = 'one';
    expect(await searchVia(ctx.conn, '0x1', T + 2 * DAY)).toBeUndefined();
  });
});

const NEWS = Date.UTC(2026, 5, 10, 12);
const node = (id: number, key: string, kind: string, atMs: number, o: Row = {}): Row => ({
  id: BigInt(id), key, kind, label: key, summary: '', salience: 1, mentionCount: 1, status: 'canonical', helpful: 0, harmful: 0, embedding: [], createdAt: tsFromMs(atMs), updatedAt: tsFromMs(atMs), ...o,
});
const edge = (id: number, src: number, dst: number, rel: string, atMs: number, o: Row = {}): Row => ({
  id: BigInt(id), src: BigInt(src), dst: BigInt(dst), rel, weight: rel === 'note_on' ? 0 : 1, value: 0, status: 'canonical', invalidatedAt: undefined, createdAt: tsFromMs(atMs), ...o,
});

describe("a market's running notes", () => {
  const past = {
    nodes: [node(1, 'market:0xm', 'market', NEWS - 9 * DAY), node(2, 'event:news-0', 'event', NEWS - 5 * DAY, { label: 'Vote scheduled', summary: 'The vote is on 20 June.' }), node(3, 'note:a', 'note', NEWS - 4 * DAY, { label: 'n', summary: 'Two members have declared against.' })],
    edges: [edge(1, 2, 1, 'about', NEWS - 5 * DAY), edge(2, 3, 1, 'note_on', NEWS - 4 * DAY)],
  };
  const future = {
    nodes: [
      node(4, 'note:b', 'note', NEWS + DAY, { label: 'n', summary: 'LATER the vote failed.' }),
      node(5, 'event:news-9', 'event', NEWS + DAY, { label: 'LATER headline' }),
      // an entry that existed then but was rewritten since
      node(6, 'note:c', 'note', NEWS - 3 * DAY, { summary: 'LATER rewrite', updatedAt: tsFromMs(NEWS + DAY) }),
      // an old note linked to this market only afterwards
      node(7, 'note:d', 'note', NEWS - 3 * DAY, { summary: 'LATER link' }),
    ],
    edges: [edge(3, 4, 1, 'note_on', NEWS + DAY), edge(4, 5, 1, 'about', NEWS + DAY), edge(5, 6, 1, 'note_on', NEWS - 3 * DAY), edge(6, 7, 1, 'note_on', NEWS + DAY)],
  };
  const world = (g: { nodes: Row[]; edges: Row[] }) => intelCtx({ ...g, news: { publishedAt: tsFromMs(NEWS) }, market: { endDate: new Date(NEWS + 30 * DAY).toISOString() } });
  const c = { signal: { newsId: 1n, conditionId: '0xm' } as never, benchmark: 0.5, y: 1 };

  it('a replay sees the notes of its time and none written, rewritten or linked later', () => {
    const then = replayPrefix(world(past).ctx, c, ['running-notes'])!;
    const now = replayPrefix(world({ nodes: [...past.nodes, ...future.nodes], edges: [...past.edges, ...future.edges] }).ctx, c, ['running-notes'])!;
    expect(then).toMatch(/2026-06-05 12:00 Vote scheduled — The vote is on 20 June\.\n- 2026-06-06 12:00 Two members have declared against\./);
    expect(now).not.toContain('LATER');
    expect(now).toBe(then);
  });
  it('live reading does see them, so the test above tests something', () => {
    const { ctx } = world({ nodes: [...past.nodes, ...future.nodes], edges: [...past.edges, ...future.edges] });
    expect(ctx.graph.notes('market:0xm').filter(l => l.includes('LATER'))).toHaveLength(4);
  });
  it('are shown only once a replay has kept the rule, and never steer retrieval', () => {
    const w = world(past);
    const context = () => w.ctx.graph.context({ entityKeys: [], marketKey: 'market:0xm' });
    expect(context().text).not.toContain('RUNNING NOTES');
    expect(context().items.map(i => i.node.kind)).not.toContain('note');
    w.params.push({ key: 'evidence:rule:running-notes', inUse: true });
    expect(context().text).toContain('RUNNING NOTES');
  });
  it('the speculation rule hides prospects from memory and notes, and keeps facts', () => {
    const g = { nodes: [...past.nodes, node(8, 'event:news-5', 'event', NEWS - 2 * DAY, { label: 'Analysts say the vote could fail' })], edges: [...past.edges, edge(9, 8, 1, 'about', NEWS - 2 * DAY)] };
    const { ctx } = world(g);
    expect(replayPrefix(ctx, c, ['running-notes'])!.match(/could fail/g)).toHaveLength(2);
    const filtered = replayPrefix(ctx, c, ['running-notes', 'speculation-filter'])!;
    expect(filtered).not.toContain('could fail');
    expect(filtered).toContain('Vote scheduled');
  });
});

describe('the ratchet on evidence rules', () => {
  /** n resolved questions; on the first `changed` of them memory holds a speculative headline. */
  function world(n: number, changed = n) {
    const ids = Array.from({ length: n }, (_, i) => i + 1);
    const at = (i: number) => NEWS + i * DAY;
    const markets = ids.map(i => ({ conditionId: `0x${i}`, eventId: `e${i}`, question: `Q${i}?`, outcomeLabel: '', description: 'd', category: '', endDate: '', resolved: true, outcomeYes: 1 }));
    const w = intelCtx({
      signals: ids.map(i => ({ id: BigInt(i), ref: `s${i}`, newsId: BigInt(i), conditionId: `0x${i}`, layer: 'swarm', createdAt: tsFromMs(at(i)) })),
      samples: ids.map(i => ({ component: READINESS_MARKET, refId: `s${i}|0x${i}`, prob: 0.5 })),
      nodes: ids.flatMap(i => [node(i, `market:0x${i}`, 'market', NEWS), node(1000 + i, `event:news-x${i}`, 'event', NEWS, { label: i <= changed ? 'Analysts say it could fail' : 'Vote was held' })]),
      edges: ids.map(i => edge(i, 1000 + i, i, 'about', NEWS)),
    });
    const conn = w.ctx.conn as unknown as { db: Row };
    conn.db.newsItem = table(ids.map(i => ({ id: BigInt(i), title: `T${i}`, summary: '', source: 'w', url: '', entities: [], publishedAt: tsFromMs(at(i)) })), ['id']);
    conn.db.market = table(markets, ['conditionId']);
    (w.ctx.hub as unknown as Row).market = (id: string) => markets.find(m => m.conditionId === id);
    return w;
  }
  const row = (w: ReturnType<typeof world>) => w.params.find(p => p.key === 'evidence:rule:speculation-filter');

  it('asks only questions whose prompt the rule changes', () => {
    expect(trialCases(world(30, 12).ctx, 'speculation-filter', 0).map(x => x.event)).toEqual(Array.from({ length: 12 }, (_, i) => `e${i + 1}`));
  });
  it('waits for twenty of them', async () => {
    const w = world(30, 19);
    const out = await evidenceTrial(w.ctx, task, {});
    expect((out.result as Row)['speculation-filter']).toBe('collecting: 19/20 new questions it would change');
    expect(row(w)).toBeUndefined();
  });
  it('switches a rule on when hiding speculation forecasts better, and it then applies', async () => {
    const w = world(25);
    model.prob = p => (p.includes('could fail') ? 0.4 : 0.7);
    await evidenceTrial(w.ctx, task, {});
    expect(row(w)).toMatchObject({ inUse: true, n: 25, kind: 'evidence' });
    expect(row(w)!.low).toBeGreaterThan(0);
    expect(new GraphMemory(w.ctx.conn).keptRules()).toContain('speculation-filter');
  });
  it('keeps it off when it does not help, and never judges the same questions again', async () => {
    const w = world(25);
    model.prob = () => 0.6;
    await evidenceTrial(w.ctx, task, {});
    expect(row(w)).toMatchObject({ inUse: false });
    expect(w.trials).toContainEqual(expect.objectContaining({ family: 'evolution:evidence', variant: 'speculation-filter', passedDeflated: false }));
    model.prefixes = [];
    model.prob = p => (p.includes('could fail') ? 0.1 : 0.9);
    const again = await evidenceTrial(w.ctx, task, {});
    expect((again.result as Row)['speculation-filter']).toMatch(/^collecting: 0\/20/);
    expect(row(w)).toMatchObject({ inUse: false });
  });
});

describe('report', () => {
  const conn = (experiment: boolean) => {
    const ids = Array.from({ length: 12 }, (_, i) => i);
    const cid = (i: number) => `0x${i}`;
    const source = (i: number) => (experiment ? assignSource('one', cid(i), ['gemini-grounding', 'perplexity']) : 'perplexity');
    return intelCtx({
      params: experiment ? [{ key: 'evidence:source:one', value: JSON.stringify({ sources: ['gemini-grounding', 'perplexity'], fromMs: NEWS, toMs: NEWS + 60 * DAY }) }] : [],
      signals: [
        ...ids.map(i => ({ ref: `p${i}`, layer: 'pro', conditionId: cid(i), evidenceSource: source(i), probMarket: 0.5, costUsd: 0.05, createdAt: tsFromMs(NEWS + DAY) })),
        // before the experiment, and not searched at all
        { ref: 'old', layer: 'pro', conditionId: cid(0), evidenceSource: source(0), probMarket: 0.5, costUsd: 9, createdAt: tsFromMs(NEWS - DAY) },
        { ref: 'dry', layer: 'pro', conditionId: cid(1), evidenceSource: 'none', probMarket: 0.5, costUsd: 9, createdAt: tsFromMs(NEWS + DAY) },
      ],
      samples: [...ids.map(i => `p${i}|${cid(i)}`), `old|${cid(0)}`, `dry|${cid(1)}`].map((refId, i) => ({ component: 'pro:resolution', refId, prob: 0.8, eventId: `e${i}`, outcome: 1, resolvedAt: tsFromMs(NEWS + 9 * DAY) })),
    }).ctx.conn as Conn;
  };
  it('scores the experiment and says where it stands', () => {
    const s = evidenceSection.build(conn(true), NEWS + 10 * DAY);
    const sources = (s.rows as EvidenceRow[]).flatMap(r => (r.kind === 'source' ? [r.row] : []));
    expect(sources.reduce((n, r) => n + r.questions, 0)).toBe(12);
    for (const r of sources) expect([r.brier!, r.costPerQuestion].map(x => Number(x.toFixed(6)))).toEqual([0.04, 0.05]);
    expect(evidenceSection.render(s).at(-1)).toMatch(/collecting: resolved events gemini-grounding \d+, perplexity \d+; 150 each needed/);
  });
  it('does not present unrandomized records as a comparison', () => {
    const s = evidenceSection.build(conn(false), NEWS);
    expect(s.basis).toContain('cannot be compared');
    expect((s.rows as EvidenceRow[]).every(r => r.kind === 'source')).toBe(true);
  });
});
