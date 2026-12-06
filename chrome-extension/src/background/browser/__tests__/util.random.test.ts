import { describe, expect, it } from 'vitest';
import { normalizeSiteEntry } from '@extension/storage';
import { isUrlAllowed, pickOpenedTab } from '../util';

/**
 * Which sites may be reached (51bb457) and which tab a click opened (e2714e4).
 *
 * `isUrlAllowed`: a blocked site wins over whatever the allow list says, a path entry covers whole segments
 * only, and a dangerous scheme is never reachable. `pickOpenedTab`: only a tab that was not there before and
 * that the clicked tab opened is adopted, and a tab the browser put to sleep and brought back under a new id
 * is not one of them.
 */

/** Seeded PRNG (fast-check is not a dependency) */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (rnd: () => number, lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
const pick = <T>(rnd: () => number, items: readonly T[]): T => items[Math.floor(rnd() * items.length)];

const ITERATIONS = 300;
const BASE_SEED = 20261206;

const HOSTS = [
  'example.com',
  'www.example.com',
  'a.b.example.com',
  'badexample.com',
  'example.com.evil.com',
  'github.com',
  'shop.test',
  'localhost:3000',
];
const PATHS = ['', '/', '/org', '/org/repo', '/organic', '/orgx', '/a/b', '/ORG', '/org/'];

const entry = (rnd: () => number) => `${pick(rnd, HOSTS)}${rnd() < 0.5 ? '' : pick(rnd, PATHS)}`;
const address = (rnd: () => number) => `https://${pick(rnd, HOSTS)}${pick(rnd, PATHS)}`;

/** an address the entry covers: its own host, or a host under it, on its own path or one below */
function coveredBy(entryText: string, under = false): string {
  const [host, ...rest] = entryText.split('/');
  const path = rest.length ? `/${rest.join('/')}` : '';
  return `https://${under ? `sub.${host}` : host}${path}`;
}

const DANGEROUS = [
  'chrome://settings',
  'chrome-extension://abcdefghijklmnop/options.html',
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'file:///etc/passwd',
  'vbscript:msgbox(1)',
  'ws://example.com/socket',
  'wss://example.com/socket',
  'https://chromewebstore.google.com/detail/abcdefghijklmnop',
];

describe('which sites may be reached', () => {
  it('refuses an address a blocked entry covers, whatever the allow list says', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + i);
      const blocked = entry(rnd);
      const allow = [entry(rnd), blocked, entry(rnd)];

      expect({ blocked, url: coveredBy(blocked), allowed: isUrlAllowed(coveredBy(blocked), allow, [blocked]) }).toEqual(
        {
          blocked,
          url: coveredBy(blocked),
          allowed: false,
        },
      );
      // and under a subdomain, which the entry covers as well
      expect(isUrlAllowed(coveredBy(blocked, true), allow, [blocked])).toBe(false);
      // and on a path below the one it names
      expect(isUrlAllowed(`${coveredBy(blocked)}/deeper`, allow, [blocked])).toBe(false);
    }
  });

  it('covers whole path segments only: /org is not /organic', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 1000 + i);
      const host = pick(rnd, ['github.com', 'example.com', 'shop.test']);

      expect(isUrlAllowed(`https://${host}/org`, [`${host}/org`], [])).toBe(true);
      expect(isUrlAllowed(`https://${host}/org/repo`, [`${host}/org`], [])).toBe(true);
      expect(isUrlAllowed(`https://${host}/ORG/repo`, [`${host}/org`], [])).toBe(true);
      expect(isUrlAllowed(`https://${host}/organic`, [`${host}/org`], [])).toBe(false);
      expect(isUrlAllowed(`https://${host}/orgx`, [`${host}/org`], [])).toBe(false);
      expect(isUrlAllowed(`https://${host}/`, [`${host}/org`], [])).toBe(false);
    }
  });

  it('covers a host and every host under it, and nothing that merely ends in it', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 2000 + i);
      const host = pick(rnd, ['example.com', 'github.com', 'shop.test']);

      expect(isUrlAllowed(`https://${host}/anything`, [host], [])).toBe(true);
      expect(isUrlAllowed(`https://www.${host}/anything`, [host], [])).toBe(true);
      expect(isUrlAllowed(`https://a.b.c.${host}/`, [host], [])).toBe(true);
      expect(isUrlAllowed(`https://bad${host}/`, [host], [])).toBe(false);
      expect(isUrlAllowed(`https://${host}.evil.com/`, [host], [])).toBe(false);
    }
  });

  it('refuses an address no entry of a non-empty allow list covers', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 3000 + i);
      const allow = Array.from({ length: int(rnd, 1, 3) }, () => entry(rnd));
      const url = `https://zzz-${int(rnd, 0, 9999)}.invalid${pick(rnd, PATHS)}`;

      expect({ allow, url, allowed: isUrlAllowed(url, allow, []) }).toEqual({ allow, url, allowed: false });
    }
  });

  it('never reaches a dangerous scheme, whatever the lists say', () => {
    for (const url of DANGEROUS) {
      expect(isUrlAllowed(url, [], [])).toBe(false);
      expect(isUrlAllowed(url, [url, 'example.com'], [])).toBe(false);
      expect(isUrlAllowed(url, [normalizeSiteEntry(url)], [])).toBe(false);
      expect(isUrlAllowed(url.toUpperCase(), [], [])).toBe(false);
      expect(isUrlAllowed(` ${url} `, [], [])).toBe(false);
    }
  });

  it('gives the same answer whatever the order of the lists and however often an entry is repeated', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 4000 + i);
      const url = address(rnd);
      const allow = Array.from({ length: int(rnd, 0, 3) }, () => entry(rnd));
      const deny = Array.from({ length: int(rnd, 0, 3) }, () => entry(rnd));
      const answer = isUrlAllowed(url, allow, deny);

      const shuffled = (list: string[]) => [...list].reverse().concat(list);
      expect(isUrlAllowed(url, shuffled(allow), shuffled(deny))).toBe(answer);
      expect(isUrlAllowed(url, [...allow].sort(), [...deny].sort())).toBe(answer);
    }
  });

  it('reads an address the same however it is capitalised', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 5000 + i);
      const url = address(rnd);
      const allow = Array.from({ length: int(rnd, 0, 2) }, () => entry(rnd));
      const deny = Array.from({ length: int(rnd, 0, 2) }, () => entry(rnd));

      expect(isUrlAllowed(url.toUpperCase(), allow, deny)).toBe(isUrlAllowed(url, allow, deny));
    }
  });

  it('refuses an address that is not one, once a list has a say', () => {
    for (const notAUrl of ['', '   ', 'not a url', 'http://', '://example.com', 'example.com']) {
      expect(isUrlAllowed(notAUrl, ['example.com'], [])).toBe(false);
      expect(isUrlAllowed(notAUrl, [], ['example.com'])).toBe(false);
    }
  });

  it('leaves about:blank reachable whatever the lists say', () => {
    expect(isUrlAllowed('about:blank', [], [])).toBe(true);
    expect(isUrlAllowed('about:blank', ['example.com'], [])).toBe(true);
    expect(isUrlAllowed('about:blank', [], ['example.com'])).toBe(true);
  });
});

