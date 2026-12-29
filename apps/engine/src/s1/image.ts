// Fetches the picture of a news item for a reflex that can look at it.
//
// The address comes from a feed, so from strangers: it must not lead the
// engine into its own network, nor cost it memory or time. Only https on the
// usual port, only public addresses (checked on the address the socket really
// connects to, at every redirect), a size and time limit, and only bytes that
// are a PNG or JPEG. Whatever goes wrong, the reflex answers from the text.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { config } from '../config';
import { logger } from '../log';
import type { S1Image } from './systemone';

const log = logger('image');

const TIMEOUT_MS = 2500;
const MAX_REDIRECTS = 3;

/** Everything that is not a public unicast address (IANA special-purpose registries). */
const CLOSED = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) CLOSED.addSubnet(net, bits, 'ipv4');
/** Of IPv6 only 2000::/3 is handed out; the exceptions inside it can carry an IPv4 address or lead nowhere. */
const GLOBAL6 = new BlockList();
GLOBAL6.addSubnet('2000::', 3, 'ipv6');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) CLOSED.addSubnet(net, bits, 'ipv6');

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !CLOSED.check(ip, 'ipv4');
  return family === 6 && GLOBAL6.check(ip, 'ipv6') && !CLOSED.check(ip, 'ipv6');
}

/** The address of an image we are willing to ask for, or undefined. */
export function imageAddress(url: string, base?: string): URL | undefined {
  let u: URL;
  try {
    u = new URL(url, base);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return undefined;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  // a literal address is never looked up, so it is judged here
  if (isIP(host) ? !isPublicAddress(host) : !host.includes('.')) return undefined;
  return u;
}

type Resolve = (host: string, done: (err: Error | null, found: LookupAddress[]) => void) => void;
const resolveAll: Resolve = (host, done) => dnsLookup(host, { all: true }, (err, found) => done(err, found ?? []));

/** A lookup for the socket itself, so the address that was checked is the one connected to. */
export function publicLookup(resolve: Resolve = resolveAll): LookupFunction {
  return (host, opts, done) =>
    resolve(host, (err, found) => {
      const bad = found.find(a => !isPublicAddress(a.address));
      const failure = err ?? (bad || found.length === 0 ? new Error(`${host} has no public address`) : null);
      if (failure) return (done as (e: Error) => void)(failure);
      if (opts.all) return (done as unknown as (e: null, all: LookupAddress[]) => void)(null, found);
      done(null, found[0].address, found[0].family);
    });
}

const FORMATS: { format: S1Image['format']; magic: number[] }[] = [
  { format: 'png', magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { format: 'jpg', magic: [0xff, 0xd8, 0xff] },
];

export type Answer = { redirect: string } | { bytes: Buffer };
/** One request, no redirects followed. Exchangeable so tests need no network. */
export type Get = (url: URL, maxBytes: number, signal: AbortSignal) => Promise<Answer>;

const get: Get = (url, maxBytes, signal) =>
  new Promise((resolve, reject) => {
    const headers = { 'User-Agent': config.feedHttp.userAgent, Accept: 'image/jpeg, image/png' };
    // agent false: a shared agent may be a proxy, and a proxy does its own lookup
    const req = request(url, { headers, signal, agent: false, lookup: publicLookup() }, res => {
      const fail = (why: string) => {
        res.destroy();
        reject(new Error(why));
      };
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.destroy();
        return resolve({ redirect: res.headers.location });
      }
      if (status !== 200) return fail(`HTTP ${status}`);
      if (!/^image\/(png|jpe?g)\b/i.test(res.headers['content-type'] ?? '')) return fail(`type ${res.headers['content-type'] ?? 'missing'}`);
      if (Number(res.headers['content-length'] ?? 0) > maxBytes) return fail('too large');
      const parts: Buffer[] = [];
      let size = 0;
      res.on('data', (d: Buffer) => {
        size += d.length;
        // the stated length may be missing or untrue
        if (size > maxBytes) fail('too large');
        else parts.push(d);
      });
      res.on('end', () => resolve({ bytes: Buffer.concat(parts) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });

export async function fetchImage(url: string, via: Get = get): Promise<S1Image | undefined> {
  // one clock for all of it, redirects and body included
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let at = imageAddress(url);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!at) throw new Error('address not allowed');
      const answer = await via(at, config.s1Vision.maxImageBytes, signal);
      if ('redirect' in answer) {
        at = imageAddress(answer.redirect, at.href);
        continue;
      }
      const kind = FORMATS.find(f => f.magic.every((b, i) => answer.bytes[i] === b));
      if (!kind) throw new Error('not a PNG or JPEG');
      return { format: kind.format, base64: answer.bytes.toString('base64') };
    }
    throw new Error('too many redirects');
  } catch (err) {
    log.info('news image not used', { host: at?.hostname, err: String((err as Error)?.message ?? err).slice(0, 160) });
    return undefined;
  }
}
