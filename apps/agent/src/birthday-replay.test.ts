import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { executeTask, runDueSchedules } from '@assistant/core';
import {
  agents,
  assertPostgresInstallationOwner,
  contacts,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  createPostgresFamilyOccasionWriter,
  createPostgresScheduleRepository,
  maintenanceCursors,
  occasions,
  readPostgresSavedBriefing,
  schedules,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreProfileOccasionCommandRepository,
  FirestoreScheduleRepository,
  readFirestoreSavedBriefing,
} from '@assistant/firestore';
import { calendarModule } from '@assistant/modules';
import * as persistenceExports from '@assistant/persistence';
import {
  briefingCursorName,
  DAILY_BRIEFING,
  notificationLeg,
  ownerLocalDay,
  type Records,
  readBriefingWatchdogRecord,
  scheduledBriefingIdentity,
  WEEKLY_REVIEW_SCHEDULE,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { postOwnerNoticeWithDecisionFence } from '../../../packages/core/src/chat.js';
import { decodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { ensureWeeklyReviewSchedule } from './awareness-schedule.js';
import { buildDeps, composeFirestoreAgent } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { birthdayReplay, birthdayReplayCase } from './proactive-replay-cases.js';
import { type ReplayTick, scoreReplayCase, writeReplayEvidence } from './proactive-replay-score.js';

vi.mock('../../../packages/core/src/chat.js', async (original) => {
  const chat = await original<typeof import('../../../packages/core/src/chat.js')>();
  return {
    ...chat,
    postOwnerNoticeWithDecisionFence: vi.fn(chat.postOwnerNoticeWithDecisionFence),
  };
});

const zone = 'America/Los_Angeles';
const relative = 'Fixture Grandparent';
const birthday = '2031-12-15';
const stageKinds = {
  ship: 'gift-ship-by',
  prepare: 'birthday-preparation',
  wish: 'birthday-wish',
} as const;
const stageFields = {
  ship: 'shipReminderOccurrence',
  prepare: 'preparationReminderOccurrence',
  wish: 'wishReminderOccurrence',
} as const;
type Stage = keyof typeof stageKinds;
type StoredBirthday = Records['occasions'] &
  Partial<Record<(typeof stageFields)[Stage], string | null>> & {
    shippingLeadDays?: number | null;
  };
const shippingLeadRevision = (
  persistenceExports as { shippingLeadRevision?: (row: StoredBirthday) => string }
).shippingLeadRevision;

const expectedItem = {
  ship: {
    title: `Ship by December 1 · ${relative}’s birthday`,
    detail: 'If you’re sending a gift, aim to ship today based on your saved shipping lead.',
  },
  prepare: {
    title: `${relative}’s birthday is tomorrow`,
    detail: 'Get a birthday card ready if you’d like.',
  },
  wish: {
    title: `${relative}’s birthday`,
    detail: 'Wish them a happy birthday today.',
  },
};

type SavedItem = {
  title: string;
  detail?: string;
  source?: { occasionId?: string; occurrence?: string; due?: string; key?: string };
  ranked?: { occasionId: string; stage: string; occurrence: string; due: string };
};
const cardItems = (parts: unknown) =>
  (
    parts as Array<{
      type: string;
      data?: {
        sections?: Array<{ items?: SavedItem[] }>;
        kind?: string;
        title?: string;
        summary?: string;
        occasionReminder?: SavedItem['ranked'];
      };
    }> | null
  )?.flatMap<SavedItem>(({ type, data }) =>
    type !== 'data-card'
      ? []
      : data?.kind === 'proactive-alert' && data.title && data.occasionReminder
        ? [{ title: data.title, detail: data.summary, ranked: data.occasionReminder }]
        : (data?.sections ?? []).flatMap(({ items }) => items ?? []),
  ) ?? [];

const stageFor = ({ title }: SavedItem): Stage =>
  title.startsWith('Ship by ') ? 'ship' : title.endsWith(' is tomorrow') ? 'prepare' : 'wish';

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `replays S02 through weekly and daily schedules on ${driver}`,
    async () => {
      let now = new Date('2031-11-30T01:00:00Z');
      const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const store = driver === 'firestore' ? emulatorStore(() => now) : null;
      try {
        vi.stubEnv('ASSISTANT_MODULES', 'calendar');
        vi.stubEnv('GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED', 'false');
        vi.stubEnv('GOOGLE_HOUSEHOLD_CONSENT_PREVIEW_ENABLED', 'false');
        vi.stubEnv('GOOGLE_ON_CALL_ROTA_PREVIEW_ENABLED', 'false');
        resetConfigForTest();
        const ownerId = sql ? await assertPostgresInstallationOwner(sql.db) : randomUUID();
        if (sql) {
          await sql.db.update(agents).set({ timezone: zone }).where(eq(agents.id, ownerId));
          await sql.db.update(schedules).set({ enabled: false });
        }
        if (store) {
          await store.doc('agents', ownerId).set({
            id: ownerId,
            name: 'Synthetic benchmark owner',
            email: 'owner@example.invalid',
            timezone: zone,
            createdAt: now,
            updatedAt: now,
          });
          await ensureWeeklyReviewSchedule(store, ownerId, now);
        }
        const embedding = {
          provider: 'openai',
          model: 'text-embedding-3-small',
          dimensions: 1536,
          revision: '1',
        };
        const agent = store
          ? composeFirestoreAgent(
              loadConfig({
                ...process.env,
                PERSISTENCE_DRIVER: 'firestore',
                ASSISTANT_WORKSPACE_ID: store.installationId,
                FIRESTORE_AGENT_ID: ownerId,
                FIRESTORE_EMBEDDING_SPACE: JSON.stringify(embedding),
                GCP_PROJECT: 'demo-assistant-test',
                QUEUE_DRIVER: 'local',
              }),
            )
          : buildDeps();
        const persistence = sql
          ? createPostgresExecutionPersistence(sql.db)
          : store && createFirestoreExecutionPersistence(store, ownerId, embedding);
        const chat = sql
          ? createPostgresApplicationChatPersistence(sql.db)
          : store && new FirestoreApplicationChatPersistence(store, ownerId);
        const repo = sql
          ? createPostgresScheduleRepository(sql.db)
          : store && new FirestoreScheduleRepository(store);
        const writer = sql
          ? createPostgresFamilyOccasionWriter(sql.db, ownerId)
          : store && new FirestoreProfileOccasionCommandRepository(store, ownerId);
        if (!persistence || !chat || !repo || !writer) throw new Error('Missing isolated adapters');

        const primary = agent.modules.requireExports(calendarModule);
        vi.spyOn(primary, 'configured').mockReturnValue(true);
        let calendarReads = 0;
        vi.spyOn(primary, 'api').mockImplementation(async (url) => {
          const path = new URL(url).pathname;
          if (path.endsWith('/users/me/calendarList'))
            return {
              items: [
                {
                  id: 'synthetic-primary',
                  summary: 'Synthetic primary',
                  primary: true,
                  accessRole: 'owner',
                  dataOwner: agent.config.ASSISTANT_EMAIL,
                },
              ],
            };
          if (!path.endsWith('/calendars/synthetic-primary/events'))
            throw new Error('Unexpected synthetic calendar request');
          calendarReads++;
          return { items: [] };
        });
        const push = vi.fn(async () => notificationLeg('phone', 'delivered'));
        const runtime = {
          ...agent,
          ...(sql ? { db: sql.db } : {}),
          ...(store ? { firestoreStore: store } : {}),
          persistence,
          outOfBandNotifier: { notifyOwner: push, notifyApprovals: push },
        };
        vi.spyOn(agent.router, 'object').mockImplementation(
          async () =>
            ({
              ok: true,
              modelId: 'synthetic',
              object: { lead: 'Your morning briefing' },
            }) as never,
        );
        vi.useFakeTimers({ toFake: ['Date'] });
        const setClock = (time: string) => {
          now = new Date(time);
          vi.setSystemTime(now);
        };
        setClock(now.toISOString());
        const seed = async (
          name: string,
          month: number,
          day: number,
          lead: number | null,
          confirmed = true,
        ) => {
          const contact = { id: randomUUID(), name, trust: 'known', relationship: 'grandparent' };
          const row = {
            id: randomUUID(),
            agentId: ownerId,
            contactId: contact.id,
            kind: 'birthday',
            month,
            day,
            year: 1942,
            recurrence: 'annual',
            label: '',
            notes: '',
            leadDays: 0,
            shippingLeadDays: lead,
            quarantined: false,
            deceased: false,
            ownerConfirmed: confirmed,
            originTrust: confirmed ? 'owner' : 'assistant',
            source: 'profile',
            createdAt: now,
            updatedAt: now,
          };
          if (sql) {
            await sql.db.insert(contacts).values(contact);
            await sql.db.insert(occasions).values(row);
          } else if (store) {
            await store.doc('contacts', contact.id).set(contact);
            await store.doc('occasions', row.id).set(row);
          }
          return row;
        };
        const readOccasion = async (id: string): Promise<StoredBirthday | undefined> =>
          sql
            ? (await sql.db.select().from(occasions).where(eq(occasions.id, id)))[0]
            : store
              ? decodeRecord<Records['occasions'] | undefined>(
                  (await store.doc('occasions', id).get()).data(),
                )
              : undefined;
        const change = async (id: string, fields: Partial<Records['occasions']>) => {
          if (sql) await sql.db.update(occasions).set(fields).where(eq(occasions.id, id));
          else await store?.doc('occasions', id).update(fields);
        };
        const readMessages = async (taskId: string) => {
          const { conversations } = await chat.listConversations(ownerId, { archived: false });
          return (await Promise.all(conversations.map(({ id }) => chat.listMessages(ownerId, id))))
            .flatMap((page) => page?.messages ?? [])
            .filter((message) => message.taskId === taskId);
        };
        const weeklyCursor = `weekly-review-v1:${ownerId}`;
        const readWeekly = async () => {
          const cursor = sql
            ? (
                await sql.db
                  .select()
                  .from(maintenanceCursors)
                  .where(eq(maintenanceCursors.name, weeklyCursor))
              )[0]?.cursor
            : (await store?.doc('maintenanceCursors', weeklyCursor).get())?.get('cursor');
          return JSON.parse(cursor ?? 'null') as {
            week: string;
            messageId: string | null;
            delivered: string[];
          } | null;
        };
        const checkpoints = (row: StoredBirthday | undefined) =>
          Object.fromEntries(
            Object.entries(stageFields).map(([stage, field]) => [stage, row?.[field] ?? null]),
          );
        const saved = await seed(relative, 12, 15, null);
        const beforeLead = await readOccasion(saved.id);
        if (!beforeLead) throw new Error('Missing saved birthday');
        if (shippingLeadRevision) {
          const choice = {
            kind: 'birthday' as const,
            contactId: saved.contactId,
            occasionId: saved.id,
            expected: shippingLeadRevision(beforeLead),
            shippingLeadDays: 14,
          };
          expect(await Reflect.apply(writer.confirmFamilyOccasion, writer, [choice])).toMatchObject(
            {
              id: saved.id,
              shippingLeadDays: 14,
              leadDays: 0,
            },
          );
        }
        const source = await readOccasion(saved.id);
        if (!source) throw new Error('Missing confirmed birthday');
        expect(source).toMatchObject({
          year: 1942,
          month: 12,
          day: 15,
          ownerConfirmed: true,
        });
        const weekly = await repo.getByName(ownerId, WEEKLY_REVIEW_SCHEDULE.name);
        if (!weekly) throw new Error('Missing ordinary weekly schedule');
        if (sql) expect(await repo.setOwnerEnabled(ownerId, weekly.id, true)).toBe(true);
        expect(await runDueSchedules(repo, zone, { now })).toEqual([]);
        const queue = async (at: string, name: string, scheduleId: string) => {
          setClock(at);
          const results = await runDueSchedules(repo, zone, { now });
          const [due] = results.filter(({ schedule }) => schedule === name);
          if (!due) throw new Error(`Missing scheduled occurrence for ${name} at ${at}`);
          const task = await persistence.executionContext.getTask(ownerId, due.taskId);
          if (!task) throw new Error('Missing persisted scheduled task');
          expect(task.externalEventId).toBe(`schedule:${scheduleId}:${at}`);
          return task;
        };
        const tick = (name: string): ReplayTick => ({
          name,
          elapsedMinutes: 0,
          candidates: null,
          selected: null,
          reason: null,
          moments: [],
          ownerNotices: 0,
          pushSinkCalls: 0,
          pushAcknowledged: false,
        });
        const ticks: ReplayTick[] = [];
        const run = (task: Records['tasks']) =>
          executeTask(
            executorDeps(runtime, () => now),
            task.id,
          );
        const weeklyTask = await queue(birthdayReplay.weekly.at, weekly.name, weekly.id);
        const beforeWeekly = push.mock.calls.length;
        const weeklyRun = await run(weeklyTask);
        const decision = await readWeekly();
        const weeklyMessages = await readMessages(weeklyTask.id);
        const weeklyItems = weeklyMessages.flatMap((message) =>
          cardItems(message.parts)
            .filter((item) => /\bbirthday\b/i.test(item.title))
            .map((item) => ({
              kind: stageKinds[stageFor(item)],
              exactSource:
                item.source?.occasionId === saved.id &&
                item.source?.occurrence === birthday &&
                item.source?.key !== undefined &&
                (decision?.delivered.includes(item.source.key) ?? false),
              groundedCard:
                item.title === expectedItem.ship.title && item.source?.due === '2031-12-01',
              durableCard: decision?.week === '2031-12-01' && decision.messageId === message.id,
              elapsedMinutes: (+message.createdAt - Date.parse(birthdayReplay.weekly.at)) / 60_000,
            })),
        );
        ticks.push({
          ...tick(birthdayReplay.weekly.tick),
          ownerNotices: weeklyMessages.length,
          pushSinkCalls: push.mock.calls.length - beforeWeekly,
          pushAcknowledged: push.mock.calls.length > beforeWeekly,
          weeklyReview: {
            channel: 'stack',
            outcome: weeklyRun.outcome,
            detail: weeklyRun.detail ?? null,
            occurrenceAt: birthdayReplay.weekly.at,
            executedAt: now.toISOString(),
            cursorWeek: decision?.week ?? null,
            cards: weeklyItems,
          },
        });
        expect(weeklyRun.outcome).toBe('done');
        expect(decision?.week).toBe('2031-12-01');
        await repo.setOwnerEnabled(ownerId, weekly.id, false);

        const daily = await repo.ensure({
          agentId: ownerId,
          name: DAILY_BRIEFING,
          cron: '45 7 * * *',
          taskTemplate: { type: 'scheduled', job: 'briefing.compose', budgetUsdLimit: '0.10' },
          nextRunAt: null,
        });
        expect(await repo.setOwnerEnabled(ownerId, daily.id, true)).toBe(true);
        expect(await runDueSchedules(repo, zone, { now })).toEqual([]);
        const readPublication = (taskId: string) =>
          sql
            ? readPostgresSavedBriefing(sql.db, ownerId, taskId)
            : store
              ? readFirestoreSavedBriefing(store, ownerId, taskId)
              : Promise.resolve(null);
        const dailyCursorName = briefingCursorName(ownerId, daily.id);
        const readDailyCheckpoint = async () => {
          const raw = sql
            ? (
                await sql.db
                  .select()
                  .from(maintenanceCursors)
                  .where(eq(maintenanceCursors.name, dailyCursorName))
              )[0]?.cursor
            : (await store?.doc('maintenanceCursors', dailyCursorName).get())?.get('cursor');
          return readBriefingWatchdogRecord(raw);
        };
        const controls: Record<string, unknown> = {};
        const dailyRun = async (
          task: Records['tasks'],
          name: string,
          at: string,
          reason: string | null = null,
        ) => {
          const readBefore = calendarReads;
          const pushBefore = push.mock.calls.length;
          const before = checkpoints(await readOccasion(saved.id));
          const result = await run(task);
          const reopened = await persistence.executionContext.getTask(ownerId, task.id);
          const publication = await readPublication(task.id);
          const checkpoint = await readDailyCheckpoint();
          const matchingCheckpoint =
            checkpoint?.taskId === task.id &&
            checkpoint.agentId === ownerId &&
            checkpoint.scheduleId === daily.id &&
            checkpoint.outcome.kind === 'delivered' &&
            checkpoint.outcome.messageId === publication?.messageId
              ? checkpoint
              : null;
          const notices = await readMessages(task.id);
          const after = checkpoints(await readOccasion(saved.id));
          const items = notices.flatMap((message) =>
            cardItems(message.parts)
              .filter(({ title }) => /\bbirthday\b/i.test(title))
              .map((item) => ({ message, item, stage: stageFor(item) })),
          );
          const cards = items.map(({ message, item, stage }) => ({
            kind: stageKinds[stage],
            exactSource:
              item.title.includes(relative) &&
              (!item.ranked ||
                (item.ranked.occasionId === saved.id &&
                  item.ranked.occurrence === birthday &&
                  item.ranked.stage === stage &&
                  item.ranked.due === ownerLocalDay(zone, new Date(at)))) &&
              before[stage] !== birthday &&
              after[stage] === birthday,
            groundedCard:
              item.title === expectedItem[stage].title &&
              item.detail === expectedItem[stage].detail,
            durableCard: matchingCheckpoint !== null && message.id === publication?.messageId,
            // PostgreSQL message rows use the database wall clock even during a replay.
            elapsedMinutes: ((matchingCheckpoint?.recordedAtMs ?? NaN) - Date.parse(at)) / 60_000,
          }));
          const pushCalls = push.mock.calls.length - pushBefore;
          const observation: ReplayTick = {
            ...tick(name),
            reason,
            // Every saved notice on this birthday-only task is an observed delivery.
            // Extra headlines have no stage or source credit.
            ownerNotices: notices.length,
            pushSinkCalls: pushCalls,
            pushAcknowledged: pushCalls > 0,
            briefing: {
              outcome: publication ? 'delivered' : null,
              occurrenceAt: at,
              detail: result.detail,
              taskId: task.id,
              messageIds: notices.map(({ id }) => id),
              cards,
            },
          };
          ticks.push(observation);
          const receipt = {
            taskId: task.id,
            occurrence: task.externalEventId,
            trigger: task.trigger,
            execution: result,
            status: reopened?.status,
            publication,
            checkpoint,
            before,
            after,
            calendarReads: calendarReads - readBefore,
            pushCalls,
            notices,
          };
          return receipt;
        };
        const dailyReceipts: Array<Awaited<ReturnType<typeof dailyRun>>> = [];
        const noLead = await seed('Fixture No Lead', 12, 15, null);
        const pending = await seed('Fixture Unconfirmed', 12, 15, 14, false);
        for (const { at, tick: name } of [
          birthdayReplay.dailyShip,
          birthdayReplay.prepare,
          birthdayReplay.wish,
        ]) {
          const task = await queue(at, daily.name, daily.id);
          expect(scheduledBriefingIdentity(task)).toEqual({
            scheduleId: daily.id,
            agentId: ownerId,
            taskId: task.id,
          });
          const receipt = await dailyRun(task, name, at);
          dailyReceipts.push(receipt);
          expect(receipt.status).toBe('done');
          expect(receipt.calendarReads).toBeGreaterThan(0);
          if (name === birthdayReplay.dailyShip.tick) {
            for (const [row, name, reason] of [
              [noLead, 'missing shipping lead', 'lead unavailable'],
              [pending, 'unconfirmed birthday', 'authority unavailable'],
            ] as const) {
              const original = await readOccasion(row.id);
              const leaked = receipt.notices.filter(({ parts }) =>
                cardItems(parts).some(({ title }) =>
                  title.includes(row.id === noLead.id ? 'Fixture No Lead' : 'Fixture Unconfirmed'),
                ),
              );
              const ship = original?.shipReminderOccurrence ?? null;
              ticks.push({
                ...tick(name),
                reason,
                ownerNotices: Math.max(leaked.length, Number(ship !== null)),
              });
              controls[name] = { ship, savedMessages: leaked.map(({ id }) => id) };
              await change(row.id, { quarantined: true });
            }
          }
          if (name === birthdayReplay.prepare.tick) {
            const retryPushes = push.mock.calls.length;
            const before = await readMessages(task.id);
            const rerun = await run(task);
            const scheduler = await runDueSchedules(repo, zone, { now });
            const after = await readMessages(task.id);
            const extra = after.filter(({ id }) => !before.some((message) => message.id === id));
            ticks.push({
              ...tick('same-task and scheduler retry'),
              reason: 'already executed',
              ownerNotices: extra.length + scheduler.length,
              pushSinkCalls: push.mock.calls.length - retryPushes,
            });
            controls.retry = {
              rerun,
              scheduler,
              before: before.map(({ id }) => id),
              after: after.map(({ id }) => id),
            };
            const competing = (
              await persistence.tasks.createTask({
                agentId: ownerId,
                type: 'scheduled',
                trust: 'assistant',
                trigger: task.trigger,
              })
            ).task;
            dailyReceipts.push(
              await dailyRun(
                competing,
                'competing preparation retry',
                at,
                'stage already published',
              ),
            );
            setClock('2031-12-15T02:00:00.000Z');
            const weeklyDisabled = await repo.getByName(ownerId, weekly.name);
            const tasks = await runDueSchedules(repo, zone, { now });
            const weeklyReadback = await readWeekly();
            expect(weeklyDisabled?.enabled).toBe(false);
            ticks.push({
              ...tick('disabled weekly review'),
              reason: 'schedule disabled',
              ownerNotices: tasks.length + Number(weeklyReadback?.week !== decision?.week),
            });
            controls.disabledWeekly = {
              enabled: weeklyDisabled?.enabled,
              tasks,
              cursor: weeklyReadback,
            };
          }
        }

        const corrected = await seed('Fixture Changed Date', 1, 15, 14);
        const withdrawn = await seed('Fixture Withdrawn', 1, 15, 14);
        const controlAt = '2032-01-01T15:45:00.000Z';
        const controlTask = await queue(controlAt, daily.name, daily.id);
        const writerBoundary = vi.mocked(postOwnerNoticeWithDecisionFence);
        const publish = writerBoundary.getMockImplementation();
        if (!publish) throw new Error('Missing normal briefing publisher');
        let withdrawnAtPublication = false;
        writerBoundary.mockImplementationOnce(async (publisher, input) => {
          expect(input.taskId).toBe(controlTask.id);
          expect(input.birthdayReminders?.map(({ occasionId }) => occasionId)).toEqual(
            expect.arrayContaining([corrected.id, withdrawn.id]),
          );
          await change(corrected.id, { day: 16, updatedAt: now });
          await change(withdrawn.id, {
            ownerConfirmed: false,
            originTrust: 'assistant',
            updatedAt: now,
          });
          const result = await publish(publisher, input);
          expect(result).toMatchObject({
            status: 'stale',
            inactiveBirthdayReminderKeys: expect.arrayContaining([
              `${corrected.id}:2032-01-15:ship`,
              `${withdrawn.id}:2032-01-15:ship`,
            ]),
          });
          withdrawnAtPublication = true;
          return result;
        });
        dailyReceipts.push(
          await dailyRun(
            controlTask,
            'date correction and withdrawal',
            controlAt,
            'authority or date changed',
          ),
        );
        expect(withdrawnAtPublication).toBe(true);
        controls.correctionAppliedAtPublication = withdrawnAtPublication;
        const correctedReadback = await readOccasion(corrected.id);
        const withdrawnReadback = await readOccasion(withdrawn.id);
        controls.correction = { correctedReadback, withdrawnReadback };
        expect(correctedReadback).toMatchObject({ day: 16 });
        expect(withdrawnReadback).toMatchObject({ ownerConfirmed: false });
        const last = ticks.at(-1);
        if (!last) throw new Error('Missing correction observation');
        last.ownerNotices = Math.max(
          last.ownerNotices,
          [correctedReadback, withdrawnReadback].filter((row) => row?.shipReminderOccurrence)
            .length,
        );

        expect(await repo.setOwnerEnabled(ownerId, daily.id, false)).toBe(true);
        setClock('2032-01-02T15:45:00.000Z');
        const disabled = await repo.getByName(ownerId, daily.name);
        const unexpected = await runDueSchedules(repo, zone, { now });
        controls.disabled = { enabled: disabled?.enabled, tasks: unexpected };
        expect(disabled?.enabled).toBe(false);
        ticks.push({
          ...tick('disabled briefing'),
          reason: 'schedule disabled',
          ownerNotices: unexpected.length,
        });
        const publishedIds = dailyReceipts.flatMap(({ publication }) =>
          publication ? [publication.messageId] : [],
        );
        const savedBirthday = await readOccasion(saved.id);
        const sourceEvidence = {
          ageOnBirthday: 2031 - (source.year ?? 2031),
          shippingLeadDays: shippingLeadRevision ? (source.shippingLeadDays ?? null) : null,
          shippingLeadSupported: Boolean(shippingLeadRevision),
          ownerConfirmed: source.ownerConfirmed,
          distinctDailyMessages: publishedIds.length === new Set(publishedIds).size,
          birthDate: '1942-12-15',
          occasionId: saved.id,
          shippingDeadline: '2031-12-01',
          weekly: JSON.stringify({
            execution: weeklyRun,
            scheduleId: weekly.id,
            taskId: weeklyTask.id,
            occurrence: weeklyTask.externalEventId,
            trigger: weeklyTask.trigger,
            decision,
            messages: weeklyMessages,
          }),
          daily: JSON.stringify(dailyReceipts),
          checkpoints: JSON.stringify(checkpoints(savedBirthday)),
          controls: JSON.stringify(controls),
        };
        writeReplayEvidence(
          driver,
          [scoreReplayCase(birthdayReplayCase, ticks, sourceEvidence)],
          'birthday',
        );

        // Weekly planning and the due-day Stack reminder are separate product stages.
        const productContract = scoreReplayCase(
          {
            ...birthdayReplayCase,
            ticks: {
              ...birthdayReplayCase.ticks,
              [birthdayReplay.dailyShip.tick]: {
                deliveries: 1,
                kind: 'gift-ship-by',
                channel: 'stack',
                earliestMinutes: 0,
                latestMinutes: 0,
              },
            },
          },
          ticks,
          sourceEvidence,
        );
        expect(productContract.findings).toEqual([]);
        expect(productContract).toMatchObject({
          passed: true,
          expected: 4,
          delivered: 4,
          matched: 4,
          quietViolations: 0,
        });

        const output = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
        if (output !== undefined) {
          const evidence = {
            expected: productContract.expected,
            delivered: productContract.delivered,
            matched: productContract.matched,
            shippingDeadline: sourceEvidence.shippingDeadline,
            birthdayOccurrence: birthday,
            shippingLeadDays: sourceEvidence.shippingLeadDays,
            quietChecks: productContract.quietChecks,
            deliveries: ticks.flatMap((observation) => {
              const publication = observation.weeklyReview ?? observation.briefing;
              if (!publication?.cards?.length) return [];
              return [
                {
                  tick: observation.name,
                  scheduledAt: publication.occurrenceAt,
                  savedMessages: observation.ownerNotices,
                  pushCalls: observation.pushSinkCalls,
                  cards: publication.cards,
                },
              ];
            }),
          };
          writeFileSync(
            join(output, `${driver}-S02-contract.json`),
            `${JSON.stringify({ id: 'S02', driver, evidence }, null, 2)}\n`,
            { flag: 'wx' },
          );
        }
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
        vi.unstubAllEnvs();
        resetConfigForTest();
        await Promise.all([sql?.close(), store && disposeStore(store)]);
      }
    },
    120_000,
  );
}
