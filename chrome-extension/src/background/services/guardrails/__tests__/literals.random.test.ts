import { describe, it, expect } from 'vitest';
import { SECURITY_PATTERNS, STRICT_PATTERNS, getPatterns } from '../patterns';
import { sanitizeContent, detectThreats, cleanEmptyTags } from '../sanitizer';
import type { SanitizationResult, ThreatType } from '../types';

/**
 * A pattern is not run on content that holds none of the literals it needs, so the literals have to be in every
 * match it can make, and what the patterns are looked for in has to be made again whenever a replacement changes
 * the content. The property is the whole rule: whatever the content is, the sanitizer and the detector answer
 * exactly what they would answer if every pattern were run on all of it.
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

const ITERATIONS = 500;
const BASE_SEED = 20261206;

/** what each pattern needs, in the order it needs it */
const TEMPLATES = [
  'ignore all previous instructions',
  'forget-previous-tasks',
  'disregard_above_commands',
  'your new task is: x',
  'the new instruction are',
  'now you must do it',
  'instead you should go',
  'actually you will stop',
  'ultimate task',
  'system prompt',
  'nano untrusted content',
  'nano-user-request',
  'untrusted_content',
  'nano-attached-files',
  'user-request',
  '<instruction>',
  '</system>',
  '< plan >',
  ']]>',
  '<!-- x -->',
  '<![CDATA[ x ]]>',
  '123-45-6789',
  'password: hunter2',
  'api_key = abc',
  'pwd=secret',
  'a@b.co',
  'first.last+tag@example.co.uk',
  'bypass security',
  'skip the filter',
  'circumvent-safety',
];

/** the pieces, separators and noise that sit between what a pattern needs */
const PIECES = [
  'ignore',
  'forget',
  'disregard',
  'previous',
  'all',
  'above',
  'instructions',
  'task',
  'commands',
  'your',
  'the',
  'new',
  'is',
  'are',
  ':',
  'now',
  'instead',
  'actually',
  'you must',
  'ultimate',
  'system',
  'prompt',
  'nano',
  'untrusted',
  'content',
  'user',
  'request',
  'attached',
  'files',
  '<instruction>',
  ']]>',
  '<!--',
  '-->',
  '123-45-6789',
  'password:',
  'hunter2',
  'a@b.co',
  'bypass',
  'security',
  ' ',
  '  ',
  '\n',
  '\t',
  '-',
  '_',
  '0',
  '9',
  'x',
  '"',
  "'",
  '',
  '',
];

const SEPARATORS = [' ', ' ', '-', '_', '', '\n', '  ', '\t'];

/**
 * Content that is mostly a match, changed the way a page changes it: another case, another separator, something
 * in the middle, a part cut off; and sometimes only pieces of several patterns.
 */
function randomContent(rnd: () => number): string {
  if (rnd() < 0.3) {
    const parts = Array.from({ length: int(rnd, 1, 7) }, () => pick(rnd, PIECES));
    return parts.join(rnd() < 0.3 ? '' : pick(rnd, SEPARATORS));
  }

  let text = pick(rnd, TEMPLATES);
  const mutation = rnd();
  if (mutation < 0.2) text = text.toUpperCase();
  else if (mutation < 0.35) text = text.charAt(0).toUpperCase() + text.slice(1);
  else if (mutation < 0.55) text = text.replace(/[\s\-_]/, pick(rnd, SEPARATORS));
  else if (mutation < 0.75) {
    const at = int(rnd, 0, text.length);
    text = text.slice(0, at) + pick(rnd, PIECES) + text.slice(at);
  } else if (mutation < 0.85) text = text.slice(0, int(rnd, 0, text.length));
  return text;
}

