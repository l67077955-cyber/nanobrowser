import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduledTask } from '@extension/storage';

const { scheduleStoreMock, nextRunMock } = vi.hoisted(() => ({
  scheduleStoreMock: {
    subscribe: vi.fn(),
    getAll: vi.fn(),
    get: vi.fn(),
    update: vi.fn(),
    add: vi.fn(),
    remove: vi.fn(),
  },
  nextRunMock: vi.fn(() => 12345),
}));

vi.mock('@extension/storage', () => ({ scheduleStore: scheduleStoreMock, nextRun: nextRunMock }));

import { Scheduler } from '../scheduler';

const task: ScheduledTask = {
  id: 'a',
  task: 'do something',
  repeat: { kind: 'interval', minutes: 5 },
  enabled: true,
  createdAt: 1,
  nextRunAt: 2,
};

function fire(scheduler: Scheduler, id: string): Promise<void> {
  return (scheduler as unknown as { fire(id: string): Promise<void> }).fire(id);
}

describe('Scheduler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    scheduleStoreMock.update.mockResolvedValue(undefined);
    scheduleStoreMock.getAll.mockResolvedValue([]);
    vi.stubGlobal('chrome', {
      alarms: {
        onAlarm: { addListener: vi.fn() },
        getAll: vi.fn(async () => []),
        create: vi.fn(async () => {}),
        clear: vi.fn(async () => true),
      },
    });
  });

  it('starts a task at most once when two alarm fires overlap', async () => {
    let resolveGet: ((value: ScheduledTask) => void) | undefined;
    scheduleStoreMock.get
      .mockImplementationOnce(
        () =>
          new Promise<ScheduledTask>(resolve => {
            resolveGet = resolve;
          }),
      )
      .mockResolvedValue(task);
    const run = vi.fn(async () => ({ status: 'completed' as const, result: 'done' }));
    const scheduler = new Scheduler(run);

    const first = fire(scheduler, 'a');
    const second = fire(scheduler, 'a');
    resolveGet?.(task);
    await Promise.all([first, second]);

    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduleStoreMock.get).toHaveBeenCalledTimes(1);
    expect(scheduleStoreMock.update).toHaveBeenCalledTimes(1);
  });

  it('does not reject when both the run and recording its failure fail', async () => {
    scheduleStoreMock.get.mockResolvedValue(task);
    scheduleStoreMock.update.mockRejectedValue(new Error('storage down'));
    const run = vi.fn(async () => {
      throw new Error('boom');
    });
    const scheduler = new Scheduler(run);

    await expect(fire(scheduler, 'a')).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduleStoreMock.update).toHaveBeenCalledTimes(1);
  });

  it('runs overlapping syncs one after another instead of interleaving alarms', async () => {
    let resolveFirstGetAll: ((tasks: ScheduledTask[]) => void) | undefined;
    const events: string[] = [];
    scheduleStoreMock.getAll
      .mockImplementationOnce(
        () =>
          new Promise<ScheduledTask[]>(resolve => {
            events.push('getAll:first');
            resolveFirstGetAll = resolve;
          }),
      )
      .mockImplementationOnce(async () => {
        events.push('getAll:second');
        return [];
      });
    const chrome = (globalThis as unknown as { chrome: { alarms: Record<string, ReturnType<typeof vi.fn>> } }).chrome;
    chrome.alarms.getAll.mockImplementation(async () => {
      events.push('alarms:getAll');
      return [];
    });
    chrome.alarms.create.mockImplementation(async (name: string) => {
      events.push(`create:${name}`);
    });
    const scheduler = new Scheduler(async () => null);

    const first = scheduler.sync();
    const second = scheduler.sync();
    resolveFirstGetAll?.([task]);
    await Promise.all([first, second]);

    expect(events).toEqual(['getAll:first', 'alarms:getAll', 'create:schedule:a', 'getAll:second', 'alarms:getAll']);
  });
});
