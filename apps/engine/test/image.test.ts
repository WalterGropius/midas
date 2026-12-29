// A news picture on its way to a reflex: found in the feed, fetched only when
// it can be used, and never a way into our own network.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { parseFeed } from '../src/feeds/rss';
import { triage } from '../src/intel/triage';
import { fetchImage, imageAddress, isPublicAddress, publicLookup, type Answer } from '../src/s1/image';
import { acceptsImages } from '../src/s1/systemone';

vi.mock('../src/s1/image', async original => {
  const m = await original<typeof import('../src/s1/image')>();
  return { ...m, fetchImage: vi.fn(m.fetchImage) };
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const saved = { s1: { ...config.s1 }, vision: { ...config.s1Vision } };
afterEach(() => {
  Object.assign(config.s1, saved.s1);
  Object.assign(config.s1Vision, saved.vision);
  vi.mocked(fetchImage).mockClear();
});

describe('the picture a feed item names', () => {
  const rss = (inner: string) => parseFeed(`<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><item><title>T</title><link>https://a.example/1</link>${inner}</item></channel></rss>`, 'x:y')[0].imageUrl;

  // the shapes the default feeds sent on 2026-12-29
  it('is read from Media RSS, enclosures and Atom links', () => {
    expect(rss('<media:content url="https://images.example/im-1" medium="image" type="image/jpeg"><media:credit>x</media:credit></media:content>')).toBe('https://images.example/im-1');
    expect(rss('<media:content width="140" url="https://i.example/a.jpg?width=140&amp;s=99"/><media:content width="700" url="https://i.example/b.jpg"/>')).toBe('https://i.example/a.jpg?width=140&s=99');
    expect(rss('<media:group><media:content url="https://i.example/g.png" type="image/png"/></media:group>')).toBe('https://i.example/g.png');
    expect(rss('<media:thumbnail url="https://i.example/thumb"/>')).toBe('https://i.example/thumb');
    expect(rss('<enclosure url="https://i.example/e.jpg" type="image/jpeg" length="5"/>')).toBe('https://i.example/e.jpg');
    const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>T</title><link href="https://a.example/1"/><link rel="enclosure" type="image/png" href="https://i.example/p.png"/></entry></feed>';
    expect(parseFeed(atom, 'x:y')[0]).toMatchObject({ url: 'https://a.example/1', imageUrl: 'https://i.example/p.png' });
  });

  it('is never a video, a sound, plain http or an address too long to store', () => {
    expect(rss('')).toBeUndefined();
    expect(rss('<media:content url="https://i.example/v.mp4" medium="video"/>')).toBeUndefined();
    expect(rss('<enclosure url="https://i.example/pod.mp3" type="audio/mpeg"/>')).toBeUndefined();
    expect(rss('<media:thumbnail url="http://i.example/a.jpg"/>')).toBeUndefined();
    expect(rss(`<media:thumbnail url="https://i.example/${'a'.repeat(1000)}.jpg"/>`)).toBeUndefined();
  });
});

describe('fetching it', () => {
  it('knows public addresses from all others', () => {
    for (const ip of ['1.1.1.1', '151.101.1.6', '2606:4700::1111']) expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.1.1', '169.254.169.254', '100.100.1.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', '::ffff:10.0.0.1', '::ffff:1.1.1.1', 'fe80::1', 'fd00::1', 'fd00:ec2::254', '64:ff9b::a00:1', '2002:a00:1::', '2001:db8::1', 'nonsense']) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
  });

  it('asks only https on the usual port, for a public name', () => {
    expect(imageAddress('https://i.example/a.png')?.href).toBe('https://i.example/a.png');
    for (const u of ['http://i.example/a.png', 'https://i.example:8443/a.png', 'https://u:p@i.example/a.png', 'https://localhost/a.png', 'https://127.0.0.1/a.png', 'https://2130706433/a.png', 'https://0x7f.1/a.png', 'https://[::1]/a.png', 'https://[::ffff:7f00:1]/a.png', 'file:///etc/passwd', 'not a url']) {
      expect(imageAddress(u), u).toBeUndefined();
    }
  });

  it('refuses a public name that leads to a private address, even as one of several', async () => {
    const lookup = (...ips: string[]) =>
      new Promise(done => publicLookup((_h, cb) => cb(null, ips.map(address => ({ address, family: address.includes(':') ? 6 : 4 }))))('i.example', { all: true }, (err: unknown, found: unknown) => done(err ?? found)));
    expect(await lookup('1.1.1.1')).toEqual([{ address: '1.1.1.1', family: 4 }]);
    expect(await lookup('10.0.0.5')).toBeInstanceOf(Error);
    expect(await lookup('1.1.1.1', '::1')).toBeInstanceOf(Error);
    expect(await lookup()).toBeInstanceOf(Error);
  });

  const via = (answers: Answer[]) => {
    const asked: string[] = [];
    return { asked, get: async (u: URL) => (asked.push(u.href), answers[Math.min(asked.length, answers.length) - 1]) };
  };

  it('follows a redirect, and judges where it leads', async () => {
    const ok = via([{ redirect: '/b.png' }, { bytes: PNG }]);
    expect(await fetchImage('https://i.example/a.png', ok.get)).toEqual({ format: 'png', base64: PNG.toString('base64') });
    expect(ok.asked).toEqual(['https://i.example/a.png', 'https://i.example/b.png']);
    for (const redirect of ['https://169.254.169.254/latest/meta-data', 'http://i.example/b.png', 'https://localhost/b.png']) {
      const v = via([{ redirect }, { bytes: PNG }]);
      expect(await fetchImage('https://i.example/a.png', v.get)).toBeUndefined();
      expect(v.asked).toHaveLength(1);
    }
    expect(await fetchImage('https://i.example/a.png', via([{ redirect: '/again' }]).get)).toBeUndefined();
  });

  it('believes the bytes, not the label, and survives every failure', async () => {
    expect(await fetchImage('https://i.example/a.png', via([{ bytes: Buffer.from('<html>') }]).get)).toBeUndefined();
    expect(await fetchImage('https://i.example/a.png', async () => Promise.reject(new Error('down')))).toBeUndefined();
  });
});

describe('triage', () => {
  const run = async (imageUrl: string) => {
    const seen: any[] = [];
    const fired: string[] = [];
    const ctx: any = {
      conn: {
        db: { newsItem: { hash: { find: () => ({ id: 1n, title: 'T', summary: '', source: 's', urgency: 0, imageUrl, publishedAt: { microsSinceUnixEpoch: 0n } }) }, iter: () => [] } },
        reducers: { updateNewsTriage: async () => undefined },
      },
      hub: { watched: () => new Set(['0xm']), market: () => ({ conditionId: '0xm', question: 'Q', description: '', active: true, resolved: false }) },
      reflexes: { fireMany: async (_k: string[], items: any[]) => (seen.push(...items), items.map(() => undefined)), fire: async (k: string[]) => (fired.push(...k), {}) },
    };
    await triage(ctx, {} as never, { hash: 'h' });
    return seen[0].state.images;
  };

  it('fetches a picture only for a model that is allowed one', async () => {
    Object.assign(config.s1, { provider: 'auto', jevApiKey: 'k', jevModel: 'm-vision' });
    expect(acceptsImages()).toBe(false);
    expect(await run('https://i.example/a.png')).toBeUndefined();
    expect(fetchImage).not.toHaveBeenCalled();
    config.s1Vision.models = ['m-vision'];
    expect(acceptsImages()).toBe(true);
    vi.mocked(fetchImage).mockResolvedValueOnce({ format: 'png', base64: 'QUJD' });
    expect(await run('https://i.example/a.png')).toEqual([{ format: 'png', base64: 'QUJD' }]);
    // allowed, but the address is not: triage goes on with the text
    expect(await run('https://169.254.169.254/a.png')).toBeUndefined();
    expect(await run('')).toBeUndefined();
    config.s1.jevApiKey = '';
    expect(acceptsImages()).toBe(false);
  });
});