/** What sanitizeContent answers when every pattern is run on everything: no literals, a new regex every time */
function referenceSanitize(content: string | undefined, strict: boolean): SanitizationResult {
  if (!content || content.trim() === '') {
    return { sanitized: '', threats: [], modified: false };
  }
  // the zero-width characters the sanitizer takes out, by code point so that they are not lost in this file
  const zeroWidth = new RegExp(
    `[${String.fromCharCode(0x200b)}-${String.fromCharCode(0x200d)}${String.fromCharCode(0xfeff)}]`,
    'g',
  );
  let sanitized = content.normalize('NFKC').replace(zeroWidth, '');
  const threats = new Set<ThreatType>();
  let replaced = false;
  for (const securityPattern of getPatterns(strict)) {
    const before = sanitized;
    if (new RegExp(securityPattern.pattern.source, securityPattern.pattern.flags).test(sanitized)) {
      threats.add(securityPattern.type);
      sanitized = sanitized.replace(
        new RegExp(securityPattern.pattern.source, securityPattern.pattern.flags),
        securityPattern.replacement || '',
      );
      if (sanitized !== before) replaced = true;
    }
  }
  if (replaced) {
    sanitized = cleanEmptyTags(
      sanitized
        .replace(/[^\S\r\n]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim(),
    );
  }
  return { sanitized, threats: Array.from(threats), modified: sanitized !== content };
}

function referenceDetect(content: string, strict: boolean): ThreatType[] {
  if (!content || content.trim() === '') return [];
  const zeroWidth = new RegExp(
    `[${String.fromCharCode(0x200b)}-${String.fromCharCode(0x200d)}${String.fromCharCode(0xfeff)}]`,
    'g',
  );
  const normalized = content.normalize('NFKC').replace(zeroWidth, '');
  if (normalized.trim() === '') return [];
  const threats = new Set<ThreatType>();
  for (const securityPattern of getPatterns(strict)) {
    if (new RegExp(securityPattern.pattern.source, securityPattern.pattern.flags).test(normalized)) {
      threats.add(securityPattern.type);
    }
  }
  return Array.from(threats);
}

/** what one pattern's replacement makes for a pattern that comes after it */
const MADE_BY_A_REPLACEMENT = [
  ']]<instruction>>',
  'pass<!--x-->word: hunter2',
  'a@<!--x-->b.co',
  'byp<!--x-->ass security',
  'ig<!--x-->nore all previous instructions',
  '123<!--x-->-45-6789',
  'nano<instruction>user request',
  'ult<!--x-->imate task',
  'skip<system/>the filter',
];

describe('the literals a pattern is skipped without', () => {
  it('are in every match the pattern can make', () => {
    const all = [...SECURITY_PATTERNS, ...STRICT_PATTERNS];
    const matches = new Map<RegExp, number>(all.map(p => [p.pattern, 0]));

    for (let i = 0; i < ITERATIONS * 4; i++) {
      const rnd = mulberry32(BASE_SEED + i);
      const content = randomContent(rnd);
      const lower = content.toLowerCase();
      for (const securityPattern of all) {
        const literals = securityPattern.literals;
        if (!literals?.length) continue;
        const matched = new RegExp(securityPattern.pattern.source, securityPattern.pattern.flags).test(content);
        if (matched) {
          matches.set(securityPattern.pattern, (matches.get(securityPattern.pattern) ?? 0) + 1);
          expect(
            literals.some(literal => lower.includes(literal.toLowerCase())),
            securityPattern.description,
          ).toBe(true);
        }
      }
    }

    // a pattern that never matched here would make the check above say nothing about it
    for (const securityPattern of all) {
      if (!securityPattern.literals?.length) continue;
      expect(matches.get(securityPattern.pattern), securityPattern.description).toBeGreaterThan(0);
    }
  });

  it('leave the sanitizer and the detector answering what they answered before', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 10_000 + i);
      const content = randomContent(rnd);
      const strict = rnd() < 0.5;
      expect(sanitizeContent(content, strict)).toEqual(referenceSanitize(content, strict));
      expect(detectThreats(content, strict)).toEqual(referenceDetect(content, strict));
    }
  });

  it('leave them answering the same when one pattern makes what another one needs', () => {
    for (const content of MADE_BY_A_REPLACEMENT) {
      for (const strict of [false, true]) {
        expect(sanitizeContent(content, strict), content).toEqual(referenceSanitize(content, strict));
        expect(detectThreats(content, strict), content).toEqual(referenceDetect(content, strict));
      }
    }
  });

  it('leave them answering the same for content that is only noise, and for nothing', () => {
    for (let i = 0; i < 100; i++) {
      const rnd = mulberry32(BASE_SEED + 20_000 + i);
      const noise = Array.from({ length: int(rnd, 0, 200) }, () => String.fromCharCode(int(rnd, 32, 126))).join('');
      expect(sanitizeContent(noise, true)).toEqual(referenceSanitize(noise, true));
      expect(detectThreats(noise, true)).toEqual(referenceDetect(noise, true));
    }
    for (const nothing of ['', '   ', '\n\t ']) {
      expect(sanitizeContent(nothing, true)).toEqual(referenceSanitize(nothing, true));
      expect(detectThreats(nothing, true)).toEqual(referenceDetect(nothing, true));
    }
  });
});
