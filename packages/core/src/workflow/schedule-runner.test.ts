import type {
  Records,
  ScheduleOccurrence,
  ScheduleRecord,
  ScheduleRepository,
  TaskCreateResult,
} from '@assistant/persistence';
import { describe, expect, it } from 'vitest';
import { runScheduleBatch } from './schedule-runner.js';

const NOW = new Date('2025-06-01T12:00:00.000Z');
const DUE = new Date('2025-06-01T11:59:00.000Z');

function schedule(patch: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id: patch.id ?? 'schedule-1',
    agentId: patch.agentId ?? '00000000-0000-4000-8000-000000000001',
    name: patch.name ?? 'reminder:contract',
    cron: patch.cron ?? '* * * * *',
    taskTemplate:
      patch.taskTemplate === undefined
        ? { type: 'scheduled', instruction: 'contract' }
        : patch.taskTemplate,
    enabled: patch.enabled ?? true,
    createdAt: patch.createdAt ?? new Date('2025-06-01T00:00:00.000Z'),
    updatedAt: patch.updatedAt ?? new Date('2025-06-01T00:00:00.000Z'),
    seedTemplateKey: null,
    seedTemplateRevision: null,
    seedDefinition: null,
    seedReviewRequired: false,
    lastRunAt: patch.lastRunAt ?? null,
    nextRunAt: patch.nextRunAt === undefined ? DUE : patch.nextRunAt,
  };
}

function taskResult(id: string, agentId: string, created: boolean): TaskCreateResult {
  return {
    created,
    task: {
      id,
      agentId,
      queueGeneration: 0,
    } as Records['tasks'],
  };
}

function repository(
  rows: ScheduleRecord[],
  commit: (
    input: ScheduleOccurrence,
  ) => Promise<Awaited<ReturnType<ScheduleRepository['commitOccurrence']>>>,
) {
  const commits: ScheduleOccurrence[] = [];
  const repo: ScheduleRepository = {
    kind: 'schedule-repository',
    listPage: async () => ({ items: [], nextCursor: null }),
    setOwnerEnabled: async () => true,
    ensure: async (input) => schedule(input),
    getByName: async () => null,
    listUninitialized: async () => [],
    listDue: async () => rows.filter((row) => row.enabled && row.nextRunAt),
    initialize: async () => true,
    commitOccurrence: async (input) => {
      commits.push(input);
      return commit(input);
    },
  };
  return { repo, commits };
}

it('limits a repair schedule rearmed every minute to 96 task creations in 24 hours', async () => {
  const row = schedule({ name: 'self-repair', taskTemplate: { job: 'self.repair' } });
  const { repo, commits } = repository([row], async (input) => {
    row.lastRunAt = input.now;
    return { schedule: row, task: taskResult(String(input.now.getTime()), row.agentId, true) };
  });
  for (let minute = 0; minute < 24 * 60; minute++) {
    const now = new Date(NOW.getTime() + minute * 60_000);
    row.nextRunAt = now;
    await runScheduleBatch(repo, 'UTC', { now, isJobEnabled: () => true });
  }
  expect(commits).toHaveLength(96);
  expect(
    commits.every((commit, i) => commit.now.getTime() === NOW.getTime() + i * 15 * 60_000),
  ).toBe(true);
});

it.each([
  ['America/Los_Angeles', '2026-11-01T07:00:00Z', 1500, 94],
  ['Asia/Amman', '2021-10-28T21:00:00Z', 1500, 94],
  ['America/Santiago', '2026-09-06T04:00:00Z', 1380, 92],
  ['America/St_Johns', '1988-10-29T01:30:00Z', 1560, 92],
  ['Australia/Lord_Howe', '2026-04-04T13:00:00Z', 1470, 92],
  ['America/Los_Angeles', '2026-03-08T08:00:00Z', 1380, 92],
  ['America/Los_Angeles', '2026-11-02T08:00:00Z', 1440, 96],
] as const)(
  'keeps self-repair within 96 runs on a %s day starting %s',
  async (zone, start, minutes, count) => {
    const row = schedule({
      name: 'self-repair',
      cron: '*/15 * * * *',
      taskTemplate: { job: 'self.repair' },
    });
    const { repo, commits } = repository([row], async (input) => {
      row.lastRunAt = input.now;
      row.nextRunAt = input.nextRunAt;
      return { schedule: row, task: taskResult(input.now.toISOString(), row.agentId, true) };
    });
    row.nextRunAt = new Date(start);
    for (let minute = 0; minute < minutes; minute++) {
      const now = new Date(Date.parse(start) + minute * 60_000);
      // A ready report may also rearm the row before its next cron tick.
      if (minute % 3 === 0) row.nextRunAt = now;
      await runScheduleBatch(repo, zone, { now, isJobEnabled: () => true });
    }
    expect(commits).toHaveLength(count);
    const gaps = commits.slice(1).map(({ now }, i) => +now - Number(commits[i]?.now));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(15 * 60_000);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(Math.max(15, Math.ceil(minutes / 96)) * 60_000);
  },
);

