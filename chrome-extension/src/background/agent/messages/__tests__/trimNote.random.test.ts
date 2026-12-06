import { describe, it, expect } from 'vitest';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import MessageManager, { MessageManagerSettings } from '../service';

/**
 * The note left where steps were dropped is asked for its length once per step that is tried, so it is counted
 * without being built, and nothing is taken out of the history until the steps to drop are known. Two things must
 * not change: the count is the length of the note, and a trim leaves the history the old way left it.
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

const ITERATIONS = 300;
const BASE_SEED = 20261206;

/** as the manager has them */
const KEPT_TYPES = new Set<string | null>(['init', 'context', 'task', 'trimmed']);
const TRIMMED_NOTE = '[Earlier steps were left out here so the history fits in the model context]';
const TRIM_TO_SHARE = 0.75;

/** what a trim reads and changes */
interface Inside {
  history: {
    messages: { message: BaseMessage; metadata: { tokens: number; message_type: string | null } }[];
    totalTokens: number;
    removeMessage(index?: number): void;
  };
  settings: { maxInputTokens: number; estimatedCharactersPerToken: number };
  dropped: number;
  trimmedSteps: string[];
  trimmedFindings: string[];
  trimmedNote(): string;
  trimmedNoteLength(): number;
  recordDropped(message: BaseMessage): void;
  _countTextTokens(text: string): number;
  addMessageWithTokens(message: BaseMessage, messageType?: string | null, position?: number): void;
}
const inside = (manager: MessageManager) => manager as unknown as Inside;

const texts = (manager: MessageManager) => manager.getMessages().map(m => String(m.content));
const tokensOf = (manager: MessageManager) => manager.tokenUsage().tokens;

/**
 * trimToBudget as it was before the note's length was counted without building it and before the steps to drop
 * were taken out in one pass: taken from the committed file, so that the two can be told apart.
 */
function oldTrim(manager: MessageManager): number {
  const self = inside(manager);
  const messages = self.history.messages;
  const start = messages.findIndex(m => !KEPT_TYPES.has(m.metadata.message_type)) + 1;
  if (start === 0) return 0;
  if (self.history.totalTokens <= self.settings.maxInputTokens) return 0;
  const target = Math.floor(self.settings.maxInputTokens * TRIM_TO_SHARE);
  const hasNote = messages[start]?.metadata.message_type === 'trimmed';
  const oldNote = hasNote ? messages[start].metadata.tokens : 0;
  if (hasNote && !self.trimmedSteps.length && !self.trimmedFindings.length) {
    const told = String(messages[start].message.content).slice(TRIMMED_NOTE.length).trim();
    if (told) self.trimmedFindings.push(told);
  }
  const fits = () => self.history.totalTokens - oldNote + self._countTextTokens(self.trimmedNote()) <= target;
  let dropped = 0;
  while (!fits()) {
    let i = start;
    while (i < messages.length - 1 && KEPT_TYPES.has(messages[i].metadata.message_type)) i++;
    if (i >= messages.length - 1) break;
    const first = messages[i].message;
    let count = 1;
    if (first instanceof AIMessage && (first.tool_calls?.length ?? 0) > 0) {
      while (i + count < messages.length - 1 && messages[i + count].message instanceof ToolMessage) count++;
    }
    for (let k = 0; k < count; k++) {
      self.recordDropped(messages[i].message);
      self.history.removeMessage(i);
    }
    dropped += count;
    self.dropped += count;
  }
  if (dropped === 0) return 0;
  if (hasNote) self.history.removeMessage(start);
  else self.dropped -= 1;
  self.addMessageWithTokens(new HumanMessage({ content: self.trimmedNote() }), 'trimmed', start);
  return dropped;
}

/** a step, a finding or an error, of a size that makes a trim drop some of them and keep others */
function randomResult(rnd: () => number, step: number, findings = true): HumanMessage {
  const size = int(rnd, 0, findings ? 400 : 700);
  const filler = 'x'.repeat(size);
  const kind = rnd();
  if (findings && kind < 0.25) return new HumanMessage(`Action result: Cached findings: finding ${step} ${filler}`);
  if (kind < 0.5) {
    const end = int(rnd, 0, size);
    return new HumanMessage(
      `Action result: Text of "T${step}" (https://a.example/${step}), characters 0-${end} of ${size}:\n${filler}`,
    );
  }
  if (kind < 0.65) return new HumanMessage(`Action error: ${filler}`);
  return new HumanMessage(`Action result: ${filler}`);
}

