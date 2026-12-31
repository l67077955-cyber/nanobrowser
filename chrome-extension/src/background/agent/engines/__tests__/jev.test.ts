import { describe, it, expect, vi } from 'vitest';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { type DOMBaseNode, DOMElementNode, DOMTextNode } from '@src/background/browser/dom/views';
import type { BrowserState } from '@src/background/browser/views';
import { ActionResult } from '@src/background/agent/types';
import {
  buildActionSpace,
  buildBoxRequest,
  buildJevRequest,
  groupCandidates,
  interpretAnswers,
  JevDecisionEngine,
  parseBoxAnswer,
  postJev,
  searchAlreadySubmitted,
  shortlistCandidates,
  targetFloor,
  validateChoice,
} from '../jev';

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

function text(value: string) {
  return new DOMTextNode(value, true);
}

function signupPage(): BrowserState {
  const email = el('input', { type: 'email', placeholder: 'Email' }, 1);
  const country = el('select', { name: 'country' }, 2, [
    el('option', {}, null, [text('Germany')]),
    el('option', {}, null, [text('France')]),
  ]);
  const submit = el('button', {}, 3, [text('Sign up')]);
  const heading = el('h1', {}, null, [text('Create account')]);
  const root = el('body', {}, null, [heading, email, country, submit]);
  return {
    elementTree: root,
    selectorMap: new Map([
      [1, email],
      [2, country],
      [3, submit],
    ]),
    url: 'https://example.com/signup',
    title: 'Sign up',
    tabs: [],
  } as unknown as BrowserState;
}

const choice = (picked: string, ids: string[], confidence = 0.95) => ({
  type: 'choice',
  choice: picked,
  probabilities: Object.fromEntries(ids.map(id => [id, id === picked ? 1 : 0])),
  confidence,
});

const OPS = ['CLICK', 'TYPE_TEXT', 'SELECT', 'SCROLL_DOWN', 'SCROLL_UP', 'WAIT', 'ABSTAIN', 'DONE', 'BLOCKED'];

function engineWith(answers: Record<string, unknown>, llmReply = '{"text": "a@b.com"}') {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ answers }), { status: 200 }));
  const textLLM = { invoke: vi.fn(async () => ({ content: llmReply })) } as unknown as BaseChatModel;
  const engine = new JevDecisionEngine({
    apiKey: 'sk-or-test',
    textLLM,
    getGoal: () => 'Sign up with a@b.com from France',
    fetchImpl,
  });
  return { engine, fetchImpl, textLLM };
}

describe('Jev action space', () => {
  it('maps elements to operations using highlight indices', () => {
    const space = buildActionSpace(signupPage().selectorMap);
    expect(space.elements.map(e => [e.index, e.role, e.label, e.operations])).toEqual([
      ['1', 'textbox', 'Email', ['CLICK', 'TYPE_TEXT']],
      ['2', 'combobox', 'country', ['SELECT']],
      ['3', 'button', 'Sign up', ['CLICK']],
    ]);
    expect(Object.keys(space.targets.SELECT!)).toEqual(['2:1', '2:2']);
    expect(space.targets.SELECT!['2:2'].optionText).toBe('France');
  });

  it('names an input button by its value, so it is offered beside a link with the same text', () => {
    const link = el('a', { href: 'register.htm' }, 1, [text('Register')]);
    const submit = el('input', { type: 'submit', value: 'Register', class: 'button' }, 2);
    const space = buildActionSpace(
      new Map([
        [1, link],
        [2, submit],
      ]),
    );
    expect(Object.keys(space.targets.CLICK!)).toEqual(['1', '2']);
    expect(space.targets.CLICK!['2'].label).toBe('Register');
  });

  it('skips unlabeled clickables but keeps unlabeled text fields', () => {
    const wrapper = el('div', {}, 0);
    const field = el('input', { type: 'text' }, 5);
    const space = buildActionSpace(
      new Map([
        [0, wrapper],
        [5, field],
      ]),
    );
    expect(space.elements.map(e => e.index)).toEqual(['5']);
  });

  it('tells identical buttons apart by the post they sit in', () => {
    const more1 = el('button', { 'aria-label': 'More' }, 1);
    const more2 = el('button', { 'aria-label': 'More' }, 2);
    const follow = el('button', {}, 3, [text('Follow')]);
    el('article', {}, null, [text('Ripple defeats SEC #XRP'), more1]);
    el('article', {}, null, [text('My cat photos'), more2, follow]);
    const space = buildActionSpace(
      new Map([
        [1, more1],
        [2, more2],
        [3, follow],
      ]),
    );
    expect(space.elements.map(e => e.label)).toEqual([
      'More (in: Ripple defeats SEC #XRP)',
      'More (in: My cat photos)',
      'Follow',
    ]);
  });

  it('builds one question per operation plus the operation question', () => {
    const state = signupPage();
    const body = buildJevRequest(state, buildActionSpace(state.selectorMap), 'goal', [], 'm');
    expect(Object.keys(body.questions).sort()).toEqual([
      'click_target',
      'operation',
      'select_target',
      'type_text_target',
    ]);
    expect((body.state as { page: { text: string } }).page.text).toContain('Create account');
  });

  it('includes the screenshot in the OpenRouter or TypeSafe wire format when present', () => {
    const state = { ...signupPage(), screenshot: 'QUJD' };
    const space = buildActionSpace(state.selectorMap);
    const orBody = buildJevRequest(state, space, 'goal', [], 'typesafe/jev-1.14:latest');
    expect(Array.isArray(orBody.state)).toBe(true);
    expect((orBody.state as unknown[])[0]).toEqual({
      type: 'image_url',
      image_url: { url: 'data:image/jpeg;base64,QUJD' },
    });

    const tsBody = buildJevRequest(state, space, 'goal', [], 'jev-latest') as Record<string, unknown>;
    expect(tsBody.assets).toEqual({
      screenshot: { type: 'image', format: 'jpeg', data_base64: 'QUJD' },
    });
    expect((tsBody.state as Record<string, unknown>).screenshot).toBe('screenshot');
  });
});

