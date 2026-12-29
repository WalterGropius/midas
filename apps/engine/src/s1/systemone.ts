// "System One" decision-model clients.
//
// Jev (TypeSafe direct, via Vercel AI Gateway, or via OpenRouter) and
// self-hosted Laya (`laya-serve` or the MIDAS intel sidecar on Modal) all speak
// one wire protocol:
//   POST {base}/v1/systemone  { state, model, questions } → { model, answers, usage }
// (AI Gateway serves it at https://ai-gateway.vercel.sh/typesafe as `typesafe-ai/jev`.)
// A Gemini Flash emulation and a heuristic sit underneath as fallbacks, so the
// reflex layer always answers — just less sharply without a real S1 model.
//
// Images (docs.typesafe.ai/images.md, read 2026-12-21; experimental there): they
// travel in a top-level `assets` map keyed by a reference that must also appear
// in the state, behind an opt-in header. Only models named in
// MIDAS_JEV_VISION_MODELS get them; everyone else answers from the text.
import { randomUUID } from 'node:crypto';
import {
  heuristicAnswer,
  type ReflexDef,
  type ReflexState,
  type S1Answer,
} from '@midas/core';
import { config } from '../config';
import { untrusted } from '../intel/common';
import { gatewayUrl, reportedCost } from '../llm/gateway';
import { generateJson, geminiAvailable } from '../llm/gemini';
import { S1_EMULATION_SCHEMA, S1_EMULATION_SYSTEM, type S1EmulationOut } from '../llm/prompts';
import { logger } from '../log';
import { usage } from '../llm/usage';
import { HttpError, limiter, withTimeout } from '../util/async';

const log = logger('s1');

type WireQuestion =
  | { type: 'noul'; instructions: string }
  | { type: 'choice'; instructions: string; criteria: Record<string, string | null> }
  | { type: 'score'; instructions: string; criteria: string[] };

type WireAnswer =
  | { type: 'noul'; noul: number; confidence?: number; answer_confidence?: number }
  | { type: 'choice'; choice: string; confidence?: number; probabilities?: Record<string, number>; answer_confidence?: number }
  | { type: 'score'; score: number; confidence?: number; probabilities?: Record<string, number>; answer_confidence?: number };

interface WireResponse {
  model: string;
  answers: Record<string, WireAnswer>;
  usage?: { input_tokens?: number; output_tokens?: number };
  provider_metadata?: { gateway?: { cost?: string | number } };
}

export function toWireQuestion(def: ReflexDef, instructions = def.instructions, criteriaText = def.criteriaText): WireQuestion {
  if (def.qtype === 'noul') return { type: 'noul', instructions };
  if (def.qtype === 'choice') {
    const criteria: Record<string, string | null> = {};
    def.criteriaKeys.forEach((k, i) => (criteria[k] = criteriaText[i] ?? null));
    return { type: 'choice', instructions, criteria };
  }
  return { type: 'score', instructions, criteria: criteriaText };
}

function fromWire(a: WireAnswer | undefined, provider: string): S1Answer {
  if (!a) return { confidence: 0, provider };
  if (a.type === 'noul') {
    const p = Number(a.noul);
    return { noul: p, confidence: a.answer_confidence ?? a.confidence ?? Math.max(p, 1 - p), provider };
  }
  if (a.type === 'choice') {
    return { choice: a.choice, probs: a.probabilities, confidence: a.answer_confidence ?? a.confidence ?? 0.5, provider };
  }
  return { score: Number(a.score), probs: a.probabilities, confidence: a.answer_confidence ?? a.confidence ?? 0.5, provider };
}

export interface S1Request {
  state: string | Record<string, unknown>;
  /** question id → reflex definition (possibly a coach candidate variant) */
  questions: Record<string, { def: ReflexDef; instructions?: string; criteriaText?: string[] }>;
  /** features for the heuristic fallback */
  features?: ReflexState['features'];
  /** pictures that belong to the state; dropped unless the model is allowed images */
  images?: S1Image[];
}

export interface S1Image {
  format: 'png' | 'jpg' | 'jpeg';
  /** standard base64, without a data: prefix */
  base64: string;
}

