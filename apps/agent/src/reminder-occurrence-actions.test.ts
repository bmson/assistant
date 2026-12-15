import { randomUUID } from 'node:crypto';
import { pulseCardRatingsView, pulsePhoneHoldsView } from '@assistant/application/proactive-health';
import { reminderOccurrences } from '@assistant/application/reminder-occurrences';
import { claimTask, runDueSchedules } from '@assistant/core';
import {
  assertPostgresInstallationOwner,
  conversations,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  messages,
  postgresReminderOccurrenceActions,
  schedules,
} from '@assistant/db';
import { exportWorkspaceSnapshot } from '@assistant/db/workspace-migration';
import {
  createFirestoreExecutionPersistence,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  firestorePulseCardRatings,
  firestorePulsePhoneHoldClaims,
  firestoreReminderOccurrenceActions,
} from '@assistant/firestore';
import {
  type Records,
  type ReminderOccurrenceTarget,
  reminderFollowUpScheduleId,
  reminderOccurrenceOperation,
  reminderScheduleTemplate,
} from '@assistant/persistence';
import { and, eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { runCodeJob } from '../../../packages/core/src/memory/jobs.js';
import { decodeRecord, encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { importWorkspaceBundle } from '../../../packages/firestore/src/workspace-migration.js';
import { notifyOwnerByPush } from '../../../packages/modules/src/push/channel.js';
import { capturePush, replayAmbientSleepAdmission } from './capture-push.fixture.js';
import { policyGatedOutOfBand } from './deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const hour = 3_600_000;
const text = 'Check the fictional rehearsal booking.';
const space = { provider: 'synthetic', model: 'fixture', dimensions: 1536, revision: '1' };

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `settles an exact reminder occurrence, fixed wake and delivery race on ${driver}`,
    async () => {
      if (!process.env.ASSISTANT_TEST_TARGET_TOKEN) throw new Error('Disposable target required');
      let now = new Date('2026-12-20T12:00:00.000Z');
      const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const store = driver === 'firestore' ? emulatorStore(() => now) : null;
      const db = sql?.db;
      vi.useFakeTimers({ toFake: ['Date'] });
      function at(next: Date) {
        now = next;
        vi.setSystemTime(next);
      }
      at(now);
      try {
        const firestore = () => {
          if (!store) throw new Error('Missing store');
          return store;
        };
        const owner = db ? await assertPostgresInstallationOwner(db) : randomUUID();
        const chat = {
          id: randomUUID(),
          agentId: owner,
          channel: 'chat' as const,
          trust: 'owner' as const,
          title: 'Fictional schedule chat',
          isPrimary: true,
          createdAt: now,
          updatedAt: now,
        };
        if (db) {
          await db.update(schedules).set({ enabled: false });
          await db.insert(conversations).values(chat);
        } else {
          if (!store) throw new Error('Missing store');
          await store
            .doc('agents', owner)
            .set({ id: owner, name: 'Fictional owner', timezone: 'UTC' });
          await store.doc('conversations', chat.id).set(encodeRecord(chat));
        }

        const persistence = db
          ? createPostgresExecutionPersistence(db)
          : createFirestoreExecutionPersistence(firestore(), owner, space);
        const scheduler = db
          ? createPostgresScheduleRepository(db)
          : new FirestoreScheduleRepository(firestore());
        const actions = reminderOccurrences(
          db
            ? postgresReminderOccurrenceActions(db, () => now)
            : firestoreReminderOccurrenceActions(firestore()),
          owner,
        );
        const readSchedule = async (id: string) =>
          db
            ? (await db.select().from(schedules).where(eq(schedules.id, id)))[0]
            : decodeRecord<Records['schedules'] | undefined>(
                (await firestore().doc('schedules', id).get()).data(),
              );
        const readMessage = async (id: string) =>
          db
            ? (await db.select().from(messages).where(eq(messages.id, id)))[0]
            : decodeRecord<Records['messages'] | undefined>(
                (await firestore().doc('messages', id).get()).data(),
              );
        const notifications: Array<
          Parameters<NonNullable<Parameters<typeof runCodeJob>[0]['notifyOwner']>>[0]
        > = [];
        const pushes: string[] = [];
        const notifyOwner: NonNullable<Parameters<typeof runCodeJob>[0]['notifyOwner']> = async (
          input,
        ) => {
          const outcome = await notifyOwnerByPush(
            {
              owner: async () => ({ id: owner, name: 'Fictional owner', timezone: 'UTC' }),
              apns: capturePush(pushes),
              notificationOutbox: persistence.notificationOutbox,
              devices: {
                listActive: async () => [{ token: 'synthetic-reminder', environment: 'sandbox' }],
                invalidate: async () => {},
              },
              admitAmbientSleepWindow: replayAmbientSleepAdmission(
                persistence.nudgePolicy,
                { id: owner, timezone: 'UTC' },
                () => now,
              ),
            },
            input,
          );
          expect(outcome.legs).toEqual([{ channel: 'push', status: 'delivered' }]);
          return outcome;
        };
        const runtime = { db: (db ?? {}) as Db, router: {} as never, persistence, notifyOwner };
        const runTask = async (taskId: string, notify = notifyOwner) => {
          const task = await claimTask(persistence.tasks, taskId);
          if (!task) throw new Error('Missing scheduled task lease');
          return runCodeJob(
            {
              ...runtime,
              notifyOwner: (input) => {
                notifications.push(input);
                return notify(input);
              },
            },
            'reminder.notify',
            task,
          );
        };
        const due = () => runDueSchedules(scheduler, 'UTC', { now, isJobEnabled: () => true });
        async function parent(notify = notifyOwner) {
          const schedule = await scheduler.ensure({
            agentId: owner,
            name: `reminder:test-${randomUUID()}`,
            cron: '0 0 * * *',
            nextRunAt: now,
            taskTemplate: {
              type: 'scheduled',
              job: 'reminder.notify',
              reminderKind: 'recurring',
              reminderText: text,
              conversationId: chat.id,
            },
          });
          const [tick] = await due();
          if (!tick) throw new Error('Expected original scheduled occurrence');
          await runTask(tick.taskId, notify);
          const target = notifications.at(-1)?.savedMessageTarget;
          if (!target?.reminderOccurrenceActions)
            throw new Error('Expected committed actionable notification');
          const after = await readSchedule(schedule.id);
          return { target, schedule, after, taskId: tick.taskId };
        }
        const choice = (target: ReminderOccurrenceTarget, decision: 'snooze' | 'done') => ({
          decision,
          operationId: reminderOccurrenceOperation(target, decision),
        });

        const a = await parent();
        const chatTarget = { ...a.target, cardId: `reminder-fired:${a.taskId}` };
        const snooze = choice(a.target, 'snooze');
        const done = choice(a.target, 'done');
        const payload = JSON.parse(pushes.at(-1) ?? '{}');
        expect(payload).toMatchObject({
          aps: { category: 'ASSISTANT_REMINDER_OCCURRENCE' },
          agentId: owner,
          conversationId: chat.id,
          messageId: a.target.messageId,
          reminderSnoozeOperationId: snooze.operationId,
          reminderDoneOperationId: done.operationId,
        });
        expect(await actions.decide({ ...a.target, agentId: randomUUID() }, snooze)).toBeNull();
        expect(await actions.decide({ ...a.target, messageId: randomUUID() }, snooze)).toBeNull();
        expect(
          await actions.decide(a.target, { ...snooze, operationId: done.operationId }),
        ).toBeNull();
        if (store) {
          expect(await actions.state(chatTarget)).toEqual({ status: 'open' });
          const wrongCard = { ...chatTarget, cardId: `reminder-fired:${randomUUID()}` };
          expect(await actions.state(wrongCard)).toBeNull();
          expect(await actions.decide(wrongCard, done)).toBeNull();
          expect(await actions.state({ ...chatTarget, agentId: randomUUID() })).toBeNull();
          const repository = new FirestorePulseCardRatingRepository(store);
          const notUseful = {
            verdict: 'not_useful',
            expectedRevision: 0,
            operationId: randomUUID(),
            reason: 'not_relevant',
          } as const;
          const target = {
            agentId: owner,
            messageId: a.target.messageId,
            conversationId: chat.id,
            cardId: chatTarget.cardId,
          };
          expect((await readMessage(target.messageId))?.parts).toContainEqual(
            expect.objectContaining({
              data: expect.objectContaining({ id: target.cardId, pulseRatingAvailable: true }),
            }),
          );
          await expect(repository.rating(target)).resolves.toMatchObject({
            receipt: { verdict: null, revision: 0 },
          });
          const deliveredAt = now;
          at(new Date(+deliveredAt + 10));
          const [rated, repeat] = await Promise.all([
            repository.rating(target, notUseful),
            repository.rating(target, notUseful),
          ]);
          expect(rated).toMatchObject({
            receipt: { verdict: 'not_useful', revision: 1 },
            conflict: false,
            feedback: { reason: notUseful.reason, operationId: notUseful.operationId },
          });
          expect(repeat).toEqual(rated);
          await expect(
            repository.rating({ ...target, cardId: wrongCard.cardId }, notUseful),
          ).resolves.toBeNull();
          await expect(
            repository.rating({ ...target, agentId: randomUUID() }, notUseful),
          ).resolves.toBeNull();
          const readRatings = firestorePulseCardRatings(store);
          expect(await pulseCardRatingsView(readRatings, owner, now)).toContainEqual({
            label: 'Scheduled reminders',
            eligible: 1,
            rated: 0,
            useful: 0,
          });
          expect(await pulseCardRatingsView(readRatings, owner, new Date(+now + 1))).toContainEqual(
            {
              label: 'Scheduled reminders',
              eligible: 1,
              rated: 1,
              useful: 0,
            },
          );

          at(deliveredAt);

          // A similarly shaped message or a binding copied to an unrelated ID has no delivery.
          const decoy = randomUUID();
          const saved = await readMessage(target.messageId);
          await store.doc('messages', decoy).set(encodeRecord({ ...saved, id: decoy }));
          const savedRating = await store.doc('pulseCardRatings', target.messageId).get();
          await store
            .doc('pulseCardRatings', decoy)
            .set({ ...savedRating.data(), messageId: decoy });
          await expect(repository.rating({ ...target, messageId: decoy })).resolves.toBeNull();
          await store.doc('pulseCardRatings', decoy).delete();
          await store.doc('messages', decoy).delete();
        }
        const [first, duplicate] = await Promise.all([
          actions.decide(a.target, snooze),
          actions.decide(a.target, snooze),
        ]);
        const wake = new Date(+now + hour);
        expect(first).toMatchObject({ wakeAt: wake.toISOString() });
        expect(duplicate).toEqual(first);
        if (store)
          expect(await actions.state(chatTarget)).toEqual({
            status: 'snoozed',
            wakeAt: wake.toISOString(),
          });
        const child = await readSchedule(reminderFollowUpScheduleId(a.target));
        expect(child?.nextRunAt).toEqual(wake);
        expect(child?.taskTemplate).toMatchObject({ reminderText: 'Snoozed reminder' });
        expect(JSON.stringify(child?.taskTemplate)).not.toContain(text);
        expect(await readSchedule(a.schedule.id)).toEqual(a.after);
        at(wake);
        const [queued] = await due();
        if (!queued) throw new Error('Expected only the one snoozed follow-up');
        const alreadyRunning = await claimTask(persistence.tasks, queued.taskId);
        if (!alreadyRunning) throw new Error('Expected a live follow-up lease before Done');
        const before = pushes.length;
        const completion = await actions.decide(chatTarget, done);
        expect(completion).toMatchObject({ decision: 'done', wakeAt: null });
        expect(await actions.decide(a.target, done)).toEqual(completion);
        if (store) expect(await actions.state(chatTarget)).toEqual({ status: 'done' });
        await runCodeJob(runtime, 'reminder.notify', alreadyRunning);
        expect(pushes).toHaveLength(before);
        expect(await actions.decide(a.target, snooze)).toEqual(first);
        expect(await actions.read(a.target, snooze.operationId)).toEqual(first);
        expect(await readSchedule(a.schedule.id)).toEqual(a.after);

        const b = await parent();
        const bSnooze = choice(b.target, 'snooze');
        const later = await actions.decide(b.target, bSnooze);
        expect(later).toMatchObject({ wakeAt: new Date(+now + hour).toISOString() });
        at(new Date(+now + hour));
        const [woke] = await due();
        if (!woke) throw new Error('Expected one successful follow-up');
        await runTask(woke.taskId);
        const followUp = notifications.at(-1)?.savedMessageTarget;
        if (!followUp) throw new Error('Missing exact follow-up target');
        const followUpCard = { ...followUp, cardId: `reminder-fired:${woke.taskId}` };
        const followUpDone = choice(followUp, 'done');
        const followUpPayload = JSON.parse(pushes.at(-1) ?? '{}');
        expect(followUp.messageId).not.toBe(b.target.messageId);
        expect(followUpPayload).toMatchObject({
          aps: { category: 'ASSISTANT_REMINDER_FOLLOW_UP', alert: { body: text } },
          agentId: owner,
          conversationId: chat.id,
          messageId: followUp.messageId,
          messageKind: 'reminder',
          reminderDoneOperationId: followUpDone.operationId,
        });
        expect(followUpPayload).not.toHaveProperty('reminderSnoozeOperationId');
        const deliveredFollowUp = await readSchedule(reminderFollowUpScheduleId(b.target));
        expect(await readMessage(followUp.messageId)).toMatchObject({
          taskId: woke.taskId,
          text,
        });
        if (store) {
          expect(await actions.state(followUpCard)).toEqual({ status: 'done-only' });
          expect(await actions.state({ ...followUpCard, agentId: randomUUID() })).toBeNull();
          expect(await actions.state({ ...followUpCard, cardId: chatTarget.cardId })).toBeNull();
        }
        expect(await actions.read(followUp, followUpDone.operationId)).toBeNull();
        expect(await actions.decide(followUpCard, choice(followUp, 'snooze'))).toBeNull();
        expect(await actions.decide(followUp, choice(b.target, 'done'))).toBeNull();
        expect(
          await actions.decide({ ...followUp, conversationId: randomUUID() }, followUpDone),
        ).toBeNull();
        expect(
          await actions.decide({ ...followUp, agentId: randomUUID() }, followUpDone),
        ).toBeNull();
        expect(
          await actions.decide({ ...followUp, cardId: `reminder-fired:${a.taskId}` }, followUpDone),
        ).toBeNull();
        expect(await actions.decide(b.target, choice(b.target, 'done'))).toBeNull();
        if (store) expect(await actions.state(b.target)).toEqual({ status: 'follow-up-sent' });
        expect(await actions.read(b.target, bSnooze.operationId)).toEqual(later);
        const parentBeforeDone = await readMessage(b.target.messageId);
        const neighborBeforeDone = await readMessage(a.target.messageId);
        const setParentVisibility = async (hiddenAt: Date | null) => {
          if (db)
            await db.update(messages).set({ hiddenAt }).where(eq(messages.id, b.target.messageId));
          else await firestore().doc('messages', b.target.messageId).update({ hiddenAt });
        };
        await setParentVisibility(now);
        if (store) expect(await actions.state(followUpCard)).toBeNull();
        expect(await actions.decide(followUpCard, followUpDone)).toBeNull();
        await setParentVisibility(null);

        const originalSchedule = b.after;
        if (!originalSchedule) throw new Error('Missing original reminder schedule');
        const setOriginalTemplate = async (taskTemplate: Records['schedules']['taskTemplate']) => {
          if (db)
            await db.update(schedules).set({ taskTemplate }).where(eq(schedules.id, b.schedule.id));
          else
            await firestore()
              .doc('schedules', b.schedule.id)
              .update(encodeRecord({ taskTemplate }));
        };
        await setOriginalTemplate({
          ...reminderScheduleTemplate(originalSchedule.taskTemplate),
          reminderCancelledAt: now.toISOString(),
        });
        if (store) expect(await actions.state(followUpCard)).toBeNull();
        expect(await actions.decide(followUpCard, followUpDone)).toBeNull();
        await setOriginalTemplate(originalSchedule.taskTemplate);

        const [childDone, replayed] = await Promise.all([
          actions.decide(followUpCard, followUpDone),
          actions.decide(followUp, followUpDone),
        ]);
        expect(childDone).toMatchObject({
          ...followUpDone,
          wakeAt: null,
          followUpScheduleId: null,
        });
        expect(replayed).toEqual(childDone);
        expect(await actions.read(followUp, followUpDone.operationId)).toEqual(childDone);
        expect(await actions.read(b.target, followUpDone.operationId)).toBeNull();
        expect(await readMessage(b.target.messageId)).toEqual(parentBeforeDone);
        expect(await readMessage(a.target.messageId)).toEqual(neighborBeforeDone);
        expect(await readSchedule(b.schedule.id)).toEqual(b.after);
        expect(await readSchedule(reminderFollowUpScheduleId(b.target))).toEqual(deliveredFollowUp);
        expect(await readSchedule(reminderFollowUpScheduleId(followUp))).toBeUndefined();
        if (store) {
          expect(await actions.state(b.target)).toEqual({ status: 'follow-up-sent' });
          expect(await actions.state(followUpCard)).toEqual({ status: 'done' });
        }
        if (sql && process.env.FIRESTORE_EMULATOR_HOST) {
          const imported = emulatorStore(() => now);
          try {
            const target = {
              projectId: 'demo-assistant-test',
              databaseId: '(default)',
              installationId: imported.installationId,
            };
            const bundle = await exportWorkspaceSnapshot({
              databaseUrl: sql.databaseUrl,
              agentId: owner,
              target,
              tables: ['agents', 'conversations', 'tasks', 'messages', 'schedules'],
            });
            await importWorkspaceBundle(imported, bundle, {
              sourceAgentId: owner,
              target,
              mode: 'write',
            });
            await expect(
              firestoreReminderOccurrenceActions(imported).read(b.target, bSnooze.operationId),
            ).resolves.toEqual(later);
            await expect(
              firestoreReminderOccurrenceActions(imported).read(followUp, followUpDone.operationId),
            ).resolves.toEqual(childDone);
            expect((await imported.collection('reminderDeliveries').get()).size).toBe(0);
          } finally {
            await disposeStore(imported);
          }
        }

        const c = await parent();
        const cChoice = choice(c.target, 'snooze');
        await actions.decide(c.target, cChoice);
        const old = await readMessage(c.target.messageId);
        expect(old).toBeDefined();
        if (db)
          await db
            .update(messages)
            .set({ hiddenAt: now })
            .where(and(eq(messages.conversationId, chat.id), eq(messages.id, c.target.messageId)));
        else await firestore().doc('messages', c.target.messageId).update({ hiddenAt: now });
        if (store)
          await expect(
            new FirestorePulseCardRatingRepository(store).rating({
              agentId: owner,
              messageId: c.target.messageId,
              conversationId: chat.id,
              cardId: `reminder-fired:${c.taskId}`,
            }),
          ).resolves.toBeNull();
        expect(await actions.read(c.target, cChoice.operationId)).toBeNull();
        expect(await actions.decide(c.target, choice(c.target, 'done'))).toBeNull();
        if (db)
          await db
            .delete(messages)
            .where(and(eq(messages.conversationId, chat.id), eq(messages.id, c.target.messageId)));
        else await firestore().doc('messages', c.target.messageId).delete();
        expect(await actions.read(c.target, cChoice.operationId)).toBeNull();

        const sent = pushes.length;
        at(new Date(+now + hour));
        const [withdrawn] = await due();
        if (!withdrawn) throw new Error('Expected the already queued reference-only schedule');
        await runTask(withdrawn.taskId);
        expect(pushes).toHaveLength(sent);

        const completed = await parent();
        const initialDone = choice(completed.target, 'done');
        expect(await actions.decide(completed.target, initialDone)).toMatchObject({
          decision: 'done',
        });
        expect(
          await actions.decide(completed.target, choice(completed.target, 'snooze')),
        ).toBeNull();
        expect(await readSchedule(reminderFollowUpScheduleId(completed.target))).toBeUndefined();

        if (store) {
          if (!persistence.nudgePolicy) throw new Error('Missing notification policy');
          const notifier = policyGatedOutOfBand(
            persistence.nudgePolicy,
            async () => ({ id: owner, timezone: 'UTC' }),
            {
              notifyOwner: (input) =>
                notifyOwner({ ...input, conversationId: input.conversationId ?? null }),
              notifyApprovals: async () => {},
            },
          );
          const holds = (agentId = owner) =>
            pulsePhoneHoldsView(firestorePulsePhoneHoldClaims(store), agentId, new Date(+now + 1));
          const prefs = store.doc('notificationPrefs', owner);
          const pushed = pushes.length;
          await prefs.set({ agentId: owner, quietStartMin: 0, quietEndMin: 1439 });
          const quiet = await parent(notifier.notifyOwner);
          expect(await readMessage(quiet.target.messageId)).toMatchObject({ taskId: quiet.taskId });
          const original = notifications.at(-1);
          if (!original) throw new Error('Missing reminder notification request');
          expect(await notifier.notifyOwner(original)).toEqual({
            legs: [{ channel: 'out-of-band', status: 'held', reason: 'quiet-hours' }],
          });
          await prefs.set({ agentId: owner, ambientDailyCap: 0 });
          const capped = await parent(notifier.notifyOwner);
          expect(await readMessage(capped.target.messageId)).toMatchObject({
            taskId: capped.taskId,
          });
          await prefs.set({ agentId: owner, sleepStartMin: 12 * 60, sleepEndMin: 6 * 60 });
          const sleeping = await parent(notifier.notifyOwner);
          expect(await readMessage(sleeping.target.messageId)).toMatchObject({
            taskId: sleeping.taskId,
          });
          expect(pushes).toHaveLength(pushed);
          await prefs.delete();
          await parent(notifier.notifyOwner);
          expect(pushes).toHaveLength(pushed + 1);
          expect(await holds()).toEqual({
            total: 3,
            byKind: [
              {
                label: 'Scheduled reminders',
                reasons: [
                  { label: 'Quiet hours', count: 1 },
                  { label: 'Sleep window', count: 1 },
                  { label: 'Daily alert limit', count: 1 },
                ],
              },
            ],
          });
          expect(await holds(randomUUID())).toEqual({ total: 0, byKind: [] });
          await store.doc('messages', quiet.target.messageId).update({ hiddenAt: now });
          await store.doc('messages', capped.target.messageId).delete();
          await store.doc('messages', sleeping.target.messageId).delete();
          expect(await holds()).toEqual({ total: 0, byKind: [] });
        }
      } finally {
        vi.useRealTimers();
        if (sql) await sql.close();
        if (store) await disposeStore(store);
      }
    },
    60_000,
  );
}
