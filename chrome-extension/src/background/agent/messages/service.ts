import {
  type BaseMessage,
  type StoredMessage,
  AIMessage,
  HumanMessage,
  type SystemMessage,
  ToolMessage,
  mapStoredMessagesToChatMessages,
} from '@langchain/core/messages';
import { MessageHistory, MessageMetadata } from '@src/background/agent/messages/views';
import { createLogger } from '@src/background/log';
import {
  filterExternalContent,
  wrapUserRequest,
  splitUserTextAndAttachments,
  wrapAttachments,
  pairToolResponses,
  userRequestText,
} from '@src/background/agent/messages/utils';

const logger = createLogger('MessageManager');

// Setup messages, the user's follow-ups and the note left where steps were dropped: never trimmed
const KEPT_TYPES = new Set<string | null>(['init', 'context', 'task', 'trimmed']);
const TRIMMED_NOTE = '[Earlier steps were left out here so the history fits in the model context]';
/**
 * Once over budget, the history is cut down to this share of it, not just under it. Dropping only the oldest step
 * each time changes the start of the history on every step once it is full, and the provider's prompt cache,
 * which matches requests by their start, then misses on nearly the whole prompt at every step. Cut with room to
 * spare, the next steps only add to the end and hit the cache until the history is full again.
 */
const TRIM_TO_SHARE = 0.75;
/** The dropped steps the note lists one by one; older ones are only counted */
const TRIMMED_STEPS_TOLD = 40;
const FINDINGS_HEAD = 'Findings cached in those steps:\n';
const STEPS_HEAD = 'What those steps did, oldest first:\n';

export class MessageManagerSettings {
  maxInputTokens = 128000;
  estimatedCharactersPerToken = 3;
  imageTokens = 800;
  includeAttributes: string[] = [];
  messageContext?: string;
  sensitiveData?: Record<string, string>;
  availableFilePaths?: string[];

  constructor(
    options: {
      maxInputTokens?: number;
      estimatedCharactersPerToken?: number;
      imageTokens?: number;
      includeAttributes?: string[];
      messageContext?: string;
      sensitiveData?: Record<string, string>;
      availableFilePaths?: string[];
    } = {},
  ) {
    if (options.maxInputTokens !== undefined) this.maxInputTokens = options.maxInputTokens;
    if (options.estimatedCharactersPerToken !== undefined)
      this.estimatedCharactersPerToken = options.estimatedCharactersPerToken;
    if (options.imageTokens !== undefined) this.imageTokens = options.imageTokens;
    if (options.includeAttributes !== undefined) this.includeAttributes = options.includeAttributes;
    if (options.messageContext !== undefined) this.messageContext = options.messageContext;
    if (options.sensitiveData !== undefined) this.sensitiveData = options.sensitiveData;
    if (options.availableFilePaths !== undefined) this.availableFilePaths = options.availableFilePaths;
  }
}

/** One message of the history as plain JSON, so that it outlives the executor */
export interface StoredManagedMessage {
  message: StoredMessage;
  type: string | null;
}

export default class MessageManager {
  private history: MessageHistory;
  private toolId: number;
  /** net messages trimToBudget has removed so far: a position taken before a trim is this much further back after it */
  private dropped = 0;
  /** what the steps trimToBudget dropped did, oldest first, and the findings they cached: the note in their place tells it */
  private trimmedSteps: string[] = [];
  private trimmedFindings: string[] = [];
  private settings: MessageManagerSettings;

  constructor(settings: MessageManagerSettings = new MessageManagerSettings()) {
    this.settings = settings;
    this.history = new MessageHistory();
    this.toolId = 1;
  }

