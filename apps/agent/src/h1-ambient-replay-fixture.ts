import { randomUUID } from 'node:crypto';
import { loadConfig } from '@assistant/config';
import { type ExecutorDeps, executeTask } from '@assistant/core';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  maintenanceCursors,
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
  briefingCursorName,
  notificationLeg,
  type Records,
  readBriefingWatchdogRecord,
  WEEKLY_REVIEW_SCHEDULE,
} from '@assistant/persistence';
import { and, eq } from 'drizzle-orm';
import { expect, vi } from 'vitest';
import { FirestoreNudgePolicyRepository } from '../../../packages/firestore/src/nudge-policy.js';
import { encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { ensureWeeklyReviewSchedule } from './awareness-schedule.js';
import { policyGatedOutOfBand } from './deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import type { ReplayDriver, ReplayTick } from './proactive-replay-score.js';
import { weeklyReviewJob } from './weekly-review-job.js';

export const zone = 'America/Los_Angeles';
export const mailbox = 'assistant@example.test';
const modelSpace = { provider: 'synthetic', model: 'h1-ambient', revision: '1', dimensions: 1536 };
export const minute = 60_000;
const year = new Date().getUTCFullYear() + 1;
export const at = (day: number, hour: number, minutes = 0) =>
  new Date(Date.UTC(year, 11, day, hour + 8, minutes));
export const date = (time: Date) => time.toISOString().slice(0, 10);

type ScheduleDefinition = { name: string; cron: string; taskTemplate: Record<string, unknown> };
type Task = Records['tasks'];

export async function ambientFixture(driver: ReplayDriver) {
  const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
  let now = at(1, 0);
  const store = sql ? null : emulatorStore(() => now);
  const db = sql?.db as Db;
  const ownerId = sql ? await assertPostgresInstallationOwner(db) : randomUUID();
  const owner = { id: ownerId, timezone: zone };
  const scheduler = store
    ? new FirestoreScheduleRepository(store)
    : createPostgresScheduleRepository(db);
  const email = 'owner@home.example.test';
  if (store) {
    await store.doc('agents', ownerId).set(
      encodeRecord({
        ...owner,
        email: mailbox,
        name: 'Synthetic owner',
        workspacePrefix: 'h1',
        createdAt: now,
        updatedAt: now,
      }),
    );
  } else {
    await db.update(agents).set({ email: mailbox, timezone: zone }).where(eq(agents.id, ownerId));
    await db.update(schedules).set({ enabled: false, nextRunAt: null, lastRunAt: null });
  }
  const persistence = store
    ? createFirestoreExecutionPersistence(store, ownerId, modelSpace)
    : {
        ...createPostgresExecutionPersistence(db),
        emailSync: createPostgresEmailSyncRepository(db, ownerId),
      };
  const chat = store
    ? new FirestoreApplicationChatPersistence(store, ownerId)
    : createPostgresApplicationChatPersistence(db);
  const setTime = (time: Date) => {
    now = time;
    vi.setSystemTime(now);
  };
  const tick = () => runScheduleBatch(scheduler, zone, { now });
  const phone = vi.fn(async (_input: Parameters<NonNullable<ExecutorDeps['notifyOwner']>>[0]) =>
    notificationLeg('out-of-band', 'skipped', 'synthetic benchmark sink'),
  );
  const phoneWithPolicy = policyGatedOutOfBand(
    store ? new FirestoreNudgePolicyRepository(store, ownerId) : db,
    async () => owner,
    { notifyOwner: phone, notifyApprovals: async () => {} },
  ).notifyOwner;
  const dispatch = vi.fn(async () => {
    throw new Error('No external dispatch in replay');
  });
  const deps: ExecutorDeps = {
    db,
    persistence,
    notifyOwner: phone,
    dispatcher: { toolDefs: () => [], dispatch } as unknown as ExecutorDeps['dispatcher'],
    router: {
      object: async (role: string) => ({
        ok: true,
        object:
          role === 'plan'
            ? { action: 'reply', reasoning: 'Synthetic schedule', steps: [], missingInfo: [] }
            : { lead: 'Synthetic morning briefing.' },
      }),
      step: async () => ({
        ok: true,
        text: '',
        modelId: 'synthetic',
        degraded: false,
        finishReason: 'stop',
        toolCalls: [],
      }),
      embed: async () => [Array.from({ length: 1536 }, (_, index) => (index === 0 ? 1 : 0))],
      embeddingSpace: () => modelSpace,
    } as unknown as ExecutorDeps['router'],
  };
  const readCursor = async (key: string) =>
    store
      ? (await store.doc('maintenanceCursors', key).get()).get('cursor')
      : (await db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, key)))[0]
          ?.cursor;
  async function enroll(definition: ScheduleDefinition, firstDue: Date, leadMinutes = 1) {
    setTime(new Date(+firstDue - leadMinutes * minute));
    if (definition.name === WEEKLY_REVIEW_SCHEDULE.name && store)
      await ensureWeeklyReviewSchedule(store, ownerId, now);
    const row = await scheduler.ensure({ agentId: ownerId, ...definition, nextRunAt: null });
    if (!row.enabled) expect(await scheduler.setOwnerEnabled(ownerId, row.id, true)).toBe(true);
    expect(await tick()).toEqual([]);
    return row;
  }
  const task = async (id: string) => {
    const result = await persistence.executionContext.getTask(ownerId, id);
    if (!result) throw new Error('Missing ordinary scheduled task');
    return result;
  };
  async function fire(definition: ScheduleDefinition, time: Date) {
    setTime(time);
    const due = await tick();
    expect(due).toEqual([{ schedule: definition.name, taskId: expect.any(String) }]);
    return task(due[0]?.taskId ?? '');
  }
  async function findOccurrence(occurrence: string) {
    const id = store
      ? (
          await store
            .collection('tasks')
            .where('agentId', '==', ownerId)
            .where('externalEventId', '==', occurrence)
            .limit(1)
            .get()
        ).docs[0]?.get('id')
      : (
          await db
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(eq(tasks.agentId, ownerId), eq(tasks.externalEventId, occurrence)))
            .limit(1)
        )[0]?.id;
    return typeof id === 'string' ? task(id) : null;
  }
  async function noticeTaskMessages(taskId: string) {
    const { conversations } = await chat.listConversations(ownerId, { archived: false });
    return (
      await Promise.all(
        conversations.map(({ id: conversationId }) =>
          persistence.executionContext.seedHistory({
            agentId: ownerId,
            conversationId,
            before: new Date(+now + 86_400_000),
          }),
        ),
      )
    )
      .flat()
      .filter((message) => message.role === 'assistant' && message.taskId === taskId);
  }
  async function observe(task: Task, extra: Partial<ExecutorDeps> = {}) {
    const before = phone.mock.calls.length;
    const status = await executeTask({ ...deps, ...extra }, task.id, task.queueGeneration);
    expect(status.outcome).toBe('done');
    const payload = (task.trigger as { payload?: { scheduleId?: string } }).payload;
    const rawCursor = payload?.scheduleId
      ? await readCursor(briefingCursorName(ownerId, payload.scheduleId))
      : null;
    const checkpoint = readBriefingWatchdogRecord(rawCursor);
    const publication = store
      ? ((await persistence.ownerNotices?.readBriefingPublication?.(ownerId, task.id)) ?? null)
      : await readPostgresSavedBriefing(db, ownerId, task.id);
    const messages = await noticeTaskMessages(task.id);
    const saved = publication
      ? messages.find((message) => message.id === publication.messageId)
      : null;
    const view = saved
      ? await chat.listMessagesByIds(ownerId, saved.conversationId, [saved.id])
      : null;
    expect(dispatch).not.toHaveBeenCalled();
    return {
      taskId: task.id,
      trigger: task.trigger,
      occurrence: task.externalEventId,
      status,
      checkpoint,
      publication,
      messages,
      view,
      phone: phone.mock.calls.length - before,
      at: now.toISOString(),
    };
  }
  async function repeat(task: Task, extra: Partial<ExecutorDeps> = {}) {
    const before = await noticeTaskMessages(task.id);
    const beforeCalls = phone.mock.calls.length;
    expect(await tick()).toEqual([]);
    const status = await executeTask({ ...deps, ...extra }, task.id, task.queueGeneration);
    const after = await noticeTaskMessages(task.id);
    return {
      status,
      newMessages: after.filter(({ id }) => !before.some((old) => old.id === id)),
      phone: phone.mock.calls.length - beforeCalls,
    };
  }
  const weekly = (calendarReader: ExecutorDeps['calendarReader']) => (task: Task) =>
    weeklyReviewJob(
      {
        db,
        firestoreStore: store ?? undefined,
        config: { ...loadConfig(), PERSISTENCE_DRIVER: driver, FIRESTORE_AGENT_ID: ownerId },
      },
      task,
      () => now,
      calendarReader,
    );
  const close = () => (store ? disposeStore(store) : sql?.close());
  return {
    owner,
    ownerId,
    email,
    store,
    db,
    persistence,
    scheduler,
    setTime,
    tick,
    enroll,
    fire,
    findOccurrence,
    phoneWithPolicy,
    observe,
    repeat,
    weekly,
    readCursor,
    close,
  };
}

