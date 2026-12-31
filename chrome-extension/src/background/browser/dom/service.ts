import { createLogger } from '@src/background/log';
import type { BuildDomTreeArgs, RawDomTreeNode, RawDomElementNode, BuildDomTreeResult } from './raw_types';
import { type DOMState, type DOMBaseNode, DOMElementNode, DOMTextNode } from './views';
import type { ViewportInfo } from './history/view';
import { isNewTabPage } from '../util';

const logger = createLogger('DOMService');

function isNotNull<T>(item: T | null | undefined): item is T {
  return item != null;
}

export interface ReadabilityResult {
  title: string;
  content: string;
  textContent: string;
  length: number;
  excerpt: string;
  byline: string;
  dir: string;
  siteName: string;
  lang: string;
  publishedTime: string;
}

export interface FrameInfo {
  frameId: number;
  computedHeight: number;
  computedWidth: number;
  href: string | null;
  name: string | null;
  title: string | null;
}

declare global {
  interface Window {
    buildDomTree: (args: BuildDomTreeArgs) => RawDomTreeNode | null;
    parserReadability: () => ReadabilityResult | null;
  }
}

/**
 * By default a script waits for its frame to finish loading, and an ad or embed that never does held the
 * page read up for minutes. Scripts run at once instead, and one that does not answer in time fails.
 */
const SCRIPT_TIMEOUT_MS = 10000;

/**
 * Removing old highlights and checking which frames have the script are side work: on a page that does not
 * answer they cost 20s a step before the real read even started. They give up sooner.
 */
const SIDE_SCRIPT_TIMEOUT_MS = 2000;

/** How long loadLazyContent scrolls: well inside SCRIPT_TIMEOUT_MS, so it is done and has scrolled back in time */
const LAZY_LOAD_BUDGET_MS = 5000;

function inTime<T>(work: Promise<T>, timeoutMs = SCRIPT_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`The page did not answer within ${timeoutMs / 1000} seconds`)),
      timeoutMs,
    );
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * Get the readability content for the current page.
 * @param tabId - The ID of the tab to get the readability content for.
 * @returns The readability content for the current page.
 */
export async function getReadabilityContent(tabId: number): Promise<ReadabilityResult> {
  const results = await inTime(
    chrome.scripting.executeScript({
      injectImmediately: true,
      target: { tabId },
      func: () => {
        return window.parserReadability();
      },
    }),
    30000,
  );
  const result = results[0]?.result;
  if (!result) {
    throw new Error('Failed to get readability content');
  }
  return result as ReadabilityResult;
}

/**
 * Get the clickable elements for the current page.
 * @param tabId - The ID of the tab to get the clickable elements for.
 * @param url - The URL of the page.
 * @param showHighlightElements - Whether to show the highlight elements.
 * @param focusElement - The element to focus on.
 * @param viewportExpansion - The viewport expansion to use.
 * @returns A DOMState object containing the clickable elements for the current page.
 */
export async function getClickableElements(
  tabId: number,
  url: string,
  showHighlightElements = true,
  focusElement = -1,
  viewportExpansion = 0,
  debugMode = false,
): Promise<DOMState> {
  const [elementTree, selectorMap] = await _buildDomTree(
    tabId,
    url,
    showHighlightElements,
    focusElement,
    viewportExpansion,
    debugMode,
  );
  return { elementTree, selectorMap };
}