/** steps as a run makes them: a model output, what came of it, and now and then something the user said */
function addSteps(manager: MessageManager, rnd: () => number, steps: number, findings = true, notes = true): void {
  for (let step = 1; step <= steps; step++) {
    if (notes && rnd() < 0.15) manager.addUserNote(`the user said ${step}`);
    if (notes && rnd() < 0.1) manager.addNewTask(`now book ${step}`);
    manager.addModelOutput({ current_state: { next_goal: `goal ${step} ${'g'.repeat(int(rnd, 0, 220))}` } });
    manager.addMessageWithTokens(randomResult(rnd, step, findings));
  }
}

function randomHistory(
  rnd: () => number,
  maxInputTokens: number,
  findings = true,
  notes = true,
  steps: [number, number] = [0, 26],
): MessageManager {
  const manager = new MessageManager(new MessageManagerSettings({ maxInputTokens }));
  manager.initTaskMessages(new SystemMessage('system'), 'find the cheapest flight');
  addSteps(manager, rnd, int(rnd, steps[0], steps[1]), findings, notes);
  manager.addStateMessage(new HumanMessage(`current page ${'p'.repeat(int(rnd, 0, 600))}`));
  return manager;
}

/** text with the shapes that make a length wrong: newlines, an empty string, characters outside ASCII */
function randomNoteLine(rnd: () => number): string {
  const pieces = ['x'.repeat(int(rnd, 0, 40)), '\n', 'ü', '- (3 steps before these)', '', ' ', '🎉', '\t'];
  return Array.from({ length: int(rnd, 0, 4) }, () => pieces[Math.floor(rnd() * pieces.length)]).join('');
}

describe('the length of the note left where steps were dropped', () => {
  it('is the length of the note', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + i);
      const manager = new MessageManager(new MessageManagerSettings());
      const lists = inside(manager);
      const steps = int(rnd, 0, 70);
      for (let s = 0; s < steps; s++) lists.trimmedSteps.push(randomNoteLine(rnd));
      const findings = int(rnd, 0, 6);
      for (let f = 0; f < findings; f++) lists.trimmedFindings.push(randomNoteLine(rnd));
      expect(lists.trimmedNoteLength(), `${steps} steps, ${findings} findings`).toBe(lists.trimmedNote().length);
    }
  });

  it('is what a trim counts the note as, for a history that has just been trimmed', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 5000 + i);
      const manager = randomHistory(rnd, int(rnd, 300, 4000));
      manager.trimToBudget();
      const lists = inside(manager);
      expect(lists.trimmedNoteLength()).toBe(lists.trimmedNote().length);
    }
  });
});