  public initTaskMessages(systemMessage: SystemMessage, task: string, messageContext?: string): void {
    // Add system message
    this.addMessageWithTokens(systemMessage, 'init');

    this.addContextMessage(messageContext);

    // Add task instructions
    const taskMessage = MessageManager.taskInstructions(task);
    this.addMessageWithTokens(taskMessage, 'init');

    // Add sensitive data info if sensitive data is provided
    if (this.settings.sensitiveData) {
      const info = `Here are placeholders for sensitive data: ${Object.keys(this.settings.sensitiveData)}`;
      const infoMessage = new HumanMessage({
        content: `${info}\nTo use them, write <secret>the placeholder name</secret>`,
      });
      this.addMessageWithTokens(infoMessage, 'init');
    }

    // Add example output
    const placeholderMessage = new HumanMessage({
      content: 'Example output:',
    });
    this.addMessageWithTokens(placeholderMessage, 'init');

    const toolCallId = this.nextToolId();
    const toolCalls = [
      {
        name: 'AgentOutput',
        args: {
          current_state: {
            evaluation_previous_goal:
              `Success - I successfully clicked on the 'Apple' link from the Google Search results page, 
              which directed me to the 'Apple' company homepage. This is a good start toward finding 
              the best place to buy a new iPhone as the Apple website often list iPhones for sale.`.trim(),
            memory: `I searched for 'iPhone retailers' on Google. From the Google Search results page, 
              I used the 'click_element' tool to click on a element labelled 'Best Buy' but calling 
              the tool did not direct me to a new page. I then used the 'click_element' tool to click 
              on a element labelled 'Apple' which redirected me to the 'Apple' company homepage. 
              Currently at step 3/15.`.trim(),
            next_goal: `Opening the iPhone page to find current prices`,
          },
          action: [{ click_element: { index: 127 } }],
        },
        id: String(toolCallId),
        type: 'tool_call' as const,
      },
    ];

    const exampleToolCall = new AIMessage({
      content: '',
      tool_calls: toolCalls,
    });
    this.addMessageWithTokens(exampleToolCall, 'init');
    this.addToolMessage('Browser started', toolCallId, 'init');

    // Add history start marker
    const historyStartMessage = new HumanMessage({
      content: '[Your task history memory starts here]',
    });
    this.addMessageWithTokens(historyStartMessage);

    // Add available file paths if provided
    if (this.settings.availableFilePaths && this.settings.availableFilePaths.length > 0) {
      const filepathsMsg = new HumanMessage({
        content: `Here are file paths you can use: ${this.settings.availableFilePaths}`,
      });
      this.addMessageWithTokens(filepathsMsg, 'init');
    }
  }

  private addContextMessage(messageContext?: string): void {
    if (messageContext && messageContext.length > 0) {
      const contextMessage = new HumanMessage({
        content: `Context for the task: ${messageContext}`,
      });
      this.addMessageWithTokens(contextMessage, 'context');
    }
  }

  /**
   * The history as plain JSON, without the system prompt and the context message: those are built again on restore
   */
  public exportMessages(): StoredManagedMessage[] {
    return this.history.messages
      .slice(1)
      .filter(m => m.metadata.message_type !== 'context')
      .map(m => ({ message: m.message.toDict(), type: m.metadata.message_type }));
  }

  /**
   * Rebuilds an exported history behind a fresh system prompt and context message
   */
  public restoreMessages(systemMessage: SystemMessage, stored: StoredManagedMessage[], messageContext?: string): void {
    this.addMessageWithTokens(systemMessage, 'init');
    this.addContextMessage(messageContext);
    const messages = mapStoredMessagesToChatMessages(stored.map(s => s.message));
    messages.forEach((message, i) => {
      this.addMessageWithTokens(message, stored[i].type);
      // new tool calls are numbered after the restored ones
      if (message instanceof ToolMessage) {
        this.toolId = Math.max(this.toolId, Number(message.tool_call_id) + 1 || 0);
      }
    });
  }

  public nextToolId(): number {
    const id = this.toolId;
    this.toolId += 1;
    return id;
  }

  /**
   * Createthe task instructions
   * @param task - The raw description of the task
   * @returns A HumanMessage object containing the task instructions
   */
  private static taskInstructions(task: string): HumanMessage {
    const { userText, attachmentsInner } = splitUserTextAndAttachments(task);

    // Filter and wrap user text
    const cleanedTask = userRequestText(userText);
    const content = `Your ultimate task is: """${cleanedTask}""". If you achieved your ultimate task, stop everything and use the done action in the next step to complete the task. If not, continue as usual.`;
    const wrappedUser = wrapUserRequest(content, false);

    // Filter and wrap attachments as untrusted content
    if (attachmentsInner && attachmentsInner.length > 0) {
      const wrappedFiles = wrapAttachments(attachmentsInner);
      return new HumanMessage({ content: `${wrappedUser}\n\n${wrappedFiles}` });
    }

    return new HumanMessage({ content: wrappedUser });
  }

  /**
   * Returns the number of messages in the history
   * @returns The number of messages in the history
   */
  public length(): number {
    return this.history.messages.length;
  }

  /** Estimated size of the history against what the model is allowed to be sent */
  public tokenUsage(): { tokens: number; maxTokens: number } {
    return { tokens: this.history.totalTokens, maxTokens: this.settings.maxInputTokens };
  }