describe('Jev response validation', () => {
  it('rejects answers whose choice is not offered', () => {
    expect(() => validateChoice(choice('9', ['9']), ['1', '2'])).toThrow();
  });

  it('rejects probabilities that do not sum to one', () => {
    expect(() =>
      validateChoice({ choice: '1', probabilities: { '1': 0.5, '2': 0.1 }, confidence: 0.9 }, ['1', '2']),
    ).toThrow();
  });

  it('resolves the target of the chosen operation', () => {
    const space = buildActionSpace(signupPage().selectorMap);
    const result = interpretAnswers(
      { operation: choice('SELECT', OPS), select_target: choice('2:2', ['2:1', '2:2', 'none']) },
      space,
    );
    expect(result).toMatchObject({ kind: 'action', operation: 'SELECT', target: { index: 2, optionText: 'France' } });
  });
});

describe('JevDecisionEngine', () => {
  const signal = new AbortController().signal;

  it('turns CLICK into click_element', async () => {
    const { engine, fetchImpl } = engineWith({
      operation: choice('CLICK', OPS),
      click_target: choice('3', ['1', '3', 'none']),
    });
    const { decision } = await engine.decide(signupPage(), signal);
    expect(decision?.action).toEqual([{ click_element: { intent: 'CLICK [3] Sign up', index: 3 } }]);
    expect(fetchImpl.mock.calls[0][0]).toBe('https://openrouter.ai/api/alpha/decisions');
  });

  it('asks the text LLM for TYPE_TEXT values', async () => {
    const { engine, textLLM } = engineWith({
      operation: choice('TYPE_TEXT', OPS),
      type_text_target: choice('1', ['1', 'none']),
    });
    const { decision } = await engine.decide(signupPage(), signal);
    expect(decision?.action).toEqual([{ input_text: { intent: 'TYPE_TEXT [1] Email', index: 1, text: 'a@b.com' } }]);
    expect(textLLM.invoke).toHaveBeenCalledOnce();
  });

  it('defers when the text LLM has no value', async () => {
    const { engine } = engineWith(
      { operation: choice('TYPE_TEXT', OPS), type_text_target: choice('1', ['1', 'none']) },
      '{"text": null}',
    );
    expect((await engine.decide(signupPage(), signal)).decision).toBeNull();
  });

  it('defers DONE and low-confidence decisions to the LLM', async () => {
    expect(
      (await engineWith({ operation: choice('DONE', OPS) }).engine.decide(signupPage(), signal)).decision,
    ).toBeNull();
    const lowConfidence = { operation: choice('CLICK', OPS, 0.3), click_target: choice('3', ['1', '3', 'none']) };
    expect((await engineWith(lowConfidence).engine.decide(signupPage(), signal)).decision).toBeNull();
    const lowTarget = { operation: choice('CLICK', OPS), click_target: choice('3', ['1', '3', 'none'], 0.51) };
    expect((await engineWith(lowTarget).engine.decide(signupPage(), signal)).decision).toBeNull();
  });

  it.each([
    ['PANEL_DOWN', '0/900', 'next_page'],
    ['PANEL_UP', '900/900', 'previous_page'],
  ])('routes %s to the selected region even at index zero', async (operation, offset, action) => {
    const state = signupPage();
    const panel = el('aside', { 'data-nb-panel': 'History', 'data-nb-scroll': offset }, 0);
    state.selectorMap.set(0, panel);
    const space = buildActionSpace(state.selectorMap);
    expect(space.elements[0].operations).toEqual([operation]);
    expect(space.targets.CLICK?.['0']).toBeUndefined();
    const { engine } = engineWith({
      operation: choice(operation, [...OPS, operation]),
      [`${operation.toLowerCase()}_target`]: choice('0', ['0', 'none']),
    });
    expect((await engine.decide(state, signal)).decision?.action).toEqual([
      { [action]: { intent: expect.any(String), index: 0 } },
    ]);
  });

  it('exposes an icon-only collapsed sidebar toggle', () => {
    const toggle = el('button', { 'aria-controls': 'sidebar', 'aria-expanded': 'false' }, 0);
    const space = buildActionSpace(new Map([[0, toggle]]));
    expect(space.elements[0]).toMatchObject({ label: 'sidebar', expanded: 'false', operations: ['CLICK'] });
  });

  it('leaves a scroll it is not sure of to the LLM', async () => {
    const unsure = await engineWith({ operation: choice('SCROLL_DOWN', OPS, 0.6) }).engine.decide(signupPage(), signal);
    expect(unsure.decision).toBeNull();
    expect(unsure.trace?.deferred).toBe('unsure whether to scroll down');
    const sure = await engineWith({ operation: choice('SCROLL_DOWN', OPS, 0.85) }).engine.decide(signupPage(), signal);
    expect(sure.decision?.action).toEqual([{ next_page: { intent: 'scroll_down' } }]);
  });

  it('records why a step was deferred', async () => {
    const done = await engineWith({ operation: choice('DONE', OPS) }).engine.decide(signupPage(), signal);
    expect(done.trace).toMatchObject({ operation: 'DONE', deferred: 'task looks done' });
    const lowTarget = { operation: choice('CLICK', OPS), click_target: choice('3', ['1', '3', 'none'], 0.51) };
    const unsure = await engineWith(lowTarget).engine.decide(signupPage(), signal);
    expect(unsure.trace).toMatchObject({ target: '[3] Sign up', deferred: 'unsure which element' });
  });

  it('ranks target alternatives and reports the top-two margin', async () => {
    const clickTarget = {
      type: 'choice',
      choice: '3',
      probabilities: { '1': 0.3, '3': 0.7, none: 0 },
      confidence: 0.8,
    };
    const { trace } = await engineWith({ operation: choice('CLICK', OPS), click_target: clickTarget }).engine.decide(
      signupPage(),
      signal,
    );
    expect(trace?.alternatives).toEqual([
      { label: '[3] Sign up', p: 0.7 },
      { label: '[1] Email', p: 0.3 },
      { label: 'none', p: 0 },
    ]);
    expect(trace?.margin).toBeCloseTo(0.4);
    expect(trace?.deferred).toBeUndefined();
  });

  it('defers when Jev abstains or picks no target', async () => {
    const abstain = await engineWith({ operation: choice('ABSTAIN', OPS) }).engine.decide(signupPage(), signal);
    expect(abstain).toMatchObject({ decision: null, trace: { operation: 'ABSTAIN', deferred: 'jev abstained' } });
    const noTarget = { operation: choice('CLICK', OPS), click_target: choice('none', ['1', '3', 'none']) };
    const none = await engineWith(noTarget).engine.decide(signupPage(), signal);
    // the operation it wanted and how it weighed the targets stay on record
    expect(none).toMatchObject({
      decision: null,
      trace: {
        operation: 'CLICK',
        confidence: 0.95,
        alternatives: [{ label: 'none', p: 1 }, expect.anything(), expect.anything()],
        deferred: 'no element fits CLICK',
      },
    });
    expect(none.trace?.target).toBeUndefined();
  });

  it('records how the operations were weighed', async () => {
    const operation = {
      type: 'choice',
      choice: 'BLOCKED',
      probabilities: Object.fromEntries(OPS.map(id => [id, id === 'BLOCKED' ? 0.6 : id === 'CLICK' ? 0.3 : 0.1 / 7])),
      confidence: 0.6,
    };
    const { trace } = await engineWith({ operation }).engine.decide(signupPage(), signal);
    expect(trace).toMatchObject({ operation: 'BLOCKED', deferred: 'no way forward' });
    expect(trace?.operations?.slice(0, 2)).toEqual([
      { label: 'BLOCKED', p: 0.6 },
      { label: 'CLICK', p: 0.3 },
    ]);
    expect(trace?.operations).toHaveLength(3);
  });

  it('says so when the page has nothing to act on', async () => {
    const { engine, fetchImpl } = engineWith({});
    const result = await engine.decide({ ...signupPage(), selectorMap: new Map() }, signal);
    expect(result).toMatchObject({ decision: null, trace: { deferred: 'nothing to act on' } });
    expect(result.trace?.noPick).toBeTruthy();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('offers a none candidate in every target question', () => {
    const state = signupPage();
    const body = buildJevRequest(state, buildActionSpace(state.selectorMap), 'goal', [], 'm');
    for (const key of ['click_target', 'select_target', 'type_text_target']) {
      expect(Object.keys((body.questions[key] as { criteria: object }).criteria)).toContain('none');
    }
  });

  it('uses the configured confidence thresholds', async () => {
    const answers = { operation: choice('CLICK', OPS), click_target: choice('3', ['1', '3', 'none'], 0.55) };
    const { engine } = engineWith(answers);
    expect((await engine.decide(signupPage(), signal)).decision).toBeNull();
    const lenient = new JevDecisionEngine({
      apiKey: 'sk-or-test',
      textLLM: {} as BaseChatModel,
      getGoal: () => 'goal',
      minTargetConfidence: 0.5,
      fetchImpl: async () => new Response(JSON.stringify({ answers }), { status: 200 }),
    });
    expect((await lenient.decide(signupPage(), signal)).decision).not.toBeNull();
  });

  it('allows repeated clicks when the page shows a changed quantity', async () => {
    const { engine } = engineWith({ operation: choice('CLICK', OPS), click_target: choice('1', ['1', '3', 'none']) });
    for (let quantity = 1; quantity <= 5; quantity++) {
      const state = signupPage();
      state.selectorMap.get(1)!.attributes.value = String(quantity);
      const result = await engine.decide(state, signal);
      expect(result.decision).not.toBeNull();
      engine.observeStep([{ click_element: { index: 1 } }], [new ActionResult()], state);
    }
  });

  it('defers after the same decision repeats three times', async () => {
    const { engine } = engineWith({ operation: choice('CLICK', OPS), click_target: choice('3', ['1', '3', 'none']) });
    expect((await engine.decide(signupPage(), signal)).decision).not.toBeNull();
    expect((await engine.decide(signupPage(), signal)).decision).not.toBeNull();
    expect((await engine.decide(signupPage(), signal)).decision).toBeNull();
  });

  it('defers a click the last two steps already made, whoever decided them', async () => {
    // the email field, not the submit button: a submit hands the next step to the LLM on its own
    const { engine } = engineWith({ operation: choice('CLICK', OPS), click_target: choice('1', ['1', '3', 'none']) });
    const llmClick = [{ click_element: { intent: 'open the menu', index: 1 } }];
    engine.observeStep(llmClick, [new ActionResult()], signupPage());
    expect((await engine.decide(signupPage(), signal)).decision).not.toBeNull();
    engine.observeStep(llmClick, [new ActionResult()], signupPage());
    expect((await engine.decide(signupPage(), signal)).decision).toBeNull();
  });

  it('defers a click on the same button when the page renumbered it', async () => {
    // the page re-rendered: the same button reads as another number, and a loop through it is what to catch
    const state = signupPage();
    // a plain button: a submit would hand the next step to the LLM on its own, whatever the loop check says
    state.selectorMap.get(3)!.attributes.type = 'button';
    const renumbered = {
      ...state,
      selectorMap: new Map([
        [1, state.selectorMap.get(1)!],
        [2, state.selectorMap.get(2)!],
        [7, state.selectorMap.get(3)!],
      ]),
    };
    const answers = { operation: choice('CLICK', OPS), click_target: choice('7', ['1', '7', 'none']) };
    const { engine } = engineWith(answers);
    engine.observeStep([{ click_element: { intent: 'Submit the reply', index: 3 } }], [new ActionResult()], state);
    // a step in between that touched another element
    engine.observeStep(
      [{ input_text: { intent: 'Write the reply', index: 1, text: 'hello' } }],
      [new ActionResult()],
      state,
    );
    // the same button, now at another number
    engine.observeStep([{ click_element: { intent: 'Submit the reply', index: 7 } }], [new ActionResult()], renumbered);
    const { decision, trace } = await engine.decide(renumbered, signal);
    expect(decision).toBeNull();
    expect(trace?.deferred).toBe('same action repeated');
  });

  describe('leaves the step to the LLM when the page has to be looked at first', () => {
    const typeEmail = { operation: choice('TYPE_TEXT', OPS), type_text_target: choice('1', ['1', 'none']) };

    it('after a submit, and takes the step after that again', async () => {
      const { engine, fetchImpl } = engineWith(typeEmail);
      await engine.decide(signupPage(), signal);
      engine.observeStep([{ click_element: { intent: 'Sign up', index: 3 } }], [new ActionResult()]);
      const { decision, trace } = await engine.decide(signupPage(), signal);
      expect(decision).toBeNull();
      expect(trace?.deferred).toBe('just submitted');
      // Jev is not even asked
      expect(fetchImpl).toHaveBeenCalledOnce();

      engine.observeStep([{ read_page: { intent: 'read the answer', offset: 0 } }], [new ActionResult()]);
      expect((await engine.decide(signupPage(), signal)).decision).not.toBeNull();
    });

    it('after a wait for results', async () => {
      const { engine } = engineWith(typeEmail);
      engine.observeStep([{ wait: { intent: 'let it finish', seconds: 6 } }], [new ActionResult()]);
      expect((await engine.decide(signupPage(), signal)).trace?.deferred).toBe('results may have come in');
    });

    it('after a step that failed', async () => {
      const { engine } = engineWith(typeEmail);
      engine.observeStep(
        [{ read_page: { intent: 'read', offset: 0 } }],
        [new ActionResult({ error: 'The page did not answer within 10 seconds' })],
      );
      expect((await engine.decide(signupPage(), signal)).trace?.deferred).toBe('the last step failed');
    });

    it('on another tab than the last step', async () => {
      const { engine } = engineWith(typeEmail);
      const onTab = (tabId: number) => ({ ...signupPage(), tabId });
      expect((await engine.decide(onTab(1), signal)).decision).not.toBeNull();
      engine.observeStep([{ switch_tab: { intent: 'back to the form', tab_id: 2 } }], [new ActionResult()]);
      expect((await engine.decide(onTab(2), signal)).trace?.deferred).toBe('now on another tab');
      expect((await engine.decide(onTab(2), signal)).decision).not.toBeNull();
    });
  });

  it('defers typing what the field already holds', async () => {
    const page = signupPage();
    page.selectorMap.get(1)!.attributes.value = 'a@b.com';
    const { engine } = engineWith({
      operation: choice('TYPE_TEXT', OPS),
      type_text_target: choice('1', ['1', 'none']),
    });
    const { decision, trace } = await engine.decide(page, signal);
    expect(decision).toBeNull();
    expect(trace?.deferred).toBe('field already holds that text');
  });

  it('defers typing into a captcha field so the LLM navigator can use solve_captcha or ask_user', async () => {
    const page = signupPage();
    const field = page.selectorMap.get(1)!;
    field.attributes.name = 'verCodeInput';
    field.attributes['aria-label'] = '請輸入驗證碼。';
    const { engine, textLLM } = engineWith({
      operation: choice('TYPE_TEXT', OPS),
      type_text_target: choice('1', ['1', 'none']),
    });
    const { decision, trace } = await engine.decide(page, signal);
    expect(decision).toBeNull();
    expect(trace?.deferred).toBe('captcha field');
    expect(textLLM.invoke).not.toHaveBeenCalled();
  });

  it('sends TypeSafe-Danger-Zone-Images header when TypeSafe request includes screenshot assets', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            answers: {
              operation: choice('CLICK', [...OPS, 'CLICK_AT']),
              click_target: choice('3', ['1', '3', 'none']),
            },
          }),
          { status: 200 },
        ),
    );
    const engine = new JevDecisionEngine({
      apiKey: 'ts-key',
      textLLM: {} as BaseChatModel,
      getGoal: () => 'goal',
      fetchImpl,
    });
    await engine.decide({ ...signupPage(), screenshot: 'QUJD' }, signal);
    const init = fetchImpl.mock.calls[0][1];
    expect((init?.headers as Record<string, string>)['TypeSafe-Danger-Zone-Images']).toBe('true');
  });

  it('throws on HTTP errors so the navigator can fall back', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('nope', { status: 401 }));
    const engine = new JevDecisionEngine({
      apiKey: 'ts-key',
      textLLM: {} as BaseChatModel,
      getGoal: () => 'goal',
      fetchImpl,
    });
    await expect(engine.decide(signupPage(), signal)).rejects.toThrow('HTTP 401');
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.typesafe.ai/v1/systemone');
  });
});

