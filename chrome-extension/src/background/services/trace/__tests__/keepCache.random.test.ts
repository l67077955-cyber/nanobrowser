import { beforeAll, describe, it, expect, vi } from 'vitest';
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import type { TraceBlob, TraceEntry, TraceStore } from '@extension/storage';
import type * as Recorder from '../recorder';

/**
 * The history goes to a model again with every call and only its last message is new, so what a message was kept
 * as is remembered instead of being built and hashed again. The property is the whole rule: the key a message
 * gets is the key of the message as it is now, whatever was done to it since it was last sent.
 */

vi.mock('@extension/storage', () => ({ traceStore: {} }));
vi.mock('../../../log', () => ({ createLogger: () => ({ info: vi.fn(), warning: vi.fn(), error: vi.fn() }) }));

// imported once the mocks above are in place
let TraceRecorder: typeof Recorder.TraceRecorder;
let traceMessage: typeof Recorder.traceMessage;
let hashOf: typeof Recorder.hashOf;
beforeAll(async () => {
  ({ TraceRecorder, traceMessage, hashOf } = await import('../recorder'));
});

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

const ITERATIONS = 200;
const BASE_SEED = 20261206;

interface Inside {
  entries: TraceEntry[];
  blobs: TraceBlob[];
}

function memoryStore() {
  const entries: TraceEntry[] = [];
  const blobs: TraceBlob[] = [];
  let down = false;
  const store = {
    append: vi.fn(async (_sessionId: string, more: TraceEntry[], moreBlobs: TraceBlob[]) => {
      if (down) throw new Error('the store is down');
      entries.push(...more);
      blobs.push(...moreBlobs);
      return true;
    }),
  } as unknown as TraceStore;
  return {
    store,
    entries,
    blobs,
    isDown: () => down,
    setDown: (value: boolean) => {
      down = value;
    },
  };
}

const WORDS = ['page', 'click', 'result', 'price', 'cart', 'the', 'and', 'of', 'a', 'to'];
const words = (rnd: () => number, n: number) => Array.from({ length: n }, () => pick(rnd, WORDS)).join(' ');

/** content of every shape the trace tells apart: text, and parts with a screenshot in them */
function randomContent(rnd: () => number): string | { type: string; text?: string; image_url?: string }[] {
  if (rnd() < 0.5) return words(rnd, int(rnd, 0, 30));
  const parts: { type: string; text?: string; image_url?: string }[] = [];
  const count = int(rnd, 0, 3);
  for (let i = 0; i < count; i++) {
    if (rnd() < 0.5) parts.push({ type: 'text', text: words(rnd, int(rnd, 0, 10)) });
    else parts.push({ type: 'image_url', image_url: `data:image/png;base64,${'A'.repeat(int(rnd, 1, 40))}` });
  }
  return parts;
}

function randomMessage(rnd: () => number): BaseMessage {
  const kind = rnd();
  const content = randomContent(rnd);
  if (kind < 0.5) return new HumanMessage({ content: content as string });
  if (kind < 0.75) return new SystemMessage({ content: content as string });
  return new AIMessage({
    content: 'tool call',
    tool_calls: [{ name: 'AgentOutput', args: { current_state: { next_goal: words(rnd, 3) } }, id: '1' }],
  });
}

/** the key the message has to get: the hash of the message as it is now */
const keyOfNow = (message: BaseMessage, screenshots: boolean) =>
  hashOf(JSON.stringify(traceMessage(message, screenshots)) ?? 'null');

/**
 * The handler's method as the recorder builds it: on the handler's own type it is optional and takes a model
 * that is a real one, and here it is given a stand-in.
 */
type ChatModelStart = (
  llm: unknown,
  messages: BaseMessage[][],
  runId: string,
  parentRunId: string | undefined,
  extraParams: Record<string, unknown>,
  tags: string[],
  metadata: Record<string, unknown>,
) => void;

