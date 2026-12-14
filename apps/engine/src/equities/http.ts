// The equities sources are plain HTTP, and each needs its own headers (SEC
// wants a contact User-Agent, Nasdaq a browser-like one, Alpaca key headers).
// One injectable fetch keeps every module testable from fixtures.
import { HttpError } from '../util/async';

/** The part of a fetch Response these modules read. */
export interface HttpResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<HttpResponse>;

export interface HttpInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  /** statuses returned to the caller instead of thrown */
  accept?: number[];
}

export const defaultFetch: FetchLike = (url, init) => fetch(url, init);

export async function fetchText(
  fetchFn: FetchLike,
  url: string,
  init: HttpInit = {}
): Promise<{ status: number; text: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 20_000);
  try {
    const res = await fetchFn(url, { method: init.method, headers: init.headers, body: init.body, signal: ctrl.signal });
    const text = await res.text();
    if (!res.ok && !init.accept?.includes(res.status)) {
      throw new HttpError(`${init.method ?? 'GET'} ${url} → ${res.status}`, res.status, text.slice(0, 500));
    }
    return { status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}
