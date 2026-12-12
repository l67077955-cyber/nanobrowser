import { describe, it, expect, vi } from 'vitest';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { AgentContext } from '../../types';
import { ActionBuilder } from '../builder';
import { ExecutionState } from '../../event/types';

vi.mock('@extension/i18n', () => ({ t: (key: string, args: string[] = []) => [key, ...args].join(' ') }));

function setup(open: { type: string; message: string } | null) {
  const page = { answerDialog: vi.fn(async () => open) };
  const context = {
    emitEvent: vi.fn(),
    options: { useVision: false },
    controller: new AbortController(),
    browserContext: { getCurrentPage: async () => page },
  } as unknown as AgentContext;
  const action = new ActionBuilder(context, {} as BaseChatModel, null)
    .buildDefaultActions()
    .find(a => a.name() === 'answer_dialog');
  if (!action) throw new Error('answer_dialog is not registered');
  return { action, page };
}

it('reports an unacknowledged click as pending rather than successful', async () => {
  const emitEvent = vi.fn();
  const context = {
    emitEvent,
    options: { useVision: false },
    controller: new AbortController(),
    browserContext: {
      getCurrentPage: async () => ({ clickAt: async () => 'unknown' }),
      getAllTabIds: async () => new Set([1]),
      frontTabId: async () => 1,
    },
  } as unknown as AgentContext;
  const action = new ActionBuilder(context, {} as BaseChatModel, null)
    .buildDefaultActions()
    .find(entry => entry.name() === 'click_at');
  const result = await action?.call({ x: 0.5, y: 0.5 });
  expect(result).toMatchObject({ pending: true, includeInMemory: true, error: expect.stringContaining('unknown') });
  expect(emitEvent.mock.calls.map(call => call[1])).toEqual([ExecutionState.ACT_START, ExecutionState.ACT_FAIL]);
});

describe('answer_dialog', () => {
  it('accepts the open box and says which one it was', async () => {
    const { action, page } = setup({ type: 'confirm', message: 'Delete this draft?' });
    const result = await action.call({ accept: true });
    expect(page.answerDialog).toHaveBeenCalledWith(true, undefined);
    expect(result.extractedContent).toBe('Accepted the confirm box "Delete this draft?"');
  });

  it('answers a prompt with the text', async () => {
    const { action, page } = setup({ type: 'prompt', message: 'Name the list' });
    const result = await action.call({ accept: true, text: 'Groceries' });
    expect(page.answerDialog).toHaveBeenCalledWith(true, 'Groceries');
    expect(result.extractedContent).toContain('with "Groceries"');
  });

  it('says so when no box is open', async () => {
    const { action } = setup(null);
    const result = await action.call({ accept: false });
    expect(result.error).toContain('No confirm or prompt box is open');
  });
});
