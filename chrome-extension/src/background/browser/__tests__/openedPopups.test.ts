import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import type BrowserContextType from '../context';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('../../services/analytics', () => ({ analytics: { trackDomainVisit: async () => {} } }));
vi.mock('../page', () => ({
  default: class {
    attached = true;
    constructor(
      public tabId: number,
      public url: string,
    ) {}
    async attachPuppeteer() {
      return true;
    }
    async detachPuppeteer() {}
    async removeHighlight() {}
    async clearAgentMark() {}
  },
  build_initial_state: () => ({}),
}));

const PANEL = 'chrome-extension://nano/side-panel/index.html';

type Tab = {
  id: number;
  url: string;
  title: string;
  active: boolean;
  windowId: number;
  status: string;
  openerTabId?: number;
};

/** A browser window (1) and the popup windows pages open, as far as BrowserContext uses chrome.tabs */
function fakeBrowser() {
  const all: Tab[] = [
    { id: 1, url: 'https://shop.example.com/', title: 't', active: true, windowId: 1, status: 'complete' },
  ];
  const popupWindows = new Set<number>();
  let created: ((tab: Tab) => void) | null = null;
  let target: ((details: { tabId: number; sourceTabId: number }) => void) | null = null;
  const listeners = { addListener: () => {}, removeListener: () => {} };
  vi.stubGlobal('chrome', {
    webNavigation: {
      onCreatedNavigationTarget: {
        addListener: (listener: NonNullable<typeof target>) => (target = listener),
        removeListener: () => (target = null),
      },
    },
    runtime: { getURL: (path: string) => `chrome-extension://nano/${path}` },
    tabs: {
      query: vi.fn(async ({ windowType }: { windowType?: string }) =>
        all.filter(t => windowType === undefined || (windowType === 'popup') === popupWindows.has(t.windowId)),
      ),
      get: vi.fn(async (id: number) => {
        const tab = all.find(t => t.id === id);
        if (!tab) throw new Error('no tab');
        return tab;
      }),
      update: vi.fn(async (id: number) => all.find(t => t.id === id)),
      onCreated: {
        addListener: vi.fn((fn: (tab: Tab) => void) => (created = fn)),
        removeListener: vi.fn((fn: (tab: Tab) => void) => {
          if (created === fn) created = null;
        }),
      },
      onUpdated: listeners,
      onActivated: listeners,
    },
    windows: {
      get: vi.fn(async (id: number) => ({ id, type: popupWindows.has(id) ? 'popup' : 'normal' })),
      getLastFocused: async () => ({ id: 1 }),
    },
  });
  /** a page, or Nanobrowser, opens a tab; in a window of its own when `popup` */
  const open = (tab: Omit<Tab, 'title' | 'active' | 'status' | 'windowId'>, popup = true) => {
    const windowId = popup ? 100 + tab.id : 1;
    if (popup) popupWindows.add(windowId);
    const full = { ...tab, title: 't', active: true, windowId, status: 'complete' };
    all.push(full);
    // as in the browser, a window a page opens has no opener yet when it is created
    created?.({ ...full, openerTabId: undefined });
    return full;
  };
  return { open, navigate: (tabId: number, sourceTabId: number) => target?.({ tabId, sourceTabId }) };
}

let BrowserContext: typeof BrowserContextType;
beforeAll(async () => {
  ({ default: BrowserContext } = await import('../context'));
});

describe('BrowserContext and the windows pages open', () => {
  it('follows a cross-window navigation target without an opener but rejects unrelated targets', async () => {
    const { open, navigate } = fakeBrowser();
    const context = new BrowserContext({});
    await context.switchTab(1);
    open({ id: 2, url: 'https://other.example.com/' });
    navigate(2, 99);
    expect(await context.followOpenedTab()).toBeNull();
    navigate(3, 1);
    open({ id: 3, url: 'https://shop.example.com/child' });
    await context.followOpenedTab();
    expect(context.currentTabId).toBe(3);
  });

  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it('finds a sign-in popup window a click opened', async () => {
    const { open } = fakeBrowser();
    const context = new BrowserContext({});
    const before = await context.getAllTabIds();
    open({ id: 2, url: 'https://accounts.example.com/signin', openerTabId: 1 });
    expect(await context.findOpenedTab(before, 1)).toBe(2);
  });

  it("never takes Nanobrowser's own panel window for one", async () => {
    const { open } = fakeBrowser();
    const context = new BrowserContext({});
    const before = await context.getAllTabIds();
    open({ id: 3, url: PANEL });
    expect(await context.findOpenedTab(before, 1)).toBeUndefined();
  });

  it('goes on in a popup the page opened after the click had been checked', async () => {
    const { open } = fakeBrowser();
    const context = new BrowserContext({});
    await context.switchTab(1);
    open({ id: 4, url: 'https://pay.example.com/checkout', openerTabId: 1 });

    const note = await context.followOpenedTab();
    expect(context.currentTabId).toBe(4);
    expect(note).toContain('popup window');
    expect(note).toContain('https://pay.example.com/checkout');
    expect(note).toContain('switch_tab back to it');
    // told once
    expect(await context.followOpenedTab()).toBeNull();
  });

  it('retries a popup whose opener arrives after the first check', async () => {
    const { open } = fakeBrowser();
    const context = new BrowserContext({});
    await context.switchTab(1);
    const popup = open({ id: 7, url: 'https://shop.example.com/new' });
    expect(await context.followOpenedTab()).toBeNull();
    popup.openerTabId = 1;
    await context.followOpenedTab();
    expect(context.currentTabId).toBe(7);
  });

  it('stops polling unrelated tabs after three checks', async () => {
    const { open } = fakeBrowser();
    const context = new BrowserContext({});
    await context.switchTab(1);
    const popup = open({ id: 8, url: 'https://shop.example.com/new' });
    for (let attempt = 0; attempt < 3; attempt++) await context.followOpenedTab();
    popup.openerTabId = 1;
    expect(await context.followOpenedTab()).toBeNull();
  });

  it('unsubscribes on cleanup and tracks new popups on reuse', async () => {
    const { open } = fakeBrowser();
    const context = new BrowserContext({});
    await context.switchTab(1);
    await context.cleanup();
    const listener = vi.mocked(chrome.tabs.onCreated.addListener).mock.calls[0][0];
    expect(chrome.tabs.onCreated.removeListener).toHaveBeenCalledWith(listener);
    await context.switchTab(1);
    open({ id: 9, url: 'https://shop.example.com/new', openerTabId: 1 });
    await context.followOpenedTab();
    expect(context.currentTabId).toBe(9);
    expect(chrome.tabs.onCreated.addListener).toHaveBeenCalledTimes(2);
  });

  it('leaves tabs other pages opened alone', async () => {
    const { open } = fakeBrowser();
    const context = new BrowserContext({});
    await context.switchTab(1);
    open({ id: 5, url: 'https://news.example.com/', openerTabId: 9 }, false);
    expect(await context.followOpenedTab()).toBeNull();
    expect(context.currentTabId).toBe(1);
  });

  it('does not switch again to a tab a click already switched to', async () => {
    const { open } = fakeBrowser();
    const context = new BrowserContext({});
    await context.switchTab(1);
    open({ id: 6, url: 'https://docs.example.com/', openerTabId: 1 }, false);
    // the click found it and went there
    await context.switchTab(6);
    expect(await context.followOpenedTab()).toBeNull();
    expect(context.currentTabId).toBe(6);
  });
});