  /**
   * Adds a new task to execute, it will be executed based on the history
   * @param newTask - The raw description of the new task
   */
  public addNewTask(newTask: string): void {
    const { userText, attachmentsInner } = splitUserTextAndAttachments(newTask);

    // Filter and wrap user text
    const cleanedTask = userRequestText(userText);
    // a follow-up is often only an answer to a question the planner asked, and means nothing on its own
    const content = `The user sent a follow-up message: """${cleanedTask}""". Read it together with the previous tasks and your previous answers. If it answers a question you asked, confirms something (for example that they have signed in) or corrects the previous task, your ultimate task is the previous task continued with this information. Otherwise the message is your new ultimate task. Take all of the previous context into account and finish your ultimate task.`;
    const wrappedUser = wrapUserRequest(content, false);

    // Filter and wrap attachments as untrusted content
    let finalContent = wrappedUser;
    if (attachmentsInner && attachmentsInner.length > 0) {
      const wrappedFiles = wrapAttachments(attachmentsInner);
      finalContent = `${wrappedUser}\n\n${wrappedFiles}`;
    }

    const msg = new HumanMessage({ content: finalContent });
    this.addMessageWithTokens(msg, 'task');
  }

  /**
   * The user asks to carry on after the run stopped short (out of steps): the goal stays what it was. It is
   * named again, since "keep going" alone was read as going back to the first task of the session.
   */
  public addContinueTask(text: string, goal: string): void {
    const said = filterExternalContent(splitUserTextAndAttachments(text).userText);
    const task = filterExternalContent(splitUserTextAndAttachments(goal).userText);
    const content = `The user asked you to go on: """${said}""". You stopped before finishing, because the run reached its step limit. Your ultimate task is still the one you were working on: """${task}""". Continue it from where you stopped, on the page as it is now; do not start it over and do not go back to any earlier task of this conversation.`;
    this.addMessageWithTokens(new HumanMessage({ content: wrapUserRequest(content, false) }), 'task');
  }

  /**
   * Something the user said while the task was running: a reply to a question asked, or a remark that
   * changes or adds to the task. It stays in the history, unlike the action results of a single step.
   */
  public addUserNote(note: string): void {
    // kept like a task: dropped with old steps, a correction would be undone without anyone saying so
    this.addMessageWithTokens(new HumanMessage({ content: wrapUserRequest(userRequestText(note), false) }), 'task');
  }

  /**
   * Adds a plan message to the history
   * @param plan - The raw description of the plan
   * @param position - The position to add the plan
   */
  public addPlan(plan?: string, position?: number): void {
    if (plan) {
      const cleanedPlan = filterExternalContent(plan, false);
      const msg = new AIMessage({ content: `<plan>${cleanedPlan}</plan>` });
      this.addMessageWithTokens(msg, null, position === undefined ? undefined : this.safePosition(position));
    }
  }

  /** How many messages trimming has dropped so far; pass it back with a position taken now */
  public droppedCount(): number {
    return this.dropped;
  }

  /** A position never lands between a tool call and its response, or before the start of the history */
  private safePosition(position: number): number {
    const messages = this.history.messages;
    const start = messages.findIndex(m => !KEPT_TYPES.has(m.metadata.message_type)) + 1;
    let p = Math.min(Math.max(position, start), messages.length);
    while (p > start && p < messages.length && messages[p].message instanceof ToolMessage) p--;
    return p;
  }

  /**
   * Adds a state message to the history
   * @param stateMessage - The HumanMessage object containing the state
   */
  public addStateMessage(stateMessage: HumanMessage): void {
    this.addMessageWithTokens(stateMessage);
  }

  /**
   * Adds a model output message to the history
   * @param modelOutput - The model output
   */
  public addModelOutput(modelOutput: Record<string, unknown>): void {
    const toolCallId = this.nextToolId();
    const toolCalls = [
      {
        name: 'AgentOutput',
        args: modelOutput,
        id: String(toolCallId),
        type: 'tool_call' as const,
      },
    ];

    const msg = new AIMessage({
      content: 'tool call',
      tool_calls: toolCalls,
    });
    this.addMessageWithTokens(msg);

    // Need a placeholder for the tool response here to avoid errors sometimes
    // NOTE: in browser-use, it uses an empty string
    this.addToolMessage('tool call response', toolCallId);
  }