describe('Jev on a search results page', () => {
  /** a results page keeps the query in the box, next to the button that submitted it */
  function resultsPage(url: string, boxValue: string): BrowserState {
    const go = el('input', { type: 'submit', id: 'sb_form_go', name: 'go' }, 1);
    const box = el('input', { type: 'search', id: 'sb_form_q', value: boxValue }, 2);
    const result = el('a', { href: 'https://example.com/answer' }, 3, [text('Basement dweller meaning')]);
    return {
      elementTree: el('body', {}, null, [go, box, result]),
      selectorMap: new Map([
        [1, go],
        [2, box],
        [3, result],
      ]),
      url,
      title: 'search',
      tabs: [],
    } as unknown as BrowserState;
  }
  const BING = 'https://cn.bing.com/search?q=basement+dweller+gamer&form=QBRE';
  const signal = new AbortController().signal;
  // no dropdown on the page, so no SELECT
  const ops = OPS.filter(op => op !== 'SELECT');
  const clickGo = { operation: choice('CLICK', ops), click_target: choice('1', ['1', '2', '3', 'none']) };

  it('leaves submitting a search the address already carries to the LLM', async () => {
    const { engine } = engineWith(clickGo);
    const { decision, trace } = await engine.decide(resultsPage(BING, 'basement  dweller Gamer'), signal);
    expect(decision).toBeNull();
    expect(trace).toMatchObject({ deferred: 'search already submitted' });
  });

  it('submits a query that differs from the one shown', async () => {
    const { engine } = engineWith(clickGo);
    const { decision } = await engine.decide(resultsPage(BING, 'sweat tryhard meaning'), signal);
    expect(decision?.action).toEqual([{ click_element: { intent: 'CLICK [1] go', index: 1 } }]);
  });

  it('only looks at submit controls', () => {
    const page = resultsPage(BING, 'basement dweller gamer');
    expect(searchAlreadySubmitted(1, page.selectorMap, page.url)).toBe(true);
    expect(searchAlreadySubmitted(3, page.selectorMap, page.url)).toBe(false);
    expect(searchAlreadySubmitted(1, page.selectorMap, 'https://cn.bing.com/')).toBe(false);
    expect(searchAlreadySubmitted(1, page.selectorMap, 'not a url')).toBe(false);
  });
});

