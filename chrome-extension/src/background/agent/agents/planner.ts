import { BaseAgent, type BaseAgentOptions, type ExtraAgentOptions } from './base';
import { createLogger, describeError } from '@src/background/log';
import { z } from 'zod';
import type { AgentOutput } from '../types';
import { HumanMessage } from '@langchain/core/messages';
import { Actors, ExecutionState } from '../event/types';
import {
  ChatModelAuthError,
  ChatModelBadRequestError,
  ChatModelForbiddenError,
  isAbortedError,
  isAuthenticationError,
  isBadRequestError,
  isForbiddenError,
  LLM_FORBIDDEN_ERROR_MESSAGE,
  ModelTimeoutError,
  RequestCancelledError,
} from './errors';
import { convertMessagesForPlanner, stripBoundaryTags } from '../messages/utils';
const logger = createLogger('PlannerAgent');

// Define Zod schema for planner output
export const plannerOutputSchema = z.object({
  observation: z.string(),
  challenges: z.string(),
  done: z.union([
    z.boolean(),
    z.string().transform(val => {
      if (val.toLowerCase() === 'true') return true;
      if (val.toLowerCase() === 'false') return false;
      throw new Error('Invalid boolean string');
    }),
  ]),
  next_steps: z.string(),
  final_answer: z.string(),
  reasoning: z.string(),
  /** when to run a task the user asked to have done later or repeatedly, e.g. "daily 09:00" */
  schedule: z.string(),
  schedule_task: z.string(),
  /** once done: up to three tasks the user would likely ask for next, one per line */
  follow_ups: z.string(),
  web_task: z.union([
    z.boolean(),
    z.string().transform(val => {
      if (val.toLowerCase() === 'true') return true;
      if (val.toLowerCase() === 'false') return false;
      throw new Error('Invalid boolean string');
    }),
  ]),
});

export type PlannerOutput = z.infer<typeof plannerOutputSchema>;

/** The planner's follow-ups as tasks: one per line, numbering and bullets dropped, three at most */
export function cleanedPlanFollowUps(text: string): string[] {
  return text
    .split(/\\n|\n/)
    .map(line => line.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 3);
}

export class PlannerAgent extends BaseAgent<typeof plannerOutputSchema, PlannerOutput> {
  // A plan that does not say the task is done leaves it going: the next plan decides again
  protected override readonly fieldDefaults = { done: false, schedule: '', schedule_task: '', follow_ups: '' };

  constructor(options: BaseAgentOptions, extraOptions?: Partial<ExtraAgentOptions>) {
    super(plannerOutputSchema, options, { ...extraOptions, id: 'planner' });
  }

  /** `signal` lets the executor call off a plan it no longer needs, besides stopping with the task */
  async execute(signal?: AbortSignal): Promise<AgentOutput<PlannerOutput>> {
    try {
      this.context.emitEvent(Actors.PLANNER, ExecutionState.STEP_START, 'Planning...');
      // get all messages from the message manager, state message should be the last one
      const messages = this.context.messageManager.getMessages();
      // Use full message history except the first one
      const plannerMessages = [this.prompt.getSystemMessage(), ...messages.slice(1)];

      // Remove images from last message if vision is not enabled for planner but vision is enabled
      if (!this.context.options.useVisionForPlanner && this.context.options.useVision) {
        const lastStateMessage = plannerMessages[plannerMessages.length - 1];
        let newMsg = '';

        if (Array.isArray(lastStateMessage.content)) {
          for (const msg of lastStateMessage.content) {
            if (msg.type === 'text') {
              newMsg += msg.text;
            }
            // Skip image_url messages
          }
        } else {
          newMsg = lastStateMessage.content;
        }

        plannerMessages[plannerMessages.length - 1] = new HumanMessage(newMsg);
      }

      const started = performance.now();
      const modelOutput = await this.invoke(convertMessagesForPlanner(plannerMessages), signal);
      const latencyMs = Math.round(performance.now() - started);
      if (!modelOutput) {
        throw new Error('Failed to validate planner output');
      }

      // page content was already filtered on the way in; here only strip fake trust-boundary tags
      const observation = stripBoundaryTags(modelOutput.observation);
      const final_answer = stripBoundaryTags(modelOutput.final_answer);
      const next_steps = stripBoundaryTags(modelOutput.next_steps);
      const challenges = stripBoundaryTags(modelOutput.challenges);
      const reasoning = stripBoundaryTags(modelOutput.reasoning);
      const schedule = stripBoundaryTags(modelOutput.schedule ?? '');
      const schedule_task = stripBoundaryTags(modelOutput.schedule_task ?? '');
      const follow_ups = stripBoundaryTags(modelOutput.follow_ups ?? '');
      const followUps = cleanedPlanFollowUps(follow_ups);

      const cleanedPlan: PlannerOutput = {
        ...modelOutput,
        observation,
        challenges,
        reasoning,
        final_answer,
        next_steps,
        schedule,
        schedule_task,
        follow_ups,
      };

      // If task is done, emit the final answer; otherwise emit next steps
      const eventMessage = cleanedPlan.done ? cleanedPlan.final_answer : cleanedPlan.next_steps;
      this.context.emitEvent(Actors.PLANNER, ExecutionState.STEP_OK, eventMessage, {
        kind: 'planner',
        model: this.modelName,
        latencyMs,
        done: Boolean(cleanedPlan.done),
        ...(cleanedPlan.done && followUps.length > 0 ? { followUps } : {}),
      });
      logger.info('Planner output', JSON.stringify(cleanedPlan, null, 2));

      return {
        id: this.id,
        result: cleanedPlan,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      // Check if this is an authentication error
      if (error instanceof ModelTimeoutError) {
        throw error;
      } else if (isAuthenticationError(error)) {
        throw new ChatModelAuthError(errorMessage, error);
      } else if (isBadRequestError(error)) {
        throw new ChatModelBadRequestError(errorMessage, error);
      } else if (isAbortedError(error)) {
        throw new RequestCancelledError(errorMessage);
      } else if (isForbiddenError(error)) {
        throw new ChatModelForbiddenError(LLM_FORBIDDEN_ERROR_MESSAGE, error);
      }

      logger.error(`Planning failed: ${describeError(error)}`);
      this.context.emitEvent(Actors.PLANNER, ExecutionState.STEP_FAIL, `Planning failed: ${errorMessage}`);
      return {
        id: this.id,
        error: errorMessage,
      };
    }
  }
}