async function _buildDomTree(
  tabId: number,
  url: string,
  showHighlightElements = true,
  focusElement = -1,
  viewportExpansion = 0,
  debugMode = false,
): Promise<[DOMElementNode, Map<number, DOMElementNode>]> {
  // If URL is provided and it's about:blank, return a minimal DOM tree
  if (isNewTabPage(url) || url.startsWith('chrome://')) {
    const elementTree = new DOMElementNode({
      tagName: 'body',
      xpath: '',
      attributes: {},
      children: [],
      isVisible: false,
      isInteractive: false,
      isTopElement: false,
      isInViewport: false,
      parent: null,
    });
    return [elementTree, new Map<number, DOMElementNode>()];
  }

  await injectBuildDomTreeScripts(tabId);

  const mainFrameResult = await inTime(
    chrome.scripting.executeScript({
      injectImmediately: true,
      target: { tabId },
      func: args => {
        // Access buildDomTree from the window context of the target page
        return window.buildDomTree(args);
      },
      args: [
        {
          showHighlightElements,
          focusHighlightIndex: focusElement,
          viewportExpansion,
          startId: 0,
          startHighlightIndex: 0,
          debugMode,
        },
      ],
    }),
    // building the tree of a very long page takes a while
    30000,
  );

  // First cast to unknown, then to BuildDomTreeResult
  let mainFramePage = mainFrameResult[0]?.result as unknown as BuildDomTreeResult;
  if (!mainFramePage || !mainFramePage.map || !mainFramePage.rootId) {
    throw new Error('Failed to build DOM tree: No result returned or invalid structure');
  }

  if (debugMode && mainFramePage.perfMetrics) {
    logger.debug('DOM Tree Building Performance Metrics (main-frame):', mainFramePage.perfMetrics);
  }

  // If the root frame was unable to parse child iframes (e.g. cross-origin frame policies),
  // We'd need to detect that  here, build the DOM tree there for each subframe, and construct it here.
  const visibleIframesFailedLoading = _visibleIFramesFailedLoading(mainFramePage);
  const visibleIframesFailedLoadingCount = Object.values(visibleIframesFailedLoading).length;
  if (visibleIframesFailedLoadingCount > 0) {
    const tabFrames = await chrome.webNavigation.getAllFrames({ tabId });
    const subFrames = (tabFrames ?? []).filter(frame => frame.frameId !== mainFrameResult[0].frameId).sort();

    // Get sub-frames info, so that we can run the buildDomTree only on the frames that failed,
    // to avoid double parsing & highlighting on the frames that succeeded.
    const frameInfoResultsRaw = await Promise.all(
      subFrames.map(async frame => {
        const result = await inTime(
          chrome.scripting.executeScript({
            injectImmediately: true,
            target: { tabId, frameIds: [frame.frameId] },
            func: frameId => ({
              frameId,
              computedHeight: window.innerHeight,
              computedWidth: window.innerWidth,
              href: window.location.href,
              name: window.name,
              title: document.title,
            }),
            args: [frame.frameId],
          }),
        ).catch(() => null);
        // a frame that does not answer is left out of the page
        return result?.[0]?.result ?? null;
      }),
    );
    const frameInfoResults = frameInfoResultsRaw.filter(isNotNull);

    const frameTreeResult = await constructFrameTree(
      tabId,
      showHighlightElements,
      focusElement,
      viewportExpansion,
      debugMode,
      mainFramePage,
      frameInfoResults,
      _getMaxID(mainFramePage),
      _getMaxHighlighIndex(mainFramePage),
    );
    mainFramePage = frameTreeResult.resultPage;
  }

  return _constructDomTree(mainFramePage);
}

