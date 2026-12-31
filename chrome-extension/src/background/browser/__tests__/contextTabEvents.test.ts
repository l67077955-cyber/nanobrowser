import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type BrowserContextType from '../context';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('../../services/analytics', () => ({ analytics: { trackDomainVisit: async () => {} } }));
vi.mock('puppeteer-core/lib/esm/puppeteer/puppeteer-core-browser.js', () => ({
  connect: vi.fn(),
  ExtensionTransport: { connectTab: vi.fn() },
}));

let BrowserContext: typeof BrowserContextType;
let updatedListeners: ((tabId: number, changeInfo: Record<string, unknown>) => void)[];
let activatedListeners: ((info: { tabId: number }) => void)[];

beforeAll(async () => {
  ({ default: BrowserContext } = await import('../context'));
});

beforeEach(() => {
  updatedListeners = [];
  activatedListeners = [];
  vi.stubGlobal('chrome', {
    tabs: {
      get: vi.fn(),
      query: vi.fn(async () => []),
      onUpdated: {
        addListener: (listener: (tabId: number, changeInfo: Record<string, unknown>) => void) =>
          updatedListeners.push(listener),
        removeListener: (listener: (tabId: number, changeInfo: Record<string, unknown>) => void) => {
          updatedListeners = updatedListeners.filter(other => other !== listener);
        },
      },
      onActivated: {
        addListener: (listener: (info: { tabId: number }) => void) => activatedListeners.push(listener),
        removeListener: (listener: (info: { tabId: number }) => void) => {
          activatedListeners = activatedListeners.filter(other => other !== listener);
        },
      },
    },
    windows: { getLastFocused: async () => ({ id: 1 }) },
  });
});

function waitForTabEvents(context: BrowserContextType, tabId: number, timeoutMs = 5000) {
  return (
    context as unknown as {
      waitForTabEvents(tabId: number, options: { timeoutMs?: number }): Promise<void>;
    }
  ).waitForTabEvents(tabId, { timeoutMs });
}

describe('BrowserContext.waitForTabEvents', () => {
  it('waits for the update and activation, then removes both listeners', async () => {
    (chrome.tabs.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 5,
      url: 'https://example.com/',
      title: '',
      active: false,
      status: 'loading',
    });
    const context = new BrowserContext({});
    let settled = false;
    const waiting = waitForTabEvents(context, 5).then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    updatedListeners.forEach(listener =>
      listener(5, { url: 'https://example.com/', title: 'Example', status: 'complete' }),
    );
    await Promise.resolve();
    expect(settled).toBe(false);

    activatedListeners.forEach(listener => listener({ tabId: 5 }));
    await waiting;
    expect(settled).toBe(true);
    expect(updatedListeners).toHaveLength(0);
    expect(activatedListeners).toHaveLength(0);
  });

  it('stops waiting cleanly when the tab has closed', async () => {
    (chrome.tabs.get as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('No tab with id: 5'));
    const context = new BrowserContext({});
    await expect(waitForTabEvents(context, 5)).resolves.toBeUndefined();
    expect(updatedListeners).toHaveLength(0);
    expect(activatedListeners).toHaveLength(0);
  });
});
