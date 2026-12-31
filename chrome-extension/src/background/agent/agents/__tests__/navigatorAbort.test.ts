import { describe, it, expect } from 'vitest';
import type { EngineResult } from '../../engines/types';
import { decideWithEngineOrLLM } from '../navigator';

const llmOutput = { action: [{ done: {} }] };
const engineDecision = { action: [{ click_element: { index: 1 } }] };
const decided = { decision: engineDecision } as unknown as EngineResult;

/** Like a real request: an already aborted signal fails at once, an abort while it waits rejects it */
function request<T>(ms: number, value: T, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(value), ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    });
  });
}

describe('a step decided after the task was already cancelled', () => {
  it('must not hand back a decision for a task that was cancelled before the step began', async () => {
    const task = new AbortController();
    task.abort();

    let engineCalls = 0;
    let llmCalls = 0;
    const pending = decideWithEngineOrLLM(
      task.signal,
      signal => {
        engineCalls++;
        return request(5, decided, signal);
      },
      signal => {
        llmCalls++;
        return request(5, llmOutput, signal);
      },
    );

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(engineCalls).toBe(1);
    expect(llmCalls).toBe(1);
  });
});
