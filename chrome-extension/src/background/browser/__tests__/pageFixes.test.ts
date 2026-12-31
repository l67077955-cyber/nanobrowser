import { afterEach, describe, expect, it, vi } from 'vitest';
import Page from '../page';
import { DOMElementNode } from '../dom/views';

vi.mock('webextension-polyfill', () => ({}));

function setPuppeteerPage(page: Page, puppeteerPage: unknown) {
  (page as unknown as { _puppeteerPage: unknown })._puppeteerPage = puppeteerPage;
}

class FakePageEmitter {
  private listeners = new Map<string, Set<(arg: unknown) => void>>();
  on(event: string, listener: (arg: unknown) => void) {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
  }
  off(event: string, listener: (arg: unknown) => void) {
    this.listeners.get(event)?.delete(listener);
  }
  emit(event: string, arg: unknown) {
    for (const listener of this.listeners.get(event) ?? []) listener(arg);
  }
  listenerCount(event: string) {
    return this.listeners.get(event)?.size ?? 0;
  }
}

describe('Page.takeNotices', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports a notice at the read boundary once, but a new same-millisecond notice again', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const page = new Page(1, 'https://example.com/', 'Example');
    const notices = [{ t: 1000, text: 'Saved' }];
    const frame = {
      evaluate: vi.fn(async (_fn: unknown, _key: string, since: number) => notices.filter(n => n.t >= since)),
    };
    setPuppeteerPage(page, { frames: () => [frame] });

    expect(await page.takeNotices()).toBe('"Saved"');
    expect(await page.takeNotices()).toBeNull();

    notices.push({ t: 1000, text: 'Copied' });
    expect(await page.takeNotices()).toBe('"Copied"');
    expect(await page.takeNotices()).toBeNull();
    now.mockReturnValue(1001);
    expect(await page.takeNotices()).toBeNull();
  });

  it('also reads a dialog notice that landed at the read boundary', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(2000);
    const page = new Page(1, 'https://example.com/', 'Example');
    setPuppeteerPage(page, { frames: () => [] });
    (page as unknown as { _dialogNotices: { t: number; text: string }[] })._dialogNotices = [
      { t: 2000, text: 'alert box: Saved' },
    ];
    expect(await page.takeNotices()).toBe('"alert box: Saved"');
    expect(await page.takeNotices()).toBeNull();
    now.mockReturnValue(2001);
  });
});

describe('Page.scrollToText', () => {
  it('keeps XPath literals valid for text containing either or both quote kinds', async () => {
    const page = new Page(1, 'https://example.com/', 'Example');
    const selectors: string[] = [];
    setPuppeteerPage(page, {
      $$: vi.fn(async (selector: string) => {
        selectors.push(selector);
        return [];
      }),
    });

    await expect(page.scrollToText(`it's "quoted"`)).resolves.toBe(false);
    expect(selectors[1]).toContain(String.raw`concat('it', "'", 's "quoted"')`);

    selectors.length = 0;
    await page.scrollToText("don't");
    expect(selectors[1]).toContain(`"don't"`);
  });

  it('disposes handles when a locator attempt throws', async () => {
    const page = new Page(1, 'https://example.com/', 'Example');
    const dispose = [vi.fn(async () => {}), vi.fn(async () => {})];
    const elements = dispose.map(d => ({
      evaluate: vi.fn(async () => {
        throw new Error('stale handle');
      }),
      dispose: d,
    }));
    setPuppeteerPage(page, {
      $$: vi.fn(async (selector: string) => (selector.startsWith('::-p-text') ? elements : [])),
    });

    await expect(page.scrollToText('hello')).resolves.toBe(false);
    dispose.forEach(d => expect(d).toHaveBeenCalledTimes(1));
  });
});

describe('Page._waitForStableNetwork', () => {
  it('finishes once a tracked request fails instead of waiting out the maximum load time', async () => {
    const page = new Page(1, 'https://example.com/', 'Example', {
      waitForNetworkIdlePageLoadTime: 0.01,
      maximumWaitPageLoadTime: 10,
    });
    const emitter = new FakePageEmitter();
    setPuppeteerPage(page, emitter);
    const request = {
      resourceType: () => 'image',
      url: () => 'https://example.com/a.png',
      headers: () => ({}),
    };

    const waiting = (page as unknown as { _waitForStableNetwork: () => Promise<void> })._waitForStableNetwork();
    emitter.emit('request', request);
    emitter.emit('requestfailed', request);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('waited past the failed request')), 1000);
    });
    try {
      await Promise.race([waiting, timeout]);
    } finally {
      clearTimeout(timer);
    }
    expect(emitter.listenerCount('request')).toBe(0);
    expect(emitter.listenerCount('response')).toBe(0);
    expect(emitter.listenerCount('requestfailed')).toBe(0);
  });
});

describe('Page handle cleanup', () => {
  it('disposes the iframe handle when the frame cannot be entered', async () => {
    const page = new Page(1, 'https://example.com/', 'Example');
    const dispose = vi.fn(async () => {});
    setPuppeteerPage(page, {
      $: vi.fn(async () => ({ contentFrame: vi.fn(async () => null), dispose })),
    });
    const iframe = new DOMElementNode({
      tagName: 'iframe',
      xpath: '//iframe',
      attributes: {},
      children: [],
      isVisible: true,
    });
    const child = new DOMElementNode({
      tagName: 'input',
      xpath: '//input',
      attributes: {},
      children: [],
      isVisible: true,
      parent: iframe,
    });

    await expect(page.locateElement(child, false)).resolves.toBeNull();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes an empty scrollable-element handle', async () => {
    const page = new Page(1, 'https://example.com/', 'Example');
    setPuppeteerPage(page, {});
    const dispose = vi.fn(async () => {});
    const element = {
      evaluateHandle: vi.fn(async () => ({ asElement: () => null, dispose })),
    };
    const result = await (
      page as unknown as { _findNearestScrollableElement: (el: unknown) => Promise<unknown> }
    )._findNearestScrollableElement(element);

    expect(result).toBeNull();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
