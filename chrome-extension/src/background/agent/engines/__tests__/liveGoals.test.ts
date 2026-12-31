/**
 * Live measurement for GOALS.md: the real Jev fast path and the real Navigator model against the real endpoints.
 *
 * Skipped unless NB_LIVE=1. Run through scripts/goals/measure.sh, which supplies the keys and collects the numbers.
 */
import { describe, expect, it } from 'vitest';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { type DOMBaseNode, DOMElementNode, DOMTextNode } from '@src/background/browser/dom/views';
import type { BrowserState } from '@src/background/browser/views';
import type { ActionResult } from '@src/background/agent/types';
import { JevDecisionEngine } from '../jev';
import { createChatModel } from '@src/background/agent/helper';
import { navigatorSystemPromptTemplate } from '@src/background/agent/prompts/templates/navigator';
import { NavigatorActionRegistry } from '@src/background/agent/agents/navigator';
import type { Action } from '@src/background/agent/actions/builder';
import {
  clickElementActionSchema,
  doneActionSchema,
  inputTextActionSchema,
  searchGoogleActionSchema,
  goToUrlActionSchema,
} from '@src/background/agent/actions/schemas';

const live = process.env.NB_LIVE === '1';
const REPEAT_JEV = Number(process.env.NB_LIVE_REPEAT_JEV ?? 5);
const REPEAT_LLM = Number(process.env.NB_LIVE_REPEAT_LLM ?? 3);
const TOKENHUB_BASE_URL = process.env.NB_LIVE_TOKENHUB_URL ?? 'https://tokenhub.yiqiwen.com.cn/v1';
const TOKENHUB_MODEL = process.env.NB_LIVE_TOKENHUB_MODEL ?? 'deepseek-v4.1-flash-1017';

function el(
  tagName: string,
  attributes: Record<string, string>,
  highlightIndex: number | null,
  children: DOMBaseNode[] = [],
) {
  const node = new DOMElementNode({
    tagName,
    xpath: tagName,
    attributes,
    children,
    isVisible: true,
    isInteractive: highlightIndex !== null,
    highlightIndex,
  });
  node.children.forEach(child => (child.parent = node));
  return node;
}
const text = (value: string) => new DOMTextNode(value, true);

interface Fixture {
  name: string;
  goal: string;
  state: BrowserState;
  /** the element index a correct next step acts on, and the operation a correct step uses */
  expectIndex: number;
  expectOps: string[];
}

function signup(): BrowserState {
  const email = el('input', { type: 'email', placeholder: 'Email' }, 1);
  const country = el('select', { name: 'country' }, 2, [
    el('option', {}, null, [text('Germany')]),
    el('option', {}, null, [text('France')]),
  ]);
  const submit = el('button', {}, 3, [text('Sign up')]);
  const root = el('body', {}, null, [el('h1', {}, null, [text('Create account')]), email, country, submit]);
  return {
    elementTree: root,
    selectorMap: new Map([
      [1, email],
      [2, country],
      [3, submit],
    ]),
    url: 'https://example.com/signup',
    title: 'Create account',
  } as BrowserState;
}

function search(): BrowserState {
  const box = el('input', { type: 'search', placeholder: 'Search', name: 'q', value: '' }, 1);
  const go = el('button', { type: 'submit' }, 2, [text('Search')]);
  const link = el('a', { href: '/about' }, 3, [text('About us')]);
  const root = el('body', {}, null, [box, go, link]);
  return {
    elementTree: root,
    selectorMap: new Map([
      [1, box],
      [2, go],
      [3, link],
    ]),
    url: 'https://example.com/',
    title: 'Example',
  } as BrowserState;
}

/** 40 posts, each with its own "Follow" and "More" button: the target is one of many look-alikes */
function crowded(): BrowserState {
  const selectorMap = new Map<number, DOMElementNode>();
  const children: DOMBaseNode[] = [el('h1', {}, null, [text('Feed')])];
  let index = 1;
  let adaFollow = -1;
  for (let i = 0; i < 40; i++) {
    const name = i === 17 ? 'Ada Lovelace' : `User ${i + 1}`;
    const follow = el('button', { 'aria-label': 'Follow' }, index++, [text('Follow')]);
    const more = el('button', { 'aria-label': 'More' }, index++, [text('More')]);
    if (i === 17) adaFollow = follow.highlightIndex!;
    selectorMap.set(follow.highlightIndex!, follow);
    selectorMap.set(more.highlightIndex!, more);
    children.push(el('article', { role: 'article' }, null, [el('h2', {}, null, [text(name)]), follow, more]));
  }
  const root = el('body', {}, null, children);
  return {
    elementTree: root,
    selectorMap,
    url: 'https://example.com/feed',
    title: 'Feed',
    adaFollow,
  } as unknown as BrowserState;
}

function fixtures(): Fixture[] {
  const feed = crowded();
  return [
    {
      name: 'signup',
      goal: 'Create an account for ada@example.com from Germany',
      state: signup(),
      expectIndex: 1,
      expectOps: ['TYPE_TEXT', 'CLICK'],
    },
    {
      name: 'search',
      goal: 'Search for the weather in Tokyo',
      state: search(),
      expectIndex: 1,
      expectOps: ['TYPE_TEXT', 'CLICK'],
    },
    {
      name: 'crowded-follow',
      goal: `Follow ${'Ada Lovelace'}`,
      state: feed,
      expectIndex: (feed as unknown as { adaFollow: number }).adaFollow,
      expectOps: ['CLICK'],
    },
  ];
}

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : NaN;
};

const summary = (values: number[]) => ({
  n: values.length,
  p50: percentile(values, 50),
  p95: percentile(values, 95),
  max: values.length ? Math.max(...values) : NaN,
});

