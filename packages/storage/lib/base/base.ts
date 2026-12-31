import type { BaseStorage, StorageConfig, ValueOrUpdate } from './types';
import { SessionAccessLevelEnum, StorageEnum } from './enums';

/**
 * Chrome reference error while running `processTailwindFeatures` in tailwindcss.
 *  To avoid this, we need to check if the globalThis.chrome is available and add fallback logic.
 */
const chrome = globalThis.chrome;

/**
 * Sets or updates an arbitrary cache with a new value or the result of an update function.
 */
async function updateCache<D>(valueOrUpdate: ValueOrUpdate<D>, cache: D | null): Promise<D> {
  if (typeof valueOrUpdate === 'function') {
    return (valueOrUpdate as (prev: D) => D | Promise<D>)(cache as D);
  }
  return valueOrUpdate;
}

/**
 * If one session storage needs access from content scripts, we need to enable it globally.
 * @default false
 */
let globalSessionAccessLevelFlag: StorageConfig['sessionAccessForContentScripts'] = false;

/**
 * Checks if the storage permission is granted in the manifest.json.
 */
function checkStoragePermission(storageEnum: StorageEnum): void {
  if (!chrome) {
    return;
  }

  if (chrome.storage[storageEnum] === undefined) {
    throw new Error(`Check your storage permission in manifest.json: ${storageEnum} is not defined`);
  }
}

/**
 * Fallback write ordering for contexts without Web Locks. Queues are shared per storage area and key, so
 * two stores of the same key in one context also serialize their writes with each other.
 */
const localWriteQueues = new Map<string, Promise<unknown>>();

/**
 * Creates a storage area for persisting and exchanging data.
 */
export function createStorage<D = string>(key: string, fallback: D, config?: StorageConfig<D>): BaseStorage<D> {
  let cache: D | null = null;
  let initedCache = false;
  /** bumped whenever this context writes the cache: a read issued earlier must not overwrite it */
  let revision = 0;
  let listeners: Array<() => void> = [];

  const storageEnum = config?.storageEnum ?? StorageEnum.Local;
  const liveUpdate = config?.liveUpdate ?? false;

  const serialize = config?.serialization?.serialize ?? ((v: D) => v);
  const deserialize = config?.serialization?.deserialize ?? (v => v as D);

  // Set global session storage access level for StoryType.Session, only when not already done but needed.
  if (
    globalSessionAccessLevelFlag === false &&
    storageEnum === StorageEnum.Session &&
    config?.sessionAccessForContentScripts === true
  ) {
    checkStoragePermission(storageEnum);
    chrome?.storage[storageEnum]
      .setAccessLevel({
        accessLevel: SessionAccessLevelEnum.ExtensionPagesAndContentScripts,
      })
      .catch(error => {
        console.warn(error);
        console.warn('Please call setAccessLevel into different context, like a background script.');
      });
    globalSessionAccessLevelFlag = true;
  }

  // Register life cycle methods
  const get = async (): Promise<D> => {
    checkStoragePermission(storageEnum);
    const value = await chrome?.storage[storageEnum].get([key]);

    if (!value || value[key] === undefined) {
      return fallback;
    }

    return deserialize(value[key]) ?? fallback;
  };

  const _emitChange = () => {
    listeners.forEach(listener => listener());
  };

  const setCache = (next: D) => {
    revision++;
    cache = next;
    initedCache = true;
    _emitChange();
  };

  // Every write takes the key's lock (when Web Locks exist) and an update function reads the stored value
  // afresh inside it. A plain write takes the lock too: otherwise an update that read before the write can
  // land after it and bring back what the write replaced.
  // An update that hands back what it was given changes nothing: nothing is stored, and the read it made
  // only fills a cache that was still empty.
  const write = async (valueOrUpdate: ValueOrUpdate<D>, fresh: boolean) => {
    let next: D;
    if (typeof valueOrUpdate === 'function') {
      const base = fresh || !initedCache ? await get() : (cache as D);
      next = await updateCache(valueOrUpdate, base);
      if (next === base) {
        if (!initedCache) setCache(base);
        return;
      }
    } else {
      next = valueOrUpdate;
    }

    await chrome?.storage[storageEnum].set({ [key]: serialize(next) });
    setCache(next);
  };

  const lockName = `nb-storage:${storageEnum}:${key}`;
  const set = async (valueOrUpdate: ValueOrUpdate<D>) => {
    const isUpdate = typeof valueOrUpdate === 'function';
    if (typeof navigator !== 'undefined' && navigator.locks) {
      await navigator.locks.request(lockName, () => write(valueOrUpdate, isUpdate));
      return;
    }
    // Without Web Locks, writes from this context still queue so two updates cannot overwrite each other.
    // An update still reads the stored value afresh before applying it, never a possibly stale cache.
    const previous = localWriteQueues.get(lockName) ?? Promise.resolve();
    const run = previous.then(
      () => write(valueOrUpdate, isUpdate),
      () => write(valueOrUpdate, isUpdate),
    );
    const settled = run.then(
      () => {},
      () => {},
    );
    localWriteQueues.set(lockName, settled);
    try {
      await run;
    } finally {
      if (localWriteQueues.get(lockName) === settled) localWriteQueues.delete(lockName);
    }
  };

  const subscribe = (listener: () => void) => {
    listeners = [...listeners, listener];

    return () => {
      listeners = listeners.filter(l => l !== listener);
    };
  };

  const getSnapshot = () => {
    return cache;
  };

  const initialRevision = revision;
  get().then(data => {
    // a write or a live change landed while the initial read was in flight: it is newer than this one
    if (revision !== initialRevision) return;
    setCache(data);
  });

  // Listener for live updates from the browser
  async function _updateFromStorageOnChanged(changes: { [key: string]: chrome.storage.StorageChange }) {
    // Check if the key we are listening for is in the changes object
    if (changes[key] === undefined) return;

    const raw = changes[key].newValue;
    const next = raw === undefined ? fallback : (deserialize(raw) ?? fallback);

    if (cache === next) return;
    setCache(next);
  }

  // Register listener for live updates for our storage area
  if (liveUpdate) {
    chrome?.storage[storageEnum].onChanged.addListener(_updateFromStorageOnChanged);
  }

  return {
    get,
    set,
    getSnapshot,
    subscribe,
  };
}
