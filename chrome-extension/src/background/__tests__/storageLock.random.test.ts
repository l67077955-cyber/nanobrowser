import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
// a type-only import: it is erased, so the module is not loaded before the chrome fake is in place
import type { createStorage as createStorageFn } from '../../../../packages/storage/lib/base/base';

/**
 * The storage lock (d54a8d4): several windows and the service worker update the same keys — the chat list, as
 * each one's agent saves its steps — and an update made from the value before it takes a lock they all share
 * and reads that value afresh inside it, so that two updates at once both land.
 *
 * The fake chrome.storage answers after a seeded delay, so every iteration interleaves differently; the fake
 * Web Locks is a real first-in-first-out queue per lock name, as the browser's is.
 */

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

const ITERATIONS = 25;
const BASE_SEED = 20261206;
const KEY = 'chat';

type Store = { n: number; tokens: string[] };

const state = {
  values: new Map<string, unknown>(),
  listeners: [] as ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) => void)[],
  rnd: mulberry32(1),
};

/** every storage call takes a seeded moment, so the interleavings differ per iteration */
const pause = () => new Promise<void>(resolve => setTimeout(resolve, int(state.rnd, 0, 3)));

const chromeStub = {
  storage: {
    local: {
      get: async (keys: string[]) => {
        await pause();
        const out: Record<string, unknown> = {};
        for (const key of keys) if (state.values.has(key)) out[key] = state.values.get(key);
        return out;
      },
      set: async (items: Record<string, unknown>) => {
        await pause();
        const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
        for (const [key, value] of Object.entries(items)) {
          changes[key] = { oldValue: state.values.get(key), newValue: value };
          state.values.set(key, value);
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

/** Web Locks: one holder at a time per name, first come first served, released when the callback settles */
function makeLocks() {
  const queues = new Map<string, Promise<unknown>>();
  const requested: string[] = [];
  return {
    requested,
    request<T>(name: string, fn: () => Promise<T>): Promise<T> {
      requested.push(name);
      const before = queues.get(name) ?? Promise.resolve();
      const run = before.then(fn, fn);
      queues.set(
        name,
        run.then(
          () => {},
          () => {},
        ),
      );
      return run;
    },
  };
}

let createStorage: typeof createStorageFn;

beforeAll(async () => {
  // base.ts reads globalThis.chrome once, as it loads
  vi.stubGlobal('chrome', chromeStub);
  ({ createStorage } = await import('../../../../packages/storage/lib/base/base'));
});

beforeEach(() => {
  state.values.clear();
  state.listeners.length = 0;
  vi.stubGlobal('chrome', chromeStub);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** the first read of a store lands a moment after it is created */
async function inited(storage: { getSnapshot: () => Store | null }) {
  for (let i = 0; i < 500 && storage.getSnapshot() === null; i++) await pause();
  expect(storage.getSnapshot()).not.toBeNull();
}

describe('storage updates', () => {
  it('lands every update started at once, whatever order the reads and writes come back in', async () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + i);
      state.rnd = rnd;
      state.values.clear();
      state.listeners.length = 0;
      const locks = makeLocks();
      vi.stubGlobal('navigator', { locks });

      const storage = createStorage<Store>(KEY, { n: 0, tokens: [] }, { liveUpdate: true });
      await inited(storage);

      const tokens = Array.from({ length: int(rnd, 2, 5) }, (_, k) => `t${k}`);
      await Promise.all(tokens.map(token => storage.set(prev => ({ n: prev.n + 1, tokens: [...prev.tokens, token] }))));

      const stored = await storage.get();
      expect(stored.n).toBe(tokens.length);
      expect([...stored.tokens].sort()).toEqual([...tokens].sort());
      // one lock for the key, taken once per update
      expect([...new Set(locks.requested)]).toEqual([`nb-storage:local:${KEY}`]);
      expect(locks.requested.length).toBe(tokens.length);
    }
  });

  it('reads the stored value afresh inside the lock, so a write from another context is not undone', async () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 1000 + i);
      state.rnd = rnd;
      state.values.clear();
      state.listeners.length = 0;
      vi.stubGlobal('navigator', { locks: makeLocks() });

      // liveUpdate off: nothing but the read inside the lock can tell this store what another context wrote
      const storage = createStorage<Store>(KEY, { n: 0, tokens: [] }, { liveUpdate: false });
      await inited(storage);

      const theirs = { n: int(rnd, 1, 1000), tokens: ['theirs'] };
      await chromeStub.storage.local.set({ [KEY]: theirs });

      await storage.set(prev => ({ n: prev.n + 1, tokens: [...prev.tokens, 'mine'] }));

      expect(await storage.get()).toEqual({ n: theirs.n + 1, tokens: ['theirs', 'mine'] });
    }
  });

  it('writes a plain value under the same lock, so an update cannot bring back what it replaced', async () => {
    const locks = makeLocks();
    vi.stubGlobal('navigator', { locks });
    state.rnd = mulberry32(BASE_SEED + 2000);

    const storage = createStorage<Store>(KEY, { n: 0, tokens: [] }, { liveUpdate: true });
    await inited(storage);

    await storage.set({ n: 7, tokens: ['whole'] });

    expect(locks.requested).toEqual([`nb-storage:local:${KEY}`]);
    expect(await storage.get()).toEqual({ n: 7, tokens: ['whole'] });
  });

  it('does not resurrect a value deleted by a whole-value write that raced with an update', async () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 4000 + i);
      state.rnd = rnd;
      state.values.clear();
      state.listeners.length = 0;
      vi.stubGlobal('navigator', { locks: makeLocks() });

      const storage = createStorage<Store>(KEY, { n: 0, tokens: [] }, { liveUpdate: true });
      await inited(storage);
      await storage.set(prev => ({ n: prev.n + 1, tokens: [...prev.tokens, 'old'] }));

      // the clear is issued first, the update starts while it waits to land (or vice versa)
      const cleared = storage.set({ n: 0, tokens: [] });
      const updated = storage.set(prev => ({ n: prev.n + 1, tokens: [...prev.tokens, 'new'] }));
      await Promise.all([cleared, updated]);

      const stored = await storage.get();
      // either the update came before the clear and is gone, or after it and only sees the empty value
      expect(stored.tokens).not.toContain('old');
      if (stored.tokens.includes('new')) expect(stored.tokens).toEqual(['new']);
    }
  });

  it('does not let a late initial read replace a write that landed first', async () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 5000 + i);
      state.rnd = rnd;
      state.values.clear();
      state.listeners.length = 0;
      vi.stubGlobal('navigator', { locks: makeLocks() });

      const storage = createStorage<Store>(KEY, { n: 0, tokens: [] }, { liveUpdate: true });
      // no await: the initial read is still in flight when the write starts
      const write = storage.set(prev => ({ n: prev.n + 1, tokens: [...prev.tokens, 'mine'] }));
      await write;
      await new Promise<void>(resolve => setTimeout(resolve, 8));
      const stored = await storage.get();
      expect(storage.getSnapshot()).toEqual(stored);
      expect(stored.tokens).toEqual(['mine']);
    }
  });

  it('queues updates without Web Locks and reads fresh, so a late initial read cannot lose one', async () => {
    for (let i = 0; i < ITERATIONS; i++) {
      const rnd = mulberry32(BASE_SEED + 6000 + i);
      state.rnd = rnd;
      state.values.clear();
      state.listeners.length = 0;
      vi.stubGlobal('navigator', {});

      const storage = createStorage<Store>(KEY, { n: 0, tokens: [] }, { liveUpdate: true });
      // no await: the updates start while the initial read is still in flight
      const tokens = Array.from({ length: int(rnd, 2, 4) }, (_, k) => `t${k}`);
      await Promise.all(tokens.map(token => storage.set(prev => ({ n: prev.n + 1, tokens: [...prev.tokens, token] }))));
      await new Promise<void>(resolve => setTimeout(resolve, 8));

      await inited(storage);
      const stored = await storage.get();
      expect(stored.n).toBe(tokens.length);
      expect([...stored.tokens].sort()).toEqual([...tokens].sort());
      expect(storage.getSnapshot()).toEqual(stored);
    }
  });

  it('keeps the queue moving after an update throws', async () => {
    vi.stubGlobal('navigator', { locks: makeLocks() });
    state.rnd = mulberry32(BASE_SEED + 3000);

    const storage = createStorage<Store>(KEY, { n: 0, tokens: [] }, { liveUpdate: true });
    await inited(storage);

    const failing = storage.set(() => {
      throw new Error('boom');
    });
    await expect(failing).rejects.toThrow('boom');

    await storage.set(prev => ({ n: prev.n + 1, tokens: [...prev.tokens, 'after'] }));
    expect(await storage.get()).toEqual({ n: 1, tokens: ['after'] });
  });
});