/** The images this model may see, within the configured count and size. */
function usableImages(req: S1Request, model: string): S1Image[] {
  const v = config.s1Vision;
  if (!req.images?.length || !v.models.includes(model)) return [];
  return req.images
    .filter(i => ['png', 'jpg', 'jpeg'].includes(i.format) && i.base64.length > 0 && i.base64.length * 0.75 <= v.maxImageBytes && /^[A-Za-z0-9+/]+={0,2}$/.test(i.base64))
    .slice(0, v.maxImages);
}

/** Request body and headers for one call; the reference in the state is what ties an image to it. */
export function wireRequest(req: S1Request, model: string, questions: Record<string, unknown>, images: S1Image[] = [], ref: () => string = randomUUID): { headers: Record<string, string>; body: Record<string, unknown> } {
  if (images.length === 0) return { headers: {}, body: { state: req.state, model, questions } };
  const assets = Object.fromEntries(images.map(i => [ref(), { type: 'image', format: i.format, data_base64: i.base64 }]));
  const refs = Object.keys(assets);
  const state = typeof req.state === 'string' ? `${req.state}\nIMAGES: ${refs.join(' ')}` : { ...req.state, images: refs };
  return { headers: { 'TypeSafe-Danger-Zone-Images': 'true' }, body: { state, model, questions, assets } };
}

export interface S1Provider {
  name: string;
  available(): boolean;
  /** the model in use may be sent images */
  sees?(): boolean;
  decide(req: S1Request): Promise<Record<string, S1Answer>>;
}

function systemOneProvider(name: string, baseUrl: () => string, apiKey: () => string, model: () => string, priceIn: () => number = () => 0): S1Provider {
  const gate = limiter(config.s1.maxConcurrent);
  return {
    name,
    available: () => Boolean(baseUrl() && apiKey()),
    sees: () => config.s1Vision.maxImages > 0 && config.s1Vision.models.includes(model()),
    async decide(req) {
      const questions: Record<string, WireQuestion> = {};
      for (const [id, q] of Object.entries(req.questions)) questions[id] = toWireQuestion(q.def, q.instructions, q.criteriaText);
      const url = `${baseUrl().replace(/\/+$/, '')}/v1/systemone`;
      const send = (images: S1Image[]) => {
        const wire = wireRequest(req, model(), questions, images);
        return gate(() =>
          withTimeout(
            fetch(url, {
              method: 'POST',
              headers: { Authorization: `Bearer ${apiKey()}`, 'Content-Type': 'application/json', ...wire.headers },
              body: JSON.stringify(wire.body),
            }),
            config.s1.timeoutMs,
            name
          )
        );
      };
      const images = usableImages(req, model());
      let res = await send(images);
      // a refused picture must not cost the answer, nor bench the provider
      if (images.length > 0 && [400, 413, 415, 422].includes(res.status)) {
        log.warn('image refused; asking with text only', { provider: name, status: res.status });
        res = await send([]);
      }
      if (!res.ok) throw new HttpError(`${name} ${res.status}`, res.status, (await res.text()).slice(0, 300));
      const json = (await res.json()) as WireResponse;
      const cost = reportedCost(json);
      if (json.usage?.input_tokens || cost !== undefined) {
        usage.recordCost({
          route: 's1',
          model: `${name}:${json.model || model()}`,
          tokensIn: json.usage?.input_tokens ?? 0,
          tokensOut: json.usage?.output_tokens ?? 0,
          cachedTokens: 0,
          costUsd: cost ?? ((json.usage?.input_tokens ?? 0) * priceIn()) / 1_000_000,
        });
      }
      const out: Record<string, S1Answer> = {};
      for (const id of Object.keys(questions)) out[id] = fromWire(json.answers?.[id], name);
      return out;
    },
  };
}

const jev = systemOneProvider('jev', () => config.s1.jevBaseUrl, () => config.s1.jevApiKey, () => config.s1.jevModel, () => config.s1Vision.jevPriceIn);
const jevOpenRouter = systemOneProvider(
  'jev-openrouter',
  () => 'https://openrouter.ai/api',
  () => config.s1.openRouterKey,
  () => config.s1.openRouterJevModel,
  () => config.s1Vision.jevPriceIn
);
const jevGateway = systemOneProvider(
  'jev-gateway',
  () => (config.gateway.apiKey ? gatewayUrl('/typesafe') : ''),
  () => config.gateway.apiKey,
  () => config.s1.gatewayJevModel,
  () => config.s1Vision.jevPriceIn
);
const laya = systemOneProvider('laya', () => config.s1.layaBaseUrl, () => config.s1.layaApiKey || 'none', () => 'auto');

