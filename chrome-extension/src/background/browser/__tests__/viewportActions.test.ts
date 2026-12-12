import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type PageType from '../page';

vi.mock('webextension-polyfill', () => ({}));
vi.mock('../../services/analytics', () => ({ analytics: { trackDomainVisit: async () => {} } }));
vi.mock('puppeteer-core/lib/esm/puppeteer/puppeteer-core-browser.js', () => ({
  connect: vi.fn(),
  ExtensionTransport: { connectTab: vi.fn() },
}));

let Page: typeof PageType;
beforeAll(async () => {
  ({ default: Page } = await import('../page'));
});
afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  const page = new Page(1, 'https://shop.example.com/', 'Shop');
  const mouse = { click: vi.fn(async () => {}), move: vi.fn(async () => {}), down: vi.fn(), up: vi.fn() };
  const evaluate = vi.fn(async () => ({ width: 1280, height: 720 }));
  Object.assign(page, { _puppeteerPage: { mouse, evaluate, url: () => 'https://shop.example.com/' } });
  return { page, mouse, evaluate };
}

describe('viewport actions', () => {
  it('keeps clicks and both drag endpoints inside the viewport', async () => {
    const { page, mouse } = setup();
    expect(await page.clickAt(1, 0.9999)).toBe('acknowledged');
    expect(mouse.click).toHaveBeenCalledWith(1279, 719);
    await page.dragAt(1, 0, 0, 1);
    expect(mouse.move).toHaveBeenNthCalledWith(1, 1279, 0);
    expect(mouse.move).toHaveBeenNthCalledWith(2, 0, 719, { steps: 10 });
  });

  it('does not retry or acknowledge a timed out click', async () => {
    vi.useFakeTimers();
    const { page, mouse } = setup();
    mouse.click.mockReturnValue(new Promise<void>(() => {}));
    const result = page.clickAt(0.5, 0.5);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toBe('unknown');
    expect(mouse.click).toHaveBeenCalledOnce();
  });

  it('releases the mouse if dragging fails', async () => {
    const { page, mouse } = setup();
    mouse.move.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('move failed'));
    await expect(page.dragAt(0, 0, 1, 1)).rejects.toThrow('move failed');
    expect(mouse.up).toHaveBeenCalledOnce();
  });

  it('observes and answers a modal without waiting on the blocked document', async () => {
    const { page, evaluate } = setup();
    const wait = vi.spyOn(page, 'waitForPageAndFramesLoad');
    const dialog = { type: () => 'confirm', message: () => 'Continue?', dismiss: vi.fn() };
    Object.assign(page, { _openDialog: dialog });
    expect((await page.getState(true)).title).toBe('Shop');
    expect(page.getCachedState()?.tabId).toBe(1);
    await page.takeNotices();
    await page.removeHighlight();
    await page.clearAgentMark();
    expect(wait).not.toHaveBeenCalled();
    expect(evaluate).not.toHaveBeenCalled();
    await page.answerDialog(false);
    expect(dialog.dismiss).toHaveBeenCalledOnce();
    expect(page.openDialog).toBeNull();
  });
});