describe.skipIf(!live)('live goals: Jev fast path and Navigator model (Token Hub)', () => {
  it(
    'decides the next step on real fixtures',
    async () => {
      const jevKey = process.env.NB_LIVE_JEV_KEY;
      const tokenhubKey = process.env.NB_LIVE_TOKENHUB_KEY;
      expect(jevKey, 'NB_LIVE_JEV_KEY').toBeTruthy();
      expect(tokenhubKey, 'NB_LIVE_TOKENHUB_KEY').toBeTruthy();
      const timeout = Number(process.env.NB_LIVE_TIMEOUT_MS ?? 60000);

      const llm = createChatModel(
        { name: 'Token Hub', type: 'custom_openai' as never, apiKey: tokenhubKey, baseUrl: TOKENHUB_BASE_URL } as never,
        { modelName: TOKENHUB_MODEL, provider: 'custom_openai' as never } as never,
      );
      const textLLM = llm;

      const registry = new NavigatorActionRegistry(
        [
          clickElementActionSchema,
          inputTextActionSchema,
          searchGoogleActionSchema,
          goToUrlActionSchema,
          doneActionSchema,
        ].map(schema => ({ name: () => schema.name, schema }) as unknown as Action),
      );
      const structured = llm.withStructuredOutput(registry.setupModelOutputSchema(), {
        includeRaw: true,
        name: 'navigator_output',
      });
      const system = new SystemMessage(navigatorSystemPromptTemplate.replace('{{max_actions}}', '10').trim());

      type Run = { correct: string; latencyMs: ReturnType<typeof summary>; deferred?: string[]; errors: string[] };
      const report = {
        at: new Date().toISOString(),
        jevModel: jevKey!.startsWith('sk-or-') ? 'typesafe/jev-1.14:latest @ openrouter' : 'jev-latest @ typesafe',
        llmModel: `${TOKENHUB_MODEL} @ ${new URL(TOKENHUB_BASE_URL).host}`,
        jev: {} as Record<string, Run>,
        llm: {} as Record<string, Run>,
      };

      for (const fixture of fixtures()) {
        // Jev fast path, through the engine exactly as the navigator calls it
        const jevLatency: number[] = [];
        const jevCorrect: boolean[] = [];
        const jevDeferred: string[] = [];
        const jevErrors: string[] = [];
        for (let i = 0; i < REPEAT_JEV; i++) {
          const engine = new JevDecisionEngine({ apiKey: jevKey!, textLLM, getGoal: () => fixture.goal });
          const started = performance.now();
          try {
            const { decision, trace } = await engine.decide(fixture.state, AbortSignal.timeout(timeout));
            jevLatency.push(trace?.latencyMs ?? performance.now() - started);
            const index = decision?.action?.[0]?.index;
            const op = trace?.operation;
            const deferred = trace?.deferred ?? trace?.noPick ?? (decision ? undefined : 'null decision');
            if (deferred) jevDeferred.push(deferred);
            jevCorrect.push(
              !deferred && Number(index) === fixture.expectIndex && !!op && fixture.expectOps.includes(op),
            );
          } catch (error) {
            jevErrors.push(error instanceof Error ? error.message : String(error));
          }
        }

        // Navigator model through Token Hub, with the navigator's own system prompt and page serialization
        const llmLatency: number[] = [];
        const llmCorrect: boolean[] = [];
        const llmErrors: string[] = [];
        const page = (fixture.state.elementTree as DOMElementNode).clickableElementsToString([
          'placeholder',
          'aria-label',
          'name',
          'type',
        ]);
        for (let i = 0; i < REPEAT_LLM; i++) {
          const started = performance.now();
          try {
            const response = (await structured.invoke(
              [
                system,
                new HumanMessage(
                  `<user_request>${fixture.goal}</user_request>\n[Start of page]\n${page}\n[End of page]`,
                ),
              ],
              { signal: AbortSignal.timeout(timeout) },
            )) as unknown as { parsed?: { action: Record<string, unknown>[] } };
            llmLatency.push(performance.now() - started);
            const first = response.parsed?.action?.[0] ?? {};
            const name = Object.keys(first)[0];
            const index = (first[name] as { index?: unknown } | undefined)?.index;
            llmCorrect.push(
              (name === 'input_text' || name === 'click_element') && Number(index) === fixture.expectIndex,
            );
          } catch (error) {
            llmErrors.push(error instanceof Error ? error.message.slice(0, 160) : String(error));
          }
        }

        report.jev[fixture.name] = {
          correct: `${jevCorrect.filter(Boolean).length}/${jevCorrect.length}`,
          latencyMs: summary(jevLatency),
          deferred: [...new Set(jevDeferred)],
          errors: [...new Set(jevErrors)],
        };
        report.llm[fixture.name] = {
          correct: `${llmCorrect.filter(Boolean).length}/${llmCorrect.length}`,
          latencyMs: summary(llmLatency),
          errors: [...new Set(llmErrors)],
        };
      }

      const out = process.env.NB_LIVE_OUT;
      if (out) await import('node:fs/promises').then(fs => fs.writeFile(out, JSON.stringify(report, null, 2)));
      // A run with no answer at all is a failed measurement, not a baseline
      expect(
        Object.values(report.jev as Record<string, { latencyMs: { n: number } }>).every(r => r.latencyMs.n > 0),
      ).toBe(true);
      expect(
        Object.values(report.llm as Record<string, { latencyMs: { n: number } }>).every(r => r.latencyMs.n > 0),
      ).toBe(true);
    },
    15 * 60 * 1000,
  );
});

// keeps the unused ActionResult import meaningful for the action-result shape the engine reports
export type { ActionResult };
