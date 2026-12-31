import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

/** An update that changes nothing stores nothing: a read is not a write, and cannot fail as one */

const state = {
  values: new Map<string, unknown>(),
  listeners: [] as ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) => void)[],
  sets: [] as string[],
  failSet: false,
};

const chromeStub = {
  storage: {
    local: {
      get: async (keys: string[]) => {
        const out: Record<string, unknown> = {};
        for (const key of keys) if (state.values.has(key)) out[key] = structuredClone(state.values.get(key));
        return out;
      },
      set: async (items: Record<string, unknown>) => {
        for (const key of Object.keys(items)) state.sets.push(key);
        if (state.failSet) throw new Error('QUOTA_BYTES quota exceeded');
        const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
        for (const [key, value] of Object.entries(items)) {
          changes[key] = { oldValue: state.values.get(key), newValue: structuredClone(value) };
          state.values.set(key, structuredClone(value));
        }
        state.listeners.forEach(listener => listener(changes));
      },
      onChanged: {
        addListener: (listener: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) => void) =>
          state.listeners.push(listener),
      },
    },
  },
};

import type { createFavoritesStorage as CreateFavoritesStorage } from '../../../../packages/storage/lib/prompt/favorites';
import type { memoryStore as MemoryStore } from '../../../../packages/storage/lib/memory';
import type { chatHistoryStore as ChatHistoryStore } from '../../../../packages/storage/lib/chat/history';

let createFavoritesStorage: typeof CreateFavoritesStorage;
let favorites: ReturnType<typeof CreateFavoritesStorage>;
let memoryStore: typeof MemoryStore;
let chatHistoryStore: typeof ChatHistoryStore;

beforeAll(async () => {
  vi.stubGlobal('chrome', chromeStub);
  vi.stubGlobal('navigator', {});
  ({ createFavoritesStorage } = await import('../../../../packages/storage/lib/prompt/favorites'));
  ({ memoryStore } = await import('../../../../packages/storage/lib/memory'));
  ({ chatHistoryStore } = await import('../../../../packages/storage/lib/chat/history'));
});

beforeEach(() => {
  state.values.clear();
  state.listeners.length = 0;
  state.sets.length = 0;
  state.failSet = false;
  favorites = createFavoritesStorage();
});

describe('favourite prompts', () => {
  it('getAllPrompts leaves storage alone once the defaults are seeded', async () => {
    await favorites.getAllPrompts(); // first read seeds the three defaults
    state.sets.length = 0;
    const reads = [favorites.getAllPrompts(), favorites.getAllPrompts(), favorites.getAllPrompts()];
    const prompts = await Promise.all(reads);
    expect(prompts[0]).toHaveLength(3);
    expect(state.sets).toEqual([]);
  });
});

describe('favourite prompts when storage is full', () => {
  it('getAllPrompts still returns the stored prompts when chrome.storage.local.set rejects', async () => {
    await favorites.getAllPrompts(); // seed
    state.sets.length = 0;
    state.failSet = true;
    let read: Awaited<ReturnType<typeof favorites.getAllPrompts>> | undefined;
    let failure: string | undefined;
    try {
      read = await favorites.getAllPrompts();
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    expect(failure).toBeUndefined();
    expect(read).toHaveLength(3);
  });
});

describe('messages', () => {
  it('deleteMessage of an unknown id leaves the message list alone', async () => {
    const session = await chatHistoryStore.createSession('chat', [
      { actor: 'user' as never, content: 'one', timestamp: 1 },
    ]);
    state.sets.length = 0;
    await chatHistoryStore.deleteMessage(session.id, 'no-such-message');
    expect(state.sets).toEqual([]);
  });
});

describe('memory', () => {
  it('update of a gone entry says so, which is not a refusal of the text', async () => {
    const added = await memoryStore.add('likes tea');
    const result = await memoryStore.update('an-id-that-is-gone', 'likes coffee');
    expect(added).not.toBeNull();
    expect(result).toBe('gone');
    expect(await memoryStore.update(added!.id, 'sk-live-abcdefghijklmnop')).toBe('rejected');
    expect(await memoryStore.update(added!.id, 'likes coffee')).toBe('stored');
  });
});
