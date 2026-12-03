import { randomUUID } from 'node:crypto';
import {
  getChatConversationView,
  recordOwnerForeground,
  recordOwnerForegroundWithRepository,
} from '@assistant/application';
import { type ExecutorDeps, executeTask, runBriefing } from '@assistant/core';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  commitments,
  conversations,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  messages,
  readPostgresSavedBriefing,
  schedules,
  tasks,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import {
  BRIEFING_DEADLINE_MS,
  briefingMessageKey,
  DAILY_BRIEFING,
  type ScheduleRepository,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';
import { readFirestoreBriefingHealth, readPostgresBriefingHealth } from './briefing-watchdog.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

interface Fixture {
  deps: ExecutorDeps;
  repo: ScheduleRepository;
  agentId: string;
  health(at?: Date): Promise<{ ok: boolean; state: string; recordedAt?: string }>;
  makeDue(scheduleId: string, at: Date): Promise<void>;
  setClock(now: Date): void;
  addNews(): Promise<void>;
  countSaved(taskId: string): Promise<number>;
  deleteSaved(taskId: string): Promise<void>;
  open(): Promise<{ ok: true; wakeBriefFired: boolean }>;
  seedCommitment(dueAt: Date): Promise<void>;
  getSaved(taskId: string): Promise<{ conversationId: string; messageId: string } | null>;
  reopen(conversationId: string): ReturnType<typeof getChatConversationView>;
  close(): Promise<void>;
}

const HOUR = 3_600_000;

function fixtureDeps(persistence: ExecutorDeps['persistence'], db: Db): ExecutorDeps {
  const object = vi.fn(async () => ({
    ok: true,
    modelId: 'synthetic-briefing',
    object: { lead: 'One task needs your attention.' },
  }));
  return {
    db,
    persistence,
    router: { object } as unknown as ExecutorDeps['router'],
    dispatcher: { toolDefs: () => [] } as unknown as ExecutorDeps['dispatcher'],
    calendarReader: async () => ({ complete: true, events: [] }),
  };
}

function commitmentFixture(agentId: string, dueAt: Date) {
  const conversationId = randomUUID();
  const messageId = randomUUID();
  return {
    conversation: {
      id: conversationId,
      agentId,
      channel: 'chat' as const,
      trust: 'owner' as const,
    },
    source: {
      id: messageId,
      conversationId,
      role: 'user' as const,
      origin: 'owner' as const,
      text: 'I will call the library today.',
      parts: [],
    },
    commitment: {
      id: randomUUID(),
      conversationId,
      agentId,
      sourceMessageId: messageId,
      sourceOccurrenceKey: `v1:${agentId}:${conversationId}:promise:${messageId}`,
      kind: 'promise',
      status: 'open',
      title: 'Call the library',
      nextAction: 'Ask whether the hold is ready.',
      dueAt,
      contentHash: 'synthetic-briefing-fixture',
    },
  };
}

async function postgresFixture(): Promise<Fixture> {
  const { db, close } = await createIsolatedTestDatabase();
  const agentId = await assertPostgresInstallationOwner(db);
  const repo = createPostgresScheduleRepository(db);
  await db.update(agents).set({ timezone: 'UTC' }).where(eq(agents.id, agentId));
  await db.update(schedules).set({ enabled: false });
  const [schedule] = await db.select().from(schedules).where(eq(schedules.name, DAILY_BRIEFING));
  if (!schedule) throw new Error('Seeded default briefing missing');
  await db
    .update(schedules)
    .set({ enabled: true, createdAt: new Date(Date.now() - 3 * 24 * HOUR) })
    .where(eq(schedules.id, schedule.id));
  return {
    agentId,
    repo,
    deps: fixtureDeps(createPostgresExecutionPersistence(db), db),
    close,
    health: (at) => readPostgresBriefingHealth(db, at),
    open: () => recordOwnerForeground(db),
    async seedCommitment(dueAt) {
      const { conversation, source, commitment } = commitmentFixture(agentId, dueAt);
      await db.insert(conversations).values(conversation);
      await db.insert(messages).values(source);
      await db.insert(commitments).values(commitment);
    },
    getSaved: (taskId) => readPostgresSavedBriefing(db, agentId, taskId),
    reopen: (id) => getChatConversationView(db, id, {}),
    setClock: () => {},
    makeDue: async (id, nextRunAt) => {
      await db.update(schedules).set({ nextRunAt }).where(eq(schedules.id, id));
    },
    async addNews() {
      await db.insert(tasks).values({
        agentId,
        type: 'adhoc',
        trust: 'owner',
        status: 'needs_attention',
        title: 'Review the synthetic task',
        progress: 'A decision is needed.',
      });
    },
    async countSaved(taskId) {
      return (
        await db
          .select()
          .from(messages)
          .where(eq(messages.channelMessageId, briefingMessageKey(taskId)))
      ).length;
    },
    async deleteSaved(taskId) {
      await db.delete(messages).where(eq(messages.channelMessageId, briefingMessageKey(taskId)));
    },
  };
}

async function firestoreFixture(): Promise<Fixture> {
  let now = new Date();
  const store = emulatorStore(() => now);
  const agentId = randomUUID();
  const repo = new FirestoreScheduleRepository(store);
  await seedBudget(store);
  const createdAt = new Date(now.getTime() - 3 * 24 * HOUR);
  await store.doc('agents', agentId).set({
    id: agentId,
    name: 'Synthetic owner',
    email: 'briefing@example.invalid',
    timezone: 'UTC',
    createdAt,
    updatedAt: createdAt,
  });
  await repo.ensure({
    agentId,
    name: DAILY_BRIEFING,
    enabled: true,
    cron: '0 8 * * *',
    nextRunAt: null,
    taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
  });
  const schedule = await repo.getByName(agentId, DAILY_BRIEFING);
  if (!schedule) throw new Error('Synthetic briefing schedule missing');
  await store.doc('schedules', schedule.id).update({ createdAt });
  const persistence = createFirestoreExecutionPersistence(store, agentId, {
    provider: 'synthetic',
    model: 'briefing-watchdog',
    revision: '1',
    dimensions: 1536,
  });
  const forbiddenDb = new Proxy(
    {},
    {
      get() {
        throw new Error('Unexpected PostgreSQL access');
      },
    },
  ) as Db;
  return {
    agentId,
    repo,
    deps: fixtureDeps(persistence, forbiddenDb),
    close: () => disposeStore(store),
    health: (at) => readFirestoreBriefingHealth(store, agentId, at),
    open: () => recordOwnerForegroundWithRepository(repo, { id: agentId, timezone: 'UTC' }, now),
    async seedCommitment(dueAt) {
      const { conversation, source, commitment } = commitmentFixture(agentId, dueAt);
      await store.doc('conversations', conversation.id).set({
        ...conversation,
        metadata: {},
        isPrimary: false,
        createdAt: now,
        updatedAt: now,
      });
      await store.doc('messages', source.id).set({ ...source, createdAt: now, hiddenAt: null });
      await store.doc('commitments', commitment.id).set({
        ...commitment,
        resolvedAt: null,
        snoozedUntil: null,
        createdAt: now,
        updatedAt: now,
      });
    },
    getSaved: (taskId) =>
      persistence.ownerNotices?.readBriefingPublication?.(agentId, taskId) ?? Promise.resolve(null),
    reopen: (id) =>
      getChatConversationView(new FirestoreApplicationChatPersistence(store, agentId), id, {}),
    setClock: (at) => {
      now = at;
    },
    makeDue: async (id, nextRunAt) => {
      await store.doc('schedules', id).update({ nextRunAt });
    },
    async addNews() {
      const { task } = await persistence.tasks.createTask({
        agentId,
        type: 'adhoc',
        trust: 'owner',
        trigger: { source: 'internal', payload: {} },
      });
      await store.doc('tasks', task.id).update({
        status: 'needs_attention',
        title: 'Review the synthetic task',
        progress: 'A decision is needed.',
      });
    },
    async countSaved(taskId) {
      return Number((await store.doc('messages', briefingMessageKey(taskId)).get()).exists);
    },
    async deleteSaved(taskId) {
      await store.doc('messages', briefingMessageKey(taskId)).delete();
    },
  };
}

async function exercise(fixture: Fixture) {
  try {
    const { repo, agentId, deps } = fixture;
    const schedule = await repo.getByName(agentId, DAILY_BRIEFING);
    if (!schedule) throw new Error('Fixture schedule unavailable');
    const scheduleId = schedule.id;
    const scheduledAt = new Date();
    expect(await fixture.health(scheduledAt)).toMatchObject({ ok: false, state: 'stale' });
    async function dispatch(offset: number, options = deps) {
      const due = new Date(scheduledAt.getTime() - (4 - offset) * HOUR);
      const clock = new Date(scheduledAt.getTime() + offset * 1000);
      fixture.setClock(clock);
      await fixture.makeDue(scheduleId, due);
      const [occurrence] = await runScheduleBatch(repo, 'UTC', { now: clock });
      if (!occurrence) throw new Error('Due briefing did not fire');
      expect(await runScheduleBatch(repo, 'UTC', { now: clock })).toEqual([]);
      const result = await executeTask(options, occurrence.taskId);
      return { occurrence, result, clock };
    }

    const quiet = await dispatch(1);
    expect(quiet.result.outcome, quiet.result.detail).toBe('done');
    const health = await fixture.health(new Date(Date.now() + 10_000));
    expect(health).toMatchObject({ ok: true, state: 'quiet' });
    if (!health.recordedAt) throw new Error('Missing quiet outcome timestamp');
    expect(
      await fixture.health(new Date(Date.parse(health.recordedAt) + BRIEFING_DEADLINE_MS)),
    ).toMatchObject({
      ok: false,
      state: 'stale',
      lastOutcome: 'quiet',
    });

    const unavailable = await dispatch(2, {
      ...deps,
      calendarReader: async () => {
        throw new Error('synthetic calendar outage');
      },
    });
    expect(unavailable.result.outcome, unavailable.result.detail).toBe('done');
    expect(await fixture.health(new Date(Date.now() + 10_000))).toMatchObject({
      ok: false,
      state: 'unavailable',
    });

    await dispatch(3, {
      ...deps,
      jobUnavailable: () => {
        throw new Error('synthetic interruption');
      },
    });
    expect(await fixture.health(new Date(Date.now() + 10_000))).toMatchObject({
      ok: false,
      state: 'aborted',
    });

    await fixture.addNews();
    const delivery = await dispatch(4);
    expect(delivery.result.outcome, delivery.result.detail).toBe('done');
    const taskId = delivery.occurrence.taskId;
    expect(await fixture.health(new Date(Date.now() + 10_000))).toMatchObject({
      ok: true,
      state: 'delivered',
    });
    expect(await runBriefing(deps, { taskId, agentId })).toMatchObject({
      outcome: { kind: 'delivered' },
      pinged: false,
    });
    expect(await fixture.countSaved(taskId)).toBe(1);
    await fixture.deleteSaved(taskId);
    expect(await fixture.health(new Date(Date.now() + 10_000))).toMatchObject({
      ok: false,
      state: 'unavailable',
    });

    expect(await repo.setOwnerEnabled(agentId, schedule.id, false)).toBe(true);
    expect(await fixture.health(new Date(Date.now() + 10_000))).toMatchObject({
      ok: true,
      state: 'disabled',
    });
    fixture.setClock(new Date(delivery.clock.getTime() + HOUR));
    expect(await repo.setOwnerEnabled(agentId, schedule.id, true)).toBe(true);
    expect(await fixture.health(new Date(delivery.clock.getTime() + 2 * HOUR))).toMatchObject({
      ok: true,
      state: 'awaiting_first_run',
    });
  } finally {
    await fixture.close();
  }
}

async function exerciseRankedStack(fixture: Fixture) {
  const { agentId, repo, deps } = fixture;
  const clock = new Date();
  clock.setUTCHours(6, 0, 0, 0);
  vi.setSystemTime(clock);
  fixture.setClock(clock);
  try {
    const schedule = await repo.getByName(agentId, DAILY_BRIEFING);
    if (!schedule) throw new Error('Missing briefing schedule');
    const [hour, minute] = [schedule.cron.split(' ')[1], schedule.cron.split(' ')[0]];
    const due = new Date(clock);
    due.setUTCHours(Number(hour), Number(minute), 0, 0);
    await fixture.makeDue(schedule.id, due);

    const calendarEvents = Array.from({ length: 9 }, (_, index) => ({
      eventId: `test-event-${index}`,
      calendarId: 'synthetic-calendar',
      calendar: 'Synthetic schedule',
      summary: `Ranked event ${index}`,
      location: 'Example library',
      attendees: [
        'a@example.invalid',
        'b@example.invalid',
        'c@example.invalid',
        'd@example.invalid',
        'e@example.invalid',
      ],
      status: 'confirmed',
      calendarPurpose: 'commitments' as const,
      blocksTime: true,
      allDay: false,
      start: new Date(clock.getTime() + 4 * HOUR + index * 600_000).toISOString(),
      end: new Date(clock.getTime() + 4 * HOUR + index * 600_000 + 300_000).toISOString(),
    }));
    let events = [...calendarEvents].reverse();
    let prompts: string[] = [];
    let withdraw = false;
    const ping = vi.fn(async () => undefined);
    const stackDeps: ExecutorDeps = {
      ...deps,
      notifyOwner: ping,
      calendarReader: async () => ({ complete: true, events }),
      router: {
        object: async (_role: string, input: { prompt: string }) => {
          prompts.push(input.prompt);
          if (withdraw) events = events.filter((event) => event.eventId !== 'test-event-0');
          const choices = JSON.parse(input.prompt) as string[];
          return {
            ok: true,
            modelId: 'synthetic',
            object: { lead: choices[withdraw ? 1 : 2] ?? choices[0] },
          };
        },
      } as unknown as ExecutorDeps['router'],
    };

    const [opened, swept] = await Promise.all([
      fixture.open(),
      runScheduleBatch(repo, 'UTC', { now: due }),
    ]);
    expect(Number(opened.wakeBriefFired) + swept.length).toBe(1);
    expect(await fixture.open()).toEqual({
      ok: true,
      wakeBriefFired: false,
    });
    expect(await runScheduleBatch(repo, 'UTC', { now: due })).toEqual([]);
    const queued = await deps.persistence?.tasks.findDueTasks();
    const occurrences = queued?.filter((task) =>
      task.externalEventId?.startsWith(`schedule:${schedule.id}:`),
    );
    expect(occurrences).toHaveLength(1);
    const task = occurrences?.[0];
    if (!task) throw new Error('No durable daily occurrence');
    const result = await executeTask(stackDeps, task.id);
    expect(result.outcome, result.detail).toBe('done');
    expect((await deps.persistence?.tasks.getTask(task.id))?.progress).toContain(
      '7 morning card(s)',
    );

    async function readStack(taskId: string, expectedTitles: string[]) {
      const receipt = await fixture.getSaved(taskId);
      if (!receipt) throw new Error('No briefing publication receipt');
      const read = async () => {
        const conversation = await fixture.reopen(receipt.conversationId);
        const messages = conversation?.messages.filter(
          (message) => message.id === receipt.messageId,
        );
        expect(messages).toHaveLength(1);
        return messages?.[0];
      };
      const opened = await read();
      expect(opened).toBeDefined();
      expect(await read()).toEqual(opened);
      const parts = opened?.parts as
        | Array<{ type?: string; data?: Record<string, unknown> }>
        | undefined;
      expect(parts?.find((part) => part.data?.kind === 'briefing')?.data).toMatchObject({
        morningStackCount: expectedTitles.length,
      });
      const cards = parts?.filter((part) => part.data?.kind === 'proactive-alert');
      expect(cards?.map((card) => card.data?.title)).toEqual(expectedTitles);
      expect(new Set(cards?.map((card) => card.data?.id)).size).toBe(expectedTitles.length);
      return opened;
    }

    const capped = await readStack(
      task.id,
      calendarEvents.slice(0, 7).map((event) => event.summary),
    );
    expect(JSON.stringify(capped)).toContain('Ranked event 2. Today');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toMatch(/Ranked event [78]/);
    const attempts = ping.mock.calls.length;
    expect(attempts).toBe(1);
    expect(
      await runBriefing(stackDeps, {
        agentId,
        taskId: task.id,
        trigger: task.trigger,
      }),
    ).toMatchObject({ outcome: { kind: 'delivered', messageId: capped?.id }, pinged: false });
    expect(ping.mock.calls).toHaveLength(attempts);
    expect(await fixture.countSaved(task.id)).toBe(1);

    // The next calendar read still has three cards when the model sees it.
    // One is then withdrawn before publication, leaving a valid short stack.
    clock.setUTCDate(clock.getUTCDate() + 1);
    vi.setSystemTime(clock);
    fixture.setClock(clock);
    due.setUTCDate(due.getUTCDate() + 1);
    await fixture.seedCommitment(new Date(clock.getTime() + 2 * HOUR));
    events = calendarEvents.slice(0, 2).map((event) => ({
      ...event,
      start: new Date(Date.parse(event.start) + 24 * HOUR).toISOString(),
      end: new Date(Date.parse(event.end) + 24 * HOUR).toISOString(),
    }));
    withdraw = true;
    prompts = [];
    const [next] = await runScheduleBatch(repo, 'UTC', { now: due });
    if (!next) throw new Error('Missing next daily occurrence');
    const nextResult = await executeTask(stackDeps, next.taskId);
    expect(nextResult.outcome, nextResult.detail).toBe('done');
    const short = await readStack(next.taskId, ['Call the library', 'Ranked event 1']);
    expect(JSON.stringify(short)).not.toContain('Ranked event 0');
    expect((await deps.persistence?.tasks.getTask(next.taskId))?.progress).toContain(
      'below target',
    );
    expect(prompts).toHaveLength(1);

    // Exercise a confirmed first-open winner even when the first day's race
    // happened to be won by the scheduled sweep.
    clock.setUTCDate(clock.getUTCDate() + 1);
    vi.setSystemTime(clock);
    fixture.setClock(clock);
    due.setUTCDate(due.getUTCDate() + 1);
    const event = calendarEvents[0];
    if (!event) throw new Error('Missing synthetic Calendar event');
    events = [
      {
        ...event,
        start: new Date(Date.parse(event.start) + 48 * HOUR).toISOString(),
        end: new Date(Date.parse(event.end) + 48 * HOUR).toISOString(),
      },
    ];
    withdraw = false;
    expect(await fixture.open()).toEqual({ ok: true, wakeBriefFired: true });
    expect(await runScheduleBatch(repo, 'UTC', { now: due })).toEqual([]);
    const wakeId = `schedule:${schedule.id}:wake:${clock.toISOString().slice(0, 10)}`;
    const dueTasks = await deps.persistence?.tasks.findDueTasks();
    const wakes = dueTasks?.filter((candidate) => candidate.externalEventId === wakeId);
    expect(wakes).toHaveLength(1);
    const wake = wakes?.[0];
    if (!wake) throw new Error('Missing first-open occurrence');
    const wakeResult = await executeTask(stackDeps, wake.id);
    expect(wakeResult.outcome, wakeResult.detail).toBe('done');
    const wakeMessage = await readStack(wake.id, [event.summary]);
    expect(
      await runBriefing(stackDeps, { agentId, taskId: wake.id, trigger: wake.trigger }),
    ).toMatchObject({
      outcome: { kind: 'delivered', messageId: wakeMessage?.id },
      morningStackCount: 1,
      pinged: false,
    });
    expect(await fixture.countSaved(wake.id)).toBe(1);
  } finally {
    vi.useRealTimers();
    await fixture.close();
  }
}

describe('briefing watchdog on the real scheduled execution path', () => {
  it('separates successful and failed outcomes in PostgreSQL', async () => {
    await exercise(await postgresFixture());
  }, 90_000);

  it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
    'separates successful and failed outcomes in Firestore',
    async () => {
      await exercise(await firestoreFixture());
    },
    90_000,
  );
});

describe('one saved ranked morning stack', () => {
  it('ranks, saves and reopens using PostgreSQL', async () => {
    await exerciseRankedStack(await postgresFixture());
  }, 90_000);

  it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
    'ranks, saves and reopens using Firestore',
    async () => {
      await exerciseRankedStack(await firestoreFixture());
    },
    90_000,
  );
});
