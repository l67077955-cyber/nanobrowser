import { describe, it, expect, vi } from 'vitest';

vi.mock('@src/background/log', () => ({ createLogger: () => ({ info: vi.fn(), warning: vi.fn() }) }));

import { repairJsonString } from '../utils';
import { extractJsonFromModelOutput, escapeStrayQuotes } from '../agent/messages/utils';

/**
 * The JSON a model sends back, repaired and extracted: two fixes that each recovered one way a model
 * mangles its output.
 *
 * `repairJsonString` puts back the "action" key a model left out (9a3350c) and the colon it replaced with
 * attributes (9ccf61e); `extractJsonFromModelOutput` (0d2f9a1) takes the JSON out of whatever the model
 * wrapped it in, and `escapeStrayQuotes` (ad5c384) the quotes it left unescaped inside a value.
 *
 * The generator makes values out of the characters that break these: quotes, braces, brackets, colons,
 * commas, backslashes, line breaks and the attribute text itself.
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

const ITERATIONS = 150;
const BASE_SEED = 20261206;

/** the characters that break a repair: a quote, a brace, a separator, the attribute text a model writes */
const TRICKY = [
  '"',
  '{',
  '}',
  '[',
  ']',
  ',',
  ':',
  '\\',
  '\n',
  'a',
  'b',
  ' ',
  'string="false">',
  '提示',
  '/',
  "'",
  '1-1 of 1',
];

function trickyText(rnd: () => number): string {
  return Array.from({ length: int(rnd, 1, 8) }, () => pick(rnd, TRICKY)).join('');
}

/** the same, as a model writes it inside a JSON string: a quote, a backslash or a line break there is not JSON */
function rawText(rnd: () => number): string {
  return trickyText(rnd).replace(/["\\\n\r]/g, '');
}

/** what the navigator answers with: a state it describes and the actions it chose */
function navigatorOutput(rnd: () => number) {
  const current_state = {
    memory: trickyText(rnd),
    next_goal: trickyText(rnd),
    evaluation_previous_goal: trickyText(rnd),
  };
  const action = [
    { click_element: { intent: trickyText(rnd), index: int(rnd, 0, 99) } },
    ...(rnd() < 0.5 ? [{ done: { text: trickyText(rnd) } }] : []),
  ];
  return { current_state, action };
}

/** the three ways a model was seen to mangle it (utils.ts:32, :67, :108) */
function corruptions(output: ReturnType<typeof navigatorOutput>): Record<string, string> {
  const state = JSON.stringify(output.current_state);
  const actions = JSON.stringify(output.action);
  return {
    'left the action key out': `{"current_state": ${state}, ${actions}}`,
    'wrapped the action key in an object': `{"current_state": ${state}, {"action": ${actions}}]}`,
    'wrote attributes where the colon goes': `{"current_state": ${state}, "action" string="false">${actions}}`,
  };
}

/** what the planner answers with */
function plan(rnd: () => number) {
  return {
    observation: trickyText(rnd),
    done: rnd() < 0.5,
    next_steps: trickyText(rnd),
    // a markdown answer that holds a code block of its own: the block is not the output
    final_answer:
      rnd() < 0.5 ? '# Done\n```python\nverify(key, {"sig": sig})\n```\n' + trickyText(rnd) : trickyText(rnd),
  };
}

/** every way a model was seen to wrap its output (messages/utils.ts:49) */
const DECORATIONS: Record<string, (json: string) => string> = {
  plain: json => json,
  'a code block with a language tag': json => '```json\n' + json + '\n```',
  'a code block inside a code block': json => '```\n```json\n' + json + '\n```\n```',
  'a tag it made up': json => '<planner_output>\n' + json + '\n</planner_output>',
  'prose before and after': json => 'Sure, here is the plan:\n' + json + '\nHope that helps.',
};

describe('repairing the JSON a model sends', () => {
  it('leaves well-formed output as it is, whatever the values hold', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + i);
      const output = navigatorOutput(rnd);
      const fine = `{"current_state": ${JSON.stringify(output.current_state)}, "action": ${JSON.stringify(output.action)}}`;

      expect(JSON.parse(repairJsonString(fine))).toEqual(output);
    }
  });

  it('recovers each way a model was seen to mangle it, whatever the values hold', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 1000 + i);
      const output = navigatorOutput(rnd);

      for (const [name, broken] of Object.entries(corruptions(output))) {
        expect({ name, repaired: JSON.parse(repairJsonString(broken)) }).toEqual({ name, repaired: output });
      }
    }
  });

  it('gives back what it cannot repair rather than throwing', () => {
    const hopeless = 'not json at all {';
    expect(repairJsonString(hopeless)).toBe(hopeless);
  });
});

describe('extracting the JSON a model sends', () => {
  it('finds the plan under every wrapping a model was seen to add', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 2000 + i);
      const value = plan(rnd);
      const json = JSON.stringify(value);

      for (const [name, decorate] of Object.entries(DECORATIONS)) {
        expect({ name, extracted: extractJsonFromModelOutput(decorate(json)) }).toEqual({ name, extracted: value });
      }
    }
  });

  it('finds the plan when a value holds a quote the model did not escape', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 3000 + i);
      const before = rawText(rnd);
      let after = rawText(rnd);
      const answer = rawText(rnd);
      // The escaper tells the text of a value from the end of it by what follows a quote, and a `}` there is
      // what the end of the object looks like: the quote before it is taken for the end of the value and the
      // rest of the output is read as structure. That one shape is not generated here; everything else is.
      if (/^\s*}/.test(after)) after = `x${after}`;
      const value = { observation: `${before} "1-1 of 1" ${after}`, done: false, final_answer: answer };
      // the text as the model wrote it: the quotes inside the value are raw
      const json = `{"observation": "${before} "1-1 of 1" ${after}", "done": false, "final_answer": "${answer}"}`;

      for (const [name, decorate] of Object.entries(DECORATIONS)) {
        expect({ name, extracted: extractJsonFromModelOutput(decorate(json)) }).toEqual({ name, extracted: value });
      }
    }
  });

  it('says the output could not be read when there is no JSON in it', () => {
    expect(() => extractJsonFromModelOutput('I could not do it.')).toThrow(/Could not manually extract JSON/);
  });
});

describe('escaping the quotes a model left raw', () => {
  it('makes the one defect it exists for parse, and only that quote changes', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 4000 + i);
      const text = rawText(rnd);
      const value = { observation: `${text} "1-1 of 1"`, done: false };

      expect(JSON.parse(escapeStrayQuotes(`{"observation": "${text} "1-1 of 1"", "done": false}`))).toEqual(value);
    }
  });

  /**
   * Not a property of the function: it decides a quote ends a value by what follows, and a key that starts
   * with a digit is not one it knows (`{"a":"x","1b":2}` comes back broken). It is only reached when the
   * output already failed to parse, so nothing that parses is ever put through it.
   */
  it('leaves output that parses alone, for the keys a model writes', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 5000 + i);
      const json = JSON.stringify({
        observation: trickyText(rnd),
        done: rnd() < 0.5,
        next_steps: trickyText(rnd),
        [pick(rnd, ['final_answer', 'memory', 'next_goal', 'evaluation_previous_goal'])]: trickyText(rnd),
      });

      expect(JSON.parse(escapeStrayQuotes(json))).toEqual(JSON.parse(json));
    }
  });
});
