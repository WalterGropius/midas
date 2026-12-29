// A second model family for the swarm. Same-model forecasters make
// correlated errors (ρ≈0.7 — ten Gemini agents behave like ~1.4 forecasters),
// so mixing in another family is the cheapest way to add independent signal.
// Runs through Vercel AI Gateway when AI_GATEWAY_API_KEY is set, else
// OpenRouter; both speak the OpenAI-compatible chat API with a JSON schema.
import { config } from '../config';
import { withTimeout } from '../util/async';
import { compatJson, gatewayAvailable, gatewayTarget, type CompatTarget } from './gateway';
import { BudgetExceeded, type JsonResult } from './gemini';
import { usage } from './usage';

/**
 * The other-family model the i-th forecaster runs on, or undefined for Gemini.
 * Models named in MIDAS_ALT_MODELS take every other seat. With none named, a
 * gateway key is enough for one seat: the smallest swarm that is not one vendor.
 * MIDAS_GEMINI_VIA=direct says the gateway is not for forecasts, so none then.
 */
export function altModelFor(i: number): string | undefined {
  const named = config.gemini.altModels;
  if (named[0]?.toLowerCase() === 'none') return undefined;
  if (named.length > 0) return i % 2 === 1 && (gatewayAvailable() || config.s1.openRouterKey) ? named[Math.floor(i / 2) % named.length] : undefined;
  return i === 1 && gatewayAvailable() && config.gemini.via !== 'direct' ? config.gemini.altDefault : undefined;
}

/** Longer than this and the news is priced in; the seat goes back to Gemini. */
const DEADLINE_MS = 30_000;

function target(): CompatTarget {
  if (gatewayAvailable()) return gatewayTarget();
  return {
    name: 'openrouter',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    apiKey: config.s1.openRouterKey,
    extraBody: { usage: { include: true } },
  };
}

export async function generateJsonAlt<T>(call: {
  route: string;
  model: string;
  system: string;
  prefix: string;
  suffix?: string;
  schema: Record<string, unknown>;
  sessionId?: bigint;
}): Promise<JsonResult<T>> {
  if (usage.overGlobalBudget()) throw new BudgetExceeded('global daily LLM budget reached');
  // the same low effort as the Flash members; only the default is known to accept it
  const thinking = call.model === config.gemini.altDefault ? 'low' : undefined;
  return withTimeout(compatJson<T>(target(), { ...call, thinking, timeoutMs: DEADLINE_MS }), DEADLINE_MS, `${call.route}/${call.model}`);
}
