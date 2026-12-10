import { randomUUID } from 'node:crypto';
import {
  getChatConversationView,
  recordOwnerForeground,
  recordOwnerForegroundWithRepository,
} from '@assistant/application';
import { type ExecutorDeps, executeTask, runBriefing } from '@assistant/core';
import {
  maybeFireDeviceWakeBrief,
  maybeFireWakeBrief,
  nextRun,
  runScheduleBatch,
} from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  commitments,
  conversations,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresSettingsRepository,
  createPostgresWeeklySignalAudit,
  type Db,
  messages,
  proactiveMoments,
  readPostgresSavedBriefing,
  schedules,
  tasks,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreWeeklySignalAudit,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
  FirestoreSettingsRepository,
} from '@assistant/firestore';
import {
  BRIEFING_DEADLINE_MS,
  briefingMessageKey,
  commitmentDueMomentKey,
  DAILY_BRIEFING,
  type ScheduleRepository,
  weeklyAuditHash,
} from '@assistant/persistence';
import { and, eq, like } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { runPulse } from '../../../packages/core/src/proactive/pulse.js';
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
  savedText(taskId: string): Promise<string | null>;
  setShortNight(enabled: boolean): Promise<boolean>;
  occurrenceIds(scheduleId: string): Promise<string[]>;
  deleteSaved(taskId: string): Promise<void>;
  open(): Promise<{ ok: true; wakeBriefFired: boolean }>;
  seedCommitment(
    dueAt: Date,
    title?: string,
  ): Promise<{
    id: string;
    close(at: Date): Promise<void>;
    withdraw(at: Date): Promise<void>;
    move(at: Date): Promise<void>;
  }>;
  countMoment(key: string): Promise<number>;
  commitmentBriefingReceipts(from: Date, until: Date): Promise<Array<{ digest: string; at: Date }>>;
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

