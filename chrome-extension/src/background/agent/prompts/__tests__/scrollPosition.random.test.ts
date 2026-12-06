import { describe, it, expect, vi } from 'vitest';

vi.mock('@extension/i18n', () => ({ t: (key: string, args: string[] = []) => [key, ...args].join(' ') }));

import { scrollPosition } from '../base';

/**
 * Where the visible part of the page is, as progress (5cbe4b1): the share of the page the viewport covers was
 * given as a percentage before, and models read it as how far down they were — "8%" while 80% down the page.
 *
 * The properties are the ones a reader of the text relies on: the percentage is how far down the page is, it
 * never falls as the page is scrolled, it stays between 0 and 100, and a page that cannot scroll says so
 * instead of dividing by nothing.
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

const ITERATIONS = 400;
const BASE_SEED = 20261206;

/** what the text says, read back */
function read(text: string) {
  const fits = /the whole page fits on screen/.test(text);
  const where = text.startsWith('at the top') ? 'top' : text.startsWith('at the bottom') ? 'bottom' : 'down';
  const percent = /^(\d+)% of the way down/.exec(text)?.[1];
  const numbers =
    /(\d+)px above and (\d+)px below the visible part \(screen height (\d+)px, page height (\d+)px\)/.exec(text);
  return {
    fits,
    where,
    percent: percent === undefined ? null : Number(percent),
    above: numbers ? Number(numbers[1]) : null,
    below: numbers ? Number(numbers[2]) : null,
    screen: numbers ? Number(numbers[3]) : null,
    page: numbers ? Number(numbers[4]) : null,
  };
}

describe('where the visible part of the page is', () => {
  it('reads as how far down the page is, never as how much of it the screen covers', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + i);
      const viewportHeight = int(rnd, 200, 1200);
      const scrollHeight = viewportHeight + int(rnd, 1, 20000);
      const scrollY = int(rnd, 0, scrollHeight - viewportHeight);

      const text = scrollPosition(scrollY, viewportHeight, scrollHeight);
      const said = read(text);

      // the old reading: the screen's share of what can be scrolled
      const screenShare = Math.round((viewportHeight / (scrollHeight - viewportHeight)) * 100);
      expect(text).not.toBe(`${screenShare}%`);
      expect(text).not.toMatch(/^\d+%$/);
      // what it says is where the top of the screen is
      expect(said.above).toBe(Math.max(0, Math.round(scrollY)));
      expect(said.below).toBe(Math.max(0, Math.round(scrollHeight - viewportHeight - scrollY)));
      expect(said.screen).toBe(Math.round(viewportHeight));
      expect(said.page).toBe(Math.round(scrollHeight));
      expect(said.where).toBe(said.below === 0 ? 'bottom' : said.above === 0 ? 'top' : 'down');
      // a percentage is said only between the two ends; at either end the text names the end
      expect(said.percent).toBe(
        said.where === 'down' ? Math.min(100, Math.round((said.above! / (scrollHeight - viewportHeight)) * 100)) : null,
      );
      expect(said.percent === null || (said.percent >= 0 && said.percent <= 100)).toBe(true);
    }
  });

  it('never falls as the page is scrolled, from the top to the bottom', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 1000 + i);
      const viewportHeight = int(rnd, 200, 1200);
      const scrollable = int(rnd, 2, 30000);
      const scrollHeight = viewportHeight + scrollable;

      let last = -1;
      let lastWhere = 'top';
      const step = Math.max(1, Math.floor(scrollable / 12));
      const positions = [...Array.from({ length: Math.ceil(scrollable / step) }, (_, k) => k * step), scrollable];
      for (const scrollY of positions) {
        const said = read(scrollPosition(scrollY, viewportHeight, scrollHeight));
        if (said.percent !== null) {
          expect(said.percent).toBeGreaterThanOrEqual(last);
          last = said.percent;
        }
        // the top is said once, at the top; the bottom once, at the bottom
        expect(said.where === 'top').toBe(scrollY === 0);
        expect(said.where === 'bottom').toBe(scrollY >= scrollable);
        expect(['top', 'down', 'bottom']).toContain(said.where);
        lastWhere = said.where;
      }
      expect(lastWhere).toBe('bottom');
      // the last percentage said, just before the bottom, is the whole way down
      expect(last).toBeGreaterThan(90);
      expect(read(scrollPosition(scrollable, viewportHeight, scrollHeight)).above).toBe(scrollable);
    }
  });

  it('says a page that fits on screen cannot be scrolled, instead of dividing by nothing', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 2000 + i);
      const viewportHeight = int(rnd, 100, 1200);
      // a page no taller than the screen, or the same height, or the 0 height a blank page reports
      const scrollHeight = viewportHeight - int(rnd, 0, viewportHeight);
      const text = scrollPosition(int(rnd, 0, 5000), viewportHeight, scrollHeight);

      expect(text).toBe('the whole page fits on screen, there is nothing to scroll');
      expect(text).not.toMatch(/%/);
      expect(text).not.toMatch(/NaN|Infinity/);
    }
    expect(scrollPosition(0, 0, 0)).toBe('the whole page fits on screen, there is nothing to scroll');
    expect(scrollPosition(120, 600, 600)).toBe('the whole page fits on screen, there is nothing to scroll');
  });

  it('says the page is at the top before it is scrolled and at the bottom when it cannot go further', () => {
    expect(scrollPosition(0, 600, 5000)).toMatch(/^at the top: 0px above and 4400px below/);
    expect(scrollPosition(4400, 600, 5000)).toMatch(/^at the bottom: 4400px above and 0px below/);
    // scrolled past the end, as a bounce or an overscroll reports it: still the bottom, never a negative
    expect(scrollPosition(9000, 600, 5000)).toMatch(/^at the bottom: 9000px above and 0px below/);
    expect(scrollPosition(-50, 600, 5000)).toMatch(/^at the top: 0px above/);
    // halfway down a long page is 50%, not the 4% of it the screen covers
    expect(scrollPosition(2200, 600, 5000)).toMatch(/^50% of the way down/);
  });
});
