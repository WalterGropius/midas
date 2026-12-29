// Scheduled decisive events and the markets they decide. A reaction trade is
// held for minutes to hours; if a game or a rate decision falls inside that
// window the position is a bet on it, not on the news it was opened for.
//
// Sports catalysts name their markets. Macro releases are matched by keyword,
// and on purpose loosely: a false link refuses a trade in the hours before a
// release, a missed one lets a gamble through.

export interface CatalystEvent {
  title: string;
  kind: string;
  eventId: string;
  conditionIds: readonly string[];
}

export interface CatalystMarket {
  conditionId: string;
  eventId: string;
  question: string;
}

/** What macro sources call the three releases; the rules below read these titles. */
export const MACRO_TITLES = {
  fomc: 'FOMC rate decision',
  cpi: 'US Consumer Price Index',
  jobs: 'US Employment Situation',
} as const;
export type MacroTopic = keyof typeof MACRO_TITLES;

const FED = /\b(fed|fomc|federal reserve|federal funds)\b/i;
const RATES = /\b(interest rates?|rate (cut|hike|decision|increase|decrease)s?|(cuts?|hikes?|raises?|lowers?) (interest )?rates|key rate|bps|basis points)\b/i;
const ABOUT: Record<MacroTopic, RegExp> = {
  fomc: RATES,
  cpi: /\b(cpi|inflation|consumer prices?)\b/i,
  jobs: /\b(jobs|job growth|jobless|payrolls?|non-?farm|unemployment)\b/i,
};
// Another country's statistics. A country missing here costs a trade, never a loss.
const FOREIGN =
  /\b(ecb|bank of (england|japan|canada|russia|korea|mexico|israel|brazil)|reserve bank of|rba|boe|boj|eurozone|euro area|europe(an)?|uk|united kingdom|brit(ain|ish)|german(y)?|france|french|ital(y|ian)|spain|japan(ese)?|chin(a|ese)|india(n)?|canad(a|ian)|mexic(o|an)|brazil(ian)?|argentin(a|e)|russia(n)?|turk(ey|ish|iye)|australia(n)?|new zealand|korea(n)?|switzerland|swiss|sweden|norway|poland|israel(i)?|south africa|indonesia|colombia|chile)\b/i;
const AMERICAN = /\b(us|u\.s\.?|united states|america(n)?)(?=\W|$)/i;

function macroTopic(title: string): MacroTopic | undefined {
  return (Object.keys(MACRO_TITLES) as MacroTopic[]).find(t => title.startsWith(MACRO_TITLES[t]));
}

/** Does this event decide, or move by itself, what the market is about? */
export function linkCatalyst(c: CatalystEvent, m: CatalystMarket): boolean {
  if (c.conditionIds.includes(m.conditionId)) return true;
  if (c.eventId && c.eventId === m.eventId) return true;
  const topic = c.kind === 'macro' ? macroTopic(c.title) : undefined;
  if (!topic) return false;
  // the Fed answers to inflation and jobs, so its markets move on all three
  if (FED.test(m.question)) return true;
  return ABOUT[topic].test(m.question) && (!FOREIGN.test(m.question) || AMERICAN.test(m.question));
}

/** Start of the first event after `nowMs` that is linked to the market. */
export function nextCatalystMs(events: Iterable<CatalystEvent & { startMs: number }>, m: CatalystMarket, nowMs: number): number | undefined {
  let next: number | undefined;
  for (const e of events) {
    if (e.startMs > nowMs && (next === undefined || e.startMs < next) && linkCatalyst(e, m)) next = e.startMs;
  }
  return next;
}

const NEW_YORK = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });

/** A New York wall-clock time ('YYYY-MM-DD', 'HH:MM') in ms; US releases are announced in it. */
export function easternMs(day: string, time: string): number {
  const wall = Date.parse(`${day}T${time}:00Z`);
  if (!Number.isFinite(wall)) return NaN;
  const p = Object.fromEntries(NEW_YORK.formatToParts(wall).map(x => [x.type, Number(x.value)]));
  return wall + (wall - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute));
}
