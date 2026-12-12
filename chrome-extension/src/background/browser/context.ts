import 'webextension-polyfill';
import {
  type BrowserContextConfig,
  type BrowserState,
  DEFAULT_BROWSER_CONTEXT_CONFIG,
  type TabInfo,
  URLNotAllowedError,
} from './views';
import Page, { build_initial_state } from './page';
import { createLogger } from '@src/background/log';
import { isUrlAllowed, pickOpenedTab } from './util';
import { analytics } from '../services/analytics';

const logger = createLogger('BrowserContext');

/**
 * The tab in front in the browser window the user works in. Nanobrowser's own window is a window too, and
 * the focused one while the user types in it, so "the current window" is not always the browser's.
 */
export async function getActiveBrowserTab(): Promise<chrome.tabs.Tab | undefined> {
  const tabs = await chrome.tabs.query({ active: true, windowType: 'normal' });
  if (tabs.length <= 1) return tabs[0];
  const lastFocused = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  return tabs.find(tab => tab.windowId === lastFocused?.id) ?? tabs[0];
}

/** Nanobrowser's own pages, such as its side panel in a window of its own */
function isExtensionTab(tab: chrome.tabs.Tab): boolean {
  const base = chrome.runtime?.getURL?.('');
  return !!base && (tab.url || tab.pendingUrl || '').startsWith(base);
}

/**
 * The tabs web pages are in: those of browser windows, and of the popup windows pages open themselves
 * (window.open with a size, as sign-in and payment pages do), which are no browser windows.
 */
async function webTabs(): Promise<chrome.tabs.Tab[]> {
  const [normal, popup] = await Promise.all([
    chrome.tabs.query({ windowType: 'normal' }),
    chrome.tabs.query({ windowType: 'popup' }),
  ]);
  const seen = new Set<number | undefined>();
  return [...normal, ...popup.filter(tab => !isExtensionTab(tab))].filter(tab => {
    if (seen.has(tab.id)) return false;
    seen.add(tab.id);
    return true;
  });
}

export default class BrowserContext {
  private _config: BrowserContextConfig;
  private _currentTabId: number | null = null;
  /** tab the last task ended on */
  private _lastTabId: number | null = null;
  /** the tab the user had in front when the last task ended */
  private _frontAtEnd: number | null = null;
  private _attachedPages: Map<number, Page> = new Map();
  /** attaches under way, so that two callers asking for the same tab share one attach */
  private _attaching: Map<number, Promise<Page>> = new Map();
  /** bumped by cleanup(), so that an attach started before it does not register its page afterwards */
  private _generation = 0;
  /** tabs the agent opened itself: it may navigate them; every other web page is the user's */
  private _agentTabIds: Set<number> = new Set();
  /** tabs opened while the agent works, oldest first, until it looks which of them its page opened */
  private _createdTabs: { tabId: number; opener: number; expires: number; attempts: number; source?: number }[] = [];

  constructor(config: Partial<BrowserContextConfig>) {
    this._config = { ...DEFAULT_BROWSER_CONTEXT_CONFIG, ...config };
  }

  public stopTrackingTabs(): void {
    globalThis.chrome?.tabs?.onCreated?.removeListener?.(this._onTabCreated);
    globalThis.chrome?.webNavigation?.onCreatedNavigationTarget?.removeListener(this._onNavigationTarget);
    this._createdTabs = [];
  }

  // a window a page opens with window.open is created without its opener, which the browser fills in later:
  // which page opened it is asked once the agent looks
  private _onTabCreated = (tab: chrome.tabs.Tab): void => {
    if (tab.id !== undefined) this._trackTab(tab.id);
  };

  private _onNavigationTarget = ({ tabId, sourceTabId }: { tabId: number; sourceTabId: number }): void => {
    if (sourceTabId === this._currentTabId) this._trackTab(tabId, sourceTabId);
  };

