import { StorageEnum } from '../base/enums';
import { createStorage } from '../base/base';
import type { BaseStorage } from '../base/types';

/**
 * How far the agent may act on pages: readonly only reads them (navigating, scrolling, selecting text),
 * ask acts on its own but asks before a click that writes something (creates, approves, deletes, pays),
 * auto takes every action without asking, manual asks before each click, keystroke or text it enters
 */
export type ActionMode = 'readonly' | 'ask' | 'auto' | 'manual';

export const ACTION_MODES: ActionMode[] = ['readonly', 'ask', 'auto', 'manual'];

// Interface for general settings configuration
export interface GeneralSettingsConfig {
  maxSteps: number;
  maxActionsPerStep: number;
  maxFailures: number;
  useVision: boolean;
  useVisionForPlanner: boolean;
  planningInterval: number;
  displayHighlights: boolean;
  minWaitPageLoad: number;
  replayHistoricalTasks: boolean;
  fastMode: boolean;
  fastModeApiKey: string;
  /** Jev runs an operation only at or above this confidence; below it the step goes to the Navigator model */
  fastModeMinOperationConfidence: number;
  /** same, for which element Jev picked */
  fastModeMinTargetConfidence: number;
  actionMode: ActionMode;
  /** give the agents the stored memories at the start of every task */
  memoryEnabled: boolean;
  /** after each task, look for new facts about the user in what they wrote */
  memoryAutoExtract: boolean;
  /** the toolbar icon opens Nanobrowser in a window of its own instead of the side panel */
  openInWindow: boolean;
  /** a notification and a flashing taskbar button when a task ends or waits for the user, if they look elsewhere */
  notifyOnFinish: boolean;
  /** keep a debug trace of every task: each model call with its prompt and reply, the page text read, timings */
  debugTrace: boolean;
  /** put the screenshots sent to the models into the trace too; they make it many times larger */
  debugTraceScreenshots: boolean;
}

export type GeneralSettingsStorage = BaseStorage<GeneralSettingsConfig> & {
  updateSettings: (settings: Partial<GeneralSettingsConfig>) => Promise<void>;
  getSettings: () => Promise<GeneralSettingsConfig>;
  resetToDefaults: () => Promise<void>;
};

// Default settings
export const DEFAULT_GENERAL_SETTINGS: GeneralSettingsConfig = {
  maxSteps: 100,
  maxActionsPerStep: 5,
  maxFailures: 3,
  useVision: false,
  useVisionForPlanner: false,
  planningInterval: 3,
  displayHighlights: true,
  minWaitPageLoad: 250,
  replayHistoricalTasks: false,
  fastMode: false,
  fastModeApiKey: '',
  fastModeMinOperationConfidence: 0.5,
  // Wrong picks seen in practice scored ~0.5 on the target head; correct ones 0.67+
  fastModeMinTargetConfidence: 0.6,
  actionMode: 'auto',
  memoryEnabled: true,
  memoryAutoExtract: true,
  openInWindow: false,
  notifyOnFinish: true,
  debugTrace: true,
  debugTraceScreenshots: false,
};

const storage = createStorage<GeneralSettingsConfig>('general-settings', DEFAULT_GENERAL_SETTINGS, {
  storageEnum: StorageEnum.Local,
  liveUpdate: true,
});

export const generalSettingsStore: GeneralSettingsStorage = {
  ...storage,
  async updateSettings(settings: Partial<GeneralSettingsConfig>) {
    // Read, merge and write inside the storage lock; a get/set pair outside it loses concurrent updates.
    await storage.set(prev => {
      const updatedSettings = {
        ...(prev || DEFAULT_GENERAL_SETTINGS),
        ...settings,
      };

      // If useVision is true, displayHighlights must also be true
      if (updatedSettings.useVision && !updatedSettings.displayHighlights) {
        updatedSettings.displayHighlights = true;
      }

      return updatedSettings;
    });
  },
  async getSettings() {
    const settings = await storage.get();
    return {
      ...DEFAULT_GENERAL_SETTINGS,
      ...settings,
    };
  },
  async resetToDefaults() {
    await storage.set(DEFAULT_GENERAL_SETTINGS);
  },
};