async function constructFrameTree(
  tabId: number,
  showHighlightElements = true,
  focusElement = -1,
  viewportExpansion = 0,
  debugMode = false,
  parentFramePage: BuildDomTreeResult,
  allFramesInfo: FrameInfo[],
  startingNodeId: number,
  startingHighlightIndex: number,
): Promise<{ maxNodeId: number; maxHighlightIndex: number; resultPage: BuildDomTreeResult }> {
  const parentIframesFailedLoading = _visibleIFramesFailedLoading(parentFramePage);
  const failedLoadingFrames = allFramesInfo.filter(frameInfo => {
    return _locateMatchingIframeNode(parentIframesFailedLoading, frameInfo) != null;
  });
  const parentIframesFailedCount = Object.values(parentIframesFailedLoading).length;
  if (parentIframesFailedCount > failedLoadingFrames.length) {
    logger.warning(
      'Failed to locate some iframes that failed to load:',
      parentIframesFailedCount,
      'vs',
      failedLoadingFrames.length,
    );
  }

  let maxNodeId = startingNodeId;
  let maxHighlightIndex = startingHighlightIndex;

  for (const subFrame of failedLoadingFrames) {
    // Processing one frame at a time, to start from the proper highlightIndex and element id.
    const subFrameResult = await inTime(
      chrome.scripting.executeScript({
        injectImmediately: true,
        target: { tabId, frameIds: [subFrame.frameId] },
        func: args => {
          // Access buildDomTree from the window context of the target page
          return window.buildDomTree({ ...args });
        },
        args: [
          {
            showHighlightElements,
            focusHighlightIndex: focusElement,
            viewportExpansion,
            startId: maxNodeId + 1,
            startHighlightIndex: maxHighlightIndex + 1,
            debugMode,
          },
        ],
      }),
    ).catch(error => {
      logger.warning(`Frame ${subFrame.frameId} left out of the page:`, error);
      return null;
    });
    if (!subFrameResult) continue;

    const subFramePage = subFrameResult[0]?.result as unknown as BuildDomTreeResult;
    if (!subFramePage || !subFramePage.map || !subFramePage.rootId) {
      throw new Error('Failed to build DOM tree: No result returned or invalid structure');
    }
    if (debugMode && subFramePage.perfMetrics) {
      logger.debug(
        'DOM Tree Building Performance Metrics (sub-frame' + subFrameResult[0].frameId + '):',
        subFramePage.perfMetrics,
      );
    }
    if (!subFramePage.rootId) {
      continue;
    }

    maxNodeId = _getMaxID(subFramePage, maxNodeId);
    maxHighlightIndex = _getMaxHighlighIndex(subFramePage, maxHighlightIndex);

    // Expand lookup map to subframe elements
    parentFramePage.map = {
      ...parentFramePage.map,
      ...subFramePage.map,
    };

    // Question: should we verify by checking subFrame.parentFrameId to ensure it's the correct parent to this subframe?
    const iframeNode = _locateMatchingIframeNode(parentIframesFailedLoading, subFrame);
    if (iframeNode == null) {
      const subFrameRootElement = subFramePage.map[subFramePage.rootId];
      console.warn('Cannot locate the iframe node for:', subFrame, 'with root element:', subFrameRootElement);
    } else {
      // Stiching together subframe DOM results with the main frame result
      // while keeping the subset of iframe node trees, that succeded to load their contents.
      iframeNode.children.push(subFramePage.rootId);
    }

    const childrenIframesFailedLoading = _visibleIFramesFailedLoading(subFramePage);
    const childrenIframesFailedCount = Object.values(childrenIframesFailedLoading).length;
    if (childrenIframesFailedCount > 0) {
      const result = await constructFrameTree(
        tabId,
        showHighlightElements,
        focusElement,
        viewportExpansion,
        debugMode,
        subFramePage,
        allFramesInfo,
        maxNodeId,
        maxHighlightIndex,
      );
      maxNodeId = Math.max(maxNodeId, result.maxNodeId);
      maxHighlightIndex = Math.max(maxHighlightIndex, result.maxHighlightIndex);
    }
  }

  return {
    maxNodeId,
    maxHighlightIndex,
    resultPage: parentFramePage,
  };
}

function _getMaxHighlighIndex(result: BuildDomTreeResult, priorMaxHighlightIndex?: number): number {
  let max = priorMaxHighlightIndex ?? -1;
  const map = result.map;
  for (const id of Object.keys(map)) {
    const nodeData = map[id];
    if (nodeData == null || ('type' in nodeData && nodeData.type === 'TEXT_NODE')) {
      continue;
    }
    const highlightIndex = (nodeData as Exclude<RawDomTreeNode, { type: string }>).highlightIndex;
    if (highlightIndex != null && highlightIndex > max) {
      max = highlightIndex;
    }
  }
  return max;
}

export function _getMaxID(result: BuildDomTreeResult, priorMaxId?: number): number {
  let max = priorMaxId ?? -1;
  for (const id of Object.keys(result.map)) {
    const parsed = parseInt(id, 10);
    if (Number.isFinite(parsed) && parsed > max) max = parsed;
  }
  const root = parseInt(result.rootId, 10);
  if (Number.isFinite(root) && root > max) max = root;
  return max;
}

// If stiching happens to the wrong iframe (XPath or CSS lookup),
// 'locateElement' function wouldn't be able to find & interact with these visible elements.
function _locateMatchingIframeNode(
  iframeNodes: Record<string, RawDomElementNode>,
  frameInfo: FrameInfo,
  strictComparison: boolean = true,
): RawDomElementNode | undefined {
  const result = Object.values(iframeNodes).find(iframeNode => {
    const frameHeight = parseInt(iframeNode.attributes['computedHeight']);
    const frameWidth = parseInt(iframeNode.attributes['computedWidth']);
    const frameName = iframeNode.attributes['name'];
    const frameUrl = iframeNode.attributes['src'];
    const frameTitle = iframeNode.attributes['title'];
    let heightMatch = false;
    let widthMatch = false;
    const nameMatch = !frameName || !frameInfo.name || frameInfo.name === frameName;
    let urlMatch;
    let titleMatch;
    if (strictComparison) {
      heightMatch = frameInfo.computedHeight === frameHeight;
      widthMatch = frameInfo.computedWidth === frameWidth;
      urlMatch = !frameUrl || !frameInfo.href || frameInfo.href === frameUrl;
      titleMatch = !frameTitle || !frameInfo.title || frameInfo.title === frameTitle;
    } else {
      const heightDifference = Math.abs(frameInfo.computedHeight - frameHeight);
      heightMatch =
        heightDifference < 10 || heightDifference / Math.max(frameInfo.computedHeight, frameHeight, 1) < 0.1;
      const widthDifference = Math.abs(frameInfo.computedWidth - frameWidth);
      widthMatch = widthDifference < 10 || widthDifference / Math.max(frameInfo.computedWidth, frameWidth, 1) < 0.1;
      urlMatch = true;
      titleMatch = true;
    }
    return heightMatch && widthMatch && nameMatch && urlMatch && titleMatch;
  });
  if (result == null && strictComparison) {
    return _locateMatchingIframeNode(iframeNodes, frameInfo, false);
  }
  return result;
}

