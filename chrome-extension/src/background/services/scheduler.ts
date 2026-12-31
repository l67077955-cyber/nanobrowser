import { type ScheduledTask, nextRun, scheduleStore } from '@extension/storage';
import { createLogger } from '../log';

const logger = createLogger('Scheduler');

const ALARM_PREFIX = 'schedule:';
/** a run that finds the browser busy with another task is tried again this much later */
const BUSY_RETRY_MS = 2 * 60_000;

export interface ScheduledRunEnd {
  status: NonNullable<ScheduledTask['lastStatus']>;
  result: string;
  sessionId?: string;
}

/** Runs one scheduled task; resolves when it has ended, or with null when the browser is busy */
export type RunScheduled = (task: ScheduledTask) => Promise<ScheduledRunEnd | null>;

/**
 * Keeps one chrome alarm per enabled scheduled task, at its next run. Alarms are not guaranteed to
 * survive a browser restart, so they are set again from storage whenever the service worker starts;
 * a run missed while the browser was closed then happens once, soon after it opens.
 */
export class Scheduler {
  private readonly running = new Set<string>();
  private syncPromise: Promise<void> | null = null;
  private syncAgain = false;

  constructor(private readonly run: RunScheduled) {}

  start(): void {
    chrome.alarms.onAlarm.addListener(alarm => {
      if (alarm.name.startsWith(ALARM_PREFIX)) void this.fire(alarm.name.slice(ALARM_PREFIX.length));
    });
    scheduleStore.subscribe(() => void this.sync());
    void this.sync();
  }

  /** Make the alarms match the stored tasks; overlapping syncs run one after another against the latest state */
  sync(): Promise<void> {
    if (this.syncPromise) {
      this.syncAgain = true;
      return this.syncPromise;
    }
    this.syncPromise = (async () => {
      try {
        do {
          this.syncAgain = false;
          await this.syncOnce();
        } while (this.syncAgain);
      } finally {
        this.syncPromise = null;
      }
    })();
    return this.syncPromise;
  }

  private async syncOnce(): Promise<void> {
    try {
      const tasks = await scheduleStore.getAll();
      const alarms = await chrome.alarms.getAll();
      const wanted = new Map<string, number>();
      for (const task of tasks) {
        if (!task.enabled || task.nextRunAt === null) continue;
        // a time already past (the browser was closed) runs a few seconds from now
        wanted.set(`${ALARM_PREFIX}${task.id}`, Math.max(task.nextRunAt, Date.now() + 5_000));
      }
      for (const alarm of alarms) {
        if (alarm.name.startsWith(ALARM_PREFIX) && !wanted.has(alarm.name)) await chrome.alarms.clear(alarm.name);
      }
      for (const [name, when] of wanted) {
        const existing = alarms.find(alarm => alarm.name === name);
        if (existing && Math.abs(existing.scheduledTime - when) < 1_000) continue;
        await chrome.alarms.create(name, { when });
      }
    } catch (error) {
      logger.error('Failed to set the alarms:', error);
    }
  }

  private async fire(id: string): Promise<void> {
    // Reserve the slot before the first await: two alarms for the same task must not both pass this check
    if (this.running.has(id)) return;
    this.running.add(id);
    let task: ScheduledTask | undefined;
    try {
      task = await scheduleStore.get(id);
      if (!task || !task.enabled) return;
      const startedAt = Date.now();
      let end: ScheduledRunEnd | null;
      try {
        end = await this.run(task);
      } catch (error) {
        logger.error('Scheduled run failed:', error);
        await this.recordFailure(task, error);
        return;
      }
      if (!end) {
        logger.info('Browser busy, trying again later', id);
        await this.tryUpdate(id, { nextRunAt: Date.now() + BUSY_RETRY_MS });
        return;
      }
      await this.tryUpdate(id, {
        lastRunAt: startedAt,
        lastStatus: end.status,
        lastResult: end.result.slice(0, 2000),
        lastSessionId: end.sessionId,
        nextRunAt: nextRun(task.repeat, Date.now()),
        // a one-off task that has run is kept, switched off, so its result can still be found
        ...(task.repeat.kind === 'once' ? { enabled: false } : {}),
      });
    } catch (error) {
      logger.error('Scheduled run failed:', error);
      if (task) await this.recordFailure(task, error);
    } finally {
      this.running.delete(id);
    }
  }

  private async recordFailure(task: ScheduledTask, error: unknown): Promise<void> {
    await this.tryUpdate(task.id, {
      lastRunAt: Date.now(),
      lastStatus: 'failed',
      lastResult: error instanceof Error ? error.message : String(error),
      nextRunAt: nextRun(task.repeat, Date.now()),
    });
  }

  /** A storage write that fails is logged; the alarm firing is not awaited by anyone, so it must not reject */
  private async tryUpdate(id: string, change: Partial<Omit<ScheduledTask, 'id'>>): Promise<void> {
    try {
      await scheduleStore.update(id, change);
    } catch (error) {
      logger.error('Failed to update the scheduled task:', error);
    }
  }
}
