import { describe, it, expect, vi } from 'vitest';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { AgentContext } from '../../types';
import { ActionBuilder, buildDynamicActionSchema } from '../builder';

vi.mock('@extension/i18n', () => ({ t: (key: string) => key }));

/**
 * One item of a navigator's action list names one action (fd84c27): before, every key was optional and
 * unknown keys were stripped, so `{}` and `{"action": [...]}` passed the schema and only failed when run.
 *
 * The property is the whole rule, over random action sets and random items: an item is taken if and only if
 * it names exactly one action of the set with arguments that action accepts, and what comes out holds that
 * action alone.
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

const allActions = new ActionBuilder({} as AgentContext, {} as BaseChatModel, null).buildDefaultActions();

/** argument shapes a model sends: some an action takes, some it does not, some not an object at all */
const ARGUMENTS = [
  {},
  { intent: 'Open the keys' },
  { intent: 'Open the keys', index: 3 },
  { index: 3 },
  { intent: 'Type the name', index: 3, text: 'Acme' },
  { text: 'Acme' },
  { url: 'https://example.com' },
  { intent: 'Open the keys', index: 'three' },
  { intent: 5 },
  'click_element',
  42,
  true,
  [],
  null,
];

describe('an item of an action list', () => {
  it('is taken if and only if it names one action of the set, with arguments that action takes', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + i);
      // a random set of 1-3 actions, no two under one name
      const set = new Map<string, (typeof allActions)[number]>();
      for (let k = 0; k < int(rnd, 1, 3); k++) {
        const action = pick(rnd, allActions);
        set.set(action.name(), action);
      }
      const actions = [...set.values()];
      const schema = buildDynamicActionSchema(actions);

      const item: Record<string, unknown> = {};
      for (const action of actions) {
        const roll = rnd();
        if (roll < 0.3) continue; // the model left the key out
        if (roll < 0.45)
          item[action.name()] = null; // the null some models fill the other keys with
        else if (roll < 0.5) item[action.name()] = undefined;
        else item[action.name()] = pick(rnd, ARGUMENTS);
      }
      if (rnd() < 0.3) item[pick(rnd, ['action', 'actions', 'not_an_action'])] = { intent: 'Open the keys', index: 3 };

      // what the item says, by the rule: the keys of the set whose value is not null
      const named = actions.filter(action => item[action.name()] != null);
      const argumentsOk = named.every(action => action.schema.schema.safeParse(item[action.name()]).success);
      const takes = named.length === 1 && argumentsOk;

      const parsed = schema.safeParse(item);
      expect({ item, taken: parsed.success }).toEqual({ item, taken: takes });

      if (parsed.success) {
        // the nulls around the one action are dropped, and its arguments are the ones that action parsed
        expect(Object.keys(parsed.data as Record<string, unknown>)).toEqual([named[0].name()]);
        expect(parsed.data).toEqual({ [named[0].name()]: named[0].schema.schema.parse(item[named[0].name()]) });
      } else if (named.length !== 1 && argumentsOk) {
        // refused for the count alone: the refusal says which rule the item broke
        expect(parsed.error.issues.map(issue => issue.message).join(' ')).toMatch(
          named.length ? /one action per item, got / : /no known action in item; use one of /,
        );
      }
    }
  });

  it('takes the same item whatever else the list holds, as long as the action is of the set', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 1000 + i);
      const action = pick(rnd, allActions);
      const others = allActions.filter(other => other.name() !== action.name()).slice(0, int(rnd, 0, 4));
      const args = { intent: 'Open the keys', index: 3 };
      if (!action.schema.schema.safeParse(args).success) continue;

      const alone = buildDynamicActionSchema([action]);
      const among = buildDynamicActionSchema([...others, action]);

      expect(among.safeParse({ [action.name()]: args }).success).toBe(
        alone.safeParse({ [action.name()]: args }).success,
      );
      expect(among.parse({ [action.name()]: args })).toEqual(alone.parse({ [action.name()]: args }));
    }
  });
});