export type AmbientFixture = Awaited<ReturnType<typeof ambientFixture>>;
export type Observation = Awaited<ReturnType<AmbientFixture['observe']>>;

export function quiet(
  name: string,
  reason: string,
  observed: {
    messages?: readonly unknown[];
    newMessages?: readonly unknown[];
    phone?: number;
  } = {},
): ReplayTick {
  return {
    name,
    reason,
    elapsedMinutes: 0,
    candidates: null,
    selected: null,
    moments: [],
    ownerNotices: (observed.messages ?? observed.newMessages)?.length ?? 0,
    pushSinkCalls: observed.phone ?? 0,
    pushAcknowledged: false,
  };
}

export function delivery(
  name: string,
  origin: Date,
  observations: readonly Observation[],
  classify: (
    message: Records['messages'],
    observation: Observation,
  ) => Pick<ReplayTick['moments'][number], 'kind' | 'exactSource' | 'groundedCard'> | null,
): ReplayTick {
  const elapsed = (observation: Observation) =>
    ((observation.checkpoint?.recordedAtMs ?? Date.parse(observation.at)) - +origin) / minute;
  const moments = observations.flatMap((observation) =>
    observation.messages.flatMap((message) => {
      const match = classify(message, observation);
      return match
        ? [
            {
              ...match,
              elapsedMinutes: elapsed(observation),
              durableCard: true,
              durablePushAcknowledged: false,
            },
          ]
        : [];
    }),
  );
  return {
    name,
    reason: null,
    elapsedMinutes: observations[0] ? elapsed(observations[0]) : 0,
    candidates: null,
    selected: moments[0]?.kind ?? null,
    moments,
    briefing: {
      outcome: observations.some(({ messages }) => messages.length) ? 'delivered' : 'quiet',
      mailScanned: 0,
    },
    ownerNotices: observations.reduce((sum, value) => sum + value.messages.length, 0),
    pushSinkCalls: observations.reduce((sum, value) => sum + value.phone, 0),
    pushAcknowledged: false,
  };
}
