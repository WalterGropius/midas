// Shared helpers for building intelligence context.
import type { Market, NewsItem, Session } from '@midas/stdb-bindings/types';
import { sanitizeExternal } from '@midas/core';
import type { EngineCtx } from '../ctx';
import { msFromTs } from '../util/time';

export const TRADING = new Set(['running']);

export function sessionsForMarket(ctx: EngineCtx, conditionId: string, statuses = TRADING): Session[] {
  const ids = new Set<bigint>();
  for (const sm of ctx.conn.db.sessionMarket.conditionId.filter(conditionId)) ids.add(sm.sessionId);
  return [...ids]
    .map(id => ctx.conn.db.session.id.find(id))
    .filter((s): s is Session => Boolean(s) && statuses.has(s!.status));
}

export function hoursToResolution(m: Market): number | undefined {
  const t = Date.parse(m.endDate);
  return Number.isFinite(t) ? (t - Date.now()) / 3_600_000 : undefined;
}

export function timeLeft(m: Market): string {
  const h = hoursToResolution(m);
  if (h === undefined) return 'unknown';
  if (h < 0) return 'past end date (awaiting resolution)';
  if (h < 48) return `${h.toFixed(1)} hours`;
  return `${(h / 24).toFixed(1)} days`;
}

/**
 * Market block for prompts. No price: forecasters are blind to the crowd. The
 * wording is the venue's, and on some venues any user's, so it is marked too.
 */
export function marketBlock(m: Market): string {
  const text = [`MARKET: ${m.question}`, m.outcomeLabel ? `OUTCOME: ${m.outcomeLabel}` : '', `CATEGORY: ${m.category || 'n/a'}`, `RESOLUTION CRITERIA: ${m.description.slice(0, 1800) || 'n/a'}`];
  return `THE QUESTION TO FORECAST\n${untrusted('market', text.filter(Boolean).join('\n'))}\nENDS: ${m.endDate || 'unknown'} (time left: ${timeLeft(m)})`;
}

/**
 * Marks text from outside (or written by a model that read such text) as
 * material to evaluate. Every system prompt that receives it says what the
 * markers mean (UNTRUSTED_INPUT in llm/prompts.ts).
 */
export function untrusted(label: string, text: string): string {
  return `<<<SOURCE ${sanitizeExternal(label).replace(/\n/g, ' ')}\n${sanitizeExternal(text)}\nSOURCE>>>`;
}

export function newsBlock(n: NewsItem): string {
  const text = [`HEADLINE: ${n.title}`, n.summary ? `SUMMARY: ${n.summary.slice(0, 1500)}` : '', n.url ? `URL: ${n.url}` : ''].filter(Boolean).join('\n');
  return `NEWS (published ${new Date(msFromTs(n.publishedAt)).toISOString()}):\n${untrusted(n.source, text)}`;
}

/** Human operator notes and priors for a market, from every session watching it. */
export function operatorNotes(ctx: EngineCtx, conditionId: string): string {
  const lines: string[] = [];
  for (const sm of ctx.conn.db.sessionMarket.conditionId.filter(conditionId)) {
    const s = ctx.conn.db.session.id.find(sm.sessionId);
    if (!s || !TRADING.has(s.status)) continue;
    if (sm.note) lines.push(`- operator note: ${sm.note.slice(0, 400)}`);
    if (s.thesis) lines.push(`- session thesis (${s.name}): ${s.thesis.slice(0, 400)}`);
  }
  return [...new Set(lines)].slice(0, 6).join('\n');
}

export function recentHeadlines(ctx: EngineCtx, beforeMs: number, n = 12): string[] {
  return [...ctx.conn.db.newsItem.iter()]
    .filter(x => msFromTs(x.publishedAt) < beforeMs && msFromTs(x.publishedAt) > beforeMs - 24 * 3_600_000)
    .sort((a, b) => Number(b.publishedAt.microsSinceUnixEpoch - a.publishedAt.microsSinceUnixEpoch))
    .slice(0, n)
    .map(x => x.title);
}