const flash: S1Provider = {
  name: 'flash',
  available: geminiAvailable,
  async decide(req) {
    const qs = Object.entries(req.questions).map(([id, q]) => ({ id, ...toWireQuestion(q.def, q.instructions, q.criteriaText) }));
    const state = typeof req.state === 'string' ? req.state : JSON.stringify(req.state);
    const r = await generateJson<S1EmulationOut>({
      route: 's1-emulation',
      tier: 'flashLite',
      system: S1_EMULATION_SYSTEM,
      prefix: `QUESTIONS\n${JSON.stringify(qs)}`,
      suffix: `STATE\n${untrusted('state', state.slice(0, 12_000))}`,
      schema: S1_EMULATION_SCHEMA,
      thinking: 'minimal',
      maxOutputTokens: 1024,
    });
    const out: Record<string, S1Answer> = {};
    for (const a of r.data.answers ?? []) {
      const probs = a.probs ? Object.fromEntries(a.probs.map(x => [x.option, x.p])) : undefined;
      const choice = probs ? Object.entries(probs).sort((x, y) => y[1] - x[1])[0]?.[0] : undefined;
      out[a.key] = { noul: a.noul, probs, choice, score: a.score, confidence: a.confidence, provider: 'flash' };
    }
    return out;
  },
};

const heuristic: S1Provider = {
  name: 'heuristic',
  available: () => true,
  async decide(req) {
    const text = typeof req.state === 'string' ? req.state : JSON.stringify(req.state);
    const out: Record<string, S1Answer> = {};
    for (const [id, q] of Object.entries(req.questions)) out[id] = heuristicAnswer(q.def, { text, features: req.features });
    return out;
  },
};

function isEmpty(a: S1Answer | undefined): boolean {
  if (!a) return true;
  const num = (x: number | undefined) => x !== undefined && Number.isFinite(x);
  return !num(a.noul) && a.choice === undefined && !num(a.score) && a.probs === undefined;
}

const ALL: Record<string, S1Provider> = { jev, 'jev-gateway': jevGateway, 'jev-openrouter': jevOpenRouter, laya, flash, heuristic };
const ORDER = ['jev', 'jev-gateway', 'jev-openrouter', 'laya', 'flash', 'heuristic'];

// A provider that errors is benched for a minute so latency-critical loops
// fall through to the next one instead of waiting on timeouts.
const benchedUntil = new Map<string, number>();

export function providerChain(preferred = config.s1.provider): S1Provider[] {
  const order = preferred === 'auto' || !ALL[preferred] ? ORDER : [preferred, ...ORDER.filter(p => p !== preferred)];
  return order.map(n => ALL[n]).filter(p => p.available());
}

export async function decide(req: S1Request, preferred?: string): Promise<{ answers: Record<string, S1Answer>; latencyMs: number }> {
  const t0 = Date.now();
  let lastErr: unknown;
  for (const p of providerChain(preferred)) {
    if ((benchedUntil.get(p.name) ?? 0) > Date.now()) continue;
    try {
      const answers = await p.decide(req);
      // A provider that skips a question must not read as a coin flip (0.5
      // clears several firing thresholds): fill the gaps from the heuristic.
      const missing = Object.keys(req.questions).filter(id => isEmpty(answers[id]));
      if (missing.length > 0 && p.name !== 'heuristic') {
        const fill = await heuristic.decide({ ...req, questions: Object.fromEntries(missing.map(id => [id, req.questions[id]])) });
        Object.assign(answers, fill);
      }
      const latencyMs = Date.now() - t0;
      for (const a of Object.values(answers)) a.latencyMs = latencyMs;
      return { answers, latencyMs };
    } catch (err) {
      lastErr = err;
      benchedUntil.set(p.name, Date.now() + 60_000);
      log.warn('provider failed; falling back', { provider: p.name, err: String(err) });
    }
  }
  throw lastErr ?? new Error('no System-1 provider available');
}

const activeProvider = () => providerChain().find(p => (benchedUntil.get(p.name) ?? 0) <= Date.now());

export function activeProviderName(): string {
  return activeProvider()?.name ?? 'none';
}

/** Would the next request be answered by a model that may see images? Asked before one is fetched. */
export function acceptsImages(): boolean {
  return activeProvider()?.sees?.() ?? false;
}
