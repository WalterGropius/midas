// Cheap text machinery: stable hashing, near-duplicate detection, and regex
// "vibe" triage. None of this needs a model; it runs on every headline.
import { fnv, hamming, simhashWords } from './text-hash';

/** FNV-1a 64-bit as hex. Stable across processes (used for news dedupe). */
export function fnv1a64(text: string): string {
  return fnv(text).toString(16).padStart(16, '0');
}

export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s*[-–—|]\s*(bloomberg|reuters|cnbc|wsj|ft|ap|marketwatch)\s*$/i, '')
    .replace(/[^a-z0-9%$.]+/g, ' ')
    .trim();
}

export function newsHash(title: string, url: string): string {
  return fnv1a64(`${normalizeTitle(title)}|${url.split('?')[0]}`);
}

const STOP = new Set(
  'a an the of to in on for and or but with at by from as is are was were be been it its this that after over into up down says said amid new'.split(
    ' '
  )
);

export function tokens(text: string): string[] {
  return normalizeTitle(text)
    .split(' ')
    .filter(t => t.length > 1 && !STOP.has(t));
}

/** 64-bit SimHash over word bigrams + unigrams. */
export function simhash64(text: string): bigint {
  return simhashWords(tokens(text));
}

export function hamming64(a: bigint, b: bigint): number {
  return hamming(a, b);
}

export function jaccard(a: string, b: string): number {
  const ta = new Set(tokens(a));
  const tb = new Set(tokens(b));
  if (ta.size === 0 && tb.size === 0) return 1;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

/**
 * Same story re-published by another outlet / with a tweaked headline.
 * Headlines are short, so SimHash alone is noisy; token Jaccard catches the
 * one-word edits, SimHash the reorderings of longer texts.
 */
export function isNearDuplicate(a: string, b: string, minJaccard = 0.7, maxBits = 6): boolean {
  return jaccard(a, b) >= minJaccard || hamming64(simhash64(a), simhash64(b)) <= maxBits;
}

const URGENT: [RegExp, number][] = [
  [/\b(breaking|just in|flash|urgent|alert)\b/i, 0.35],
  [/\b(resign(s|ed)?|ousted|fired|impeach(ed|ment)?|indicted|arrested|dies|dead|killed|assassinat)/i, 0.5],
  [/\b(surge[sd]?|plunge[sd]?|soar(s|ed)?|crash(es|ed)?|tumble[sd]?|spike[sd]?|collapse[sd]?)\b/i, 0.35],
  [/\b(approve[sd]?|reject(s|ed)?|ban(s|ned)?|block(s|ed)?|veto(es|ed)?|sanction(s|ed)?|halt(s|ed)?)\b/i, 0.3],
  [/\b(rate (cut|hike)|cuts rates|raises rates|emergency|default(s|ed)?|bankrupt(cy)?|recession)\b/i, 0.45],
  [/\b(wins?|won|concede[sd]?|declares? victory|called for|projected)\b/i, 0.35],
  [/\b(ceasefire|invade[sd]?|invasion|strike[sd]?|attack(s|ed)?|missile|war)\b/i, 0.4],
  [/\b(ruling|verdict|supreme court|guilty|acquitted)\b/i, 0.35],
  [/\b(beats?|misses?|guidance|earnings|jobs report|cpi|inflation)\b/i, 0.25],
];

/** Regex urgency in [0,1]: fast, free, and good enough to order the queue. */
export function regexUrgency(text: string): number {
  let u = 0;
  for (const [re, w] of URGENT) if (re.test(text)) u = 1 - (1 - u) * (1 - w);
  return Math.min(1, u);
}

/** Case-insensitive whole-word keyword hits. */
export function keywordHits(text: string, keywords: string[]): string[] {
  const hay = ` ${normalizeTitle(text)} `;
  const hits: string[] = [];
  for (const k of keywords) {
    const needle = normalizeTitle(k);
    if (needle && hay.includes(` ${needle} `)) hits.push(k);
  }
  return hits;
}

/** Capitalized multi-word spans — a crude entity candidate extractor for fallbacks. */
export function candidateEntities(text: string, max = 8): string[] {
  const out = new Set<string>();
  const re = /\b([A-Z][a-zA-Z.&'-]+(?:\s+(?:of|the|de|and|&)?\s*[A-Z][a-zA-Z.&'-]+)*)/g;
  for (const m of text.matchAll(re)) {
    const s = m[1].trim();
    if (s.length > 2 && !/^(The|A|An|In|On|At|After|Before|Why|How|What)$/.test(s)) out.add(s);
    if (out.size >= max) break;
  }
  return [...out];
}

export function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}

// Zero-width, bidirectional and tag characters: invisible to a reader, but a
// model reads them, and they can split a marker so that a plain search misses it.
const INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/g;
const MARKER = /<{2,}\s*SOURCE|SOURCE\s*>{2,}/gi;

const MAX_EXTERNAL = 60_000;

/**
 * Text from outside, made safe to put between the `<<<SOURCE` and `SOURCE>>>`
 * markers of a prompt: no hidden characters, no runs of whitespace, and no
 * marker of its own, so it cannot end the block it sits in. Removing one
 * marker can join the pieces of another, so this repeats until none is left.
 * Line breaks stay, because memory and wiki pages are lists.
 */
export function sanitizeExternal(text: string): string {
  // a long run of '<' makes the marker search quadratic; no prompt part comes near this length
  let out = text.slice(0, MAX_EXTERNAL).replace(INVISIBLE, '').replace(CONTROL, '').replace(/[＜﹤]/g, '<').replace(/[＞﹥]/g, '>');
  for (let before = ''; before !== out; ) {
    before = out;
    out = out.replace(MARKER, '');
  }
  return out
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ \n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