describe('a trim', () => {
  it('leaves the history the old way left it, whatever the steps and the budget', () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const seed = BASE_SEED + 10_000 + i;
      const maxInputTokens = int(mulberry32(seed), 200, 4000);
      // the same history twice: one is trimmed the way it is now, the other the way it was
      const manager = randomHistory(mulberry32(seed), maxInputTokens);
      const twin = randomHistory(mulberry32(seed), maxInputTokens);
      const history = inside(manager).history;
      const lengthBefore = manager.length();
      const before = texts(manager);
      const hadNote = before.some(text => text.includes('left out here'));
      const droppedBefore = manager.droppedCount();

      const dropped = manager.trimToBudget();
      const droppedOld = oldTrim(twin);

      const label = `${lengthBefore} messages, budget ${maxInputTokens}, dropped ${dropped}`;
      expect(dropped, label).toBe(droppedOld);
      expect(texts(manager), label).toEqual(texts(twin));
      expect(tokensOf(manager), label).toBe(tokensOf(twin));
      expect(manager.droppedCount(), label).toBe(twin.droppedCount());
      expect(inside(manager).trimmedSteps, label).toEqual(inside(twin).trimmedSteps);
      expect(inside(manager).trimmedFindings, label).toEqual(inside(twin).trimmedFindings);

      // the total is the messages that are left: nothing is counted twice or lost
      expect(tokensOf(manager), label).toBe(history.messages.reduce((sum, m) => sum + m.metadata.tokens, 0));

      // what was dropped is what is gone, and the note takes one place unless there was one already or nothing
      // was dropped at all
      const noteAdded = dropped > 0 && !hadNote;
      expect(manager.length(), label).toBe(lengthBefore - dropped + (noteAdded ? 1 : 0));
      expect(manager.droppedCount(), label).toBe(droppedBefore + dropped - (noteAdded ? 1 : 0));
      expect(texts(manager).filter(text => text.includes('left out here')).length, label).toBeLessThanOrEqual(1);

      // the setup and the page as it is now are untouched
      expect(texts(manager).slice(0, 6), label).toEqual(before.slice(0, 6));
      expect(texts(manager).at(-1), label).toBe(before.at(-1));

      // a tool call is never left without its response
      const messages = manager.getMessages();
      messages.forEach((message, index) => {
        if (!(message instanceof ToolMessage)) return;
        const call = messages[index - 1];
        expect(call, label).toBeInstanceOf(AIMessage);
        expect(
          (call as AIMessage).tool_calls?.map(c => c.id),
          label,
        ).toContain(message.tool_call_id);
      });

      // either it fits with room to spare, or there was nothing left to drop: the history start marker and
      // everything before it are the setup and are never dropped
      const start = history.messages.findIndex(m => !KEPT_TYPES.has(m.metadata.message_type)) + 1;
      const droppableLeft = history.messages.some(
        (m, index) => index >= start && index < history.messages.length - 1 && !KEPT_TYPES.has(m.metadata.message_type),
      );
      if (droppableLeft) {
        expect(tokensOf(manager), label).toBeLessThanOrEqual(Math.floor(maxInputTokens * TRIM_TO_SHARE));
      }
    }
  });

  it('leaves it the old way when a note is already in place and steps come after it', () => {
    // The path this is for: a note in the history, steps dropped, and room left, so that what the note already
    // costs decides where the trim stops. Without findings and without the user's own messages the note stays
    // small enough for a trim to stop, and a history longer than the budget puts a note in place.
    let stoppedWithANote = 0;
    for (let i = 0; i < ITERATIONS; i++) {
      const seed = BASE_SEED + 20_000 + i;
      const maxInputTokens = int(mulberry32(seed), 4000, 8000);
      const manager = randomHistory(mulberry32(seed), maxInputTokens, false, false, [40, 90]);
      const twin = randomHistory(mulberry32(seed), maxInputTokens, false, false, [40, 90]);
      // a first trim that has something to do, so that the second one starts with a note in the history
      manager.trimToBudget();
      oldTrim(twin);
      const more = int(mulberry32(seed + 2), 20, 50);
      addSteps(manager, mulberry32(seed + 1), more, false, false);
      addSteps(twin, mulberry32(seed + 1), more, false, false);
      const page = `current page ${'p'.repeat(int(mulberry32(seed + 3), 0, 600))}`;
      manager.addStateMessage(new HumanMessage(page));
      twin.addStateMessage(new HumanMessage(page));

      const history = inside(manager).history;
      const start = history.messages.findIndex(m => !KEPT_TYPES.has(m.metadata.message_type)) + 1;
      const hasNote = history.messages[start]?.metadata.message_type === 'trimmed';
      const label = `budget ${maxInputTokens}, ${manager.length()} messages`;

      const dropped = manager.trimToBudget();
      expect(dropped, label).toBe(oldTrim(twin));
      expect(texts(manager), label).toEqual(texts(twin));
      expect(tokensOf(manager), label).toBe(tokensOf(twin));
      expect(manager.droppedCount(), label).toBe(twin.droppedCount());
      expect(inside(manager).trimmedSteps, label).toEqual(inside(twin).trimmedSteps);
      expect(inside(manager).trimmedFindings, label).toEqual(inside(twin).trimmedFindings);
      expect(texts(manager).filter(text => text.includes('left out here')).length, label).toBeLessThanOrEqual(1);
      if (hasNote && dropped > 0 && tokensOf(manager) <= Math.floor(maxInputTokens * TRIM_TO_SHARE)) {
        stoppedWithANote++;
      }
    }
    // a generator that never reaches that path would make the comparisons above say nothing about it
    expect(stoppedWithANote).toBeGreaterThan(0);
  });
});
