import { describe, it, expect, vi } from 'vitest';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type BrowserContext from '../../browser/context';
import type { AgentContext, AgentOutput } from '../types';
import type { PlannerOutput } from '../agents/planner';
import { Executor } from '../executor';
import { ExecutionState } from '../event/types';

vi.mock('@extension/storage/lib/chat', () => ({
  chatHistoryStore: { storeAgentContext: async () => {} },
}));
vi.mock('../../services/analytics', () => ({
  analytics: { trackTaskStart: async () => {}, trackTaskComplete: async () => {}, trackTaskFailed: async () => {} },
}));

const plan = (done: boolean, final_answer = ''): AgentOutput<PlannerOutput> => ({
  id: 'planner',
  result: {
    observation: '',
    challenges: '',
    done,
    next_steps: '',
    final_answer,
    reasoning: '',
    web_task: true,
    schedule: '',
    schedule_task: '',
    follow_ups: '',
  },
});

function scripted(plans: AgentOutput<PlannerOutput>[], stepsDuringPlan: number[], navigatorDoneAt = -1) {
  const executor = new Executor(
    'read the code',
    'task',
    {} as BrowserContext,
    {
      modelName: 'm',
    } as unknown as BaseChatModel,
  );
  const internals = executor as unknown as {
    context: AgentContext;
    planner: { execute: () => Promise<AgentOutput<PlannerOutput>> };
    navigator: { execute: () => Promise<unknown>; addStateMessageToMemory: () => Promise<void> };
  };
  const pagesPlanned: number[] = [];
  let navigated = 0;
  const waiting: { atStep: number; release: () => void }[] = [];
  internals.navigator.addStateMessageToMemory = async () => {};
  internals.navigator.execute = async () => {
    navigated++;
    for (const w of waiting.filter(w => w.atStep <= navigated)) w.release();
    await new Promise(resolve => setTimeout(resolve, 0));
    return { id: 'navigator', result: { done: navigated === navigatorDoneAt, success: true, doneText: 'done' } };
  };
  internals.planner.execute = () => {
    const call = pagesPlanned.length;
    pagesPlanned.push(navigated);
    const delay = stepsDuringPlan[call] ?? 0;
    if (delay === 0) return Promise.resolve(plans[call]);
    return new Promise(resolve => waiting.push({ atStep: navigated + delay, release: () => resolve(plans[call]) }));
  };
  return { executor, context: internals.context, pagesPlanned, steps: () => navigated };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

describe('a second execute() while the first is still in flight', () => {
  it('is refused until the first call has resolved, not only while its step loop turns', async () => {
    const run = scripted([plan(true, 'first'), plan(true, 'second')], [0, 0]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let terminalSeen = 0;
    run.executor.subscribeExecutionEvents(async event => {
      if (
        event.state !== ExecutionState.TASK_OK &&
        event.state !== ExecutionState.TASK_FAIL &&
        event.state !== ExecutionState.TASK_CANCEL
      )
        return;
      // only the first run's terminal event is held open
      if (terminalSeen++ === 0) await gate;
    });

    let firstResolved = false;
    const first = run.executor.execute().then(() => {
      firstResolved = true;
    });

    for (let i = 0; i < 100 && terminalSeen === 0; i++) await tick();
    expect(terminalSeen).toBe(1);
    // the step loop is over, the first execute() has not resolved
    await tick();
    expect(firstResolved).toBe(false);
    expect(run.executor.isRunning).toBe(true);

    let secondError: unknown = null;
    const second = run.executor.execute().catch(error => {
      secondError = error;
      return undefined;
    });
    await tick();
    await tick();
    expect(secondError).toBeInstanceOf(Error);
    expect((secondError as Error | null)?.message).toMatch('already running');
    expect(run.steps()).toBe(0);

    release();
    await first;
    await second;
    expect(run.executor.isRunning).toBe(false);
  });
});
