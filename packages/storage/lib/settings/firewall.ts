import { StorageEnum } from '../base/enums';
import { createStorage } from '../base/base';
import type { BaseStorage } from '../base/types';

// Interface for firewall settings configuration
export interface FirewallConfig {
  allowList: string[]; // URLs that are explicitly allowed
  denyList: string[]; // URLs that are explicitly denied
  enabled: boolean; // Whether the firewall is enabled
}

/**
 * Normalizes a site-access entry: lowercase, no protocol, no `*.` wildcard
 * (bare domains already cover subdomains), no query/hash, no trailing slash.
 * @param url The domain or URL to normalize
 * @returns The normalized entry
 */
export function normalizeSiteEntry(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^\*\./, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '');
}

export type FirewallStorage = BaseStorage<FirewallConfig> & {
  updateFirewall: (settings: Partial<FirewallConfig>) => Promise<void>;
  getFirewall: () => Promise<FirewallConfig>;
  resetToDefaults: () => Promise<void>;
  /** Resolves true when the entry was moved over from the blocked list. */
  addToAllowList: (url: string) => Promise<boolean>;
  removeFromAllowList: (url: string) => Promise<void>;
  /** Resolves true when the entry was moved over from the allowed list. */
  addToDenyList: (url: string) => Promise<boolean>;
  removeFromDenyList: (url: string) => Promise<void>;
};

// Default settings
export const DEFAULT_FIREWALL_SETTINGS: FirewallConfig = {
  allowList: [],
  denyList: [],
  enabled: true,
};

const storage = createStorage<FirewallConfig>('firewall-settings', DEFAULT_FIREWALL_SETTINGS, {
  storageEnum: StorageEnum.Local,
  liveUpdate: true,
});

export const firewallStore: FirewallStorage = {
  ...storage,
  async updateFirewall(settings: Partial<FirewallConfig>) {
    await storage.set(prev => ({
      ...(prev || DEFAULT_FIREWALL_SETTINGS),
      ...settings,
    }));
  },
  async getFirewall() {
    const settings = await storage.get();
    return settings || DEFAULT_FIREWALL_SETTINGS;
  },
  async resetToDefaults() {
    await storage.set(DEFAULT_FIREWALL_SETTINGS);
  },
  async addToAllowList(url: string) {
    const normalizedUrl = normalizeSiteEntry(url);
    if (!normalizedUrl) return false;
    let moved = false;
    await storage.set(prev => {
      const current = prev || DEFAULT_FIREWALL_SETTINGS;
      if (current.allowList.includes(normalizedUrl)) {
        moved = false;
        return current;
      }
      // An entry lives on one list only; adding it here takes it off the other
      moved = current.denyList.includes(normalizedUrl);
      return {
        ...current,
        allowList: [...current.allowList, normalizedUrl],
        denyList: current.denyList.filter(item => item !== normalizedUrl),
      };
    });
    return moved;
  },
  async removeFromAllowList(url: string) {
    const normalizedUrl = normalizeSiteEntry(url);
    await storage.set(prev => {
      const current = prev || DEFAULT_FIREWALL_SETTINGS;
      if (!current.allowList.includes(normalizedUrl)) return current;
      return {
        ...current,
        allowList: current.allowList.filter(item => item !== normalizedUrl),
      };
    });
  },
  async addToDenyList(url: string) {
    const normalizedUrl = normalizeSiteEntry(url);
    if (!normalizedUrl) return false;
    let moved = false;
    await storage.set(prev => {
      const current = prev || DEFAULT_FIREWALL_SETTINGS;
      if (current.denyList.includes(normalizedUrl)) {
        moved = false;
        return current;
      }
      // An entry lives on one list only; adding it here takes it off the other
      moved = current.allowList.includes(normalizedUrl);
      return {
        ...current,
        denyList: [...current.denyList, normalizedUrl],
        allowList: current.allowList.filter(item => item !== normalizedUrl),
      };
    });
    return moved;
  },
  async removeFromDenyList(url: string) {
    const normalizedUrl = normalizeSiteEntry(url);
    await storage.set(prev => {
      const current = prev || DEFAULT_FIREWALL_SETTINGS;
      if (!current.denyList.includes(normalizedUrl)) return current;
      return {
        ...current,
        denyList: current.denyList.filter(item => item !== normalizedUrl),
      };
    });
  },
};