function _visibleIFramesFailedLoading(result: BuildDomTreeResult): Record<string, RawDomElementNode> {
  const iframeNodes: Record<string, RawDomElementNode> = {};
  const map = result.map;
  for (const id of Object.keys(map)) {
    const nodeData = map[id];
    if (nodeData == null || ('type' in nodeData && nodeData.type === 'TEXT_NODE')) {
      continue;
    }
    const iframeNode = nodeData as Exclude<RawDomTreeNode, { type: string }>;
    if (iframeNode.tagName !== 'iframe') {
      continue;
    }
    const error = iframeNode.attributes['error'];
    const height = parseInt(iframeNode.attributes['computedHeight']);
    const width = parseInt(iframeNode.attributes['computedWidth']);
    const skipped = iframeNode.attributes['skipped'];

    // Only consider iframes that have errors AND are visible AND not skipped
    if (error != null && height > 1 && width > 1 && !skipped) {
      iframeNodes[id] = iframeNode;
    }
  }
  return iframeNodes;
}

/**
 * Constructs a DOM tree from the evaluated page data.
 * @param evalPage - The result of building the DOM tree.
 * @returns A tuple containing the DOM element tree and selector map.
 */
function _constructDomTree(evalPage: BuildDomTreeResult): [DOMElementNode, Map<number, DOMElementNode>] {
  const jsNodeMap = evalPage.map;
  const jsRootId = evalPage.rootId;

  const selectorMap = new Map<number, DOMElementNode>();
  const nodeMap = new Map<string, DOMBaseNode>();
  const ids = Object.keys(jsNodeMap);
  const nodes: (DOMBaseNode | null)[] = new Array(ids.length);
  const childIds: string[][] = new Array(ids.length);

  // One pass over the page's nodes: build each one, and keep the children it lists for the pass that links them
  for (let i = 0; i < ids.length; i++) {
    const nodeData = jsNodeMap[ids[i]];
    const node = buildNode(nodeData);
    nodes[i] = node;
    childIds[i] = childIdsOf(nodeData);

    if (node === null) {
      continue;
    }

    nodeMap.set(ids[i], node);

    // Add to selector map if it has a highlight index
    if (node instanceof DOMElementNode && node.highlightIndex !== undefined && node.highlightIndex !== null) {
      selectorMap.set(node.highlightIndex, node);
    }
  }

  // Then link them: a child's parent is the node that lists it
  for (let i = 0; i < ids.length; i++) {
    const node = nodes[i];
    if (node === null || !(node instanceof DOMElementNode)) {
      continue;
    }

    for (const childId of childIds[i]) {
      const childNode = nodeMap.get(childId);
      if (childNode === undefined) {
        continue;
      }

      childNode.parent = node;
      node.children.push(childNode);
    }
  }

  const htmlToDict = nodeMap.get(jsRootId);

  if (htmlToDict === undefined || !(htmlToDict instanceof DOMElementNode)) {
    throw new Error('Failed to parse HTML to dictionary');
  }

  return [htmlToDict, selectorMap];
}

/**
 * The node a raw page node stands for; null when there is none.
 */