  private _trackTab(tabId: number, source?: number): void {
    const opener = this._currentTabId;
    if (opener === null) return;
    const existing = this._createdTabs.find(candidate => candidate.tabId === tabId && candidate.opener === opener);
    if (existing) {
      if (source !== undefined) existing.source = source;
      return;
    }
    this._createdTabs.push({ tabId, opener, source, expires: Date.now() + 15000, attempts: 0 });
    if (this._createdTabs.length > 20) this._createdTabs.shift();
  }

  /**
   * A tab or window the agent's page opened since the agent last looked, which no click of the agent's
   * caught: a sign-in or payment popup that comes up a while after the click, or after typing or a key.
   * The agent goes on in it, as after a click that opens a tab.
   * @returns what to tell the model, or null when nothing opened
   */
  public async followOpenedTab(): Promise<string | null> {
    if (this.hasOpenDialog) return null;
    const created = this._createdTabs;
    this._createdTabs = [];
    const generation = this._generation;
    const openerTabId = this._currentTabId;
    if (openerTabId === null) return null;
    // the latest first; a tab a click opened has been switched to already, so the agent is no longer on its opener
    for (const candidate of created.reverse()) {
      const { tabId, opener, expires } = candidate;
      if (opener !== openerTabId || tabId === openerTabId || (candidate.attempts && Date.now() >= expires)) continue;
      const tab: chrome.tabs.Tab | null = await chrome.tabs.get(tabId).catch(() => null);
      if (generation !== this._generation || this._currentTabId !== openerTabId) return null;
      if (!tab || tab.discarded || isExtensionTab(tab)) continue;
      const source: number | undefined = tab.openerTabId ?? candidate.source;
      if (source === undefined && ++candidate.attempts < 3 && Date.now() < expires) {
        if (this._createdTabs.length < 20) this._createdTabs.unshift(candidate);
        continue;
      }
      if (source !== openerTabId) continue;
      const win = await chrome.windows.get(tab.windowId).catch(() => null);
      const kind = win?.type === 'popup' ? 'popup window' : 'tab';
      await this.adoptOpenedTab(tabId, await this.frontTabId());
      try {
        await this.switchTab(tabId);
      } catch (error) {
        logger.warning(`Could not attach the ${kind} tab ${openerTabId} opened:`, error);
        return `The page opened a new ${kind} by itself (tab ${tabId}), which could not be attached; you are still in tab ${openerTabId}.`;
      }
      const url = (await chrome.tabs.get(tabId).catch(() => null))?.url ?? tab.url ?? '';
      logger.info(`Tab ${openerTabId} opened ${kind} ${tabId} by itself, going on in it`);
      return `The page opened a new ${kind} by itself${url ? ` (${url})` : ''}; you are now in it (tab ${tabId}). The page that opened it is still in tab ${openerTabId}: switch_tab back to it once you are done here.`;
    }
    return null;
  }

  public getConfig(): BrowserContextConfig {
    return this._config;
  }

  public updateConfig(config: Partial<BrowserContextConfig>): void {
    this._config = { ...this._config, ...config };
  }

  /** the tab the agent works in, if it has one */
  public get currentTabId(): number | null {
    return this._currentTabId;
  }

  public get hasOpenDialog(): boolean {
    return this._currentTabId !== null && !!this._attachedPages.get(this._currentTabId)?.openDialog;
  }

  public updateCurrentTabId(tabId: number | null): void {
    // only update tab id, but don't attach it.
    if (tabId === null) this.stopTrackingTabs();
    else if (this._currentTabId === null) {
      globalThis.chrome?.tabs?.onCreated?.addListener(this._onTabCreated);
      globalThis.chrome?.webNavigation?.onCreatedNavigationTarget?.addListener(this._onNavigationTarget);
    }
    this._currentTabId = tabId;
  }

  private async _getOrCreatePage(tab: chrome.tabs.Tab, forceUpdate = false): Promise<Page> {
    if (!tab.id) {
      throw new Error('Tab ID is not available');
    }

    const existingPage = this._attachedPages.get(tab.id);
    if (existingPage) {
      logger.info('getOrCreatePage', tab.id, 'already attached');
      if (!forceUpdate) {
        return existingPage;
      }
      // detach the page and remove it from the attached pages if forceUpdate is true
      await existingPage.detachPuppeteer();
      this._attachedPages.delete(tab.id);
    }
    logger.info('getOrCreatePage', tab.id, 'creating new page');
    return new Page(tab.id, tab.url || '', tab.title || '', this._config);
  }

