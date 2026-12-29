// What a grounded call's search tool gave back, read from the response and not
// from the model's text. Shapes are from the providers' documentation as read on
// 2026-12-29; they were NOT tried against the live APIs (no keys here).
//
// - Gemini, direct (ai.google.dev, "Grounding with Google Search", generateContent):
//   candidates[0].groundingMetadata.groundingChunks[].web = { uri, title }. `uri`
//   is a redirect on vertexaisearch.cloud.google.com and `title` the publisher's
//   domain ("uefa.com"), so the publisher is known and the page is not. No dates.
//   webSearchQueries lists the queries behind cited sources only; the number
//   billed can be higher and is not reported.
//   The redirects are not followed: Google's terms forbid collecting these
//   links by program.
// - AI Gateway, /v1/chat/completions with `vercel:perplexity_search` (docs updated
//   2026-12-03): "does not include client-facing tool_calls or raw search
//   results". Only the count of searches is reported, in
//   choices[0].message.provider_metadata.gateway.gatewayToolCalls.
//   `message.annotations[].url_citation` is where the chat API this endpoint is
//   compatible with puts them, so they are read if they ever appear.
import type { SearchResult } from '@midas/core';

export interface SearchOutcome {
  /** the tool the call was given: 'gemini-grounding' | 'perplexity' | another gateway tool | 'none' */
  source: string;
  results: SearchResult[];
  /** searches known to have run: a lower bound on the direct path */
  queries: number;
}

export const NO_SEARCH: SearchOutcome = { source: 'none', results: [], queries: 0 };

interface Grounded {
  candidates?: { groundingMetadata?: { webSearchQueries?: string[]; groundingChunks?: { web?: { uri?: string; title?: string } }[] } }[];
}

const REDIRECT_HOST = 'vertexaisearch.cloud.google.com';
const HOSTNAME = /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i;

export function googleOutcome(res: Grounded): SearchOutcome {
  const g = res.candidates?.[0]?.groundingMetadata;
  const results = (g?.groundingChunks ?? []).flatMap(({ web }): SearchResult[] => {
    if (!web?.uri) return [];
    const title = web.title?.trim() ?? '';
    if (!web.uri.startsWith(`https://${REDIRECT_HOST}`)) return [{ url: web.uri, title }];
    return HOSTNAME.test(title) ? [{ url: web.uri, title, site: title.toLowerCase() }] : [];
  });
  return { source: 'gemini-grounding', results, queries: new Set((g?.webSearchQueries ?? []).filter(q => q.trim())).size };
}

interface Chat {
  choices?: {
    message?: {
      annotations?: { type?: string; url_citation?: { url?: string; title?: string } }[];
      provider_metadata?: { gateway?: { gatewayToolCalls?: unknown } };
    };
  }[];
}

export function gatewayOutcome(source: string, res: Chat): SearchOutcome {
  const m = res.choices?.[0]?.message;
  const results = (m?.annotations ?? []).flatMap((a): SearchResult[] => (a.url_citation?.url ? [{ url: a.url_citation.url, title: a.url_citation.title ?? '' }] : []));
  // documented as "successful search-call counts" without a shape: a number, or one number per tool
  const calls = m?.provider_metadata?.gateway?.gatewayToolCalls;
  const counts = typeof calls === 'number' ? [calls] : Object.values((calls ?? {}) as Record<string, unknown>);
  return { source, results, queries: counts.reduce<number>((s, n) => s + (typeof n === 'number' ? n : 0), 0) };
}