function buildNode(nodeData: RawDomTreeNode): DOMBaseNode | null {
  if (!nodeData) {
    return null;
  }

  // Process text nodes immediately
  if ('type' in nodeData && nodeData.type === 'TEXT_NODE') {
    return new DOMTextNode(nodeData.text, nodeData.isVisible, null);
  }

  // At this point, nodeData is RawDomElementNode (not a text node)
  // TypeScript needs help to narrow the type
  const elementData = nodeData as Exclude<RawDomTreeNode, { type: string }>;

  // Process viewport info if it exists
  let viewportInfo: ViewportInfo | undefined = undefined;
  if ('viewport' in nodeData && typeof nodeData.viewport === 'object' && nodeData.viewport) {
    const viewportObj = nodeData.viewport as { width: number; height: number };
    viewportInfo = {
      width: viewportObj.width,
      height: viewportObj.height,
      scrollX: 0,
      scrollY: 0,
    };
  }

  return new DOMElementNode({
    tagName: elementData.tagName,
    xpath: elementData.xpath,
    attributes: elementData.attributes ?? {},
    children: [],
    isVisible: elementData.isVisible ?? false,
    isInteractive: elementData.isInteractive ?? false,
    isTopElement: elementData.isTopElement ?? false,
    isInViewport: elementData.isInViewport ?? false,
    highlightIndex: elementData.highlightIndex ?? null,
    shadowRoot: elementData.shadowRoot ?? false,
    parent: null,
    viewportInfo: viewportInfo,
  });
}

/** The ids of the children a raw page node lists: none for a text node, and none when it lists none */
function childIdsOf(nodeData: RawDomTreeNode): string[] {
  if (!nodeData || ('type' in nodeData && nodeData.type === 'TEXT_NODE')) {
    return [];
  }
  return (nodeData as Exclude<RawDomTreeNode, { type: string }>).children || [];
}

/**
 * Parse a raw DOM node and return the node object and its children IDs.
 * @param nodeData - The raw DOM node data to parse.
 * @returns A tuple containing the parsed node and an array of child IDs.
 */
export function _parse_node(nodeData: RawDomTreeNode): [DOMBaseNode | null, string[]] {
  return [buildNode(nodeData), childIdsOf(nodeData)];
}

export async function removeHighlights(tabId: number): Promise<void> {
  try {
    await inTime(
      chrome.scripting.executeScript({
        injectImmediately: true,
        target: { tabId, allFrames: true },
        func: () => {
          // Remove the highlight container and all its contents
          const container = document.getElementById('playwright-highlight-container');
          if (container) {
            container.remove();
          }

          // Remove highlight attributes from elements
          const highlightedElements = document.querySelectorAll('[browser-user-highlight-id^="playwright-highlight-"]');
          for (const el of Array.from(highlightedElements)) {
            el.removeAttribute('browser-user-highlight-id');
          }
        },
      }),
      SIDE_SCRIPT_TIMEOUT_MS,
    );
  } catch (error) {
    logger.error('Failed to remove highlights:', error);
  }
}

/**
 * Get the scroll information for the current page.
 * @param tabId - The ID of the tab to get the scroll information for.
 * @returns A tuple containing the number of pixels above and below the current scroll position.
 */
// export async function getScrollInfo(tabId: number): Promise<[number, number]> {
//   const results = await chrome.scripting.executeScript({
//     target: { tabId: tabId },
//     func: () => {
//       const scroll_y = window.scrollY;
//       const viewport_height = window.innerHeight;
//       const total_height = document.documentElement.scrollHeight;
//       return {
//         pixels_above: scroll_y,
//         pixels_below: total_height - (scroll_y + viewport_height),
//       };
//     },
//   });

//   const result = results[0]?.result;
//   if (!result) {
//     throw new Error('Failed to get scroll information');
//   }
//   return [result.pixels_above, result.pixels_below];
// }

/**
 * The readable text of the whole page, scrolled or not: the main article when the page marks one, else the body.
 * Line breaks are kept, runs of blank lines and spaces are not.
 */
