// When a reported thing happened, as opposed to when the article about it was
// published. An article can appear hours after the event, and by then the
// market has moved; measuring from publication would call that move still to come.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Later than this after publication the "event" is a plan, not something that happened. */
const MAX_AFTER_MS = HOUR;
/** Older than this it is background to the story, not its news. */
const MAX_BEFORE_MS = 30 * DAY;

const ISO = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|[+-]\d{2}:?\d{2})?)?$/i;

/**
 * An extracted ISO 8601 event time in ms, or 0 when it cannot be used. A time
 * without a zone is read as UTC. A date without a time means the latest moment
 * of that day the article could still report, so a vague date never makes news
 * look older than the text says.
 */
export function parseEventTime(iso: string, publishedMs: number): number {
  const m = ISO.exec(iso.trim());
  if (!m || !Number.isFinite(publishedMs)) return 0;
  const [, date, time, zone] = m;
  const start = Date.parse(time ? `${date}T${time}${(zone ?? 'Z').toUpperCase()}` : `${date}T00:00:00Z`);
  if (!Number.isFinite(start) || start > publishedMs + MAX_AFTER_MS) return 0;
  const ms = time ? start : Math.min(start + DAY - 1, publishedMs);
  return ms < publishedMs - MAX_BEFORE_MS ? 0 : ms;
}