  /**
   * Attach a tab, once at a time: callers asking for a tab that is being attached wait for that attach, as two
   * debuggers cannot be attached to a tab. A tab the browser discarded is reloaded first, as it has nothing to attach to.
   */
  private _attachTab(tab: chrome.tabs.Tab): Promise<Page> {
    const tabId = tab.id;
    if (!tabId) return Promise.reject(new Error('Tab ID is not available'));
    const attaching = this._attaching.get(tabId);
    if (attaching) return attaching;
    const attach = (async () => {
      let current = tab;
      if (current.discarded) {
        logger.info('tab', tabId, 'was discarded, reloading it');
        await chrome.tabs.reload(tabId);
        await this.waitForTabEvents(tabId, { waitForActivation: false });
        current = await chrome.tabs.get(tabId);
      }
      const generation = this._generation;
      const page = await this._getOrCreatePage(current);
      await this.attachPage(page);
      if (generation !== this._generation) {
        // cleanup() ran meanwhile and the task is over: nothing may stay attached
        await page.detachPuppeteer().catch(error => logger.warning(`Could not detach tab ${tabId}:`, error));
        this._attachedPages.delete(tabId);
        throw new Error(`Tab ${tabId} was released while it was being attached`);
      }
      return page;
    })();
    this._attaching.set(tabId, attach);
    const forget = () => {
      if (this._attaching.get(tabId) === attach) this._attaching.delete(tabId);
    };
    attach.then(forget, forget);
    return attach;
  }

  /**
   * A follow-up sent from a page the agent cannot work on (extensions page, new tab, ...) goes on
   * in the tab the previous task ended on. From a normal web page it is about that page, unless the agent
   * works behind the user's tab and the user is still on the page they had in front when the task ended:
   * the follow-up is then about the agent's tab, which they never left for.
   */
  public async resumeLastTab(): Promise<void> {
    if (this._currentTabId || !this._lastTabId) return;
    const activeTab = await getActiveBrowserTab();
    const stillInFront = this._config.workInBackground && activeTab?.id === this._frontAtEnd;
    if (activeTab?.id === this._lastTabId || (!stillInFront && /^https?:/i.test(activeTab?.url ?? ''))) return;
    const lastTab = await chrome.tabs.get(this._lastTabId).catch(() => null);
    if (lastTab?.id) await this.switchTab(lastTab.id);
  }

  public async cleanup(): Promise<void> {
    this._generation++;
    if (this._currentTabId) this._lastTabId = this._currentTabId;
    this._frontAtEnd = (await getActiveBrowserTab().catch(() => undefined))?.id ?? null;
    // only a page that is attached already: attaching the user's tab just to remove highlights would leak
    const currentPage = this._currentTabId ? this._attachedPages.get(this._currentTabId) : undefined;
    await currentPage?.removeHighlight().catch(error => logger.warning('Could not remove highlights:', error));
    // the task is over: the agent's mark goes from every page it worked on
    await Promise.all(
      [...this._attachedPages.values()].map(page =>
        page.clearAgentMark().catch(error => logger.warning(`Could not clear the mark on tab ${page.tabId}:`, error)),
      ),
    );
    // detach all pages, whatever happens to any of them
    for (const page of this._attachedPages.values()) {
      try {
        await page.detachPuppeteer();
      } catch (error) {
        logger.warning(`Could not detach tab ${page.tabId}:`, error);
      }
    }
    this._attachedPages.clear();
    this.updateCurrentTabId(null);
  }

  public async attachPage(page: Page): Promise<boolean> {
    // check if page is already attached
    if (this._attachedPages.has(page.tabId)) {
      logger.info('attachPage', page.tabId, 'already attached');
      return true;
    }

    if (await page.attachPuppeteer()) {
      logger.info('attachPage', page.tabId, 'attached');
      // add page to managed pages
      this._attachedPages.set(page.tabId, page);
      return true;
    }
    return false;
  }