describe('Jev target narrowing', () => {
  const signal = new AbortController().signal;
  const GROUPS = ['g1', 'g2', 'g3', 'g4', 'g5', 'none'];
  const CLICK_OPS = OPS.filter(op => op !== 'TYPE_TEXT' && op !== 'SELECT');

  /** 25 buttons; [9] is the only Repost */
  function busyPage(): BrowserState {
    const buttons = Array.from({ length: 25 }, (_, i) =>
      el('button', {}, i + 1, [text(i === 8 ? 'Repost' : `Like ${i + 1}`)]),
    );
    return {
      elementTree: el('body', {}, null, buttons),
      selectorMap: new Map(buttons.map((button, i) => [i + 1, button])),
      url: 'https://example.com/feed',
      title: 'Feed',
      tabs: [],
    } as unknown as BrowserState;
  }

  /** Engine limited to 5 targets per question, answering each request with the next reply */
  function narrowingEngine(...replies: Record<string, unknown>[]) {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ answers: replies.shift() }), { status: 200 }),
    );
    const engine = new JevDecisionEngine({
      apiKey: 'sk-or-test',
      textLLM: {} as BaseChatModel,
      getGoal: () => 'Repost the post',
      maxChoiceOptions: 6,
      fetchImpl,
    });
    const questions = (call: number) =>
      JSON.parse(fetchImpl.mock.calls[call][1]!.body as string).questions as Record<
        string,
        { criteria: Record<string, unknown> }
      >;
    return { engine, fetchImpl, questions };
  }

  it('leaves candidates that fit in one question ungrouped', () => {
    const space = buildActionSpace(busyPage().selectorMap);
    expect(groupCandidates(space.targets.CLICK!, 26)).toBeNull();
  });

  it('splits candidates in page order into as many groups as a question holds', () => {
    const space = buildActionSpace(busyPage().selectorMap);
    const groups = groupCandidates(space.targets.CLICK!, 6)!;
    expect(Object.values(groups).map(g => g.label)).toEqual(['[1-5]', '[6-10]', '[11-15]', '[16-20]', '[21-25]']);
    expect(Object.keys(groups.g2.candidates)).toEqual(['6', '7', '8', '9', '10']);
  });

  it('asks for a group first, then for the element inside it', async () => {
    const { engine, fetchImpl, questions } = narrowingEngine(
      { operation: choice('CLICK', CLICK_OPS), click_target: choice('g2', GROUPS) },
      { click_target: choice('9', ['6', '7', '8', '9', '10', 'none']) },
    );
    const { decision, trace } = await engine.decide(busyPage(), signal);
    expect(decision?.action).toEqual([{ click_element: { intent: 'CLICK [9] Repost', index: 9 } }]);
    expect(trace).toMatchObject({ target: '[9] Repost', path: ['[6-10]'] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(questions(0).click_target.criteria.g2).toEqual({
      range: '[6-10]',
      elements: ['Like 6', 'Like 7', 'Like 8', 'Repost', 'Like 10'],
    });
    expect(Object.keys(questions(1))).toEqual(['click_target']);
    expect(Object.keys(questions(1).click_target.criteria)).toEqual(['6', '7', '8', '9', '10', 'none']);
  });

  it('keeps narrowing while a group is still too large', async () => {
    const { engine, fetchImpl, questions } = narrowingEngine(
      { operation: choice('CLICK', CLICK_OPS), click_target: choice('g2', GROUPS) },
      { click_target: choice('g4', GROUPS) },
      { click_target: choice('43', ['41', '42', '43', '44', '45', 'none']) },
    );
    const state = busyPage();
    // 125 buttons: 5 groups of 25, then 5 groups of 5
    for (let i = 26; i <= 125; i++) state.selectorMap.set(i, el('button', {}, i, [text(`Like ${i}`)]));
    const { decision, trace } = await engine.decide(state, signal);
    expect(decision?.action).toEqual([{ click_element: { intent: 'CLICK [43] Like 43', index: 43 } }]);
    expect(trace?.path).toEqual(['[26-50]', '[41-45]']);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(Object.keys(questions(1).click_target.criteria)).toEqual(GROUPS);
  });

  it('asks again inside the likeliest groups when unsure of the group', async () => {
    const weighed = (picked: Record<string, number>, ids: string[], confidence: number) => ({
      choice: Object.entries(picked).sort((a, b) => b[1] - a[1])[0][0],
      probabilities: Object.fromEntries(ids.map(id => [id, picked[id] ?? 0])),
      confidence,
    });
    const { engine, fetchImpl, questions } = narrowingEngine(
      { operation: choice('CLICK', CLICK_OPS), click_target: weighed({ g2: 0.45, g4: 0.4, none: 0.15 }, GROUPS, 0.45) },
      { click_target: choice('g2', GROUPS) },
      { click_target: choice('9', ['8', '9', 'none']) },
    );
    const { decision, trace } = await engine.decide(busyPage(), signal);
    expect(decision?.action).toEqual([{ click_element: { intent: 'CLICK [9] Repost', index: 9 } }]);
    // [6-10] and [16-20] come back as five groups of two
    expect(trace?.path).toEqual(['likeliest 10 of 25', '[8-9]']);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(questions(1).click_target.criteria.g2).toEqual({ range: '[8-9]', elements: ['Like 8', 'Repost'] });
  });

  it('defers when unsure and the likeliest options are all that was offered', async () => {
    const { engine, fetchImpl } = narrowingEngine(
      { operation: choice('CLICK', CLICK_OPS), click_target: choice('g2', GROUPS) },
      { click_target: choice('9', ['6', '7', '8', '9', '10', 'none'], 0.4) },
    );
    const { decision, trace } = await engine.decide(busyPage(), signal);
    expect(decision).toBeNull();
    expect(trace).toMatchObject({ deferred: 'unsure which element', target: '[9] Repost', path: ['[6-10]'] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps the set floor on small questions and eases it as options grow', () => {
    expect(targetFloor(0.6, 3)).toBe(0.6);
    expect(targetFloor(0.6, 10)).toBe(0.6);
    expect(targetFloor(0.6, 100)).toBeCloseTo(0.36, 2);
    expect(targetFloor(0.6, 255)).toBeCloseTo(0.29, 2);
  });

  it('takes a 0.4 pick among 100 buttons that a fixed 0.6 floor would defer', async () => {
    const state = busyPage();
    for (let i = 26; i <= 99; i++) state.selectorMap.set(i, el('button', {}, i, [text(`Like ${i}`)]));
    const ids = [...state.selectorMap.keys()].map(String).concat('none');
    const engine = new JevDecisionEngine({
      apiKey: 'sk-or-test',
      textLLM: {} as BaseChatModel,
      getGoal: () => 'Repost the post',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ answers: { operation: choice('CLICK', CLICK_OPS), click_target: choice('9', ids, 0.4) } }),
          { status: 200 },
        ),
    });
    expect((await engine.decide(state, signal)).decision?.action).toEqual([
      { click_element: { intent: 'CLICK [9] Repost', index: 9 } },
    ]);
  });

  it('shortlists the likeliest candidates in page order', () => {
    const space = buildActionSpace(busyPage().selectorMap);
    const probabilities = { '20': 0.3, '3': 0.25, '9': 0.2, none: 0.25 };
    expect(Object.keys(shortlistCandidates(space.targets.CLICK!, probabilities, 255, 2)!)).toEqual(['3', '20']);
    expect(shortlistCandidates(space.targets.CLICK!, { '3': 1 }, 255, 30)).toBeNull();
    const all = Object.fromEntries(Object.keys(space.targets.CLICK!).map(k => [k, 1 / 25]));
    expect(shortlistCandidates(space.targets.CLICK!, all, 255, 30)).toBeNull();
  });

  it('defers when no group or no element in the group matches', async () => {
    const noGroup = narrowingEngine({ operation: choice('CLICK', CLICK_OPS), click_target: choice('none', GROUPS) });
    expect(await noGroup.engine.decide(busyPage(), signal)).toMatchObject({
      decision: null,
      trace: { deferred: 'no element fits CLICK' },
    });
    const noElement = narrowingEngine(
      { operation: choice('CLICK', CLICK_OPS), click_target: choice('g1', GROUPS) },
      { click_target: choice('none', ['1', '2', '3', '4', '5', 'none']) },
    );
    expect(await noElement.engine.decide(busyPage(), signal)).toMatchObject({
      decision: null,
      trace: { deferred: 'no element fits CLICK', path: ['[1-5]'] },
    });
  });
});

