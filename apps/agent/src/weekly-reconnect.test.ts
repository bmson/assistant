import { randomUUID } from 'node:crypto';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { runDueSchedules } from '@assistant/core';
import {
  agents,
  createPostgresProfilePeopleReadRepository,
  createPostgresRelationshipCadenceRepository,
  createPostgresScheduleRepository,
  type Db,
  notificationOutbox,
  notificationPrefs,
  postgresContactFieldImport,
  proactivePings,
  schedules,
  tasks,
} from '@assistant/db';
import {
  createFirestoreRelationshipCadenceRepository,
  decodeRecord,
  FirestoreProfilePeopleCommandRepository,
  FirestoreProfilePeopleReadRepository,
  FirestoreScheduleRepository,
  readFirestoreWeeklyReconnectCandidates,
} from '@assistant/firestore';
import {
  type ContactFieldImport,
  type Records,
  readWeeklyReconnectState,
  WEEKLY_RECONNECT_SCHEDULE,
  type WeeklyReconnectState,
  weeklyReconnectDispositionCounts,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { FirestoreTaskRepository } from '../../../packages/firestore/src/task-lifecycle.js';
import {
  cadenceFixtureMailbox,
  createCadenceFixture,
} from '../../../packages/tools/test-fixtures/c8-relationship-cadence.js';
import { ensureWeeklyReconnectSchedule } from './awareness-schedule.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { weeklyReconnectJob } from './weekly-reconnect-job.js';

const zone = 'America/Los_Angeles';
const due = new Date('2026-03-08T17:00:00.000Z');
const later = new Date('2026-03-15T17:00:00.000Z');
const previous = new Date('2026-03-01T18:00:00.000Z');
const day = 86_400_000;

it('counts only verified latest Weekly Reconnect dispositions before the cutoff', () => {
  const savedAt = +due + 100;
  const asOf = new Date(savedAt + 1);
  const base = {
    elapsedDays: 35,
    reconnectEveryDays: 30,
    sourceRef: 'synthetic-observation',
    occurredAt: new Date(+due - 35 * day).toISOString(),
    version: 1,
    snoozedUntil: null,
  };
  const batch: NonNullable<WeeklyReconnectState['batch']> = {
    week: '2026-03-08',
    asOf: due.toISOString(),
    occurrenceId: 'synthetic',
    coverage: {
      email: 'observed_only',
      calendar: 'outside_permission',
      message: 'outside_permission',
    },
    suggestions: [
      { ...base, personId: 'synthetic-a', status: 'accepted' },
      {
        ...base,
        personId: 'synthetic-b',
        status: 'snoozed',
        snoozedUntil: new Date(savedAt + day).toISOString(),
      },
      {
        ...base,
        personId: 'synthetic-c',
        status: 'never',
        sourceKind: 'message',
        ownerReported: true,
      },
    ],
  };
  const muted = ['synthetic-c'];
  expect(weeklyReconnectDispositionCounts(batch, muted, savedAt, asOf)).toEqual({
    accepted: 1,
    snoozed: 1,
    never: 1,
  });
  expect(weeklyReconnectDispositionCounts(batch, muted, savedAt, new Date(savedAt))).toBeNull();
  expect(weeklyReconnectDispositionCounts(batch, muted, undefined, asOf)).toBeNull();
  expect(weeklyReconnectDispositionCounts(batch, muted, +due - 1, asOf)).toBeNull();
  expect(weeklyReconnectDispositionCounts(batch, muted, savedAt - 1, asOf)).toBeNull();
  expect(weeklyReconnectDispositionCounts(batch, [], savedAt, asOf)).toBeNull();

  const pending: typeof batch = {
    ...batch,
    suggestions: [{ ...base, personId: 'synthetic-a', status: 'pending', version: 0 }],
  };
  expect(weeklyReconnectDispositionCounts(pending, [], savedAt, asOf)).toEqual({
    accepted: 0,
    snoozed: 0,
    never: 0,
  });
  const invalid: typeof batch = {
    ...batch,
    suggestions: [{ ...base, personId: 'synthetic-a', status: 'accepted', version: 0 }],
  };
  expect(weeklyReconnectDispositionCounts(invalid, [], savedAt, asOf)).toBeNull();
  expect(
    weeklyReconnectDispositionCounts(
      {
        ...invalid,
        suggestions: [
          { ...base, personId: 'synthetic-a', status: 'accepted', sourceKind: 'calendar' },
        ],
      },
      [],
      savedAt,
      asOf,
    ),
  ).toBeNull();
});

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `binds reconnect to a real Sunday occurrence and delivers silently once on ${driver}`,
    async () => {
      const isolated = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
      const fixture = await createCadenceFixture(
        driver,
        isolated && {
          DATABASE_URL: isolated.databaseUrl,
          TEST_DATABASE_URL: isolated.databaseUrl,
          ASSISTANT_TEST_TARGET_TOKEN: isolated.token,
        },
        ['Jordan Lane'],
      ).catch(async (error) => {
        await isolated?.close();
        throw error;
      });
      const { db, store, people, agentId } = fixture;
      const forbiddenSql = new Proxy({} as Db, {
        get() {
          throw new Error('Unexpected SQL access');
        },
      });
      const repository = store
        ? createFirestoreRelationshipCadenceRepository(store, agentId, true)
        : createPostgresRelationshipCadenceRepository(db as Db, agentId, true);
      const scheduleRepository = store
        ? new FirestoreScheduleRepository(store)
        : createPostgresScheduleRepository(db as Db);
      const setOwner = async (values: {
        timezone?: string;
        weeklyReconnect?: WeeklyReconnectState;
      }) => {
        if (db) await db.update(agents).set(values).where(eq(agents.id, agentId));
        if (store) await store.doc('agents', agentId).update(values);
      };
      const read = async () =>
        readWeeklyReconnectState(
          store
            ? (await store.doc('agents', agentId).get()).get('weeklyReconnect')
            : (
                await db
                  ?.select({ state: agents.weeklyReconnect })
                  .from(agents)
                  .where(eq(agents.id, agentId))
              )?.[0]?.state,
        );
      try {
        resetConfigForTest();
        const config = loadConfig({
          PERSISTENCE_DRIVER: driver,
          FIRESTORE_AGENT_ID: agentId,
          ASSISTANT_MODULES: 'google',
          EMAIL_INGEST_MODE: 'direct',
        });
        await setOwner({ timezone: zone });
        const prefs = { agentId, quietStartMin: 9 * 60, quietEndMin: 11 * 60, ambientDailyCap: 1 };
        if (store) {
          await store.doc('notificationPrefs', agentId).set(prefs);
          await ensureWeeklyReconnectSchedule(store, agentId, new Date(+previous - 1));
        }
        if (db) {
          await db.insert(notificationPrefs).values(prefs);
          await db.update(schedules).set({ enabled: false });
          await db
            .update(schedules)
            .set({ enabled: true, nextRunAt: previous })
            .where(eq(schedules.name, WEEKLY_RECONNECT_SCHEDULE.name));
        }

        const [never, first, second, third, unknown, fourth] = people;
        if (!never || !first || !second || !third || !unknown || !fourth)
          throw new Error('Missing fictional people');
        const sources = new Map<string, string>();
        for (const [index, person] of people.entries()) {
          const saved = await repository.savePreference(
            person.id,
            {
              mailbox: cadenceFixtureMailbox,
              sender: person.emails[0] as string,
              closenessTier:
                person === fourth ? 'acquaintance' : person === first ? 'familiar' : 'close',
              reconnectEveryDays: 30,
            },
            null,
          );
          expect(saved).toBe(true);
          if (person !== unknown)
            sources.set(
              person.id,
              await fixture.admitMail(
                person,
                new Date(+due - (person === fourth ? 71 : 70 - index) * day),
              ),
            );
        }
        await fixture.admitMail(unknown, new Date(+due - 75 * day), { ingestMode: 'forwarded' });

        async function taskFor(now: Date) {
          const fired = await runDueSchedules(scheduleRepository, zone, { now });
          expect(fired.map((run) => run.schedule)).toEqual([WEEKLY_RECONNECT_SCHEDULE.name]);
          const id = fired[0]?.taskId as string;
          const task = store
            ? decodeRecord<Records['tasks']>((await store.doc('tasks', id).get()).data())
            : (await db?.select().from(tasks).where(eq(tasks.id, id)))?.[0];
          if (!task) throw new Error('Missing scheduled task');
          const schedule = await scheduleRepository.getByName(
            agentId,
            WEEKLY_RECONNECT_SCHEDULE.name,
          );
          expect(task.externalEventId).toBe(`schedule:${schedule?.id}:${now.toISOString()}`);
          return task;
        }
        const run = (task: Records['tasks'], now: Date) =>
          weeklyReconnectJob(
            { config, db: db ?? forbiddenSql, firestoreStore: store ?? undefined },
            task,
            now,
          );
        const beforeConsent = await taskFor(previous);
        expect(await run(beforeConsent, previous)).toMatchObject({
          summary: 'Weekly reconnect skipped',
        });
        expect((await read()).batch).toBeNull();

        await setOwner({
          weeklyReconnect: {
            enabledSince: new Date(+previous + 1).toISOString(),
            consentVersion: 1,
            never: [never.id],
            batch: null,
          },
        });
        expect(await run(beforeConsent, new Date(+previous + 60_000))).toMatchObject({
          summary: 'Weekly reconnect skipped',
        });
        expect(
          await runDueSchedules(scheduleRepository, zone, { now: new Date(+due - 1) }),
        ).toEqual([]);
        // Four people are due after the explicit Never and forwarded-mail exclusions.
        // The least close person has the oldest observation and would win on elapsed days alone.
        const current = await repository.read(due);
        expect(current.people.find((person) => person.personId === fourth.id)).toMatchObject({
          closenessTier: 'acquaintance',
          reconnectEveryDays: 30,
          evidence: 'observed',
          lastObservedContact: {
            sourceRef: sources.get(fourth.id),
            occurredAt: new Date(+due - 71 * day).toISOString(),
          },
        });
        const task = await taskFor(due);
        expect(await run({ ...task, externalEventId: 'wrong' }, due)).toMatchObject({
          summary: 'Weekly reconnect skipped',
        });
        expect(await Promise.all([run(task, due), run(task, due)])).toEqual([
          { done: true, summary: 'Weekly reconnect saved' },
          { done: true, summary: 'Weekly reconnect saved' },
        ]);
        const state = await read();
        expect(state.batch).toMatchObject({
          week: '2026-03-08',
          asOf: due.toISOString(),
          occurrenceId: task.externalEventId,
          coverage: {
            email: 'observed_only',
            calendar: 'outside_permission',
            message: 'outside_permission',
          },
          suggestions: [
            {
              personId: second.id,
              sourceRef: sources.get(second.id),
              elapsedDays: 68,
              status: 'pending',
            },
            {
              personId: third.id,
              sourceRef: sources.get(third.id),
              elapsedDays: 67,
              status: 'pending',
            },
            {
              personId: first.id,
              elapsedDays: 69,
              sourceRef: sources.get(first.id),
              reconnectEveryDays: 30,
              status: 'pending',
            },
          ],
        });
        expect(state.batch?.suggestions.map(({ personId }) => personId)).toEqual([
          second.id,
          third.id,
          first.id,
        ]);
        const activityAt = new Date(+due + 1);
        const readActivity = (asOf = activityAt, ownerId = agentId) =>
          store ? readFirestoreWeeklyReconnectCandidates(store, ownerId, asOf) : null;
        const counts = { produced: 4, saved: 3, capacityHeld: 1, dispositions: null };
        if (store && state.batch) {
          const activityRepository = createFirestoreRelationshipCadenceRepository(
            store,
            agentId,
            true,
          );
          const readCost = async () =>
            (await activityRepository.readWeeklyActivity(activityAt))?.suggestionModelCostMicros;
          expect(await readCost()).toBeUndefined();
          const taskRepository = new FirestoreTaskRepository(store);
          const lease = await taskRepository.claim(task.id);
          if (!lease) throw new Error('Missing scheduled Reconnect task lease');
          expect(await taskRepository.completeTask(lease, { status: 'done' })).toBe(true);
          const publishedMessages = await Promise.all(
            state.batch.suggestions.map(async ({ sourceRef }) => {
              const ingest = await store.doc('emailIngest', sourceRef).get();
              const id = ingest.get('admittedSourceId') as string;
              const ref = store.doc('messages', id);
              await ref.set({
                id,
                channelMessageId: ingest.get('channelMessageId'),
                hiddenAt: null,
              });
              return ref;
            }),
          );
          try {
            expect(await readCost()).toBe(0);
            const reloaded = createFirestoreRelationshipCadenceRepository(store, agentId, true);
            expect((await reloaded.readWeeklyActivity(activityAt))?.suggestionModelCostMicros).toBe(
              0,
            );
            expect(
              await createFirestoreRelationshipCadenceRepository(
                store,
                randomUUID(),
                true,
              ).readWeeklyActivity(activityAt),
            ).toBeNull();
            expect(await run(task, new Date(+due + 5))).toMatchObject({
              summary: 'Weekly reconnect saved',
            });
            expect(await readCost()).toBe(0);
            const hidden = publishedMessages[0];
            if (!hidden) throw new Error('Missing synthetic source message');
            const fresh = () => createFirestoreRelationshipCadenceRepository(store, agentId, true);
            const voteAt = new Date(+due + 10);
            const dismissAt = new Date(+voteAt + 10);
            const feedbackAt = new Date(+dismissAt + 1);
            const { week, suggestions } = await reloaded.readWeekly(voteAt);
            const [person, sibling] = suggestions;
            if (!week || !person?.feedbackToken || !sibling?.feedbackToken)
              throw new Error('Missing scheduled Reconnect feedback targets');
            expect(person.personId).toBe(second.id);
            const useful = {
              kind: 'feedback',
              week,
              personId: person.personId,
              token: person.feedbackToken,
              revision: person.feedbackRevision ?? 0,
              action: 'useful',
              operationId: randomUUID(),
            } as const;
            try {
              expect(
                await reloaded.updateWeekly({ ...useful, token: sibling.feedbackToken }, voteAt),
              ).toMatchObject({ ok: false });
              expect(await read()).toEqual(state);
              expect(await reloaded.updateWeekly(useful, voteAt)).toMatchObject({ ok: true });
              expect(await fresh().updateWeekly(useful, voteAt)).toMatchObject({ ok: true });
              const [rated] = (await fresh().readWeekly(dismissAt)).suggestions;
              if (!rated?.feedbackToken) throw new Error('Missing rated Reconnect suggestion');
              expect(rated).toMatchObject({
                personId: second.id,
                rating: 'useful',
                feedbackRevision: 1,
              });
              expect(rated.dismissed).toBeUndefined();
              const ratedOnly = { eligible: 3, rated: 1, useful: 1, dismissed: 0 };
              expect((await fresh().readWeeklyActivity(dismissAt))?.feedback).toEqual(ratedOnly);
              const dismiss = {
                ...useful,
                token: rated.feedbackToken,
                revision: rated.feedbackRevision ?? 0,
                action: 'dismiss',
                operationId: randomUUID(),
              } as const;
              await hidden.update({ hiddenAt: dismissAt });
              expect(await fresh().updateWeekly(dismiss, dismissAt)).toMatchObject({ ok: false });
              expect((await fresh().readWeeklyActivity(feedbackAt))?.feedback).toBeNull();
              await hidden.update({ hiddenAt: null });
              expect((await fresh().readWeeklyActivity(feedbackAt))?.feedback).toEqual(ratedOnly);
              expect(await fresh().updateWeekly(dismiss, dismissAt)).toMatchObject({ ok: true });
              expect(await fresh().updateWeekly(dismiss, dismissAt)).toMatchObject({ ok: true });
              const reopened = fresh();
              const [dismissed] = (await reopened.readWeekly(feedbackAt)).suggestions;
              expect(dismissed).toMatchObject({
                personId: second.id,
                rating: 'useful',
                dismissed: true,
                feedbackRevision: 2,
              });
              expect(await reopened.readWeeklyActivity(feedbackAt)).toMatchObject({
                ...counts,
                feedback: { ...ratedOnly, dismissed: 1 },
                suggestionModelCostMicros: 0,
              });
              const after = await read();
              expect(after.never).toEqual(state.never);
              expect(after.batch?.suggestions).toMatchObject(
                state.batch.suggestions.map(({ personId }) => ({
                  personId,
                  status: 'pending',
                  version: 0,
                  snoozedUntil: null,
                })),
              );
            } finally {
              await hidden.update({ hiddenAt: null });
              await setOwner({ weeklyReconnect: state });
            }
            await hidden.update({ hiddenAt: activityAt });
            expect(await readCost()).toBeUndefined();
            await hidden.update({ hiddenAt: null });
            const ownerRef = store.doc('agents', agentId);
            const witness = state.batch.noModelDispatch;
            if (!witness) throw new Error('Missing Reconnect model dispatch evidence');
            for (const invalid of [
              null,
              { ...witness, digest: '0'.repeat(64) },
              { ...witness, taskId: randomUUID() },
            ]) {
              await ownerRef.update({ 'weeklyReconnect.batch.noModelDispatch': invalid });
              expect(await readCost()).toBeUndefined();
              expect((await readActivity())?.saved).toBe(3);
            }
            await ownerRef.update({ 'weeklyReconnect.batch.noModelDispatch': witness });
            expect(await readCost()).toBe(0);
            const call = store.doc('modelCalls', 'reconnect-contradiction');
            await call.set({ id: 'reconnect-contradiction', taskId: 'other-synthetic-task' });
            expect(await readCost()).toBe(0);
            await call.set({ id: 'reconnect-contradiction', taskId: task.id });
            expect(await readCost()).toBeUndefined();
            await call.delete();
            const taskRef = store.doc('tasks', task.id);
            await taskRef.update({ parentTaskId: 'other-synthetic-task' });
            expect(await readCost()).toBeUndefined();
            await taskRef.update({ parentTaskId: null });
            expect(
              await activityRepository.updateWeekly(
                { kind: 'consent', enabled: false, version: 1 },
                activityAt,
              ),
            ).toMatchObject({ ok: true });
            expect(await activityRepository.readWeeklyActivity(activityAt)).toBeNull();
            expect(
              await activityRepository.updateWeekly(
                { kind: 'consent', enabled: true, version: 2 },
                activityAt,
              ),
            ).toMatchObject({ ok: true });
            expect(await activityRepository.readWeeklyActivity(activityAt)).toBeNull();
            await setOwner({ weeklyReconnect: state });
            const erasure = store.doc('privacyErasureJobs', agentId);
            await erasure.set({ agentId, status: 'running' });
            try {
              await expect(readCost()).rejects.toThrow('Privacy erasure is in progress');
            } finally {
              await erasure.delete();
            }
            expect(await readCost()).toBe(0);
            const { noModelDispatch: _witness, ...historicalBatch } = state.batch;
            await setOwner({ weeklyReconnect: { ...state, batch: historicalBatch } });
            expect(await run(task, new Date(+due + 5))).toMatchObject({
              summary: 'Weekly reconnect saved',
            });
            expect(await readCost()).toBeUndefined();
            expect((await readActivity())?.saved).toBe(3);
          } finally {
            await setOwner({ weeklyReconnect: state });
            await Promise.all(publishedMessages.map((ref) => ref.delete()));
          }
          expect(await readActivity()).toEqual(counts);
          expect(await readActivity(activityAt, randomUUID())).toBeNull();
          expect(await readActivity(due)).toBeNull();
          expect(await readActivity(new Date(+due + day))).toEqual(counts);
          expect(await readActivity(new Date(+due + day + 1))).toBeNull();
          expect(await readActivity(new Date(+later + 1))).toBeNull();
          const owner = store.doc('agents', agentId);
          const { candidateCounts: _counts, ...legacyBatch } = state.batch;
          await owner.update({ 'weeklyReconnect.batch': legacyBatch });
          try {
            expect(await readActivity()).toBeNull();
            expect((await repository.readWeekly(activityAt)).suggestions).toHaveLength(3);
            await owner.update({ 'weeklyReconnect.batch.candidateCounts': 'malformed' });
            expect(await readActivity()).toBeNull();
            expect((await repository.readWeekly(activityAt)).suggestions).toHaveLength(3);
            await owner.update({
              'weeklyReconnect.batch.candidateCounts': { produced: 2, consentVersion: 1 },
            });
            expect(await readActivity()).toBeNull();
            await owner.update({
              'weeklyReconnect.batch.candidateCounts': { produced: 4, consentVersion: 0 },
            });
            expect(await readActivity()).toBeNull();
            await owner.update({
              'weeklyReconnect.batch': { ...state.batch, occurrenceId: 'wrong' },
            });
            expect(await readActivity()).toBeNull();
          } finally {
            await setOwner({ weeklyReconnect: state });
          }
        }
        await fixture.admitMail(first, new Date(+due + 1));
        expect(await run(task, new Date(+due + 5))).toMatchObject({
          summary: 'Weekly reconnect saved',
        });
        expect(await read()).toEqual(state);
        if (store) expect(await readActivity()).toEqual(counts);
        expect(await run(task, later)).toMatchObject({ summary: 'Weekly reconnect skipped' });
        const snoozeAt = new Date(+later - 23 * 60 * 60 * 1000);
        expect(
          await repository.updateWeekly(
            {
              kind: 'decision',
              week: '2026-03-08',
              personId: second.id,
              decision: 'snoozed',
              version: 0,
            },
            snoozeAt,
          ),
        ).toMatchObject({ ok: true });
        expect(
          await repository.updateWeekly(
            {
              kind: 'decision',
              week: '2026-03-08',
              personId: third.id,
              decision: 'never',
              version: 0,
            },
            snoozeAt,
          ),
        ).toMatchObject({ ok: true });
        const selected = store
          ? await new FirestoreProfilePeopleReadRepository(store, agentId).getContact(unknown.id)
          : await createPostgresProfilePeopleReadRepository(db as Db, agentId).getContact(
              unknown.id,
            );
        if (!selected) throw new Error('Missing fictional selected person');
        const importNumber: ContactFieldImport = {
          kind: 'phone',
          contactId: unknown.id,
          operationId: randomUUID(),
          selection: { value: '+12025550110', expectedContactRevision: selected.identityRevision },
        };
        const imported = store
          ? await new FirestoreProfilePeopleCommandRepository(store, agentId).importContactField(
              importNumber,
            )
          : await postgresContactFieldImport(db as Db, agentId, importNumber);
        expect(imported.outcome).toBe('saved');
        const view = (await repository.getPersonSettings(unknown.id, later))?.textReceipt;
        const phone = view?.report?.numbers[0];
        if (!view || !phone) throw new Error('Missing text exchange review');
        expect(
          await repository.decideTextReceipt(
            unknown.id,
            {
              action: 'report',
              binding: phone.binding,
              localTime: '2026-01-23T12:00',
              timeZone: zone,
              revision: view.revision,
            },
            later,
          ),
        ).toBe(view.revision + 1);
        await fixture.admitMail(third, new Date(+later - 40 * day));
        const nextTask = await taskFor(later);
        expect(await run(nextTask, later)).toMatchObject({ summary: 'Weekly reconnect saved' });
        expect((await read()).batch?.suggestions).toMatchObject([
          {
            personId: unknown.id,
            sourceKind: 'message',
            ownerReported: true,
            occurredAt: '2026-01-23T20:00:00.000Z',
          },
          {
            personId: fourth.id,
            sourceRef: sources.get(fourth.id),
            elapsedDays: 78,
            status: 'pending',
          },
        ]);
        expect((await read()).never).toEqual([never.id, third.id]);
        expect(
          await repository.updateWeekly(
            { kind: 'consent', enabled: false, version: 1 },
            new Date(+later + day),
          ),
        ).toMatchObject({ ok: true });
        const afterWithdrawal = await read();
        if (store) expect(await readActivity(new Date(+later + 1))).toBeNull();
        const nextWeek = new Date(+later + 7 * day);
        expect(await run(await taskFor(nextWeek), nextWeek)).toMatchObject({
          summary: 'Weekly reconnect skipped',
        });
        expect(await read()).toEqual(afterWithdrawal);

        if (store) {
          expect((await store.collection('proactivePings').get()).empty).toBe(true);
          expect((await store.collection('notificationOutbox').get()).empty).toBe(true);
          expect((await store.collection('messages').get()).empty).toBe(true);
        }
        if (db) {
          expect(await db.select().from(proactivePings)).toEqual([]);
          expect(await db.select().from(notificationOutbox)).toEqual([]);
        }
      } finally {
        resetConfigForTest();
        try {
          await fixture.dispose();
        } finally {
          await isolated?.close();
        }
      }
    },
    120_000,
  );
}
