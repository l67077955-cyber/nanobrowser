import { describe, it, expect, beforeAll, vi } from 'vitest';
// a type-only import: it is erased, so the module is not loaded before the chrome fake is in place
import type { createStorage as createStorageFn } from '../../../../packages/storage/lib/base/base';

type Store = { n: number; tokens: string[] };

const KEY = 'chat';
const values = new Map<string, unknown>();
const listeners: ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) => void)[] = [];
let gets = 0;

/** The first read of the area answers late, with the value as it was when it was asked for */
const chromeStub = {
  storage: {
    local: {
      get: async (keys: string[]) => {
        gets++;
        const snapshot: Record<string, unknown> = {};
        for (const key of keys) if (values.has(key)) snapshot[key] = values.get(key);
        await new Promise(resolve => setTimeout(resolve, gets === 1 ? 40 : 0));
        return snapshot;
      },
      set: async (items: Record<string, unknown>) => {
        const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
        for (const [key, value] of Object.entries(items)) {
          changes[key] = { oldValue: values.get(key), newValue: value };
          values.set(key, value);
        }
        listeners.forEach(listener => listener(changes));
      },
      onChanged: {
        addListener: (listener: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) => void) =>
          listeners.push(listener),
      },
    },
  },
};

let createStorage: typeof createStorageFn;

beforeAll(async () => {
  vi.stubGlobal('chrome', chromeStub);
  vi.stubGlobal('navigator', {});
  ({ createStorage } = await import('../../../../packages/storage/lib/base/base'));
});

describe('a late initial read', () => {
  it('must not replace a write that landed first', async () => {
    values.clear();
    listeners.length = 0;
    gets = 0;

    const storage = createStorage<Store>(KEY, { n: 0, tokens: [] }, { liveUpdate: true });
    // no await: the initial read is still in flight, and it answers with the value from before this write
    await storage.set(prev => ({ n: prev.n + 1, tokens: [...prev.tokens, 'mine'] }));
    await new Promise(resolve => setTimeout(resolve, 60));

    const stored = await storage.get();
    expect(stored).toEqual({ n: 1, tokens: ['mine'] });
    // the cache the side panel reads from must be the written value, not the late answer
    expect(storage.getSnapshot()).toEqual(stored);
  });
});
