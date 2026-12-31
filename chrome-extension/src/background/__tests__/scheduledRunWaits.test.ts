import { beforeAll, describe, expect, it, vi } from 'vitest';
import type * as instancesModule from '../services/instances';
import type { ScheduledTask } from '@extension/storage';

/** the Scheduler index.ts builds at load, so that its scheduled runs can be driven from here */
const schedulers: { run: (task: ScheduledTask) => Promise<unknown> }[] = [];
/** every Executor index.ts builds */
const executors: { cancelled: number; steer: () => boolean }[] = [];

const chatHistoryStore = {
  createSession: vi.fn(async (title: string) => ({ id: 'session-1', title, messages: [], updatedAt: 1 })),
  deleteSession: vi.fn(async () => {}),
  getSessionsMetadata: vi.fn(async () => []),
  getSession: vi.fn(async () => null),
  loadAgentContext: vi.fn(async () => null),
  storeAgentContext: vi.fn(async () => {}),
  setSessionTaskState: vi.fn(async () => {}),
  addMessage: vi.fn(async () => {}),
  loadAgentStepHistory: vi.fn(async () => null),
  storeAgentStepHistory: vi.fn(async () => {}),
  subscribe: vi.fn(),
};

const noopStore = () => ({
  subscribe: vi.fn(),
  getAll: vi.fn(async () => ({})),
  get: vi.fn(async () => null),
  getSettings: vi.fn(async () => ({
    actionMode: 'auto',
    memoryEnabled: false,
    memoryAutoExtract: false,
    minWaitPageLoad: 1000,
    displayHighlights: false,
    useVision: false,
    maxSteps: 10,
    maxFailures: 3,
    maxActionsPerStep: 5,
    planningInterval: 5,
    debugTrace: false,
    fastMode: false,
  })),
  getConfig: vi.fn(async () => ({ enabled: false })),
  updateConfig: vi.fn(async () => {}),
  getAllProviders: vi.fn(async () => ({ openai: { name: 'OpenAI', apiKey: 'k', modelNames: ['gpt-4o'] } })),
  getAllAgentModels: vi.fn(async () => ({
    navigator: { provider: 'openai', modelName: 'gpt-4o' },
    planner: { provider: 'openai', modelName: 'gpt-4o' },
  })),
  getFirewall: vi.fn(async () => ({ enabled: false, allowList: [], denyList: [] })),
  getCaptchaModel: vi.fn(async () => null),
  cleanupLegacyValidatorSettings: vi.fn(async () => {}),
  prune: vi.fn(async () => {}),
});