  /**
   * Removes the last state message from the history
   */
  public removeLastStateMessage(): void {
    this.history.removeLastStateMessage();
  }

  public getMessages(): BaseMessage[] {
    const messages = this.history.messages
      .filter(m => {
        if (!m.message) {
          console.error(`[MessageManager] Filtering out message with undefined message property:`, m);
          return false;
        }
        return true;
      })
      .map(m => m.message);

    let totalInputTokens = 0;
    logger.debug(`Messages in history: ${this.history.messages.length}:`);

    for (const m of this.history.messages) {
      totalInputTokens += m.metadata.tokens;
      if (m.message) {
        logger.debug(`${m.message.constructor.name} - Token count: ${m.metadata.tokens}`);
      } else {
        console.error(`[MessageManager] Found message with undefined message property:`, m);
        logger.debug(`Message with undefined message property - Token count: ${m.metadata.tokens}`);
      }
    }

    logger.debug(`Total input tokens: ${totalInputTokens}`);
    return pairToolResponses(messages);
  }

  /**
   * Adds a message to the history with the token count metadata
   * @param message - The BaseMessage object to add
   * @param messageType - The type of the message (optional)
   * @param position - The optional position to add the message, if not provided, the message will be added to the end of the history
   */
  public addMessageWithTokens(message: BaseMessage, messageType?: string | null, position?: number): void {
    let filteredMessage = message;
    // filter out sensitive data if provided
    if (this.settings.sensitiveData) {
      filteredMessage = this._filterSensitiveData(message);
    }

    const tokenCount = this._countTokens(filteredMessage);
    const metadata: MessageMetadata = new MessageMetadata(tokenCount, messageType);
    this.history.addMessage(filteredMessage, metadata, position);
  }

  /**
   * Filters out sensitive data from the message
   * @param message - The BaseMessage object to filter
   * @returns The filtered BaseMessage object
   */
  private _filterSensitiveData(message: BaseMessage): BaseMessage {
    let changed = false;
    const replaceSensitive = (value: string): string => {
      let filteredValue = value;
      if (!this.settings.sensitiveData) return filteredValue;

      for (const [key, val] of Object.entries(this.settings.sensitiveData)) {
        // Skip empty values to match Python behavior
        if (!val) continue;
        const placeholder = `<secret>${key}</secret>`;
        // split/join replaces every occurrence literally: String.replace replaces only the first, and
        // interprets `$&` in a key as the matched secret, putting it back into the prompt
        const next = filteredValue.split(val).join(placeholder);
        if (next !== filteredValue) changed = true;
        filteredValue = next;
      }
      return filteredValue;
    };

    let filteredContent: BaseMessage['content'] = message.content;
    if (typeof message.content === 'string') {
      filteredContent = replaceSensitive(message.content);
    } else if (Array.isArray(message.content)) {
      filteredContent = message.content.map(item => {
        // Add null check to match Python's isinstance() behavior
        if (
          typeof item === 'object' &&
          item !== null &&
          'text' in item &&
          typeof (item as { text?: unknown }).text === 'string'
        ) {
          return { ...item, text: replaceSensitive((item as { text: string }).text) };
        }
        return item;
      });
    }

    if (!changed) return message;
    // keep the caller's message (shared with the navigator history) untouched
    const stored = message.toDict();
    (stored.data as unknown as { content: BaseMessage['content'] }).content = filteredContent;
    return mapStoredMessagesToChatMessages([stored])[0];
  }

  /**
   * Counts the tokens in the message
   * @param message - The BaseMessage object to count the tokens
   * @returns The number of tokens in the message
   */
  private _countTokens(message: BaseMessage): number {
    let tokens = 0;

    if (Array.isArray(message.content)) {
      for (const item of message.content) {
        if ('image_url' in item) {
          tokens += this.settings.imageTokens;
        } else if (typeof item === 'object' && 'text' in item) {
          tokens += this._countTextTokens(item.text);
        }
      }
    } else {
      let msg = message.content;
      // Check if it's an AIMessage with tool_calls
      if ('tool_calls' in message) {
        msg += JSON.stringify(message.tool_calls);
      }
      tokens += this._countTextTokens(msg);
    }

    return tokens;
  }

  /**
   * Counts the tokens in the text
   * Rough estimate, no tokenizer provided for now
   * @param text - The text to count the tokens
   * @returns The number of tokens in the text
   */
  private _countTextTokens(text: string): number {
    return Math.floor(text.length / this.settings.estimatedCharactersPerToken);
  }

