import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

/**
 * Store wrappers that read, change and write a value must do the whole read-modify-write in one storage
 * update function. Otherwise two concurrent wrapper calls each read the old value and the later write drops
 * the earlier change, even though the base storage serializes its writes.
 */

const state = {
  values: new Map<string, unknown>(),
  listeners: [] as ((changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) => void)[],
};

const rndValue = { n: 0 };
const pause = () => new Promise<void>(resolve => setTimeout(resolve, (rndValue.n++ * 7) % 4));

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

const locks = {
  queues: new Map<string, Promise<unknown>>(),
  request<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const before = this.queues.get(name) ?? Promise.resolve();
    const run = before.then(fn, fn);
    this.queues.set(
      name,
      run.then(
        () => {},
        () => {},
      ),
    );
    return run;
  },
};

import type { generalSettingsStore as GeneralSettingsStore } from '../../../../packages/storage/lib/settings/generalSettings';
import type { analyticsSettingsStore as AnalyticsSettingsStore } from '../../../../packages/storage/lib/settings/analyticsSettings';
import type { firewallStore as FirewallStore } from '../../../../packages/storage/lib/settings/firewall';
import type { createFavoritesStorage as CreateFavoritesStorage } from '../../../../packages/storage/lib/prompt/favorites';
import type { llmProviderStore as LLMProviderStore } from '../../../../packages/storage/lib/settings/llmProviders';
import type { remoteControlStore as RemoteControlStore } from '../../../../packages/storage/lib/settings/remoteControl';
import type { chatHistoryStore as ChatHistoryStore } from '../../../../packages/storage/lib/chat/history';
import type { memoryStore as MemoryStore } from '../../../../packages/storage/lib/memory';

let generalSettingsStore: typeof GeneralSettingsStore;
let analyticsSettingsStore: typeof AnalyticsSettingsStore;
let firewallStore: typeof FirewallStore;
let createFavoritesStorage: typeof CreateFavoritesStorage;
let favorites: ReturnType<typeof CreateFavoritesStorage>;
let llmProviderStore: typeof LLMProviderStore;
let remoteControlStore: typeof RemoteControlStore;
let chatHistoryStore: typeof ChatHistoryStore;
let memoryStore: typeof MemoryStore;

beforeAll(async () => {
  vi.stubGlobal('chrome', chromeStub);
  vi.stubGlobal('navigator', { locks });
  ({ generalSettingsStore } = await import('../../../../packages/storage/lib/settings/generalSettings'));
  ({ analyticsSettingsStore } = await import('../../../../packages/storage/lib/settings/analyticsSettings'));
  ({ firewallStore } = await import('../../../../packages/storage/lib/settings/firewall'));
  ({ createFavoritesStorage } = await import('../../../../packages/storage/lib/prompt/favorites'));
  ({ llmProviderStore } = await import('../../../../packages/storage/lib/settings/llmProviders'));
  ({ remoteControlStore } = await import('../../../../packages/storage/lib/settings/remoteControl'));
  ({ chatHistoryStore } = await import('../../../../packages/storage/lib/chat/history'));
  ({ memoryStore } = await import('../../../../packages/storage/lib/memory'));
});

beforeEach(() => {
  state.values.clear();
  state.listeners.length = 0;
  locks.queues.clear();
  rndValue.n = 0;
  favorites = createFavoritesStorage();
});