function send(recorder: InstanceType<typeof TraceRecorder>, messages: BaseMessage[], runId: string): string[] {
  const handler = recorder.handler as unknown as { handleChatModelStart: ChatModelStart };
  handler.handleChatModelStart(
    { kwargs: { model: 'gpt-5' } },
    [messages],
    runId,
    undefined,
    { invocation_params: { model: 'gpt-5' } },
    ['navigator'],
    { ls_provider: 'openai' },
  );
  const entry = (recorder as unknown as Inside).entries.at(-1) as { messages?: string[] };
  return entry.messages ?? [];
}

describe('what a message is kept as', () => {
  it('is the key of the message as it is now, whatever was done to it since it was last sent', async () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + i);
      const { store, blobs, setDown, isDown } = memoryStore();
      const recorder = new TraceRecorder('chat-1', { store });
      const messages = Array.from({ length: int(rnd, 1, 6) }, () => randomMessage(rnd));
      let run = 0;

      const steps = int(rnd, 2, 8);
      for (let step = 0; step < steps; step++) {
        const action = rnd();
        if (action < 0.25) {
          // a message changed in place, the way cutMessages and the sensitive-data filter change one
          const message = pick(rnd, messages);
          message.content = randomContent(rnd) as string;
        } else if (action < 0.35) {
          // the page as it is now: a new last message, the history before it
          messages[messages.length - 1] = randomMessage(rnd);
        } else if (action < 0.45) {
          recorder.screenshots = !recorder.screenshots;
        } else if (action < 0.55) {
          // a write that fails: what was waiting is lost, and the bodies of that batch are written again with
          // the next entry that refers to them
          send(recorder, messages, `run-${run++}`);
          setDown(true);
          await recorder.flush();
          setDown(false);
        }

        const keys = send(recorder, messages, `run-${run++}`);
        expect(keys).toHaveLength(messages.length);
        messages.forEach((message, index) => {
          expect(keys[index], `step ${step}, message ${index}`).toBe(keyOfNow(message, recorder.screenshots));
        });

        // every key that is referred to has a body, whether it was written just now or before
        await recorder.flush();
        if (!isDown()) {
          const kept = new Set(blobs.map(blob => blob.hash));
          for (const key of keys) expect(kept.has(key), `step ${step}, key ${key}`).toBe(true);
        }
      }
    }
  });

  it('keeps a body that is sent again once, and a body whose message changed as a new one', async () => {
    const { store, blobs } = memoryStore();
    const recorder = new TraceRecorder('chat-1', { store });
    const system = new SystemMessage('You are the navigator.');
    const page = new HumanMessage('the page as it was');

    const first = send(recorder, [system, page], 'run-0');
    const again = send(recorder, [system, page], 'run-1');
    expect(again).toEqual(first);
    await recorder.flush();
    expect(blobs.map(blob => blob.hash)).toEqual([...new Set(blobs.map(blob => blob.hash))]);
    expect(blobs).toHaveLength(2);

    page.content = 'the page as it is now';
    const changed = send(recorder, [system, page], 'run-2');
    expect(changed[0]).toBe(first[0]);
    expect(changed[1]).not.toBe(first[1]);
    await recorder.flush();
    expect(blobs).toHaveLength(3);
    expect(new Set(blobs.map(blob => blob.hash))).toEqual(new Set([...first, changed[1]]));
  });

  it('is kept by the recorder that is asked, when two recorders are given the same messages', async () => {
    const one = memoryStore();
    const two = memoryStore();
    const first = new TraceRecorder('chat-1', { store: one.store });
    const second = new TraceRecorder('chat-2', { store: two.store });
    const messages = [new SystemMessage('You are the navigator.'), new HumanMessage('the page as it is now')];

    const keysOfFirst = send(first, messages, 'run-0');
    const keysOfSecond = send(second, messages, 'run-0');
    expect(keysOfSecond).toEqual(keysOfFirst);
    await first.flush();
    await second.flush();

    // each recorder wrote the bodies its own entries refer to
    const keptByFirst = new Set(one.blobs.map(blob => blob.hash));
    const keptBySecond = new Set(two.blobs.map(blob => blob.hash));
    for (const key of keysOfFirst) expect(keptByFirst.has(key)).toBe(true);
    for (const key of keysOfSecond) expect(keptBySecond.has(key)).toBe(true);
  });
});