  /**
   * Cuts the last message if the total tokens exceed the max input tokens
   *
   * Get current message list, potentially trimmed to max tokens
   */
  public cutMessages(): void {
    let diff = this.history.totalTokens - this.settings.maxInputTokens;
    if (diff <= 0) return;

    const lastMsg = this.history.messages[this.history.messages.length - 1];

    // if list with image remove image
    if (Array.isArray(lastMsg.message.content)) {
      let text = '';
      lastMsg.message.content = lastMsg.message.content.filter(item => {
        if ('image_url' in item) {
          diff -= this.settings.imageTokens;
          lastMsg.metadata.tokens -= this.settings.imageTokens;
          this.history.totalTokens -= this.settings.imageTokens;
          logger.debug(
            `Removed image with ${this.settings.imageTokens} tokens - total tokens now: ${this.history.totalTokens}/${this.settings.maxInputTokens}`,
          );
          return false;
        }
        if ('text' in item) {
          text += item.text;
        }
        return true;
      });
      lastMsg.message.content = text;
      this.history.messages[this.history.messages.length - 1] = lastMsg;
    }

    if (diff <= 0) return;

    // if still over, remove text from state message proportionally to the number of tokens needed with buffer
    // Calculate the proportion of content to remove
    const proportionToRemove = diff / lastMsg.metadata.tokens;
    if (proportionToRemove > 0.99) {
      throw new Error(
        `Max token limit reached - history is too long - reduce the system prompt or task. proportion_to_remove: ${proportionToRemove}`,
      );
    }
    logger.debug(
      `Removing ${(proportionToRemove * 100).toFixed(2)}% of the last message (${(proportionToRemove * lastMsg.metadata.tokens).toFixed(2)} / ${lastMsg.metadata.tokens.toFixed(2)} tokens)`,
    );

    const content = lastMsg.message.content as string;
    const charactersToRemove = Math.floor(content.length * proportionToRemove);
    const newContent = content.slice(0, -charactersToRemove);

    // remove tokens and old long message
    this.history.removeLastStateMessage();

    // new message with updated content
    const msg = new HumanMessage({ content: newContent });
    this.addMessageWithTokens(msg);

    const finalMsg = this.history.messages[this.history.messages.length - 1];
    logger.debug(
      `Added message with ${finalMsg.metadata.tokens} tokens - total tokens now: ${this.history.totalTokens}/${this.settings.maxInputTokens} - total messages: ${this.history.messages.length}`,
    );
  }

  /**
   * Once the history outgrows maxInputTokens, drops the oldest steps until it is down to TRIM_TO_SHARE of it. Setup
   * messages, the user's tasks and remarks and the newest message (the page as it is now) stay; a tool call goes
   * together with the tool messages answering it. A note in their place says what the dropped steps did and keeps
   * the findings they cached, so the agent neither redoes them nor loses what it gathered.
   * @returns how many messages were dropped
   */
  public trimToBudget(): number {
    const messages = this.history.messages;
    // the history start marker is the first message that is not part of the setup
    const start = messages.findIndex(m => !KEPT_TYPES.has(m.metadata.message_type)) + 1;
    if (start === 0) return 0;
    if (this.history.totalTokens <= this.settings.maxInputTokens) return 0;
    const target = Math.floor(this.settings.maxInputTokens * TRIM_TO_SHARE);
    const hasNote = messages[start]?.metadata.message_type === 'trimmed';
    const oldNote = hasNote ? messages[start].metadata.tokens : 0;
    // a note restored with a saved session: what it told is carried over, since the lists behind it are not saved
    if (hasNote && !this.trimmedSteps.length && !this.trimmedFindings.length) {
      const told = String(messages[start].message.content).slice(TRIMMED_NOTE.length).trim();
      if (told) this.trimmedFindings.push(told);
    }
    // the note grows with every step dropped: room is kept for it. Nothing is taken out of the history while the
    // steps are tried, so the note's length is all that is needed here (counted as _countTextTokens counts a
    // string), and one pass takes out what was dropped
    let total = this.history.totalTokens;
    const droppedIndexes: number[] = [];
    let i = start;
    while (
      total - oldNote + Math.floor(this.trimmedNoteLength() / this.settings.estimatedCharactersPerToken) >
      target
    ) {
      while (i < messages.length - 1 && KEPT_TYPES.has(messages[i].metadata.message_type)) i++;
      if (i >= messages.length - 1) break;
      const first = messages[i].message;
      let count = 1;
      if (first instanceof AIMessage && (first.tool_calls?.length ?? 0) > 0) {
        while (i + count < messages.length - 1 && messages[i + count].message instanceof ToolMessage) count++;
      }
      for (let k = 0; k < count; k++) {
        this.recordDropped(messages[i + k].message);
        total -= messages[i + k].metadata.tokens;
        droppedIndexes.push(i + k);
      }
      i += count;
    }
    const dropped = droppedIndexes.length;
    if (dropped === 0) return 0;
    const droppedSet = new Set(droppedIndexes);
    for (const index of droppedIndexes) this.history.totalTokens -= messages[index].metadata.tokens;
    this.history.messages = messages.filter((_, index) => !droppedSet.has(index));
    this.dropped += dropped;
    // the note is written once per trim, not per step: until the next trim the history keeps its start
    if (hasNote) this.history.removeMessage(start);
    else this.dropped -= 1; // the note takes a place in front of every later position
    this.addMessageWithTokens(new HumanMessage({ content: this.trimmedNote() }), 'trimmed', start);
    logger.info(
      `Dropped ${dropped} old messages - total tokens now: ${this.history.totalTokens}/${this.settings.maxInputTokens}`,
    );
    return dropped;
  }

