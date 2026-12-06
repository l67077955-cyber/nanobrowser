import { describe, it, expect } from 'vitest';
import { DOMElementNode, DOMTextNode } from '@src/background/browser/dom/views';
import { identityKeys, identityOf, PendingClickTracker, PENDING_CLICK_REASON } from '../elementIdentity';

/**
 * A control is known by what it reads, not by the number it carried this step, and a click whose result the
 * page has not shown yet is not repeated (87daf98).
 *
 * An element that reads nothing is known by its place alone, numbers and all: that is what the code does, and
 * a re-render that shifts the numbers on the way to it gives such an element another name. Nothing here
 * asserts that such an element keeps its name.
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

const TAGS = ['div', 'ul', 'li', 'form', 'span', 'section', 'table', 'tr', 'td'];
const LABELS = ['Submit Reply', 'Cancel', 'Send', 'Buy now', 'OK', 'Add to cart', 'Sign in', 'Delete'];
const URLS = ['https://example.com/ticket/1', 'https://example.com/ticket/1#step-2', 'https://shop.test/cart'];

function el(tagName: string, xpath: string, attributes: Record<string, string> = {}, text = '') {
  const node = new DOMElementNode({
    tagName,
    xpath,
    attributes,
    children: text ? [new DOMTextNode(text, true)] : [],
    isVisible: true,
    isInteractive: true,
    highlightIndex: 1,
  });
  node.children.forEach(child => (child.parent = node));
  return node;
}

/** a path from the root to the element, with a number on some of the steps */
function path(rnd: () => number): string {
  return ['html', 'body', ...Array.from({ length: int(rnd, 1, 5) }, () => pick(rnd, TAGS))]
    .map(tag => (rnd() < 0.6 ? `${tag}[${int(rnd, 1, 9)}]` : tag))
    .join('/');
}

/** the same path with other numbers on every step that has one */
function renumbered(xpath: string, rnd: () => number): string {
  return xpath.replace(/\[(\d+)\]/g, () => `[${int(rnd, 1, 99)}]`);
}

describe('the name an element keeps across steps', () => {
  it('keeps the name of an element that reads something, whatever the numbers on the way to it', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + i);
      const url = pick(rnd, URLS);
      const xpath = path(rnd);
      const text = pick(rnd, LABELS);
      const attributes: Record<string, string> = rnd() < 0.3 ? { href: '/next' } : {};

      const before = el('button', xpath, attributes, text);
      const after = el('button', renumbered(xpath, rnd), attributes, text);
      // the same button, another number in a later step, another index in the selector map
      after.highlightIndex = int(rnd, 100, 900);

      expect(identityOf(after, url)).toBe(identityOf(before, url));
      // the name it keeps is the one that reads; the name of its place is left behind with the numbers
      expect(identityKeys(after, url)[1]).toBe(identityKeys(before, url)[1]);
    }
  });

  it('tells two elements that read differently apart, on the same page and on another', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 1000 + i);
      const url = pick(rnd, URLS);
      const xpath = path(rnd);
      const [one, other] = [pick(rnd, LABELS), pick(rnd, LABELS)];
      if (one === other) continue;

      const a = el('button', xpath, {}, one);
      const b = el('button', xpath, {}, other);
      expect(identityOf(a, url)).not.toBe(identityOf(b, url));

      // the same words on another page are another element: a hash-routed app shows its pages under one path
      const elsewhere = el('button', xpath, {}, one);
      expect(identityOf(elsewhere, 'https://example.com/ticket/1#step-3')).not.toBe(
        identityOf(a, 'https://example.com/ticket/1#step-2'),
      );
    }
  });

  it('tells two elements that read the same apart by where they are, when they link elsewhere', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 2000 + i);
      const url = pick(rnd, URLS);
      const text = pick(rnd, LABELS);
      const xpath = path(rnd);

      const one = el('a', xpath, { href: '/one' }, text);
      const other = el('a', renumbered(xpath, rnd), { href: '/two' }, text);
      expect(identityOf(one, url)).not.toBe(identityOf(other, url));
    }
  });

  it('says nothing about an element it does not know', () => {
    expect(identityOf(undefined, URLS[0])).toBeNull();
    expect(identityKeys(undefined, URLS[0])).toEqual([]);
    // an address that is not one is kept as it is
    expect(identityOf(el('button', 'html/body/button', {}, 'Send'), 'not a url')).toBeTruthy();
  });
});

describe('a click whose result the page has not shown yet', () => {
  it('refuses the control for as many steps as the mark holds, then lets it be acted on again', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 3000 + i);
      const steps = int(rnd, 1, 6);
      const url = pick(rnd, URLS);
      const xpath = path(rnd);
      const node = el('button', xpath, {}, pick(rnd, LABELS));
      const tracker = new PendingClickTracker(steps);

      expect(tracker.reason(node, url)).toBeNull();
      tracker.mark(node, url);
      expect(tracker.reason(node, url)).toBe(PENDING_CLICK_REASON);

      for (let age = 1; age <= steps; age++) {
        tracker.age();
        expect({ age, steps, reason: tracker.reason(node, url) }).toEqual({
          age,
          steps,
          reason: age < steps ? PENDING_CLICK_REASON : null,
        });
      }
      // and it stays free
      tracker.age();
      expect(tracker.reason(node, url)).toBeNull();
    }
  });

  it('keeps refusing the control when the page renumbers it, and when its click is marked again', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 4000 + i);
      const steps = int(rnd, 2, 5);
      const url = pick(rnd, URLS);
      const xpath = path(rnd);
      const text = pick(rnd, LABELS);
      const tracker = new PendingClickTracker(steps);
      tracker.mark(el('button', xpath, {}, text), url);

      // the page re-rendered: another number on every step, another index
      const renumberedNode = el('button', renumbered(xpath, rnd), {}, text);
      renumberedNode.highlightIndex = int(rnd, 100, 900);
      expect(tracker.reason(renumberedNode, url)).toBe(PENDING_CLICK_REASON);

      // aged once, then clicked again: the mark holds for the full count again
      tracker.age();
      tracker.mark(renumberedNode, url);
      for (let age = 1; age < steps; age++) {
        tracker.age();
        expect(tracker.reason(renumberedNode, url)).toBe(PENDING_CLICK_REASON);
      }
      tracker.age();
      expect(tracker.reason(renumberedNode, url)).toBeNull();
    }
  });

  it('says nothing about another control, about an element it does not know, or after a reset', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 5000 + i);
      const url = pick(rnd, URLS);
      const xpath = path(rnd);
      const [one, other] = [pick(rnd, LABELS), pick(rnd, LABELS)];
      if (one === other) continue;
      const tracker = new PendingClickTracker(int(rnd, 1, 4));
      const marked = el('button', xpath, {}, one);
      const unmarked = el('button', renumbered(xpath, rnd), {}, other);

      tracker.mark(marked, url);
      tracker.mark(undefined, url);
      expect(tracker.reason(unmarked, url)).toBeNull();
      expect(tracker.reason(undefined, url)).toBeNull();
      expect(tracker.reason(marked, url)).toBe(PENDING_CLICK_REASON);

      tracker.reset();
      expect(tracker.reason(marked, url)).toBeNull();
    }
  });
});