  public async detachPage(tabId: number): Promise<void> {
    // detach page
    const page = this._attachedPages.get(tabId);
    if (page) {
      try {
        await page.detachPuppeteer();
      } finally {
        // remove page from managed pages
        this._attachedPages.delete(tabId);
      }
    }
  }

  public async getCurrentPage(): Promise<Page> {
    // 1. If _currentTabId not set, query the active tab and attach it
    if (!this._currentTabId) {
      let activeTab: chrome.tabs.Tab;
      const tab = await getActiveBrowserTab();
      if (!tab?.id) {
        // open a new tab with blank page
        const newTab = await chrome.tabs.create({
          url: this._config.homePageUrl,
          active: !this._config.workInBackground,
        });
        if (!newTab.id) {
          // this should rarely happen
          throw new Error('No tab ID available');
        }
        this._agentTabIds.add(newTab.id);
        activeTab = newTab;
      } else {
        activeTab = tab;
      }
      logger.info('active tab', activeTab.id, activeTab.url, activeTab.title);
      const page = await this._attachTab(activeTab);
      this.updateCurrentTabId(activeTab.id || null);
      return page;
    }

    // 2. If _currentTabId is set but not in attachedPages, attach the tab
    const existingPage = this._attachedPages.get(this._currentTabId);
    if (!existingPage) {
      const tab = await chrome.tabs.get(this._currentTabId);
      return await this._attachTab(tab);
    }

    // 3. Return existing page from attachedPages
    return existingPage;
  }

  /**
   * Get all tab IDs from the browser windows.
   * @returns A set of tab IDs.
   */
  public async getAllTabIds(): Promise<Set<number>> {
    const tabs = await webTabs();
    return new Set(tabs.map(tab => tab.id).filter(id => id !== undefined));
  }

  /** The tab a click on openerTabId opened, given the tabs open before it; see pickOpenedTab */
  public async findOpenedTab(initialTabIds: Set<number>, openerTabId: number): Promise<number | undefined> {
    const tabs = await webTabs();
    return pickOpenedTab(tabs, initialTabIds, openerTabId);
  }