describe('storage wrapper updates', () => {
  it('keeps concurrent general settings updates', async () => {
    await Promise.all([
      generalSettingsStore.updateSettings({ maxSteps: 7 }),
      generalSettingsStore.updateSettings({ fastMode: true }),
      generalSettingsStore.updateSettings({ notifyOnFinish: false }),
    ]);
    const settings = await generalSettingsStore.getSettings();
    expect(settings.maxSteps).toBe(7);
    expect(settings.fastMode).toBe(true);
    expect(settings.notifyOnFinish).toBe(false);
    expect(settings.useVision).toBe(false);
  });

  it('enforces the vision/highlight rule on the merged result', async () => {
    await generalSettingsStore.updateSettings({ displayHighlights: false });
    await generalSettingsStore.updateSettings({ useVision: true });
    expect((await generalSettingsStore.getSettings()).displayHighlights).toBe(true);
  });

  it('generates one anonymous id for concurrent first reads and keeps concurrent updates', async () => {
    const [first, second] = await Promise.all([
      analyticsSettingsStore.getSettings(),
      analyticsSettingsStore.getSettings(),
      analyticsSettingsStore.updateSettings({ enabled: false }),
    ]);
    expect(first.anonymousUserId).toBeTruthy();
    expect(second.anonymousUserId).toBe(first.anonymousUserId);
    const stored = await analyticsSettingsStore.getSettings();
    expect(stored.anonymousUserId).toBe(first.anonymousUserId);
    expect(stored.enabled).toBe(false);
  });

  it('keeps concurrent firewall list additions and moves entries between lists', async () => {
    const added = await Promise.all([
      firewallStore.addToAllowList('Example.com'),
      firewallStore.addToDenyList('blocked.org'),
      firewallStore.addToAllowList('other.org'),
    ]);
    expect(added).toEqual([false, false, false]);
    let firewall = await firewallStore.getFirewall();
    expect(firewall.allowList.sort()).toEqual(['example.com', 'other.org']);
    expect(firewall.denyList).toEqual(['blocked.org']);

    const moved = await firewallStore.addToAllowList('HTTPS://Blocked.org/');
    expect(moved).toBe(true);
    firewall = await firewallStore.getFirewall();
    expect(firewall.denyList).toEqual([]);
    expect(firewall.allowList).toContain('blocked.org');
  });

  it('adds the same favorite prompt once under concurrent calls', async () => {
    const prompts = await Promise.all([
      favorites.addPrompt('Title', 'same content'),
      favorites.addPrompt('Title', 'same content'),
      favorites.addPrompt('Other', 'different content'),
    ]);
    expect(prompts[0]).toEqual(prompts[1]);
    const all = await favorites.getAllPrompts();
    expect(all.filter(prompt => prompt.content === 'same content')).toHaveLength(1);
    expect(all.filter(prompt => prompt.content === 'different content')).toHaveLength(1);
  });

  it('seeds default prompts once when read concurrently', async () => {
    const [a, b] = await Promise.all([favorites.getAllPrompts(), favorites.getAllPrompts()]);
    expect(a).toHaveLength(3);
    expect(b).toHaveLength(3);
    expect(new Set(a.map(prompt => prompt.id)).size).toBe(3);
    expect((await favorites.getAllPrompts()).map(prompt => prompt.id).sort()).toEqual([1, 2, 3]);
  });

  it('keeps concurrent provider writes and removes only the requested provider', async () => {
    await Promise.all([
      llmProviderStore.setProvider('custom_1', { apiKey: '', type: 'custom_openai', modelNames: ['a'] } as never),
      llmProviderStore.setProvider('custom_2', { apiKey: '', type: 'custom_openai', modelNames: ['b'] } as never),
    ]);
    expect(Object.keys(await llmProviderStore.getAllProviders()).sort()).toEqual(['custom_1', 'custom_2']);
    await Promise.all([llmProviderStore.removeProvider('custom_1'), llmProviderStore.removeProvider('missing')]);
    expect(Object.keys(await llmProviderStore.getAllProviders())).toEqual(['custom_2']);
  });

  it('keeps concurrent remote control config updates', async () => {
    await Promise.all([
      remoteControlStore.updateConfig({ url: 'ws://bridge.example/extension' }),
      remoteControlStore.updateConfig({ token: 'secret' }),
      remoteControlStore.updateConfig({ enabled: true }),
    ]);
    const config = await remoteControlStore.getConfig();
    expect(config.url).toBe('ws://bridge.example/extension');
    expect(config.token).toBe('secret');
    expect(config.enabled).toBe(true);
  });

  it('does not double-decrement a session when the same message is deleted twice at once', async () => {
    const session = await chatHistoryStore.createSession('chat', [
      { actor: 'user' as never, content: 'one', timestamp: 1 },
      { actor: 'navigator' as never, content: 'two', timestamp: 2 },
    ]);
    const messageId = session.messages[0].id;
    await Promise.all([
      chatHistoryStore.deleteMessage(session.id, messageId),
      chatHistoryStore.deleteMessage(session.id, messageId),
      chatHistoryStore.deleteMessage(session.id, 'missing'),
    ]);
    const stored = await chatHistoryStore.getSession(session.id);
    expect(stored?.messages).toHaveLength(1);
    expect(stored?.messageCount).toBe(1);
  });

  it('trims memories, refuses blank or secret text, and ignores updates to missing entries', async () => {
    const added = await memoryStore.add('  likes tea  ');
    expect(added?.content).toBe('likes tea');
    expect(await memoryStore.add('   ')).toBeNull();
    expect(await memoryStore.add(' my password is hunter2 ')).toBeNull();
    expect(await memoryStore.update(added!.id, '  ')).toBe('rejected');
    expect(await memoryStore.update(added!.id, ' my api key is abc ')).toBe('rejected');
    expect(await memoryStore.update('missing-id', 'likes coffee')).toBe('gone');
    expect(await memoryStore.update(added!.id, '  likes coffee ')).toBe('stored');
    const entries = await memoryStore.getAll();
    expect(entries).toEqual([{ ...added!, content: 'likes coffee', updatedAt: expect.any(Number) }]);
  });
});