type Tab = Partial<Pick<chrome.tabs.Tab, 'id' | 'openerTabId' | 'discarded'>>;

describe('the tab a click opened', () => {
  it('adopts only a tab that was not there before, that the clicked tab opened', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 6000 + i);
      const clicked = int(rnd, 1, 3);
      const initial = new Set([1, 2, 3]);
      // a tab has one id: the ids of the tabs open after the click are all different
      const ids = Array.from({ length: int(rnd, 0, 6) }, () => int(rnd, 4, 30));
      const tabs: Tab[] = [...new Set(ids)].map(id => ({
        id,
        openerTabId: rnd() < 0.3 ? undefined : int(rnd, 0, 4),
        discarded: rnd() < 0.25,
      }));

      const added = tabs.filter(tab => tab.id !== undefined && !initial.has(tab.id) && !tab.discarded);
      const opened = added.filter(tab => tab.openerTabId === clicked);
      const picked = pickOpenedTab(tabs, initial, clicked);

      // never a tab that was there before, never one the browser put to sleep
      if (picked !== undefined) {
        expect(initial.has(picked)).toBe(false);
        expect(tabs.find(tab => tab.id === picked)?.discarded).toBe(false);
      }
      // the clicked tab's own new tabs win, and the last of them is the one
      if (opened.length > 0) expect(picked).toBe(opened[opened.length - 1].id);
      // without one, a lone new tab is the only one that can be told to be it
      else expect(picked).toBe(added.length === 1 ? added[0].id : undefined);
    }
  });

  it('never adopts a tab the browser put to sleep and brought back under a new id', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 7000 + i);
      const clicked = 2;
      const initial = new Set([1, 2]);
      // the sleeping tab comes back as id 7, discarded, opened by the clicked tab
      const tabs: Tab[] = [
        { id: 1 },
        { id: 2 },
        { id: 7, openerTabId: clicked, discarded: true },
        ...(rnd() < 0.5 ? [{ id: 8, openerTabId: undefined, discarded: false } as Tab] : []),
      ];

      const picked = pickOpenedTab(tabs, initial, clicked);
      expect(picked).not.toBe(7);
      // with no other new tab there is nothing to adopt
      if (tabs.length === 3) expect(picked).toBeUndefined();
    }
  });

  it('never adopts a tab that was already open, whatever opened it', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 8000 + i);
      const clicked = 1;
      const initial = new Set([1, 2, 3]);
      const tabs: Tab[] = [{ id: 1 }, { id: 2, openerTabId: clicked }, { id: 3, openerTabId: clicked }];
      // whatever else comes and goes in the browser
      if (rnd() < 0.5) tabs.push({ id: 4, openerTabId: undefined, discarded: true });

      expect(pickOpenedTab(tabs, initial, clicked)).toBeUndefined();
    }
  });

  it('says nothing when two new tabs cannot be told apart', () => {
    const initial = new Set([1]);
    expect(pickOpenedTab([{ id: 1 }, { id: 2 }, { id: 3 }], initial, 1)).toBeUndefined();
    expect(pickOpenedTab([{ id: 1 }], initial, 1)).toBeUndefined();
    expect(pickOpenedTab([], initial, 1)).toBeUndefined();
    // the last tab the clicked tab opened is the one, among several
    expect(pickOpenedTab([{ id: 1 }, { id: 2, openerTabId: 1 }, { id: 3, openerTabId: 1 }], initial, 1)).toBe(3);
  });
});
