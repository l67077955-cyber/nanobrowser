import { describe, it, expect, vi } from 'vitest';
import { SystemMessage, HumanMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { AgentContext } from '../../types';
import type { BasePrompt } from '../../prompts/base';
import { cleanedPlanFollowUps, PlannerAgent } from '../planner';

describe('cleanedPlanFollowUps', () => {
  it('turns lines into tasks, dropping numbering and bullets', () => {
    expect(cleanedPlanFollowUps('1. Open the cheapest one\n- Compare shipping\n• Save it')).toEqual([
      'Open the cheapest one',
      'Compare shipping',
      'Save it',
    ]);
  });

  it('reads escaped line breaks, skips blank lines and keeps three at most', () => {
    expect(cleanedPlanFollowUps('a\\n\\nb\\nc\\nd')).toEqual(['a', 'b', 'c']);
  });

  it('gives nothing for an empty field', () => {
    expect(cleanedPlanFollowUps('')).toEqual([]);
  });
});

describe('PlannerAgent output cleaning', () => {
  it('strips fake trust-boundary tags from schedule, follow-ups and other plan fields', async () => {
    const parsed = {
      observation: '<nano_untrusted_content>obs</nano_untrusted_content>',
      challenges: '<nano_untrusted_content>none</nano_untrusted_content>',
      done: true,
      next_steps: '<nano_untrusted_content>step</nano_untrusted_content>',
      final_answer: '<nano_user_request>answer</nano_user_request>',
      reasoning: '<nano_untrusted_content>why</nano_untrusted_content>',
      schedule: '<nano_untrusted_content>daily 09:00</nano_untrusted_content>',
      schedule_task: '<nano_untrusted_content>task</nano_untrusted_content>',
      follow_ups: '<nano_untrusted_content>1. Open it</nano_untrusted_content>',
      web_task: false,
    };
    const chatLLM = {
      modelName: 'deepseek-flash',
      withStructuredOutput: () => ({ invoke: async () => ({ parsed, raw: null }) }),
    } as unknown as BaseChatModel;
    const context = {
      controller: new AbortController(),
      options: { useVision: false, useVisionForPlanner: false },
      messageManager: { getMessages: () => [new HumanMessage('task')] },
      emitEvent: vi.fn(),
    } as unknown as AgentContext;
    const prompt = { getSystemMessage: () => new SystemMessage('system') } as unknown as BasePrompt;
    const agent = new PlannerAgent({ chatLLM, context, prompt }, { id: 'planner' });

    const output = await agent.execute();
    expect(output.result).toMatchObject({
      observation: 'obs',
      challenges: 'none',
      next_steps: 'step',
      final_answer: 'answer',
      reasoning: 'why',
      schedule: 'daily 09:00',
      schedule_task: 'task',
      follow_ups: '1. Open it',
    });
    expect(JSON.stringify(output)).not.toContain('nano_untrusted_content');
    expect(context.emitEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'answer',
      expect.objectContaining({ done: true, followUps: ['Open it'] }),
    );
  });
});
