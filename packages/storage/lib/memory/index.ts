import { StorageEnum } from '../base/enums';
import { createStorage } from '../base/base';
import { looksSecret } from './secrets';

export { looksSecret };

/** A fact about the user, kept across tasks and given to the agents at the start of every task */
export interface MemoryEntry {
  id: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

interface MemoryState {
  entries: MemoryEntry[];
}

const storage = createStorage<MemoryState>(
  'user-memories',
  { entries: [] },
  {
    storageEnum: StorageEnum.Local,
    liveUpdate: true,
  },
);

export const memoryStore = {
  subscribe: storage.subscribe,

  async getAll(): Promise<MemoryEntry[]> {
    return (await storage.get())?.entries ?? [];
  },

  /** Returns null without storing when the text is empty or looks like a credential */
  async add(content: string): Promise<MemoryEntry | null> {
    const text = content.trim();
    if (!text || looksSecret(text)) return null;
    const now = Date.now();
    const entry: MemoryEntry = { id: crypto.randomUUID(), content: text, createdAt: now, updatedAt: now };
    await storage.set(prev => ({ entries: [...(prev?.entries ?? []), entry] }));
    return entry;
  },

  /** What became of the text: stored, not stored because it looks like a credential, or the entry is gone */
  async update(id: string, content: string): Promise<'stored' | 'rejected' | 'gone'> {
    const text = content.trim();
    if (!text || looksSecret(text)) return 'rejected';
    let found = false;
    await storage.set(prev => ({
      entries: (prev?.entries ?? []).map(e => {
        if (e.id !== id) return e;
        found = true;
        return { ...e, content: text, updatedAt: Date.now() };
      }),
    }));
    return found ? 'stored' : 'gone';
  },

  async remove(id: string): Promise<void> {
    await storage.set(prev => ({ entries: (prev?.entries ?? []).filter(e => e.id !== id) }));
  },

  async clear(): Promise<void> {
    await storage.set({ entries: [] });
  },
};
