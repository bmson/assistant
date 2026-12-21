import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getChatConversationView,
  pulseCardRatingsView,
  recordOwnerForeground,
  recordOwnerForegroundWithRepository,
} from '@assistant/application';
import { pulseCardRating } from '@assistant/application/chat';
import { loadConfig, parseAssistantModules, resetConfigForTest } from '@assistant/config';
import { initializeG2Activation, readyG2Activation } from '@assistant/config/g2-activation';
import { type ExecutorDeps, executeTask, runBriefing } from '@assistant/core';
import { nextRun, runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  commitmentDigestMentions,
  commitments,
  conversations,
  createPostgresExecutionPersistence,
  createPostgresNudgePolicyRepository,
  createPostgresScheduleRepository,
  createPostgresSettingsRepository,
  createPostgresWeeklySignalAudit,
  type Db,
  messages,
  postgresBriefingCostPublications,
  postgresDerivedHealth,
  proactiveMoments,
  proactivePings,
  readPostgresSavedBriefing,
  schedules,
  tasks,
} from '@assistant/db';
import { exportWorkspaceSnapshot } from '@assistant/db/workspace-migration';
import {
  createFirestoreExecutionPersistence,
  createFirestoreWeeklySignalAudit,
  FirestoreApplicationChatPersistence,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  FirestoreSettingsRepository,
  firestoreBriefingCostPublications,
  firestoreDerivedHealth,
  firestorePulseCardRatings,
  type InstallationStore,
  readFirestoreMorningStackActivity,
  readFirestoreSavedBriefing,
} from '@assistant/firestore';
import {
  BRIEFING_DEADLINE_MS,
  briefingMessageKey,
  changeDerivedHealthConsent,
  commitmentDigestMomentKey,
  commitmentDueMomentKey,
  DAILY_BRIEFING,
  GOOGLE_CALENDAR_READ_SCOPE,
  momentReceiptId,
  ownerDerivedHealthScope,
  type ReadBriefingCostPublications,
  readDerivedHealth,
  type ScheduleRepository,
  savedMorningStackActivity,
  savedMorningStackParts,
  savedScheduledPublicationClaims,
  weeklyAuditHash,
  writeDerivedHealthSummary,
} from '@assistant/persistence';
import { and, eq, like } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { postgresPulseRepository, runPulse } from '../../../packages/core/src/proactive/pulse.js';
import { FirestoreNudgePolicyRepository } from '../../../packages/firestore/src/nudge-policy.js';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';
import { readFirestoreBriefingHealth, readPostgresBriefingHealth } from './briefing-watchdog.js';
import { composeFirestoreAgent, composePostgresAgent, policyGatedOutOfBand } from './deps.js';
import { deviceSleepBriefing } from './device-sleep-briefing.js';
import { executorDeps } from './executor-deps.js';
import { runFirestoreSweep } from './firestore-sweep.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { runPostgresSweep } from './postgres-sweep.js';

interface DeliveredCommitment {
  momentKey: string;
  messageId: string;
  deliveredAt: Date;
  digest: boolean;
}

