import { describe, it, expect } from 'vitest';
import { withoutIndexes } from '../executor';

/**
 * "[92]" in an older plan now points at some other element, so the numbers are dropped and the words kept
 * (b5cf7a0). The property is the whole rule: every form an index takes goes, and nothing else changes.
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

const ITERATIONS = 400;
const BASE_SEED = 20261206;

/** words that hold no index: no bracket, no parenthesis, no digit */
const WORDS = [
  'Click',
  'the',
  'Submit',
  'button',
  'then',
  'wait',
  'for',
  'the',
  'page',
  'to',
  'settle',
  'and',
  'read',
  'the',
  'result',
  'carefully',
  'before',
  'sending',
  'anything',
  'again',
];

/** every form an index takes in a plan, each with the space a writer leaves before it */
const INDEX_FORMS = [
  (n: number) => ` [${n}]`,
  (n: number) => ` (index [${n}])`,
  (n: number) => ` ([${n}])`,
  (n: number) => ` index [${n}]`,
  (n: number) => ` at index [${n}]`,
  (n: number) => ` at [${n}]`,
  (n: number) => ` INDEX [${n}]`,
  (n: number) => ` (INDEX [${n}])`,
  (n: number) => `  [${n}]`,
  (n: number) => `\t[${n}]`,
];

/** what looks like an index and is not one */
const NEAR_MISSES = [
  ' [1a]',
  ' []',
  ' [12',
  ' 12]',
  ' (index 12)',
  ' index 12',
  ' at index 12',
  ' (12)',
  ' [1 2]',
  ' [12 ]',
];

describe('a plan with its indexes taken out', () => {
  it('drops every index and keeps every word, in order', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + i);
      const words: string[] = [];
      const parts: string[] = [];
      for (let k = 0; k < int(rnd, 1, 12); k++) {
        const word = pick(rnd, WORDS);
        words.push(word);
        parts.push(word);
        if (rnd() < 0.45) parts.push(pick(rnd, INDEX_FORMS)(int(rnd, 0, 9999)));
      }
      const text = parts.join(' ');

      expect(withoutIndexes(text)).toBe(words.join(' '));
      expect(withoutIndexes(text)).not.toMatch(/\[\d+\]/);
    }
  });

  it('leaves text that holds no index exactly as it is, near misses included', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 1000 + i);
      const text = Array.from({ length: int(rnd, 1, 10) }, () =>
        rnd() < 0.4 ? pick(rnd, NEAR_MISSES) : ` ${pick(rnd, WORDS)}`,
      ).join('');

      expect(withoutIndexes(text)).toBe(text);
    }
  });

  it('takes out what it leaves nothing of, and does nothing the second time', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 2000 + i);
      const text = Array.from(
        { length: int(rnd, 1, 8) },
        () => `${pick(rnd, WORDS)}${pick(rnd, INDEX_FORMS)(int(rnd, 0, 99))}`,
      ).join(' ');

      const once = withoutIndexes(text);
      expect(withoutIndexes(once)).toBe(once);
      expect(once).not.toMatch(/\[\d+\]/);
      // an index on its own leaves nothing
      expect(withoutIndexes(pick(rnd, INDEX_FORMS)(int(rnd, 0, 99)).trim())).toBe('');
    }
  });
});