describe('runScheduleBatch', () => {
  it('normalizes the occurrence identity and advances recurring schedules', async () => {
    const row = schedule();
    const { repo, commits } = repository([row], async (input) => ({
      schedule: {
        ...row,
        lastRunAt: input.now,
        nextRunAt: input.nextRunAt,
      },
      task: input.task ? taskResult('task-1', row.agentId, true) : null,
    }));
    const notifications: Array<[string, number]> = [];

    const fired = await runScheduleBatch(repo, 'UTC', {
      now: NOW,
      onCreated: (id, generation) => notifications.push([id, generation]),
    });

    expect(fired).toEqual([{ schedule: row.name, taskId: 'task-1' }]);
    expect(notifications).toEqual([['task-1', 0]]);
    const input = commits[0];
    expect(input?.enabled).toBe(true);
    expect(input?.nextRunAt).toEqual(new Date('2025-06-01T12:01:00.000Z'));
    expect(input?.task).toMatchObject({
      externalEventId: `schedule:${row.id}:${DUE.toISOString()}`,
      trigger: {
        source: 'schedule',
        payload: {
          scheduleId: row.id,
          occurrenceId: `schedule:${row.id}:${DUE.toISOString()}`,
        },
      },
    });
  });

  it('disables a one-time schedule while retaining its created task', async () => {
    const row = schedule({
      taskTemplate: { type: 'scheduled', reminderKind: 'once', reminderText: 'once' },
    });
    const { repo, commits } = repository([row], async (input) => ({
      schedule: { ...row, enabled: false, nextRunAt: null, lastRunAt: input.now },
      task: input.task ? taskResult('task-once', row.agentId, true) : null,
    }));

    await runScheduleBatch(repo, 'UTC', { now: NOW });

    expect(commits[0]).toMatchObject({ enabled: false, nextRunAt: null });
    expect(commits[0]?.task?.externalEventId).toBe(`schedule:${row.id}:${DUE.toISOString()}`);
  });

  it('falls back from a null task template to the schedule name and scheduled type', async () => {
    const row = schedule({
      id: 'schedule-null-template',
      name: 'schedule:null-template',
      taskTemplate: null,
    });
    const { repo, commits } = repository([row], async (input) => ({
      schedule: { ...row, lastRunAt: input.now, nextRunAt: input.nextRunAt },
      task: input.task ? taskResult('task-null-template', row.agentId, true) : null,
    }));

    await runScheduleBatch(repo, 'UTC', { now: NOW });

    expect(commits[0]?.task).toMatchObject({
      type: 'scheduled',
      title: row.name,
      trigger: { payload: { instruction: row.name } },
    });
  });

  it('advances a disabled code job without creating a task', async () => {
    const row = schedule({ taskTemplate: { type: 'scheduled', job: 'memory.graph_sync' } });
    const { repo, commits } = repository([row], async (input) => ({
      schedule: { ...row, lastRunAt: input.now, nextRunAt: input.nextRunAt },
      task: null,
    }));

    expect(
      await runScheduleBatch(repo, 'UTC', {
        now: NOW,
        isJobEnabled: () => false,
      }),
    ).toEqual([]);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.task).toBeNull();
    expect(commits[0]?.enabled).toBe(true);
    expect(commits[0]?.nextRunAt).toEqual(new Date('2025-06-01T12:01:00.000Z'));
  });

  it('throws for a portable goal schedule without a goal preparation adapter', async () => {
    const row = schedule({ taskTemplate: { type: 'scheduled', goalId: 'goal-1' } });
    let commitCount = 0;
    const { repo } = repository([row], async () => {
      commitCount += 1;
      return null;
    });

    await expect(runScheduleBatch(repo, 'UTC', { now: NOW })).rejects.toThrow(
      'Goal schedule requires a goal preparation adapter',
    );
    expect(commitCount).toBe(0);
  });

  it('calls the creation callback only for a newly created task after a successful commit', async () => {
    const first = schedule({ id: 'schedule-existing' });
    const second = schedule({ id: 'schedule-created', name: 'reminder:created' });
    const { repo } = repository([first, second], async (input) => ({
      schedule: input.expected,
      task:
        input.expected.id === first.id
          ? taskResult('task-existing', first.agentId, false)
          : taskResult('task-created', second.agentId, true),
    }));
    const notifications: string[] = [];

    const fired = await runScheduleBatch(repo, 'UTC', {
      now: NOW,
      onCreated: (id) => notifications.push(id),
    });

    expect(fired).toEqual([{ schedule: second.name, taskId: 'task-created' }]);
    expect(notifications).toEqual(['task-created']);
  });
});