function commitmentFixture(agentId: string, dueAt: Date, title = 'Call the library') {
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
      text: `I will do this today: ${title}.`,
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
      title,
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
    async seedCommitment(dueAt, title) {
      const { conversation, source, commitment } = commitmentFixture(agentId, dueAt, title);
      await db.insert(conversations).values(conversation);
      await db.insert(messages).values(source);
      await db.insert(commitments).values(commitment);
      return {
        id: commitment.id,
        async close(at) {
          await db
            .update(commitments)
            .set({ status: 'resolved', resolvedAt: at })
            .where(eq(commitments.id, commitment.id));
        },
        async withdraw(at) {
          await db.update(messages).set({ hiddenAt: at }).where(eq(messages.id, source.id));
        },
        async move(at) {
          await db.update(commitments).set({ dueAt: at }).where(eq(commitments.id, commitment.id));
        },
      };
    },
    commitmentBriefingReceipts: (from, until) =>
      createPostgresWeeklySignalAudit(db).commitmentBriefingReceipts?.(agentId, from, until) ??
      Promise.resolve([]),
    async countMoment(key) {
      return (
        await db
          .select({ id: proactiveMoments.id })
          .from(proactiveMoments)
          .where(and(eq(proactiveMoments.agentId, agentId), eq(proactiveMoments.momentKey, key)))
      ).length;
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
    async occurrenceIds(id) {
      const rows = await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(like(tasks.externalEventId, `schedule:${id}:%`));
      return rows.map((row) => row.id);
    },
    setShortNight: (enabled) =>
      createPostgresSettingsRepository(db).updateSleepWindow(agentId, {
        sleepStartMin: null,
        sleepEndMin: null,
        shortNightEnabled: enabled,
      }),
    async savedText(taskId) {
      const [row] = await db
        .select({ text: messages.text })
        .from(messages)
        .where(eq(messages.channelMessageId, briefingMessageKey(taskId)));
      return row?.text ?? null;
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
    async seedCommitment(dueAt, title) {
      const { conversation, source, commitment } = commitmentFixture(agentId, dueAt, title);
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
      const ref = store.doc('commitments', commitment.id);
      return {
        id: commitment.id,
        async close(at) {
          await ref.update({ status: 'resolved', resolvedAt: at });
        },
        async withdraw(at) {
          await store.doc('messages', source.id).update({ hiddenAt: at });
        },
        async move(at) {
          await ref.update({ dueAt: at });
        },
      };
    },
    commitmentBriefingReceipts: (from, until) =>
      createFirestoreWeeklySignalAudit(store).commitmentBriefingReceipts?.(agentId, from, until) ??
      Promise.resolve([]),
    async countMoment(key) {
      return (
        await store
          .collection('proactiveMoments')
          .where('agentId', '==', agentId)
          .where('momentKey', '==', key)
          .get()
      ).size;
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
    async occurrenceIds(id) {
      const prefix = `schedule:${id}:`;
      return (await store.collection('tasks').get()).docs
        .filter((row) => String(row.get('externalEventId')).startsWith(prefix))
        .map((row) => String(row.get('id')));
    },
    setShortNight: (enabled) =>
      new FirestoreSettingsRepository(store, agentId).updateSleepWindow(agentId, {
        sleepStartMin: null,
        sleepEndMin: null,
        shortNightEnabled: enabled,
      }),
    async savedText(taskId) {
      return (await store.doc('messages', briefingMessageKey(taskId)).get()).get('text') ?? null;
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
      // Missed prior-day slots are intentionally skipped. Keep each watchdog case on its own
      // distinct occurrence within today's UTC date even when the suite runs just after midnight.
      const observedAt = Date.now();
      const due = new Date(observedAt);
      due.setUTCHours(0, 0, 0, offset);
      const clock = new Date(Math.max(observedAt, due.getTime()));
      fixture.setClock(clock);
      await fixture.makeDue(scheduleId, due);
      const [occurrence] = await runScheduleBatch(repo, 'UTC', { now: clock });
      if (!occurrence) throw new Error('Due briefing did not fire');
      expect(await runScheduleBatch(repo, 'UTC', { now: clock })).toEqual([]);
      const result = await executeTask(options, occurrence.taskId);
      return { occurrence, result, clock };
    }

    const quietNotify = vi.fn(async () => undefined);
    const quiet = await dispatch(1, { ...deps, notifyOwner: quietNotify });
    expect(quiet.result.outcome, quiet.result.detail).toBe('done');
    expect(await fixture.countSaved(quiet.occurrence.taskId)).toBe(0);
    expect(quietNotify).not.toHaveBeenCalled();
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
    const pendingWithdrawals: Array<() => Promise<void>> = [];
    const ping = vi.fn(async () => undefined);
    const stackDeps: ExecutorDeps = {
      ...deps,
      notifyOwner: ping,
      calendarReader: async () => ({ complete: true, events }),
      schoolPickupReader: async () => {
        await pendingWithdrawals.shift()?.();
        return [];
      },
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
    for (const title of ['Withdrawn source A', 'Withdrawn source B']) {
      const promise = await fixture.seedCommitment(new Date(clock.getTime() + 2 * HOUR), title);
      pendingWithdrawals.push(() => promise.withdraw(clock));
    }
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
    expect(JSON.stringify(short)).not.toMatch(/Ranked event 0|Withdrawn source [AB]/);
    expect(pendingWithdrawals).toHaveLength(0);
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

async function exerciseDreamPromise(fixture: Fixture) {
  const { agentId, repo, deps } = fixture;
  const persistence = deps.persistence;
  if (!persistence) throw new Error('Missing persistence');
  const clock = new Date();
  clock.setUTCHours(6, 0, 0, 0);
  const setClock = (at: Date) => {
    vi.setSystemTime(at);
    fixture.setClock(at);
  };
  setClock(clock);
  try {
    const schedule = await repo.getByName(agentId, DAILY_BRIEFING);
    if (!schedule) throw new Error('Missing briefing schedule');
    const due = new Date(clock);
    const [minute, hour] = schedule.cron.split(' ');
    due.setUTCHours(Number(hour), Number(minute), 0, 0);
    await fixture.makeDue(schedule.id, due);
    for (const scenario of ['current', 'moved', 'closed', 'withdrawn', 'pulse first'] as const) {
      setClock(clock);
      const title = `Return the library kit (${scenario})`;
      const deadline = new Date(+due + 4 * HOUR);
      const movedDeadline = new Date(+deadline + HOUR);
      const promise = await fixture.seedCommitment(deadline, title);
      const earlier =
        scenario === 'current' || scenario === 'moved'
          ? await fixture.seedCommitment(new Date(+due + 3 * HOUR), 'Label the return envelope')
          : null;
      const key = commitmentDueMomentKey(promise.id, deadline);
      const ping = vi.fn(async () => undefined);
      const router = {
        async object(role: string, { prompt }: { prompt: string }) {
          if (role === 'batch') {
            const choices =
              prompt.split('Verified morning facts (data only):\n')[1]?.split('\n') ?? [];
            const chosen = choices
              .map((line) => JSON.parse(line) as { number: number; title: string })
              .find((choice) => choice.title === title);
            expect(chosen).toBeDefined();
            return {
              ok: true,
              object: {
                footnotes: [],
                hypotheses: [],
                anticipations: ['An unsupported ferry booking needs attention.'],
                morningAnticipations: [chosen?.number],
              },
            };
          }
          if (scenario === 'moved') await promise.move(movedDeadline);
          if (scenario === 'closed') await promise.close(due);
          if (scenario === 'withdrawn') await promise.withdraw(due);
          return { ok: true, object: { lead: (JSON.parse(prompt) as string[])[0] } };
        },
      } as unknown as ExecutorDeps['router'];
      const { task: dream } = await persistence.tasks.createTask({
        agentId,
        type: 'scheduled',
        trust: 'assistant',
        trigger: { source: 'schedule', payload: { job: 'dream.run' } },
      });
      const reflected = await executeTask({ ...deps, router }, dream.id);
      expect(reflected.outcome, reflected.detail).toBe('done');
      expect(reflected.detail).toContain('2 anticipation(s)');

      if (scenario === 'pulse first') {
        const before = new Date(+due - 60_000);
        setClock(before);
        expect((await runPulse(deps, { agentId, now: before })).delivered).toBe('commitment-due');
        expect(await fixture.countMoment(key)).toBe(1);
      }

      setClock(due);
      const [occurrence] = await runScheduleBatch(repo, 'UTC', { now: due });
      if (!occurrence) throw new Error('Missing morning occurrence');
      // An already delivered promise is rejected at the publication boundary.
      const briefing = await executeTask({ ...deps, router, notifyOwner: ping }, occurrence.taskId);
      expect(briefing.outcome, briefing.detail).toBe('done');
      const saved = await fixture.getSaved(occurrence.taskId);
      if (scenario === 'current') {
        if (!saved) throw new Error('Missing promise publication receipt');
        const conversation = await fixture.reopen(saved.conversationId);
        const message = conversation?.messages.find(({ id }) => id === saved.messageId);
        const parts = message?.parts as
          | Array<{ data?: { kind?: string; title?: string } }>
          | undefined;
        expect(
          parts
            ?.filter(({ data }) => data?.kind === 'proactive-alert')
            .map(({ data }) => data?.title),
        ).toEqual([title, 'Label the return envelope']);
        expect(JSON.stringify(message)).not.toContain('unsupported ferry');
        expect(await fixture.countMoment(key)).toBe(1);
        expect(await fixture.countSaved(occurrence.taskId)).toBe(1);
        const after = new Date(+due + 2 * HOUR);
        setClock(after);
        expect(await runPulse(deps, { agentId, now: after })).toMatchObject({
          delivered: null,
          heldBy: 'no-candidates',
        });
      } else if (scenario === 'moved') {
        if (!saved) throw new Error('Missing recomposed briefing receipt');
        const conversation = await fixture.reopen(saved.conversationId);
        const message = conversation?.messages.find(({ id }) => id === saved.messageId);
        const parts = message?.parts as
          | Array<{ data?: { kind?: string; title?: string } }>
          | undefined;
        expect(
          parts
            ?.filter(({ data }) => data?.kind === 'proactive-alert')
            .map(({ data }) => data?.title),
        ).toEqual(['Label the return envelope', title]);
        expect(await fixture.countMoment(key)).toBe(0);
        expect(await fixture.countMoment(commitmentDueMomentKey(promise.id, movedDeadline))).toBe(
          1,
        );
      } else {
        expect(saved, scenario).toBeNull();
        expect(ping).not.toHaveBeenCalled();
        expect(await fixture.countMoment(key)).toBe(scenario === 'pulse first' ? 1 : 0);
      }
      const receipts = await fixture.commitmentBriefingReceipts(new Date(+due - HOUR), deadline);
      const recorded = receipts.map(({ digest }) => digest);
      if (scenario === 'current') {
        expect(recorded).toContain(weeklyAuditHash(key));
      } else if (scenario === 'moved') {
        expect(recorded).not.toContain(weeklyAuditHash(key));
        expect(recorded).toContain(
          weeklyAuditHash(commitmentDueMomentKey(promise.id, movedDeadline)),
        );
      } else {
        expect(recorded).toEqual([]);
      }
      await earlier?.close(due);
      await promise.close(due);
      clock.setUTCDate(clock.getUTCDate() + 1);
      due.setUTCDate(due.getUTCDate() + 1);
    }
  } finally {
    vi.useRealTimers();
    await fixture.close();
  }
}

describe('Dream owner promises in the saved E1 stack', () => {
  it('rechecks the source and shares the Pulse receipt on PostgreSQL', async () => {
    await exerciseDreamPromise(await postgresFixture());
  }, 120_000);

  it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
    'rechecks the source and shares the Pulse receipt on Firestore',
    async () => {
      await exerciseDreamPromise(await firestoreFixture());
    },
    120_000,
  );
});

async function exerciseDeviceWake(fixture: Fixture) {
  const { agentId, repo, deps } = fixture;
  const agent = { id: agentId, timezone: 'UTC' };
  const consentRevision = randomUUID();
  let enabled = true;
  const authorize = async (ownerId: string, revision: string) =>
    enabled && ownerId === agentId && revision === consentRevision;
  const syntheticNotify = vi.fn(async () => ({
    legs: [{ channel: 'push', status: 'delivered' as const }],
  }));
  const execution = { ...deps, isWakeBriefAuthorized: authorize, notifyOwner: syntheticNotify };
  try {
    const schedule = await repo.getByName(agentId, DAILY_BRIEFING);
    if (!schedule) throw new Error('Fixture briefing unavailable');
    vi.useFakeTimers({ toFake: ['Date'] });
    const setClock = (at: Date) => {
      fixture.setClock(at);
      vi.setSystemTime(at);
    };
    const setDay = async (date: string) => {
      const early = new Date(`${date}T06:55:00Z`);
      setClock(early);
      const due = nextRun(schedule.cron, agent.timezone, new Date(`${date}T00:00:00Z`));
      expect(early < due).toBe(true);
      await fixture.makeDue(schedule.id, due);
      return {
        early,
        due,
        observation: {
          estimatedWakeAt: new Date(`${date}T06:42:00Z`),
          timezone: agent.timezone,
          consentRevision,
        },
      };
    };
    const first = await setDay('2026-08-25');
    await expect(repo.setOwnerEnabled(agentId, schedule.id, false)).resolves.toBe(true);
    expect(
      await maybeFireDeviceWakeBrief(repo, agent, first.observation, authorize, first.early),
    ).toBe(false);
    expect(await maybeFireWakeBrief(repo, agent, first.early)).toBe(false);
    expect(await runScheduleBatch(repo, agent.timezone, { now: first.due })).toEqual([]);
    await expect(repo.setOwnerEnabled(agentId, schedule.id, true)).resolves.toBe(true);
    await fixture.makeDue(schedule.id, first.due);
    enabled = false;
    expect(
      await maybeFireDeviceWakeBrief(repo, agent, first.observation, authorize, first.early),
    ).toBe(false);
    enabled = true;
    expect(await maybeFireDeviceWakeBrief(repo, agent, null, authorize, first.early)).toBe(false);
    expect(await fixture.occurrenceIds(schedule.id)).toEqual([]);
    setClock(first.due);
    expect(
      await maybeFireDeviceWakeBrief(repo, agent, first.observation, authorize, first.due),
    ).toBe(false);
    const [ordinary] = await runScheduleBatch(repo, agent.timezone, { now: first.due });
    expect(ordinary?.schedule).toBe(DAILY_BRIEFING);

    const second = await setDay('2026-08-26');
    const [device, foreground, cron] = await Promise.all([
      maybeFireDeviceWakeBrief(repo, agent, second.observation, authorize, second.early),
      maybeFireWakeBrief(repo, agent, second.early),
      runScheduleBatch(repo, agent.timezone, { now: second.due }),
    ]);
    expect(Number(device) + Number(foreground) + cron.length).toBe(1);
    expect(await fixture.occurrenceIds(schedule.id)).toHaveLength(2);

    const third = await setDay('2026-08-27');
    expect(
      await maybeFireDeviceWakeBrief(repo, agent, third.observation, authorize, third.early),
    ).toBe(true);
    expect(await maybeFireWakeBrief(repo, agent, third.early)).toBe(false);
    const previousIds = new Set(await fixture.occurrenceIds(schedule.id));
    const candidates = await Promise.all(
      [...previousIds].map((id) => deps.persistence?.executionContext.getTask(agentId, id)),
    );
    const task = candidates.find(
      (row) => row?.externalEventId === `schedule:${schedule.id}:wake:2026-08-27`,
    );
    if (!task) throw new Error('Expected the device wake task');
    expect(JSON.stringify(task.trigger)).not.toContain(
      third.observation.estimatedWakeAt.toISOString(),
    );

    await fixture.addNews();
    const withdrawn = await executeTask(
      {
        ...execution,
        calendarReader: async () => {
          enabled = false;
          return { complete: true, events: [] };
        },
      },
      task.id,
    );
    expect(withdrawn.outcome, withdrawn.detail).toBe('sleeping');
    const deferred = await deps.persistence?.executionContext.getTask(agentId, task.id);
    expect(deferred).toMatchObject({ status: 'sleeping', runAfter: third.due });
    expect(await fixture.countSaved(task.id)).toBe(0);
    expect(syntheticNotify).not.toHaveBeenCalled();

    setClock(third.due);
    expect(await runScheduleBatch(repo, agent.timezone, { now: third.due })).toEqual([]);
    const fallback = await executeTask(execution, task.id);
    expect(fallback.outcome, fallback.detail).toBe('done');
    expect(await fixture.countSaved(task.id)).toBe(1);
    expect(await executeTask(execution, task.id)).toMatchObject({ outcome: 'not_claimable' });
    expect(await fixture.occurrenceIds(schedule.id)).toHaveLength(3);
    expect(syntheticNotify.mock.calls.length).toBeLessThanOrEqual(1);

    const fourth = await setDay('2026-08-28');
    enabled = true;
    const alreadyClaimed = new Set(await fixture.occurrenceIds(schedule.id));
    const accepted = await Promise.all([
      maybeFireDeviceWakeBrief(repo, agent, fourth.observation, authorize, fourth.early),
      maybeFireDeviceWakeBrief(repo, agent, fourth.observation, authorize, fourth.early),
    ]);
    expect(accepted.sort()).toEqual([false, true]);
    const added = (await fixture.occurrenceIds(schedule.id)).filter(
      (id) => !alreadyClaimed.has(id),
    );
    expect(added).toHaveLength(1);
    const [earlyTask] = added;
    if (!earlyTask) throw new Error('Expected one early briefing');
    await fixture.addNews();
    const early = await executeTask(execution, earlyTask);
    expect(early.outcome, early.detail).toBe('done');
    expect(await fixture.countSaved(earlyTask)).toBe(1);
    setClock(fourth.due);
    expect(await runScheduleBatch(repo, agent.timezone, { now: fourth.due })).toEqual([]);
    expect(await fixture.occurrenceIds(schedule.id)).toHaveLength(4);
  } finally {
    vi.useRealTimers();
    await fixture.close();
  }
}

describe('device wake uses the ordinary daily briefing claim', () => {
  it('keeps one occurrence and falls back after revocation in PostgreSQL', async () => {
    await exerciseDeviceWake(await postgresFixture());
  }, 90_000);

  it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
    'keeps one occurrence and falls back after revocation in Firestore',
    async () => exerciseDeviceWake(await firestoreFixture()),
    90_000,
  );
});

async function exerciseShortNight(fixture: Fixture) {
  const { agentId, repo, deps } = fixture;
  const agent = { id: agentId, timezone: 'UTC' };
  try {
    const schedule = await repo.getByName(agentId, DAILY_BRIEFING);
    if (!schedule) throw new Error('Missing briefing');
    vi.useFakeTimers({ toFake: ['Date'] });
    const cases = ['disabled', 'unknown', 'late', 'withdrawn', 'authorized'] as const;
    for (const [index, scenario] of cases.entries()) {
      const day = `2026-08-${25 + index}`;
      const now = new Date(`${day}T06:55:00Z`);
      fixture.setClock(now);
      vi.setSystemTime(now);
      const due = nextRun(schedule.cron, agent.timezone, new Date(`${day}T00:00:00Z`));
      await fixture.makeDue(schedule.id, due);
      expect(await fixture.setShortNight(scenario !== 'disabled')).toBe(true);
      await fixture.addNews();

      const observation = {
        ownerId: agentId,
        timezone: agent.timezone,
        day,
        receivedAt: new Date(now.getTime() + (scenario === 'late' ? 1000 : -1000)),
        shortNight: true,
        consentRevision: randomUUID(),
      };
      const read = vi.fn(async () => (scenario === 'unknown' ? null : observation));
      const isAuthorized = vi.fn(async () => scenario !== 'withdrawn');
      const notify = vi.fn(async () => ({
        legs: [{ channel: 'push', status: 'delivered' as const }],
      }));
      const before = new Set(await fixture.occurrenceIds(schedule.id));
      expect(await maybeFireWakeBrief(repo, agent, now)).toBe(true);
      expect(await maybeFireWakeBrief(repo, agent, now)).toBe(false);
      const added = (await fixture.occurrenceIds(schedule.id)).filter((id) => !before.has(id));
      expect(added).toHaveLength(1);
      const [taskId] = added;
      if (!taskId) throw new Error('Missing briefing task');
      const execution = { ...deps, shortNightSource: { read, isAuthorized }, notifyOwner: notify };
      expect(await executeTask(execution, taskId)).toMatchObject({ outcome: 'done' });
      expect(await fixture.countSaved(taskId)).toBe(1);
      const text = await fixture.savedText(taskId);
      expect(text?.match(/Short night, lighter day\?/g)?.length ?? 0).toBe(
        scenario === 'authorized' ? 1 : 0,
      );
      expect(JSON.stringify(notify.mock.calls)).not.toContain('Short night');
      if (scenario === 'disabled') expect(read).not.toHaveBeenCalled();
      if (scenario === 'withdrawn')
        expect(isAuthorized).toHaveBeenCalledWith(agentId, observation.consentRevision);
      expect(await runScheduleBatch(repo, agent.timezone, { now: due })).toEqual([]);
      expect(await executeTask(execution, taskId)).toMatchObject({ outcome: 'not_claimable' });
      expect(await fixture.countSaved(taskId)).toBe(1);
    }
  } finally {
    vi.useRealTimers();
    await fixture.close();
  }
}

describe('the short-night opt-in adds one suggestion to a saved briefing', () => {
  it('qualifies permitted observations in PostgreSQL', async () => {
    await exerciseShortNight(await postgresFixture());
  }, 90_000);
  it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
    'qualifies permitted observations in Firestore',
    async () => exerciseShortNight(await firestoreFixture()),
    90_000,
  );
});