vi.mock('@extension/storage', () => ({
  AgentNameEnum: { Navigator: 'navigator', Planner: 'planner' },
  chatHistoryStore,
  scheduleStore: { ...noopStore(), get: vi.fn(async () => null), getAll: vi.fn(async () => []) },
  agentModelStore: noopStore(),
  firewallStore: noopStore(),
  generalSettingsStore: noopStore(),
  llmProviderStore: noopStore(),
  analyticsSettingsStore: noopStore(),
  memoryStore: noopStore(),
  captchaModelStore: noopStore(),
  remoteControlStore: noopStore(),
  traceStore: noopStore(),
  nextRun: () => 1,
}));
vi.mock('@extension/i18n', () => ({ t: (key: string, args: string[] = []) => [key, ...args].join(' ') }));
vi.mock('../browser/context', () => ({
  default: class {
    currentTabId: number | null = null;
    updateCurrentTabId(id: number | null) {
      this.currentTabId = id;
    }
    forgetAttachedPage() {}
    removeAttachedPage() {}
    stopTrackingTabs() {}
    async cleanup() {}
    async resumeLastTab() {}
    async switchTab() {}
    async getCurrentPage() {}
    async getState() {}
    updateConfig() {}
    adoptOpenedTab() {}
  },
  getActiveBrowserTab: async () => undefined,
}));
vi.mock('../services/standaloneWindow', () => ({ setupStandaloneWindow: () => {} }));
vi.mock('../services/taskNotice', () => ({ noticeTask: async () => {}, setupTaskNotices: () => {} }));
vi.mock('../agent/executor', () => ({
  Executor: class {
    cancelled = 0;
    constructor() {
      executors.push(this as unknown as { cancelled: number; steer: () => boolean });
    }
    get stopped() {
      return this.cancelled > 0;
    }
    get waitingForUser() {
      return false;
    }
    async cancel() {
      this.cancelled++;
      this.end?.();
    }
    clearExecutionEvents() {}
    subscribeExecutionEvents() {}
    end: (() => void) | null = null;
    async execute() {
      // a run that goes on until it is cancelled
      await new Promise<void>(resolve => {
        this.end = resolve;
      });
    }
    steer() {
      return false;
    }
    addFollowUpTask() {}
    continueTask() {}
    setActionMode() {}
    answerQuestion() {}
    confirmAction() {}
    async cleanup() {}
    async pause() {}
    async resume() {}
    snapshot() {
      return { tasks: [], messages: [], actionResults: [] };
    }
    takeUserMessagesToRemember() {
      return { messages: [], earlier: [], attachments: [] };
    }
    takeWorkToRemember() {
      return [];
    }
  },
}));
vi.mock('../agent/resume', () => ({ snapshotFromChat: () => null }));
vi.mock('../log', () => ({
  createLogger: () => ({ info: vi.fn(), warning: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../agent/helper', () => ({ createChatModel: () => ({}) }));
vi.mock('../browser/dom/service', () => ({ injectBuildDomTreeScripts: async () => {} }));
vi.mock('../services/analytics', () => ({
  analytics: {
    init: async () => {},
    updateSettings: async () => {},
    trackTaskStart: async () => {},
    trackTaskComplete: async () => {},
    trackTaskFailed: async () => {},
    trackTaskCancelled: async () => {},
    categorizeError: () => 'x',
  },
}));
vi.mock('../services/memory', () => ({
  formatMemoryContext: () => '',
  memoryInstructions: () => '',
  rememberFromMessages: async () => ({ added: [], updated: [], removed: [] }),
  rememberFromText: async () => ({ added: [], updated: [], removed: [] }),
}));
vi.mock('../services/remote', () => ({
  RemoteControl: class {
    enabled = false;
    status = {};
    apply() {}
    ensureConnected() {}
    sendEvent() {}
    sendTaskEnd() {}
  },
}));
vi.mock('../services/unattended', () => ({ saveUnattended: async () => {}, unattendedSaved: async () => {} }));
vi.mock('../services/taskState', () => ({ interruptedSessions: () => [], interruptedSnapshot: () => null }));
vi.mock('../services/trace/recorder', () => ({ TraceRecorder: class {}, MAX_TRACED_SESSIONS: 5 }));
vi.mock('../services/export', () => ({
  exportChat: async () => ({}),
  importChat: async () => '',
  readChatFile: () => '',
}));
vi.mock('../services/scheduler', () => ({
  Scheduler: class {
    constructor(run: (task: ScheduledTask) => Promise<unknown>) {
      schedulers.push({ run });
    }
    start() {}
  },
}));

const SIDE_PANEL_URL = 'chrome-extension://test/side-panel/index.html';
const listeners: Record<string, ((...args: never[]) => unknown)[]> = {};
const on = (name: string) => ({
  addListener: (fn: (...args: never[]) => unknown) => {
    (listeners[name] ??= []).push(fn);
  },
  removeListener: vi.fn(),
});

const windowsCreate = vi.fn(async () => ({ id: 2, tabs: [{ id: 3 }] }));

vi.stubGlobal('chrome', {
  runtime: {
    id: 'test',
    getURL: (path: string) => `chrome-extension://test/${path}`,
    getManifest: () => ({ version: '0.0.0' }),
    getPlatformInfo: async () => ({}),
    sendNativeMessage: async () => undefined,
    onConnect: on('connect'),
    onMessage: on('message'),
  },
  tabs: {
    onUpdated: on('tabs.onUpdated'),
    onRemoved: on('tabs.onRemoved'),
    get: vi.fn(async () => ({ id: 1, windowId: 1, url: 'https://example.com', active: true })),
  },
  windows: {
    onRemoved: on('windows.onRemoved'),
    getAll: vi.fn(async () => [{ id: 1 }]),
    get: vi.fn(async () => ({ id: 1, tabs: [] })),
    create: windowsCreate,
    remove: vi.fn(async () => {}),
  },
  debugger: { onDetach: on('debugger.onDetach') },
  alarms: { onAlarm: on('alarms.onAlarm'), create: vi.fn(async () => {}), clear: vi.fn(async () => true) },
  action: { setBadgeText: vi.fn(async () => {}) },
});

let instances: typeof instancesModule;

/** a side panel port, connected to the background the way the real one is */
function connectPanel() {
  const port = {
    name: 'side-panel-connection',
    sender: { id: 'test', url: SIDE_PANEL_URL },
    messages: [] as { type: string; error?: string }[],
    handlers: [] as ((message: unknown) => unknown)[],
    onMessage: { addListener: (fn: (message: unknown) => unknown) => port.handlers.push(fn) },
    onDisconnect: { addListener: vi.fn() },
    postMessage: (message: { type: string; error?: string }) => port.messages.push(message),
    disconnect: vi.fn(),
  };
  for (const listener of listeners.connect ?? []) (listener as (port: unknown) => unknown)(port);
  const send = (message: unknown) => Promise.all(port.handlers.map(handler => handler(message)));
  return { port, send };
}

beforeAll(async () => {
  instances = await import('../services/instances');
  await import('../index');
});

const entry: ScheduledTask = {
  id: 'schedule-1',
  task: 'check the prices',
  repeat: { kind: 'interval', minutes: 5 },
  enabled: true,
  createdAt: 1,
  nextRunAt: 2,
};

describe('a panel message in a chat a scheduled run owns', () => {
  it('waits for a scheduled run that is still setting up, without spinning on it', async () => {
    instances.instances.clear();
    // the scheduled run cannot open its window yet: the instance is active, with no executor so far
    windowsCreate.mockImplementationOnce(() => new Promise(() => {}) as never);
    void schedulers[0].run(entry);
    await new Promise(resolve => setTimeout(resolve, 20));

    const instance = instances.instances.get('session-1');
    expect(instance?.active).toBe(true);
    expect(instance?.run).toBeInstanceOf(Promise);

    const { send } = connectPanel();
    let settled = false;
    void send({ type: 'follow_up_task', taskId: 'session-1', tabId: 1, task: 'and also tell me the news' }).then(
      () => (settled = true),
      () => (settled = true),
    );
    // the handler waits for the run, so the event loop goes on turning
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(settled).toBe(false);
  });

  it('starts a new task in the chat once the scheduled run it ends has finished', async () => {
    instances.instances.clear();
    executors.length = 0;
    void schedulers[0].run(entry);
    await new Promise(resolve => setTimeout(resolve, 50));
    const instance = instances.instances.get('session-1');
    expect(instance?.active).toBe(true);

    const { port, send } = connectPanel();
    void send({ type: 'new_task', taskId: 'session-1', tabId: 1, task: 'do something else' });
    for (let i = 0; i < 100 && instance?.active; i++) await new Promise(resolve => setTimeout(resolve, 5));
    // the run was stopped and waited for, and the new task was started in its place
    expect(executors[0].cancelled).toBeGreaterThan(0);
    expect(executors).toHaveLength(2);
    expect(instance?.active).toBe(true);
    expect(port.messages).toEqual([]);
    instances.instances.clear();
  });
});