  /**
   * Wait for tab events to occur after a tab is created or updated.
   * @param tabId - The ID of the tab to wait for events on.
   * @param options - An object containing options for the wait.
   * @returns A promise that resolves when the tab events occur.
   */
  private async waitForTabEvents(
    tabId: number,
    options: {
      waitForUpdate?: boolean;
      waitForActivation?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<void> {
    const { waitForUpdate = true, waitForActivation = true, timeoutMs = 5000 } = options;

    const promises: Promise<void>[] = [];

    if (waitForUpdate) {
      const updatePromise = new Promise<void>(resolve => {
        let hasUrl = false;
        let hasTitle = false;
        let isComplete = false;

        const onUpdatedHandler = (updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo) => {
          if (updatedTabId !== tabId) return;

          if (changeInfo.url) hasUrl = true;
          if (changeInfo.title) hasTitle = true;
          if (changeInfo.status === 'complete') isComplete = true;

          // Resolve when we have all the information we need
          if (hasUrl && hasTitle && isComplete) {
            chrome.tabs.onUpdated.removeListener(onUpdatedHandler);
            resolve();
          }
        };
        chrome.tabs.onUpdated.addListener(onUpdatedHandler);

        // Check current state
        chrome.tabs.get(tabId).then(tab => {
          if (tab.url) hasUrl = true;
          if (tab.title) hasTitle = true;
          if (tab.status === 'complete') isComplete = true;

          if (hasUrl && hasTitle && isComplete) {
            chrome.tabs.onUpdated.removeListener(onUpdatedHandler);
            resolve();
          }
        });
      });
      promises.push(updatePromise);
    }

    if (waitForActivation) {
      const activatedPromise = new Promise<void>(resolve => {
        const onActivatedHandler = (activeInfo: chrome.tabs.TabActiveInfo) => {
          if (activeInfo.tabId === tabId) {
            chrome.tabs.onActivated.removeListener(onActivatedHandler);
            resolve();
          }
        };
        chrome.tabs.onActivated.addListener(onActivatedHandler);

        // Check current state
        chrome.tabs.get(tabId).then(tab => {
          if (tab.active) {
            chrome.tabs.onActivated.removeListener(onActivatedHandler);
            resolve();
          }
        });
      });
      promises.push(activatedPromise);
    }

    // a tab that is still loading after the wait is used as it is: most of the page is usually there
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        logger.warning(`Tab ${tabId} still loading after ${timeoutMs} ms, going on`);
        resolve();
      }, timeoutMs);
    });

    await Promise.race([Promise.all(promises), timeoutPromise]);
    clearTimeout(timer);
  }

  /** Waits, at most timeoutMs, until the tab has a web address */
  private async waitForTabUrl(tabId: number, timeoutMs = 5000): Promise<void> {
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      };
      const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo) => {
        if (updatedTabId === tabId && /^https?:/i.test(changeInfo.url ?? '')) finish();
      };
      const timer = setTimeout(() => {
        logger.warning(`Tab ${tabId} has no address after ${timeoutMs} ms, going on`);
        finish();
      }, timeoutMs);
      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.get(tabId).then(
        tab => /^https?:/i.test(tab.url ?? '') && finish(),
        () => finish(),
      );
    });
  }

  public async switchTab(tabId: number): Promise<Page> {
    logger.info('switchTab', tabId);

    // the agent works on the tab without showing it, so the user keeps the one they are reading
    if (!this._config.workInBackground) {
      await chrome.tabs.update(tabId, { active: true });
      await this.waitForTabEvents(tabId, { waitForUpdate: false });
    }
    // a tab a click just opened has no address yet: as a blank page it cannot be attached and reads as empty
    let tab = await chrome.tabs.get(tabId);
    if (!/^https?:/i.test(tab.url ?? '') && (tab.pendingUrl || tab.status === 'loading')) {
      await this.waitForTabUrl(tabId);
      tab = await chrome.tabs.get(tabId);
    }

    // _currentTabId changes only once the tab is attached: when it is not, the agent stays on the tab it had
    const page = await this._attachTab(tab);
    this.updateCurrentTabId(tabId);
    return page;
  }

  public async navigateTo(url: string): Promise<void> {
    if (!isUrlAllowed(url, this._config.allowedUrls, this._config.deniedUrls)) {
      throw new URLNotAllowedError(`URL: ${url} is not allowed`);
    }

    // Track domain visit for analytics
    void analytics.trackDomainVisit(url);

    const page = await this.getCurrentPage();
    if (!page || (await this.isUserTab(page.tabId))) {
      if (page) logger.info(`Tab ${page.tabId} is a page the user had open, opening ${url} in a new tab instead`);
      await this.openTab(url);
      return;
    }
    // if page is attached, use puppeteer to navigate to the url
    if (page.attached) {
      await page.navigateTo(url);
      return;
    }
    //  Use chrome.tabs.update only if the page is not attached
    const tabId = page.tabId;
    // Update tab and wait for events
    await chrome.tabs.update(tabId, { url, ...(this._config.workInBackground ? {} : { active: true }) });
    await this.waitForTabEvents(tabId, { waitForActivation: !this._config.workInBackground });

    // Reattach the page after navigation completes
    const updatedPage = await this._getOrCreatePage(await chrome.tabs.get(tabId), true);
    await this.attachPage(updatedPage);
    this.updateCurrentTabId(tabId);
  }

  public async openTab(url: string): Promise<Page> {
    if (!isUrlAllowed(url, this._config.allowedUrls, this._config.deniedUrls)) {
      throw new URLNotAllowedError(`Open tab failed. URL: ${url} is not allowed`);
    }

    // Create the new tab, next to the one being worked on
    const currentTab = this._currentTabId
      ? await chrome.tabs.get(this._currentTabId).catch(() => undefined)
      : await getActiveBrowserTab();
    const tab = await chrome.tabs.create({
      url,
      active: !this._config.workInBackground,
      windowId: currentTab?.windowId,
      ...(currentTab?.index !== undefined ? { index: currentTab.index + 1 } : {}),
    });
    if (!tab.id) {
      throw new Error('No tab ID available');
    }
    this._agentTabIds.add(tab.id);
    // Wait for tab events; a tab opened behind the user's is never activated
    await this.waitForTabEvents(tab.id, { waitForActivation: !this._config.workInBackground });

    // Get updated tab information
    const updatedTab = await chrome.tabs.get(tab.id);
    // Create and attach the page after tab is fully loaded and activated
    const page = await this._getOrCreatePage(updatedTab);
    await this.attachPage(page);
    this.updateCurrentTabId(tab.id);

    return page;
  }

  /** the tab in front in the user's browser window */
  public async frontTabId(): Promise<number | undefined> {
    return (await getActiveBrowserTab())?.id;
  }

  /** A tab a click of the agent's opened: the agent's own, and kept behind the one the user is looking at */
  public async adoptOpenedTab(tabId: number, userTabId: number | undefined): Promise<void> {
    this._agentTabIds.add(tabId);
    if (!this._config.workInBackground || userTabId === undefined || userTabId === tabId) return;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    // links that open a new tab bring it to the front: the user's tab goes back there
    if (tab?.active) await chrome.tabs.update(userTabId, { active: true }).catch(() => {});
  }

  /** A web page the agent did not open itself, which it must not navigate away from */
  private async isUserTab(tabId: number): Promise<boolean> {
    if (!this._config.protectUserTabs || this._agentTabIds.has(tabId)) return false;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    // a blank or new tab page holds nothing to lose
    return /^https?:/i.test(tab?.url ?? '');
  }

  public async closeTab(tabId: number): Promise<void> {
    await this.detachPage(tabId);
    await chrome.tabs.remove(tabId);
    // update current tab id if needed
    if (this._currentTabId === tabId) {
      this.updateCurrentTabId(null);
    }
  }

  /**
   * Remove a tab from the attached pages map. This will not run detachPuppeteer.
   * @param tabId - The ID of the tab to remove.
   */
  /** The debugger of the tab is gone (tab closed, devtools opened, ...): forget the page without detaching it */
  public forgetAttachedPage(tabId: number): void {
    const page = this._attachedPages.get(tabId);
    if (!page) return;
    page.forgetPuppeteer();
    this._attachedPages.delete(tabId);
  }

  public removeAttachedPage(tabId: number): void {
    this._attachedPages.delete(tabId);
    this._agentTabIds.delete(tabId);
    // update current tab id if needed
    if (this._currentTabId === tabId) {
      this.updateCurrentTabId(null);
    }
  }

  public async getTabInfos(): Promise<TabInfo[]> {
    const tabs = await chrome.tabs.query({});
    const tabInfos: TabInfo[] = [];

    for (const tab of tabs) {
      if (tab.id && tab.url && tab.title) {
        tabInfos.push({
          id: tab.id,
          url: tab.url,
          title: tab.title,
        });
      }
    }
    return tabInfos;
  }

  public async getCachedState(useVision = false, cacheClickableElementsHashes = false): Promise<BrowserState> {
    const currentPage = await this.getCurrentPage();

    let pageState = !currentPage ? build_initial_state() : currentPage.getCachedState();
    if (!pageState) {
      pageState = await currentPage.getState(useVision, cacheClickableElementsHashes);
    }

    const tabInfos = await this.getTabInfos();
    const browserState: BrowserState = {
      ...pageState,
      tabs: tabInfos,
    };
    return browserState;
  }

  public async getState(useVision = false, cacheClickableElementsHashes = false): Promise<BrowserState> {
    const currentPage = await this.getCurrentPage();

    const pageState = !currentPage
      ? build_initial_state()
      : await currentPage.getState(useVision, cacheClickableElementsHashes);
    const tabInfos = await this.getTabInfos();
    const browserState: BrowserState = {
      ...pageState,
      tabs: tabInfos,
      // browser_errors: [],
    };
    return browserState;
  }

  public async removeHighlight(): Promise<void> {
    const page = await this.getCurrentPage();
    if (page) {
      await page.removeHighlight();
    }
  }
}
