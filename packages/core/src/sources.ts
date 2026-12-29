// Where a claim comes from. A model says "the primary source confirms it" and
// writes down an address; neither is evidence. What counts is whether the
// search tool itself returned that page and whether it is somebody other than
// the outlet whose headline is being checked. Both can be decided without a model.
import { reason, type Reason } from './reasons';
import { isNearDuplicate } from './text';

/** One page a search tool returned. */
export interface SearchResult {
  url: string;
  title: string;
  /**
   * The publisher's site, when the tool names it but hides the page behind a
   * redirect of its own (Google grounding does). `url` is then no page address.
   */
  site?: string;
}

/** Second-level labels under a country code that belong to the registry, as in bbc.co.uk. */
const REGISTRY_LABELS = new Set(['ac', 'co', 'com', 'edu', 'go', 'gob', 'gouv', 'gov', 'govt', 'gv', 'mil', 'ne', 'net', 'nic', 'or', 'org']);
/** Hosts where every subdomain is a different author. */
const SHARED_HOSTS = new Set(['blogspot.com', 'github.io', 'medium.com', 'substack.com', 'tumblr.com', 'wordpress.com']);

function hostOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.hostname.toLowerCase().replace(/\.$/, '') : undefined;
  } catch {
    return undefined;
  }
}

function registrable(host: string): string {
  const labels = host.replace(/^(?:(?:www\d?|m|mobile|amp)\.)+(?=[^.]+\.)/, '').split('.');
  if (labels.length <= 2 || /^\d+$/.test(labels[labels.length - 1])) return labels.join('.');
  const [second, top] = labels.slice(-2);
  const deep = (top.length === 2 && REGISTRY_LABELS.has(second)) || SHARED_HOSTS.has(`${second}.${top}`);
  return labels.slice(deep ? -3 : -2).join('.');
}

/**
 * The registrable domain of a web address, so that `www.`, `m.` and section
 * subdomains count as one publisher; undefined for anything that is not one.
 * Rules, not the full public-suffix list: an unusual suffix can merge two
 * publishers, which only ever lowers a source count.
 */
export function domainOf(url: string): string | undefined {
  const host = hostOf(url);
  return host?.includes('.') ? registrable(host) : undefined;
}

/** Who published a search result. */
export function siteOf(r: SearchResult): string | undefined {
  return r.site ? domainOf(`https://${r.site}`) : domainOf(r.url);
}

/** Same page, whatever the scheme, the `www.`, the tracking parameters or the anchor. */
function pageKey(url: string): string | undefined {
  const host = hostOf(url);
  if (!host) return undefined;
  const u = new URL(url);
  const query = [...u.searchParams].filter(([k]) => !/^(utm_|fbclid|gclid|ref$)/i.test(k)).map(([k, v]) => `${k}=${v}`).sort().join('&');
  return `${host.replace(/^(www|m)\./, '')}${u.pathname.replace(/\/+$/, '')}?${query}`;
}

export interface PrimaryCheck {
  /** the search returned this very page, and it is not the headline's own site */
  ok: boolean;
  /** the search returned the site, if not provably the page */
  siteSeen: boolean;
  /** publisher of the claimed page */
  site?: string;
  reason: string;
}

/** Is the page a model calls primary one the search returned, from someone other than the headline's outlet? */
export function verifyPrimary(p: { claimed: string; citations: readonly SearchResult[]; headlineUrl: string }): PrimaryCheck {
  const site = domainOf(p.claimed);
  const no = (why: string, siteSeen = false): PrimaryCheck => ({ ok: false, siteSeen, site, reason: why });
  if (!site) return no('no primary source named');
  const headline = domainOf(p.headlineUrl);
  if (!headline) return no('the headline has no address to compare with');
  if (site === headline) return no(`${site} is the headline's own site`);
  if (p.citations.length === 0) return no('the search returned no list of pages');
  const page = pageKey(p.claimed);
  if (p.citations.some(c => c.site === undefined && pageKey(c.url) === page)) return { ok: true, siteSeen: true, site, reason: `the search returned this page of ${site}` };
  if (p.citations.some(c => siteOf(c) === site)) return no(`the search returned ${site}, but not provably this page`, true);
  return no(`the search did not return ${site}`);
}

/**
 * Publishers besides the headline's own among the results. Pages of one site
 * are one source, and so is one story carried under nearly the same title by
 * several sites. Two outlets that really did report separately but chose the
 * same words are counted once: the error is on the side of fewer sources.
 */
export function distinctSourceCount(citations: readonly SearchResult[], headlineUrl: string): number {
  const headline = domainOf(headlineUrl);
  const sites = new Set<string>();
  const titles: string[] = [];
  for (const c of citations) {
    const site = siteOf(c);
    if (!site || site === headline || sites.has(site)) continue;
    // where the tool hides the page, its title is only the site's name
    if (c.site === undefined && c.title) {
      if (titles.some(t => isNearDuplicate(t, c.title))) continue;
      titles.push(c.title);
    }
    sites.add(site);
  }
  return sites.size;
}

// The supervisor's refusal travels to the decision inside the stored rationale:
// the engine writes one of these in front of the model's own text.
export const contradictedMark = (site: string) => `[primary contradicted: ${site}]`;
export const INJECTION_MARK = '[injection suspected]';

/** Why a supervisor signal with zero confidence is refused, as precisely as its rationale says. */
export function supervisorRefusal(rationale: string): Reason {
  const site = /^\[primary contradicted: ([^\]\s]+)\]/.exec(rationale)?.[1];
  if (site) return reason('primary_contradicted', `the primary source (${site}) contradicts the headline`);
  if (rationale.startsWith(INJECTION_MARK)) return reason('injection_suspected', 'the supervisor found instructions planted in the sources');
  return reason('not_tradeable', 'supervisor marked not tradeable');
}
