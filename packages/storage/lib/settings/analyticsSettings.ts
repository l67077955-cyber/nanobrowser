import { StorageEnum } from '../base/enums';
import { createStorage } from '../base/base';
import type { BaseStorage } from '../base/types';

// Interface for analytics settings configuration
export interface AnalyticsSettingsConfig {
  enabled: boolean;
  anonymousUserId: string;
}

export type AnalyticsSettingsStorage = BaseStorage<AnalyticsSettingsConfig> & {
  updateSettings: (settings: Partial<AnalyticsSettingsConfig>) => Promise<void>;
  getSettings: () => Promise<AnalyticsSettingsConfig>;
  resetToDefaults: () => Promise<void>;
  generateAnonymousUserId: () => string;
};

// Generate a random anonymous user ID
function generateAnonymousUserId(): string {
  return 'anon_' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
}

// Default settings - enabled by default as per requirements
export const DEFAULT_ANALYTICS_SETTINGS: AnalyticsSettingsConfig = {
  enabled: true,
  anonymousUserId: '',
};

const storage = createStorage<AnalyticsSettingsConfig>('analytics-settings', DEFAULT_ANALYTICS_SETTINGS, {
  storageEnum: StorageEnum.Local,
  liveUpdate: true,
});

export const analyticsSettingsStore: AnalyticsSettingsStorage = {
  ...storage,
  async updateSettings(settings: Partial<AnalyticsSettingsConfig>) {
    await storage.set(prev => ({
      ...(prev || DEFAULT_ANALYTICS_SETTINGS),
      ...settings,
    }));
  },
  async getSettings() {
    const settings = await storage.get();
    if (settings?.anonymousUserId) {
      return {
        ...DEFAULT_ANALYTICS_SETTINGS,
        ...settings,
      };
    }

    // Two callers finding no user ID must not generate two IDs and overwrite each other: the check and the
    // assignment happen in the same locked update.
    let resolved!: AnalyticsSettingsConfig;
    await storage.set(prev => {
      const current = {
        ...DEFAULT_ANALYTICS_SETTINGS,
        ...(prev || {}),
      };
      if (current.anonymousUserId) {
        resolved = current;
        return current;
      }
      resolved = {
        ...current,
        anonymousUserId: generateAnonymousUserId(),
      };
      return resolved;
    });
    return resolved;
  },
  async resetToDefaults() {
    // Keep the same user ID when resetting to defaults
    await storage.set(prev => {
      const current = prev || DEFAULT_ANALYTICS_SETTINGS;
      return {
        ...DEFAULT_ANALYTICS_SETTINGS,
        anonymousUserId: current.anonymousUserId || generateAnonymousUserId(),
      };
    });
  },
  generateAnonymousUserId,
};