describe('Jev 1.14 visual box clicking', () => {
  const signal = new AbortController().signal;
  const CONTROL_OPS = ['CLICK_AT', 'SCROLL_DOWN', 'SCROLL_UP', 'WAIT', 'ABSTAIN', 'DONE', 'BLOCKED'];
  const canvasState = (): BrowserState => ({
    tabs: [],
    elementTree: el('body', {}, null),
    selectorMap: new Map(),
    tabId: 1,
    url: 'https://www.figma.com/design/abc/Untitled',
    title: 'Untitled – Figma',
    screenshot: 'base64jpeg',
    scrollY: 0,
    scrollHeight: 800,
    visualViewportHeight: 800,
  });

  const choice = (picked: string, ids: string[], confidence = 0.95) => ({
    type: 'choice',
    choice: picked,
    probabilities: Object.fromEntries(ids.map(id => [id, id === picked ? 1 : 0])),
    confidence,
  });

  it('parses nested and flat box answers and rejects invalid coordinates', () => {
    expect(parseBoxAnswer({ box: { left: 0.2, right: 0.4, top: 0.1, bottom: 0.3 }, confidence: 0.9 })).toEqual({
      x: 0.3,
      y: 0.2,
      confidence: 0.9,
    });
    expect(parseBoxAnswer({ left: 0.5, right: 0.7, top: 0.4, bottom: 0.6 })).toEqual({
      x: 0.6,
      y: 0.5,
      confidence: null,
    });
    expect(parseBoxAnswer({ left: 0.8, right: 0.2, top: 0.1, bottom: 0.3 })).toBeNull();
    expect(parseBoxAnswer({ left: -0.1, right: 0.2, top: 0.1, bottom: 0.3 })).toBeNull();
  });

  it.each([0.95, 0.2])('captures the box rather than clicking it only when confident (%s)', async confidence => {
    const edges = { left: 0.1, top: 0.2, right: 0.65, bottom: 0.9 };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ answers: { operation: choice('CAPTURE_REGION', [...CONTROL_OPS, 'CAPTURE_REGION']) } }),
      )
      .mockResolvedValueOnce(Response.json({ answers: { box_target: { box: edges, confidence } } }));
    const engine = new JevDecisionEngine({
      apiKey: 'ts-test',
      textLLM: {} as BaseChatModel,
      getGoal: () => '幫我截圖右邊的圖片',
      fetchImpl,
    });
    const result = await engine.decide(canvasState(), signal);
    const body = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
    expect(body.questions.operation.criteria.CAPTURE_REGION).toBeTruthy();
    if (confidence > 0.75) {
      expect(result.decision?.action).toEqual([{ capture_region: { intent: 'Save screenshot', ...edges } }]);
    } else {
      expect(result.decision).toBeNull();
      expect(result.trace?.deferred).toBe('unsure which region to capture');
    }
  });

  it('uses Jev 1.14 box question to click_at on a canvas page with no DOM elements', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ answers: { operation: choice('CLICK_AT', CONTROL_OPS) } }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answers: { box_target: { box: { left: 0.4, right: 0.6, top: 0.2, bottom: 0.4 }, confidence: 0.92 } },
          }),
          { status: 200 },
        ),
      );
    const engine = new JevDecisionEngine({
      apiKey: 'ts-test',
      textLLM: {} as BaseChatModel,
      getGoal: () => 'Click the center of the Figma canvas',
      fetchImpl,
    });
    const result = await engine.decide(canvasState(), signal);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(String(fetchImpl.mock.calls[1][1]?.body));
    expect(secondBody.questions.box_target.type).toBe('box');
    expect(result.decision?.action).toEqual([{ click_at: { intent: 'click_at (0.500, 0.300)', x: 0.5, y: 0.3 } }]);
  });

  it('does not group distinct canvas targets into a single repeated click', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const engine = new JevDecisionEngine({
      apiKey: 'ts-test',
      textLLM: {} as BaseChatModel,
      getGoal: () => 'Click three shapes',
      fetchImpl,
    });
    for (const left of [0.1, 0.3, 0.5]) {
      fetchImpl
        .mockResolvedValueOnce(Response.json({ answers: { operation: choice('CLICK_AT', CONTROL_OPS) } }))
        .mockResolvedValueOnce(
          Response.json({
            answers: { box_target: { box: { left, right: left + 0.1, top: 0.2, bottom: 0.3 }, confidence: 0.96 } },
          }),
        );
      expect((await engine.decide(canvasState(), signal)).decision?.action[0]).toHaveProperty('click_at');
    }
  });

  it('defers to LLM when box confidence is below target floor', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ answers: { operation: choice('CLICK_AT', CONTROL_OPS) } }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            answers: { box_target: { box: { left: 0.4, right: 0.6, top: 0.2, bottom: 0.4 }, confidence: 0.3 } },
          }),
          { status: 200 },
        ),
      );
    const engine = new JevDecisionEngine({
      apiKey: 'ts-test',
      textLLM: {} as BaseChatModel,
      getGoal: () => 'Click the center of the Figma canvas',
      fetchImpl,
    });
    const result = await engine.decide(canvasState(), signal);
    expect(result.decision).toBeNull();
    expect(result.trace?.deferred).toBe('unsure where to click');
  });

  it('buildBoxRequest includes screenshot assets for TypeSafe API', () => {
    const req = buildBoxRequest(canvasState(), 'Click frame', [], 'jev-latest') as Record<string, unknown>;
    expect(req.assets).toBeDefined();
    expect((req.questions as Record<string, { type: string }>).box_target.type).toBe('box');
  });
});

describe('postJev backoff', () => {
  it('stops waiting as soon as the task is cancelled during a retry delay', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('', { status: 429 }));
    const controller = new AbortController();
    const started = Date.now();
    const pending = postJev('https://example.com', 'sk-test', {}, controller.signal, fetchImpl);
    setTimeout(() => controller.abort(new DOMException('Aborted', 'AbortError')), 20);

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - started).toBeLessThan(400);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