export async function getPageText(tabId: number): Promise<{ title: string; url: string; text: string }> {
  const results = await inTime(
    chrome.scripting.executeScript({
      injectImmediately: true,
      target: { tabId },
      func: () => {
        const textOf = (el: Element | null) => (el instanceof HTMLElement ? el.innerText : '') || '';
        const body = textOf(document.body);
        // the longest marked main region, when it holds most of what the page says
        let best = '';
        for (const el of Array.from(document.querySelectorAll('article, main, [role="main"]'))) {
          const text = textOf(el);
          if (text.length > best.length) best = text;
        }
        const raw = best.length >= 1500 && best.length >= body.length * 0.3 ? best : body;
        const text = raw
          .split('\n')
          .map(line => line.replace(/[ \t\u00a0]+/g, ' ').trim())
          .join('\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        return { title: document.title, url: location.href, text };
      },
    }),
  );
  const result = results[0]?.result;
  if (!result) {
    throw new Error('Failed to read the page text');
  }
  return result;
}

/**
 * Scroll down through the page a screen at a time, so that what loads as it comes into view (deal grids,
 * comments, product lists) is in the page before its text is read; stops at the bottom, after a few screens or
 * once its time is up, and leaves the page where it was.
 *
 * A tab behind the user's is not scrolled at all: it is not painted, so nothing loads as it comes into view, and
 * its timers run a second late or more. Scrolling it outlasted the script's timeout, and the page was left
 * scrolled far down, which the agent then took for another page.
 */
export async function loadLazyContent(tabId: number): Promise<void> {
  await inTime(
    chrome.scripting.executeScript({
      injectImmediately: true,
      target: { tabId },
      args: [LAZY_LOAD_BUDGET_MS],
      func: async (budgetMs: number) => {
        if (document.hidden) return;
        const MAX_SCREENS = 8;
        const PAUSE_MS = 300;
        const started = Date.now();
        const pause = () => new Promise(resolve => setTimeout(resolve, PAUSE_MS));
        const start = window.scrollY;
        const bottom = () => window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4;
        let moved = false;
        for (let screen = 0; screen < MAX_SCREENS && Date.now() - started < budgetMs; screen++) {
          if (bottom()) {
            // the page may still grow once the bottom came into view
            const height = document.documentElement.scrollHeight;
            await pause();
            if (document.documentElement.scrollHeight === height) break;
          }
          window.scrollBy(0, window.innerHeight);
          moved = true;
          await pause();
        }
        if (moved) window.scrollTo(0, start);
      },
    }),
  );
}

export async function getScrollInfo(tabId: number): Promise<[number, number, number]> {
  const results = await inTime(
    chrome.scripting.executeScript({
      injectImmediately: true,
      target: { tabId: tabId },
      func: () => {
        const scrollY = window.scrollY;
        const visualViewportHeight = window.visualViewport?.height || window.innerHeight;
        const scrollHeight = document.body.scrollHeight;
        return {
          scrollY: scrollY,
          visualViewportHeight: visualViewportHeight,
          scrollHeight: scrollHeight,
        };
      },
    }),
  );

  const result = results[0]?.result;
  if (!result) {
    throw new Error('Failed to get scroll information');
  }
  return [result.scrollY, result.visualViewportHeight, result.scrollHeight];
}

// Function to check if script is already injected
async function scriptInjectedFrames(tabId: number): Promise<Map<number, boolean>> {
  try {
    const results = await inTime(
      chrome.scripting.executeScript({
        injectImmediately: true,
        target: { tabId, allFrames: true },
        func: () => Object.prototype.hasOwnProperty.call(window, 'buildDomTree'),
      }),
      SIDE_SCRIPT_TIMEOUT_MS,
    );
    return new Map(results.map(result => [result.frameId, result.result || false]));
  } catch (err) {
    console.error('Failed to check script injection status:', err);
    return new Map();
  }
}

// Function to inject the buildDomTree script
export async function injectBuildDomTreeScripts(tabId: number) {
  try {
    // Check if already injected
    const injectedFrames = await scriptInjectedFrames(tabId);

    // If we couldn't check any frames or all are already injected, try to inject in main frame only
    if (injectedFrames.size === 0) {
      // Couldn't check frames, so just try to inject in the main frame
      try {
        await inTime(
          chrome.scripting.executeScript({
            injectImmediately: true,
            target: { tabId },
            files: ['buildDomTree.js'],
          }),
        );
      } catch (injectionErr) {
        // Silently ignore - script might already be injected or frame might be inaccessible
      }
      return;
    }

    // Check if all frames already have the script
    if (Array.from(injectedFrames.values()).every(injected => injected)) {
      return;
    }

    // Inject only in frames that don't have the script
    const frameIdsToInject = Array.from(injectedFrames.keys()).filter(id => !injectedFrames.get(id));
    if (frameIdsToInject.length > 0) {
      await inTime(
        chrome.scripting.executeScript({
          injectImmediately: true,
          target: {
            tabId,
            frameIds: frameIdsToInject,
          },
          files: ['buildDomTree.js'],
        }),
      );
    }
  } catch (err) {
    console.error('Failed to inject scripts:', err);
  }
}
