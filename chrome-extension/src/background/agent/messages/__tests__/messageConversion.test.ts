import { describe, it, expect } from 'vitest';
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { convertInputMessages } from '../utils';
import MessageManager, { MessageManagerSettings } from '../service';

describe('converting messages for models without function calling', () => {
  it('merges successive messages without modifying the shared history or dropping content parts', () => {
    const first = new HumanMessage('part one ');
    const second = new HumanMessage({
      content: [
        { type: 'text', text: 'part two ' },
        { type: 'text', text: 'part three' },
      ] as never,
    });
    const third = new HumanMessage(' part four');
    const aiOne = new AIMessage('a');
    const aiTwo = new AIMessage('b');
    const history: BaseMessage[] = [first, second, third, aiOne, aiTwo];

    const converted = convertInputMessages(history, 'deepseek-reasoner');

    expect(String(history[0].content)).toBe('part one ');
    expect(history[1].content).toEqual([
      { type: 'text', text: 'part two ' },
      { type: 'text', text: 'part three' },
    ]);
    expect(String(history[2].content)).toBe(' part four');
    expect(String(history[3].content)).toBe('a');
    expect(String(history[4].content)).toBe('b');

    expect(String(converted[0].content)).toBe('part one part two part three part four');
    expect(converted[0]).not.toBe(first);
    expect(String(converted[1].content)).toBe('ab');
    expect(converted[1]).not.toBe(aiOne);
  });

  it('keeps non-text parts when merging array content', () => {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } };
    const history: BaseMessage[] = [
      new HumanMessage('look at this'),
      new HumanMessage({ content: [{ type: 'text', text: ' and this' }, image] as never }),
    ];

    const converted = convertInputMessages(history, 'deepseek-r1');
    expect(Array.isArray(converted[0].content)).toBe(true);
    expect(converted[0].content).toEqual([
      { type: 'text', text: 'look at this' },
      { type: 'text', text: ' and this' },
      image,
    ]);
    // the original array is still the caller's
    expect(history[0].content).toBe('look at this');
  });
});

describe('sensitive data filtering', () => {
  it('replaces every occurrence and does not mutate the message it was given', () => {
    const manager = new MessageManager(new MessageManagerSettings({ sensitiveData: { TOKEN: 's3cr3t' } }));
    const original = new HumanMessage('call with s3cr3t, then s3cr3t again');
    manager.addMessageWithTokens(original, 'task');

    expect(original.content).toBe('call with s3cr3t, then s3cr3t again');
    const stored = manager.getMessages().at(-1);
    expect(stored).not.toBe(original);
    expect(stored?.content).toBe('call with <secret>TOKEN</secret>, then <secret>TOKEN</secret> again');
  });

  it('treats a $ in a placeholder name literally instead of putting the secret back', () => {
    const manager = new MessageManager(new MessageManagerSettings({ sensitiveData: { 'A$&B': 'topsecret' } }));
    manager.addMessageWithTokens(new HumanMessage('value topsecret topsecret'), 'task');

    const stored = String(manager.getMessages().at(-1)?.content);
    expect(stored).toBe('value <secret>A$&B</secret> <secret>A$&B</secret>');
    expect(stored).not.toContain('topsecret');
  });
});