  /** Keeps from a message being dropped what the note in its place tells: the step's goal, a page read, a finding */
  private recordDropped(message: BaseMessage): void {
    if (message instanceof AIMessage) {
      const output = message.tool_calls?.find(call => call.name === 'AgentOutput')?.args as
        | { current_state?: { next_goal?: unknown } }
        | undefined;
      const goal = output?.current_state?.next_goal;
      if (typeof goal === 'string' && goal.trim()) this.trimmedSteps.push(goal.trim().slice(0, 200));
      return;
    }
    if (!(message instanceof HumanMessage) || typeof message.content !== 'string') return;
    const text = message.content;
    if (text.startsWith('Action result: ') && text.includes('Cached findings:')) {
      this.trimmedFindings.push(text.slice('Action result: '.length));
      return;
    }
    const read = /^Action result: Text of "(.*?)" \((\S+)\), characters (\d+-\d+) of (\d+)/.exec(text);
    if (read) this.trimmedSteps.push(`read the text of "${read[1]}" (${read[2]}), characters ${read[3]} of ${read[4]}`);
    else if (text.startsWith('Action error: ')) this.trimmedSteps.push(text.slice(0, 200));
  }

  private trimmedNote(): string {
    const parts = [TRIMMED_NOTE];
    if (this.trimmedFindings.length) parts.push(`${FINDINGS_HEAD}${this.trimmedFindings.join('\n')}`);
    const steps = this.trimmedSteps.slice(-TRIMMED_STEPS_TOLD);
    const untold = this.trimmedSteps.length - steps.length;
    if (steps.length) {
      parts.push(
        `${STEPS_HEAD}${untold ? `- (${untold} steps before these)\n` : ''}${steps.map(step => `- ${step}`).join('\n')}`,
      );
    }
    return parts.join('\n');
  }

  /** The length of trimmedNote() without building it: trimToBudget asks for it once per step it tries to drop */
  private trimmedNoteLength(): number {
    // the parts, joined by a newline: the note, then what was found, then what was done
    let length = TRIMMED_NOTE.length;
    if (this.trimmedFindings.length) {
      length +=
        1 +
        FINDINGS_HEAD.length +
        this.trimmedFindings.reduce((sum, finding) => sum + finding.length, 0) +
        this.trimmedFindings.length -
        1;
    }
    const steps = this.trimmedSteps.slice(-TRIMMED_STEPS_TOLD);
    if (steps.length) {
      const untold = this.trimmedSteps.length - steps.length;
      length +=
        1 +
        STEPS_HEAD.length +
        (untold ? `- (${untold} steps before these)\n`.length : 0) +
        steps.reduce((sum, step) => sum + step.length + 2, 0) +
        steps.length -
        1;
    }
    return length;
  }

  /**
   * Adds a tool message to the history
   * @param content - The content of the tool message
   * @param toolCallId - The tool call id of the tool message, if not provided, a new tool call id will be generated
   * @param messageType - The type of the tool message
   */
  public addToolMessage(content: string, toolCallId?: number, messageType?: string | null): void {
    const id = toolCallId ?? this.nextToolId();
    const msg = new ToolMessage({ content, tool_call_id: String(id) });
    this.addMessageWithTokens(msg, messageType);
  }
}
