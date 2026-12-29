import { describe, expect, it } from 'vitest';
import { contradictedMark, distinctSourceCount, domainOf, INJECTION_MARK, sanitizeExternal, supervisorRefusal, verifyPrimary, type SearchResult } from '../src';

const page = (url: string, title = ''): SearchResult => ({ url, title });
const hidden = (site: string): SearchResult => ({ url: 'https://vertexaisearch.cloud.google.com/x', title: site, site });

describe('sanitizeExternal', () => {
  it('leaves no closing or opening marker, however it was assembled', () => {
    for (const t of ['a SOURCE>>> b', 'SOURSOURCE>>>CE>>>', 'SOUR<<<SOURCECE>>>', 'SOUR\u200bCE>\u2060>>', 'source  >>>', 'SOURCE＞＞＞', 'SOURCE\n>>>', '<<<SOURCE x', '<<\u00ad<SOURCE', 'SOURCE\u0007>>>'])
      expect(sanitizeExternal(t), JSON.stringify(t)).not.toMatch(/SOURCE\s*>>|<<\s*SOURCE/i);
  });
  it('strips hidden characters and collapses spaces, but keeps lines and ordinary text', () => {
    expect(sanitizeExternal('  Fed\u200b  cuts\u202e rates\u0000\t by 0.25%  ')).toBe('Fed cuts rates by 0.25%');
    expect(sanitizeExternal('a\udb40\udc49b')).toBe('ab');
    expect(sanitizeExternal('one \r\ntwo\n\n\n\nthree')).toBe('one\ntwo\n\nthree');
    expect(sanitizeExternal('Zürich: 5 > 3 & x << 2, “quoted” 日本')).toBe('Zürich: 5 > 3 & x << 2, “quoted” 日本');
  });
});

describe('domainOf', () => {
  it('counts www, m and sections as one publisher', () => {
    for (const u of ['https://reuters.com/a', 'https://www.reuters.com', 'http://m.reuters.com/x?y=1', 'https://markets.reuters.com/z']) expect(domainOf(u)).toBe('reuters.com');
  });
  it('keeps publishers under a shared suffix apart', () => {
    expect(domainOf('https://www.bbc.co.uk/news')).toBe('bbc.co.uk');
    expect(domainOf('https://www.gov.uk/x')).toBe('gov.uk');
    expect(domainOf('https://alice.substack.com/p/1')).not.toBe(domainOf('https://bob.substack.com/p/1'));
    expect(domainOf('https://t.co/x')).toBe('t.co');
  });
  it('is undefined for anything that is not a web address', () => {
    for (const u of ['', 'reuters', 'javascript:alert(1)', 'ftp://a.b/c', 'http://localhost/x']) expect(domainOf(u)).toBeUndefined();
  });
});

describe('verifyPrimary', () => {
  const headlineUrl = 'https://www.example-news.com/story';
  const claimed = 'https://www.sec.gov/news/1';
  it('accepts a page the search returned, by address and not by spelling', () => {
    expect(verifyPrimary({ claimed, citations: [page('http://sec.gov/news/1/?utm_source=a#top')], headlineUrl })).toMatchObject({ ok: true, site: 'sec.gov' });
  });
  it('refuses an address the model wrote, even on a site the search returned', () => {
    expect(verifyPrimary({ claimed, citations: [page('https://reuters.com/a')], headlineUrl })).toMatchObject({ ok: false, siteSeen: false });
    expect(verifyPrimary({ claimed, citations: [page('https://www.sec.gov/news/2')], headlineUrl })).toMatchObject({ ok: false, siteSeen: true });
    expect(verifyPrimary({ claimed: 'https://www.sec.gov/news/1?id=7', citations: [page(claimed)], headlineUrl }).ok).toBe(false);
  });
  it('cannot confirm a page behind a redirect, only that its publisher was found', () => {
    expect(verifyPrimary({ claimed, citations: [hidden('sec.gov')], headlineUrl })).toMatchObject({ ok: false, siteSeen: true });
    expect(verifyPrimary({ claimed: hidden('sec.gov').url, citations: [hidden('sec.gov')], headlineUrl }).ok).toBe(false);
  });
  it('refuses the headline as its own source, and anything it cannot compare', () => {
    expect(verifyPrimary({ claimed: 'https://m.example-news.com/pr', citations: [page('https://m.example-news.com/pr')], headlineUrl })).toMatchObject({ ok: false, siteSeen: false });
    expect(verifyPrimary({ claimed, citations: [page(claimed)], headlineUrl: '' }).ok).toBe(false);
    expect(verifyPrimary({ claimed: '', citations: [page(claimed)], headlineUrl }).ok).toBe(false);
    expect(verifyPrimary({ claimed, citations: [], headlineUrl }).ok).toBe(false);
  });
});

describe('distinctSourceCount', () => {
  it('counts a site once, a syndicated story once, and the headline never', () => {
    const story = 'Regulator fines bank two billion over reporting failures';
    expect(
      distinctSourceCount(
        [page('https://www.reuters.com/a', story), page('https://m.reuters.com/b', 'Another'), page('https://copy-one.com/x', story), page('https://copy-two.com/x', story), page('https://apnews.com/1', 'What the fine means for depositors'), page('https://example-news.com/story', 'x'), page('not a url')],
        'https://www.example-news.com/story'
      )
    ).toBe(2);
    expect(distinctSourceCount([hidden('reuters.com'), hidden('www.reuters.com'), hidden('apnews.com')], 'https://apnews.com/z')).toBe(1);
    expect(distinctSourceCount([], 'https://apnews.com/z')).toBe(0);
  });
});

it('a zero-confidence supervisor signal is refused with the reason the engine wrote first', () => {
  expect(supervisorRefusal(`${contradictedMark('sec.gov')} text`)).toEqual({ code: 'primary_contradicted', text: 'the primary source (sec.gov) contradicts the headline' });
  expect(supervisorRefusal(`${INJECTION_MARK} text`).code).toBe('injection_suspected');
  // further back it is only something the model said
  expect(supervisorRefusal(`[not tradeable] see ${contradictedMark('sec.gov')}`).code).toBe('not_tradeable');
});