interface Fixture {
  databaseUrl?: string;
  store?: InstallationStore;
  deps: ExecutorDeps;
  repo: ScheduleRepository;
  agentId: string;
  health(at?: Date): Promise<{ ok: boolean; state: string; recordedAt?: string }>;
  makeDue(scheduleId: string, at: Date): Promise<void>;
  setClock(now: Date): void;
  addNews(): Promise<void>;
  countSaved(taskId: string): Promise<number>;
  savedText(taskId: string): Promise<string | null>;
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
  seedDeliveredCommitments(rows: DeliveredCommitment[]): Promise<void>;
  countMoment(key: string): Promise<number>;
  commitmentBriefingReceipts(from: Date, until: Date): Promise<Array<{ digest: string; at: Date }>>;
  readPublications: ReadBriefingCostPublications;
  getSaved(
    taskId: string,
  ): Promise<{ conversationId: string; messageId: string; createdAt: Date } | null>;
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
  const { db, databaseUrl, close } = await createIsolatedTestDatabase();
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
    databaseUrl,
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
    async seedDeliveredCommitments(rows) {
      await db.insert(proactiveMoments).values(
        rows
          .filter(({ digest }) => !digest)
          .map(({ momentKey, deliveredAt }) => ({
            agentId,
            kind: 'commitment-due',
            momentKey,
            summary: 'Synthetic prior commitment',
            pinged: false,
            deliveredAt,
          })),
      );
      await db.insert(commitmentDigestMentions).values(
        rows
          .filter(({ digest }) => digest)
          .map(({ momentKey, messageId, deliveredAt }) => ({
            id: momentReceiptId(agentId, momentKey),
            agentId,
            momentKey,
            messageId,
            deliveredAt,
          })),
      );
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
    readPublications: postgresBriefingCostPublications(db),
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
    store,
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
    async seedDeliveredCommitments(rows) {
      const batch = store.db.batch();
      for (const { momentKey, messageId, deliveredAt, digest } of rows) {
        const id = momentReceiptId(agentId, momentKey);
        if (digest) {
          batch.set(store.doc('commitmentDigestMentions', id), {
            id,
            agentId,
            momentKey,
            messageId,
            deliveredAt,
          });
        } else {
          // Historical imports need not use the current document ID scheme.
          batch.set(store.doc('proactiveMoments', id), {
            id,
            agentId,
            kind: 'commitment-due',
            momentKey,
            summary: 'Synthetic prior commitment',
            pinged: false,
            deliveredAt,
          });
        }
      }
      await batch.commit();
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
    readPublications: firestoreBriefingCostPublications(store),
    getSaved: (taskId) => readFirestoreSavedBriefing(store, agentId, taskId),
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
    const activity = [{ kind: 'morning-calendar', produced: 9, capacityHeld: 2, scoreHeld: 0 }];
    expect(savedMorningStackActivity(capped?.parts, task.id)).toEqual(activity);
    if (fixture.store) {
      const store = fixture.store;
      const asOf = new Date(+clock + 1);
      expect(await readFirestoreMorningStackActivity(store, agentId, asOf)).toEqual([
        { version: 1, recordedAt: clock, counts: activity },
      ]);
      expect(await readFirestoreMorningStackActivity(store, randomUUID(), asOf)).toEqual([]);
      expect(await readFirestoreMorningStackActivity(store, agentId, clock)).toEqual([]);
      const saved = await fixture.getSaved(task.id);
      if (!saved) throw new Error('No saved briefing for rating');
      const stack = savedMorningStackParts(capped?.parts, task.id);
      const [first, second] = stack?.cards ?? [];
      if (!first || !second) throw new Error('No ranked cards for rating');
      expect(stack?.cards.every(({ pulseRatingAvailable }) => pulseRatingAvailable)).toBe(true);
      const chat = new FirestoreApplicationChatPersistence(store, agentId);
      const repository = new FirestorePulseCardRatingRepository(store);
      const target = {
        conversationId: saved.conversationId,
        messageId: saved.messageId,
        cardId: first.id,
      };
      const neighbor = { ...target, cardId: second.id };
      expect(await pulseCardRating(chat, repository, target)).toMatchObject({
        receipt: { revision: 0, verdict: null },
      });
      const reasoned = {
        expectedRevision: 0,
        operationId: randomUUID(),
        verdict: 'not_useful',
        reason: 'already_knew',
      } as const;
      expect(
        await pulseCardRating(chat, repository, target, { ...reasoned, reason: undefined }),
      ).toBeNull();
      const rated = await pulseCardRating(chat, repository, target, reasoned);
      expect(rated).toMatchObject({
        receipt: { revision: 1, verdict: 'not_useful' },
        feedback: { operationId: reasoned.operationId, reason: reasoned.reason },
        conflict: false,
      });
      expect(await pulseCardRating(chat, repository, target, reasoned)).toEqual(rated);
      expect(await pulseCardRating(chat, repository, neighbor)).toMatchObject({
        receipt: { revision: 0, verdict: null },
      });
      expect(
        await pulseCardRating(chat, repository, neighbor, {
          expectedRevision: 0,
          operationId: randomUUID(),
          verdict: 'useful',
        }),
      ).toMatchObject({ receipt: { revision: 1, verdict: 'useful' } });
      expect(await pulseCardRating(chat, repository, target)).toEqual(rated);
      expect(
        await pulseCardRating(chat, repository, { ...target, cardId: 'morning-calendar:missing' }),
      ).toBeNull();
      expect(await repository.rating({ ...target, agentId: randomUUID() })).toBeNull();
      expect(
        await pulseCardRatingsView(firestorePulseCardRatings(store), agentId, new Date(+due + 1)),
      ).toContainEqual({ label: 'Morning calendar cards', eligible: 7, rated: 2, useful: 1 });
      const message = store.doc('messages', saved.messageId);
      await message.update({ hiddenAt: due });
      try {
        expect(await pulseCardRating(chat, repository, target)).toBeNull();
        expect(
          await pulseCardRatingsView(firestorePulseCardRatings(store), agentId, new Date(+due + 1)),
        ).not.toContainEqual(expect.objectContaining({ label: 'Morning calendar cards' }));
      } finally {
        await message.update({ hiddenAt: null });
      }
    }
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
    ).toMatchObject({
      outcome: { kind: 'delivered', messageId: capped?.id },
      morningStackActivity: activity,
      pinged: false,
    });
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
    prompts = [];

    // More old receipts than the write-time retry loop can clear. These
    // candidates must never fill the ranked capacity or become model input.
    if (!capped) throw new Error('Missing prior publication');
    const prior: DeliveredCommitment[] = [];
    const deliveredAt = new Date(clock.getTime() - HOUR);
    for (let index = 0; index < 22; index++) {
      const dueAt = new Date(clock.getTime() + 2 * HOUR + index * 60_000);
      const { id } = await fixture.seedCommitment(dueAt, `Already delivered ${index}`);
      prior.push({
        momentKey: commitmentDueMomentKey(id, dueAt),
        messageId: capped.id,
        deliveredAt,
        digest: false,
      });
    }
    const futureDue = new Date(due.getTime() + 30 * HOUR);
    const oldDigest = await fixture.seedCommitment(futureDue, 'Already in the digest');
    prior.push({
      momentKey: commitmentDigestMomentKey(oldDigest.id, futureDue),
      messageId: capped.id,
      deliveredAt,
      digest: true,
    });
    const freshDue = new Date(clock.getTime() + 3 * HOUR);
    const fresh = await fixture.seedCommitment(freshDue, 'Fresh commitment today');
    prior.push({
      momentKey: commitmentDigestMomentKey(fresh.id, freshDue),
      messageId: capped.id,
      deliveredAt,
      digest: true,
    });
    await fixture.seedDeliveredCommitments(prior);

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
    const wakeMessage = await readStack(wake.id, ['Fresh commitment today', event.summary]);
    expect(JSON.stringify(wakeMessage)).not.toMatch(/Already delivered|Already in the digest/);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toMatch(/Already delivered|Already in the digest/);
    expect(await fixture.countMoment(commitmentDueMomentKey(fresh.id, freshDue))).toBe(1);
    expect(
      await runBriefing(stackDeps, { agentId, taskId: wake.id, trigger: wake.trigger }),
    ).toMatchObject({
      outcome: { kind: 'delivered', messageId: wakeMessage?.id },
      morningStackCount: 2,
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

async function exerciseCalendarLeadNovelty(fixture: Fixture) {
  const { agentId, repo, deps } = fixture;
  vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
  resetConfigForTest();
  try {
    const schedule = await repo.getByName(agentId, DAILY_BRIEFING);
    if (!schedule) throw new Error('Missing briefing schedule');
    const [hour, minute] = [schedule.cron.split(' ')[1], schedule.cron.split(' ')[0]];

    for (const [day, scenario] of ['prior-lead', 'venue-revision', 'racing-lead'].entries()) {
      const firstOpen = scenario === 'venue-revision';
      const race = scenario === 'racing-lead';
      const due = new Date();
      due.setUTCDate(due.getUTCDate() + day);
      due.setUTCHours(Number(hour), Number(minute), 0, 0);
      const morning = firstOpen ? new Date(+due - HOUR) : due;
      const before = new Date(+morning - 60_000);
      vi.setSystemTime(before);
      fixture.setClock(before);
      await fixture.makeDue(schedule.id, due);

      const event = {
        eventId: scenario,
        calendarId: 'synthetic-calendar',
        calendar: 'Synthetic schedule',
        summary: `Appointment ${day + 1}`,
        location: 'Example hall',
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
        start: new Date(+morning + 5 * 60_000).toISOString(),
        end: new Date(+morning + 35 * 60_000).toISOString(),
      };
      let events = [event];
      let publishRacingLead = false;
      const publishPulse = async (at: Date) => {
        const pulse = await runPulse(
          { ...deps, calendarReader: async () => ({ complete: true, events: [event] }) },
          { agentId, now: at },
        );
        expect(pulse.delivered, JSON.stringify(pulse)).toBe('event-lead');
        const receipts = await (
          deps.persistence?.pulse ?? postgresPulseRepository(deps.db)
        ).momentKeys(agentId, 'event-lead');
        expect(receipts).toHaveLength(day + 1);
        expect(receipts).toEqual(
          expect.arrayContaining([expect.stringMatching(/^event-lead:v2:/)]),
        );
      };
      const calendarReader = async () => {
        if (publishRacingLead) {
          publishRacingLead = false;
          // This is the post-model source recheck immediately before the real notice publisher.
          await publishPulse(morning);
        }
        return { complete: true, events };
      };
      if (!race) await publishPulse(before);

      // A venue revision has the same provider row and start as the delivered
      // lead. It still deserves a new ranking decision.
      events = [
        firstOpen ? { ...event, location: 'Revised venue' } : event,
        {
          ...event,
          eventId: 'later-event',
          summary: 'Later confirmed appointment',
          start: new Date(+morning + 2 * HOUR).toISOString(),
          end: new Date(+morning + 3 * HOUR).toISOString(),
        },
      ];
      vi.setSystemTime(morning);
      fixture.setClock(morning);

      if (firstOpen) {
        expect(await fixture.open()).toMatchObject({ wakeBriefFired: true });
        expect(await runScheduleBatch(repo, 'UTC', { now: due })).toEqual([]);
      } else {
        expect(await runScheduleBatch(repo, 'UTC', { now: due })).toHaveLength(1);
      }
      const occurrence = (await deps.persistence?.tasks.findDueTasks())?.find((task) =>
        task.externalEventId?.startsWith(`schedule:${schedule.id}:`),
      );
      if (!occurrence) throw new Error('Missing ordinary briefing occurrence');

      const draft = vi.fn(async (_role: string, { prompt }: { prompt: string }) => {
        publishRacingLead = race;
        return {
          ok: true,
          modelId: 'synthetic',
          object: { lead: (JSON.parse(prompt) as string[])[0] },
        };
      });
      const briefingDeps = {
        ...deps,
        calendarReader,
        router: { object: draft } as unknown as ExecutorDeps['router'],
      };
      const executed = await executeTask(briefingDeps, occurrence.id);
      expect(executed.outcome, executed.detail).toBe('done');
      const saved = await fixture.getSaved(occurrence.id);
      if (!saved) throw new Error('No canonical briefing receipt');
      const read = async () =>
        (await fixture.reopen(saved.conversationId))?.messages.find(
          ({ id }) => id === saved.messageId,
        );
      const message = await read();
      const parts = message?.parts as Array<{ data?: { kind?: string; title?: string } }>;
      const briefing = parts.find(({ data }) => data?.kind === 'briefing')?.data;
      const expected = firstOpen ? [event.summary, events[1]?.summary] : [events[1]?.summary];
      expect(briefing).toMatchObject({ morningStackCount: expected.length });
      const activity = [
        {
          kind: 'morning-calendar',
          produced: 2,
          capacityHeld: 0,
          scoreHeld: 0,
          ...(firstOpen ? {} : { priorReceiptHeld: 1 }),
        },
      ];
      expect(savedMorningStackActivity(message?.parts, occurrence.id)).toStrictEqual(activity);
      if (fixture.store) {
        const records = await readFirestoreMorningStackActivity(
          fixture.store,
          agentId,
          new Date(+morning + 1),
        );
        expect(records.filter((row) => +row.recordedAt === +morning)).toEqual([
          { version: 1, recordedAt: morning, counts: activity },
        ]);
      }
      expect(briefing).toMatchObject({
        sections: expect.arrayContaining([
          expect.objectContaining({
            type: 'agenda',
            complete: true,
            items: expect.arrayContaining([expect.objectContaining({ title: event.summary })]),
          }),
        ]),
      });
      expect(
        parts.filter(({ data }) => data?.kind === 'proactive-alert').map(({ data }) => data?.title),
      ).toEqual(expected);
      expect(draft).toHaveBeenCalledOnce();
      expect(draft.mock.calls[0]?.[1].prompt.includes(event.summary)).toBe(firstOpen || race);
      if (race) {
        expect(publishRacingLead).toBe(false);
        expect(briefing).toMatchObject({ lead: events[1]?.summary });
      }
      if (firstOpen) expect(draft.mock.calls[0]?.[1].prompt).toContain('Revised venue');

      // Canonical replay resolves the saved message even after the source disappears.
      events = [];
      expect(
        await runBriefing(briefingDeps, {
          agentId,
          taskId: occurrence.id,
          trigger: occurrence.trigger,
        }),
      ).toMatchObject({
        morningStackActivity: activity,
        outcome: { kind: 'delivered', messageId: saved.messageId },
        pinged: false,
      });
      expect(await fixture.countSaved(occurrence.id)).toBe(1);
      expect(await read()).toEqual(message);
      expect(draft).toHaveBeenCalledOnce();
    }
  } finally {
    vi.unstubAllEnvs();
    resetConfigForTest();
    vi.useRealTimers();
    await fixture.close();
  }
}

describe('Calendar Pulse leads in the saved morning stack', () => {
  it('preserves agenda coverage and revised leads on PostgreSQL', async () => {
    await exerciseCalendarLeadNovelty(await postgresFixture());
  }, 90_000);

  it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
    'preserves agenda coverage and revised leads on Firestore',
    async () => {
      await exerciseCalendarLeadNovelty(await firestoreFixture());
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

const wakeCalendar = {
  id: 'selected-household@example.test',
  ignoredId: 'ignored-household@example.test',
  title: 'Synthetic household library appointment',
  venue: 'Example library',
};

async function saveWakeCalendar(
  persistence: NonNullable<ExecutorDeps['persistence']>,
  agentId: string,
  email: string,
) {
  const repository = persistence.googleCalendarConnection;
  if (!repository) throw new Error('Missing Calendar connection repository');
  const now = new Date();
  const id = randomUUID();
  const stateHash = 'a'.repeat(64);
  await repository.begin(agentId, {
    id,
    stateHash,
    nonce: 'synthetic',
    verifierEncrypted: 'unused',
    expiresAt: new Date(+now + HOUR).toISOString(),
    outcome: 'pending',
  });
  const claim = await repository.consume(agentId, id, stateHash, now);
  if (!claim) throw new Error('Could not claim the synthetic Calendar connection');
  expect(
    await repository.finish(
      agentId,
      id,
      claim.revision,
      'connected',
      {
        id,
        credentialVersion: 0,
        refreshLease: null,
        status: 'connected',
        account: { subject: 'synthetic-calendar-owner', email },
        scopes: ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE],
        refreshTokenEncrypted: 'unused',
        accessTokenEncrypted: 'unused',
        connectedAt: now.toISOString(),
        accessTokenExpiresAt: new Date(+now + HOUR).toISOString(),
      },
      now,
    ),
  ).toBe(true);
  const selection = {
    revision: randomUUID(),
    choices: [
      { id: wakeCalendar.id, purpose: 'household' as const },
      { id: wakeCalendar.ignoredId, purpose: 'ignore' as const },
    ],
  };
  expect(await repository.saveHousehold(agentId, id, null, selection)).toBe(true);
  expect(await repository.get(agentId)).toMatchObject({
    connection: { id },
    household: selection,
  });
}

function mockWakeCalendarProvider(
  ownerEmail: string,
  assistantEmail: string,
  eventReads: string[],
) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === 'https://oauth2.googleapis.com' && url.pathname === '/token')
      return Response.json({ access_token: 'synthetic-calendar-access', expires_in: 3600 });
    if (url.origin !== 'https://www.googleapis.com')
      throw new Error('Unexpected outbound request in the Calendar wake fixture');
    const roster = [wakeCalendar.id, wakeCalendar.ignoredId].map((id) => ({
      id,
      summary: 'Synthetic household',
      accessRole: 'owner',
      dataOwner: assistantEmail,
    }));
    if (url.pathname === '/calendar/v3/users/me/calendarList')
      return Response.json({ items: roster });
    const calendar = roster.find(
      ({ id }) => url.pathname === `/calendar/v3/users/me/calendarList/${encodeURIComponent(id)}`,
    );
    if (calendar) return Response.json(calendar);
    const source = roster.find(
      ({ id }) => url.pathname === `/calendar/v3/calendars/${encodeURIComponent(id)}/events`,
    );
    if (!source) throw new Error(`Unexpected Calendar request: ${url.pathname}`);
    eventReads.push(source.id);
    const day = url.searchParams.get('timeMin')?.slice(0, 10);
    return Response.json({
      items: [
        {
          id: 'wake-calendar-appointment',
          summary: source.id === wakeCalendar.id ? wakeCalendar.title : 'Ignored appointment',
          start: { dateTime: `${day}T10:00:00Z` },
          end: { dateTime: `${day}T10:45:00Z` },
          status: 'confirmed',
          location: wakeCalendar.venue,
          organizer: { email: 'registrar@external.test' },
          attendees: [{ email: ownerEmail, responseStatus: 'accepted' }],
        },
      ],
    });
  });
}

async function exerciseAcceptedSleepSummary(fixture: Fixture, calendarOnly = false) {
  const root = await mkdtemp(join(tmpdir(), 'd12-s27-authority-'));
  const { agentId, repo, store } = fixture;
  let closeRuntime = async () => {};
  let restoreCalendarProvider = () => {};
  const eventReads: string[] = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const config = {
      ...loadConfig(),
      ASSISTANT_MODULES: parseAssistantModules(calendarOnly ? 'calendar' : 'minimal'),
      ...(calendarOnly
        ? {
            GOOGLE_OAUTH_CLIENT_ID: 'synthetic-calendar-client',
            GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-calendar-secret',
            BOT_GOOGLE_REFRESH_TOKEN: 'synthetic-calendar-refresh',
          }
        : {}),
      ASSISTANT_WORKSPACE_ID: store?.installationId ?? randomUUID(),
      DATABASE_URL: fixture.databaseUrl ?? 'postgres://assistant@127.0.0.1:1/offline',
      PERSISTENCE_DRIVER: store ? ('firestore' as const) : ('postgres' as const),
      FIRESTORE_AGENT_ID: agentId,
      FIRESTORE_DATABASE_ID: '(default)',
      FIRESTORE_EMBEDDING_SPACE: JSON.stringify({
        provider: 'synthetic',
        model: 'briefing-watchdog',
        revision: '1',
        dimensions: 1536,
      }),
      GCP_PROJECT: 'demo-assistant-test',
      G2_SELF_HOSTED_ENABLED: !store,
      G2_SYNTHETIC_SANDBOX: store ? randomUUID() : undefined,
      G2_ACTIVATION_DIRECTORY: join(root, 'authority'),
      QUEUE_DRIVER: 'inert' as const,
    };
    // The real Calendar module captures fetch when the runtime is composed.
    if (calendarOnly) {
      const provider = mockWakeCalendarProvider(
        config.OWNER_EMAIL,
        config.ASSISTANT_EMAIL,
        eventReads,
      );
      restoreCalendarProvider = () => provider.mockRestore();
    }
    initializeG2Activation(config);
    const readyActivation = readyG2Activation(config);
    if (!readyActivation) throw new Error('Synthetic G2 authority unavailable');
    const activation = readyActivation;
    const runtime = store ? composeFirestoreAgent(config) : composePostgresAgent(config);
    closeRuntime = store
      ? async () => {
          await runtime.firestoreStore?.db.terminate();
        }
      : async () => {
          await runtime.db.$client.end();
        };
    if (store)
      await store.doc('modelRoles', 'embed').set({
        role: 'embed',
        primaryModel: 'synthetic/briefing-watchdog',
        fallbackModel: null,
      });
    const repository = store ? firestoreDerivedHealth(store) : postgresDerivedHealth(runtime.db);
    const settings = store
      ? new FirestoreSettingsRepository(store, agentId)
      : createPostgresSettingsRepository(runtime.db);
    const policy = store
      ? new FirestoreNudgePolicyRepository(store, agentId)
      : createPostgresNudgePolicyRepository(runtime.db);
    const syntheticPhone = vi.fn(async (_input: unknown) => ({
      legs: [{ channel: 'push', status: 'delivered' as const }],
    }));
    const owner = { id: agentId, timezone: 'UTC' };
    const deps = {
      ...runtime,
      router: {
        ...runtime.router,
        object: fixture.deps.router.object,
        embeddingSpace: async () => ({
          provider: 'synthetic',
          model: 'briefing-watchdog',
          revision: '1',
          dimensions: 1536,
        }),
        embed: async (texts: string[]) => texts.map(() => [1, ...Array(1535).fill(0)]),
      } as typeof runtime.router,
      outOfBandNotifier: policyGatedOutOfBand(policy, async () => owner, {
        notifyOwner: syntheticPhone,
        notifyApprovals: async () => {},
      }),
    };
    const composed = executorDeps(deps);
    const acceptedWake = deviceSleepBriefing(deps, () => new Date()).wakeObservation;
    const run = (taskId: string, overrides?: Partial<ExecutorDeps>) =>
      executeTask(
        {
          ...composed,
          ...(calendarOnly ? {} : { calendarReader: fixture.deps.calendarReader }),
          ...overrides,
        },
        taskId,
      );
    const schedule = await repo.getByName(agentId, DAILY_BRIEFING);
    if (!schedule) throw new Error('Missing briefing schedule');
    const sweep = async () => {
      if (store) expect(await runFirestoreSweep(deps)).toMatchObject({ ready: true });
      else await runPostgresSweep(deps);
    };
    function at(day: string, time: string) {
      const now = new Date(`${day}T${time}:00Z`);
      vi.setSystemTime(now);
      fixture.setClock(now);
    }
    function consent(enabled: boolean, briefingEnabled = enabled) {
      return repository.transact(agentId, (state, generation) => {
        const scope = ownerDerivedHealthScope(
          config.ASSISTANT_WORKSPACE_ID,
          'UTC',
          activation,
          generation,
        );
        return changeDerivedHealthConsent(
          state,
          {
            ownerId: agentId,
            scope,
            timeZone: 'UTC',
            publisher: 'signed-in-owner',
            now: new Date(),
          },
          {
            ownerId: agentId,
            scope,
            kind: 'sleepWake',
            operationId: randomUUID(),
            revision: state?.revision ?? null,
            enabled,
            briefingEnabled,
          },
        );
      });
    }
    function submit(day: string, duration: number, wakeMinute: number | null = 402) {
      return repository.transact(agentId, (state, generation) => {
        const revision = state?.consent.sleepWake?.revision;
        if (!revision) throw new Error('Missing consent for fixture');
        const scope = ownerDerivedHealthScope(
          config.ASSISTANT_WORKSPACE_ID,
          'UTC',
          activation,
          generation,
        );
        return writeDerivedHealthSummary(
          state,
          {
            ownerId: agentId,
            scope,
            timeZone: 'UTC',
            publisher: 'signed-in-owner',
            now: new Date(),
          },
          {
            ownerId: agentId,
            scope,
            revision,
            date: day,
            summary: {
              kind: 'sleepWake',
              sleepStartMinute: 1390,
              sleepEndMinute: 402,
              asleepMinutes: duration,
              wakeMinute,
            },
          },
        );
      });
    }

    const existingCases = [
      'S27',
      'short',
      'stale',
      'missing',
      'late',
      'unconsented',
      'withdrawn',
      'unknown-wake',
      'changed-owner',
      'disabled-schedule',
    ] as const;
    const cases = calendarOnly ? (['S27', 'withdrawn'] as const) : existingCases;
    for (const [index, scenario] of cases.entries()) {
      const day = new Date(Date.UTC(2026, 7, 25 + index)).toISOString().slice(0, 10);
      const before = new Set(await fixture.occurrenceIds(schedule.id));
      const added = async () =>
        (await fixture.occurrenceIds(schedule.id)).filter((id) => !before.has(id));
      at(day, '06:55');
      const due = nextRun(schedule.cron, owner.timezone, new Date(`${day}T00:00:00Z`));
      await fixture.makeDue(schedule.id, due);
      await settings.updateSleepWindow(agentId, {
        sleepStartMin: scenario === 'S27' ? 22 * 60 : null,
        sleepEndMin: scenario === 'S27' ? 7 * 60 : null,
        shortNightEnabled: true,
      });
      if (calendarOnly && index === 0) {
        if (!runtime.persistence) throw new Error('Missing runtime persistence');
        await saveWakeCalendar(runtime.persistence, agentId, config.OWNER_EMAIL);
      }
      if (!calendarOnly) await fixture.addNews();
      if (scenario !== 'stale') {
        expect(await consent(true, scenario !== 'unconsented')).not.toBeNull();
        if (scenario === 'late') at(day, '06:58');
        if (scenario !== 'missing')
          expect(
            await submit(
              day,
              scenario === 'S27' ? 452 : 325,
              scenario === 'unknown-wake' ? null : 402,
            ),
          ).toBe(true);
      }
      if (scenario === 'short') expect(await submit(day, 325)).toBe(true);
      if (scenario === 'disabled-schedule')
        expect(await repo.setOwnerEnabled(agentId, schedule.id, false)).toBe(true);
      const earlyCases: readonly string[] = ['S27', 'short', 'withdrawn', 'changed-owner'];
      if (earlyCases.includes(scenario)) {
        if (calendarOnly)
          expect(await acceptedWake(agentId)).toMatchObject({
            estimatedWakeAt: new Date(`${day}T06:42:00Z`),
          });
        await sweep();
        const [taskId] = await added();
        if (!taskId) throw new Error(`No device wake claim for ${scenario}`);
        expect(await added()).toHaveLength(1);
        const task = await deps.persistence?.executionContext.getTask(agentId, taskId);
        expect(task?.trigger).toMatchObject({ payload: { ordinaryDueAt: due.toISOString() } });
        const privateClaim = await repository.transact(agentId, (state) => ({
          result: state?.earlyBriefing,
        }));
        expect(privateClaim).toMatchObject({
          occurrenceId: task?.externalEventId,
          expiresAt: due.toISOString(),
        });
        expect(JSON.stringify(task?.trigger)).not.toMatch(
          /deviceWakeBrief|consentRevision|wakeDispatchedAt|06:42|asleepMinutes/,
        );
        expect(JSON.stringify(task?.trigger)).not.toContain(privateClaim?.consentRevision);
        expect(await fixture.open()).toMatchObject({ wakeBriefFired: false });
        expect(
          await composed.isWakeBriefAuthorized?.(randomUUID(), task?.externalEventId ?? ''),
        ).toBeNull();
        if (scenario === 'withdrawn' || scenario === 'changed-owner') {
          let checks = 0;
          const execution = await run(taskId, {
            async isWakeBriefAuthorized(id, occurrenceId) {
              const authorized = await composed.isWakeBriefAuthorized?.(id, occurrenceId);
              if (!authorized) return null;
              // Revoke after the worker's last positive read, before the write begins.
              if (++checks === 2) {
                if (scenario === 'withdrawn') expect(await consent(false)).not.toBeNull();
                else if (store)
                  await store.doc('agents', agentId).update({ timezone: 'America/Los_Angeles' });
                else
                  await runtime.db
                    .update(agents)
                    .set({ timezone: 'America/Los_Angeles' })
                    .where(eq(agents.id, agentId));
              }
              return authorized;
            },
          });
          expect(checks).toBe(2);
          expect(execution).toMatchObject({ outcome: 'sleeping' });
          expect(await fixture.countSaved(taskId)).toBe(0);
          if (scenario === 'withdrawn') {
            if (calendarOnly) expect(await acceptedWake(agentId)).toBeNull();
            expect(
              await repository.transact(agentId, (state) => ({ result: state?.earlyBriefing })),
            ).toBeUndefined();
            expect(
              JSON.stringify(await deps.persistence?.executionContext.getTask(agentId, taskId)),
            ).not.toContain(privateClaim?.consentRevision);
          } else if (store) await store.doc('agents', agentId).update({ timezone: 'UTC' });
          else
            await runtime.db.update(agents).set({ timezone: 'UTC' }).where(eq(agents.id, agentId));
        } else {
          const delivered = await run(taskId);
          expect(delivered.outcome, delivered.detail).toBe('done');
          const receipt = await fixture.getSaved(taskId);
          if (!receipt) throw new Error('No canonical saved briefing');
          const reopened = await fixture.reopen(receipt.conversationId);
          const message = reopened?.messages.find(({ id }) => id === receipt.messageId);
          expect(message?.parts).toBeTruthy();
          if (calendarOnly) expectWakeCalendarCard(message?.parts);
          expect(+receipt.createdAt - Date.parse(`${day}T06:42:00Z`)).toBe(13 * 60_000);
          expect(JSON.stringify(message)).not.toMatch(
            /Short night|lighter day|moving one flexible item|asleepMinutes/,
          );
          expect(await fixture.savedText(taskId)).not.toContain('Short night');
          const privateRead = await repository.transact(
            agentId,
            (state, generation, enabled) => ({
              result: readDerivedHealth(
                state,
                {
                  ownerId: agentId,
                  scope: ownerDerivedHealthScope(
                    config.ASSISTANT_WORKSPACE_ID,
                    'UTC',
                    activation,
                    generation,
                  ),
                  timeZone: 'UTC',
                  publisher: 'signed-in-owner',
                  now: new Date(),
                },
                enabled,
              ),
            }),
            { readShortNightPreference: true },
          );
          expect(privateRead.suggestLighterDay).toBe(scenario === 'short' ? true : undefined);
          if (scenario === 'short') {
            const search = runtime.persistence?.conversationSearch;
            if (!search) throw new Error('Missing ordinary search repository');
            expect(
              await search.text({ agentId, query: 'moving one flexible item', limit: 5 }),
            ).toEqual([]);
            if (fixture.databaseUrl) {
              const bundle = await exportWorkspaceSnapshot({
                databaseUrl: fixture.databaseUrl,
                agentId,
                embeddingSpace: {
                  provider: 'synthetic',
                  model: 'briefing-watchdog',
                  revision: '1',
                  dimensions: 1536,
                },
                target: {
                  projectId: 'demo-assistant-test',
                  databaseId: '(default)',
                  installationId: 'd12-private-transfer',
                },
              });
              expect(bundle.manifest.coverage.runtimeExclusions?.tables).toContain(
                'derived_health',
              );
              expect(bundle.manifest.tables).not.toHaveProperty('derived_health');
              const saved = JSON.stringify(bundle.records);
              expect(saved).toContain(receipt.messageId);
              expect(saved).not.toMatch(
                /suggestLighterDay|deviceWakeBrief|earlyBriefing|moving one flexible item|asleepMinutes/,
              );
              expect(saved).not.toContain(privateClaim?.consentRevision);
            }
          }
          const briefingPushes = syntheticPhone.mock.calls.filter(([value]) => {
            const input = value as {
              savedMessageTarget?: { messageId: string };
              shipmentTarget?: { messageId: string };
            };
            return (
              (input.savedMessageTarget ?? input.shipmentTarget)?.messageId === receipt.messageId
            );
          });
          expect(briefingPushes).toHaveLength(scenario === 'S27' ? 0 : 1);
          expect(JSON.stringify(briefingPushes)).not.toContain('Short night');
          const suppressed = store
            ? (
                await store
                  .collection('proactivePings')
                  .where('agentId', '==', agentId)
                  .where('reason', '==', 'sleep-window')
                  .where('createdAt', '==', new Date())
                  .get()
              ).size
            : (
                await runtime.db
                  .select({ id: proactivePings.id })
                  .from(proactivePings)
                  .where(
                    and(
                      eq(proactivePings.agentId, agentId),
                      eq(proactivePings.reason, 'sleep-window'),
                      eq(proactivePings.createdAt, new Date()),
                    ),
                  )
              ).length;
          expect(suppressed).toBe(scenario === 'S27' ? 1 : 0);
        }
      } else {
        await sweep();
        expect(await added()).toEqual([]);
      }

      if (scenario === 'disabled-schedule') {
        expect(await repo.setOwnerEnabled(agentId, schedule.id, true)).toBe(true);
        await fixture.makeDue(schedule.id, due);
      }
      vi.setSystemTime(due);
      fixture.setClock(due);
      await sweep();
      const [taskId] = await added();
      if (!taskId) throw new Error(`No ordinary fallback for ${scenario}`);
      if (
        !earlyCases.includes(scenario) ||
        scenario === 'withdrawn' ||
        scenario === 'changed-owner'
      ) {
        const result = await run(taskId);
        expect(result.outcome, result.detail).toBe('done');
        expect(await fixture.savedText(taskId)).not.toContain('Short night, lighter day?');
        if (calendarOnly) {
          const receipt = await fixture.getSaved(taskId);
          if (!receipt) throw new Error('No canonical ordinary Calendar briefing');
          expect(receipt.createdAt).toEqual(due);
          const reopened = await fixture.reopen(receipt.conversationId);
          expectWakeCalendarCard(
            reopened?.messages.find(({ id }) => id === receipt.messageId)?.parts,
          );
        }
      }
      expect(await added()).toHaveLength(1);
      expect(await fixture.countSaved(taskId)).toBe(1);
      expect(await run(taskId)).toMatchObject({ outcome: 'not_claimable' });
      if (calendarOnly) {
        const receipt = await fixture.getSaved(taskId);
        if (!receipt) throw new Error('Missing saved Calendar briefing');
        const publications = await fixture.readPublications(agentId, new Date(+due + 1));
        expect(publications.filter((row) => row.taskId === taskId)).toEqual([
          expect.objectContaining({ messageId: receipt.messageId, canonicalPublication: true }),
        ]);
        expect(
          savedScheduledPublicationClaims(publications).filter(
            ({ momentKey }) => momentKey === briefingMessageKey(taskId),
          ),
        ).toEqual([
          { kind: 'morning-briefing', momentKey: briefingMessageKey(taskId), hasSavedNotice: true },
        ]);
      }
      syntheticPhone.mockClear();
    }
    if (calendarOnly) expect(new Set(eventReads)).toEqual(new Set([wakeCalendar.id]));
  } finally {
    restoreCalendarProvider();
    vi.useRealTimers();
    await closeRuntime();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  }
}

function expectWakeCalendarCard(parts: unknown) {
  expect(Array.isArray(parts)).toBe(true);
  const cards = (parts as Array<{ data?: { kind?: string } }>).filter(
    ({ data }) => data?.kind === 'proactive-alert',
  );
  expect(cards).toMatchObject([
    {
      type: 'data-card',
      data: {
        kind: 'proactive-alert',
        category: 'calendar',
        title: wakeCalendar.title,
        summary: expect.stringContaining(wakeCalendar.venue),
      },
    },
  ]);
}

describe('S27 from an accepted synthetic summary through the ordinary runtime', () => {
  it('uses PostgreSQL to save, reopen and check push policy', async () => {
    await exerciseAcceptedSleepSummary(await postgresFixture());
  }, 90_000);
  it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
    'uses Firestore to save, reopen and check push policy',
    async () => {
      await exerciseAcceptedSleepSummary(await firestoreFixture());
    },
    90_000,
  );
  it('saves the selected Calendar card after wake or ordinary fallback in PostgreSQL', async () => {
    await exerciseAcceptedSleepSummary(await postgresFixture(), true);
  }, 90_000);
  it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
    'saves the selected Calendar card after wake or ordinary fallback in Firestore',
    async () => {
      await exerciseAcceptedSleepSummary(await firestoreFixture(), true);
    },
    90_000,
  );
});
