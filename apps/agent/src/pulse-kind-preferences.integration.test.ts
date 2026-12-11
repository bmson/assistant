import { randomUUID } from 'node:crypto';
import {
  createPostgresSettingsPersistence,
  createSettingsFacade,
} from '@assistant/application/settings';
import { type ExecutorDeps, executeTask } from '@assistant/core';
import {
  agents,
  assertPostgresInstallationOwner,
  commitments,
  conversations,
  createPostgresExecutionPersistence,
  type Db,
  messages,
  notificationPrefs,
  proactivePings,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSettingsPersistence,
} from '@assistant/firestore';
import { notificationLeg, type PulseRepository } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { toSnapshotRow } from '../../../packages/core/src/proactive/calendar-diff.js';
import { postgresPulseRepository } from '../../../packages/core/src/proactive/pulse.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { policyGatedOutOfBand } from './deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const timezone = 'America/Los_Angeles';
const sleepDefaults = {
  sleepStartMin: null,
  sleepEndMin: null,
  windDownEnabled: false,
  shortNightEnabled: false,
};
const quiet = { quietStartMin: 22 * 60, quietEndMin: 7 * 60 };
const futureKind = 'synthetic-future-kind';
const space = { provider: 'synthetic', model: 'e5-kinds', dimensions: 1536, revision: '1' };

async function fixture(driver: 'postgres' | 'firestore') {
  if (driver === 'postgres') {
    const { db, close } = await createIsolatedTestDatabase();
    const agentId = await assertPostgresInstallationOwner(db);
    await db.update(agents).set({ timezone }).where(eq(agents.id, agentId));
    return {
      db,
      agentId,
      close,
      settings: createPostgresSettingsPersistence(db),
      execution: createPostgresExecutionPersistence(db),
      pulse: postgresPulseRepository(db),
      seedFutureKind: () =>
        db.insert(notificationPrefs).values({ agentId, disabledPulseKinds: [futureKind] }),
      async seedCommitment(now: Date) {
        const [conversation] = await db
          .insert(conversations)
          .values({ agentId, channel: 'chat' })
          .returning();
        if (!conversation) throw new Error('Synthetic conversation missing');
        await db
          .insert(commitments)
          .values({ ...commitmentAt(now), agentId, conversationId: conversation.id });
      },
      readNotices: (taskId: string) =>
        db
          .select({ id: messages.id, text: messages.text })
          .from(messages)
          .where(eq(messages.taskId, taskId)),
      readPings: () => db.select().from(proactivePings).where(eq(proactivePings.agentId, agentId)),
    };
  }

  const store = emulatorStore();
  const agentId = randomUUID();
  const time = new Date();
  await store.doc('agents', agentId).set({
    id: agentId,
    timezone,
    name: 'Synthetic Owner',
    email: 'owner@example.test',
    locale: 'en-US',
    signature: '',
    createdAt: time,
    updatedAt: time,
  });
  const execution = createFirestoreExecutionPersistence(store, agentId, space);
  if (!execution.pulse) throw new Error('Synthetic Pulse store missing');
  return {
    db: new Proxy(
      {},
      {
        get: () => {
          throw new Error('Unexpected SQL read');
        },
      },
    ) as Db,
    agentId,
    close: () => disposeStore(store),
    settings: createFirestoreSettingsPersistence(store, agentId),
    execution,
    pulse: execution.pulse,
    seedFutureKind: () =>
      store.doc('notificationPrefs', agentId).set({
        agentId,
        disabledPulseKinds: [futureKind],
        ...{ quietStartMin: null, quietEndMin: null, ambientDailyCap: null },
        createdAt: time,
        updatedAt: time,
      }),
    seedCommitment: (now: Date) => {
      const row = commitmentAt(now);
      return store
        .doc('commitments', row.id)
        .set({ ...row, agentId, conversationId: randomUUID() });
    },
    async readNotices(taskId: string) {
      const docs = await store.collection('messages').where('taskId', '==', taskId).get();
      return docs.docs.map((doc) => ({
        id: doc.get('id') as string,
        text: doc.get('text') as string,
      }));
    },
    async readPings() {
      const docs = await store.collection('proactivePings').where('agentId', '==', agentId).get();
      return docs.docs.map((doc) => ({
        pulseMomentId: doc.get('pulseMomentId') as string | null,
        createdAt: doc.get('createdAt').toDate() as Date,
        delivered: doc.get('delivered') as boolean,
        reason: doc.get('reason') as string | null,
      }));
    },
  };
}

function commitmentAt(now: Date) {
  return {
    id: randomUUID(),
    kind: 'promise' as const,
    title: 'Review synthetic packet',
    details: '',
    nextAction: 'Read the draft',
    status: 'open' as const,
    snoozedUntil: null,
    dueAt: new Date(now.getTime() + 3 * 3600_000),
    contentHash: 'synthetic-e5-packet',
    createdAt: now,
    updatedAt: now,
  };
}

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `${driver} applies live kind choices at scheduled admission and preserves earlier notices and policy receipts`,
    { timeout: 150_000 },
    async () => {
      const f = await fixture(driver);
      try {
        const { agentId, pulse } = f;
        const facade = createSettingsFacade(f.settings);
        const settings = f.settings.settings;
        const readKinds = async () => (await facade.getPulseKindSettings(agentId)).kinds;
        const cancellation = async () =>
          (await readKinds()).find(({ id }) => id === 'calendar-cancelled')?.enabled;
        expect(await readKinds()).toHaveLength(11);
        expect(await readKinds()).toContainEqual({
          id: 'commitment-closed',
          title: 'Completed email follow-ups',
          enabled: true,
        });
        expect((await readKinds()).every(({ enabled }) => enabled)).toBe(true);
        await f.seedFutureKind();
        await Promise.all([
          facade.updateDailyAlertLimit(agentId, 5),
          facade.updateQuietHours(agentId, quiet),
          facade.updatePulseKindSettings(agentId, { 'mail-action': false }),
          facade.updatePulseKindSettings(agentId, { 'calendar-moved': false }),
        ]);
        expect(await settings.getNotificationPrefs(agentId)).toEqual({
          ...quiet,
          ...sleepDefaults,
          ambientDailyCap: 5,
        });
        expect((await settings.getDisabledPulseKinds(agentId)).sort()).toEqual([
          'calendar-moved',
          'mail-action',
          futureKind,
        ]);
        expect(await cancellation()).toBe(true);

        const policy = f.execution.nudgePolicy;
        if (!policy) throw new Error('Synthetic phone policy missing');
        const transport = vi.fn(async () => notificationLeg('push', 'delivered'));
        const notifyOwner = vi.fn(
          policyGatedOutOfBand(
            policy,
            async () => {
              const owner = await settings.getOwner();
              if (!owner) throw new Error('Synthetic owner missing');
              return owner;
            },
            { notifyOwner: transport, notifyApprovals: async () => undefined },
          ).notifyOwner,
        );
        const observedAdmissions: Array<{ kind: string; outcome: string; momentId?: string }> = [];
        const evidence = [];
        for (const stage of [
          {
            name: 'on',
            time: '2026-08-26T16:00:00Z',
            expected: 'calendar-cancelled',
            reason: null,
          },
          {
            name: 'in-flight-off',
            time: '2026-08-27T16:00:00Z',
            expected: 'commitment-due',
            reason: null,
          },
          { name: 'still-off', time: '2026-08-28T16:00:00Z', expected: null, reason: null },
          {
            name: 'on-again-quiet',
            time: '2026-08-29T08:00:00Z',
            expected: 'calendar-cancelled',
            reason: 'quiet-hours',
          },
          {
            name: 'on-again-cap',
            time: '2026-08-30T16:00:00Z',
            expected: 'calendar-cancelled',
            reason: 'daily-cap',
          },
        ]) {
          const now = new Date(stage.time);
          const event = {
            calendarId: 'synthetic-calendar',
            eventId: stage.name,
            calendar: 'Synthetic Calendar',
            summary: `Synthetic meeting: ${stage.name}`,
            allDay: false,
            start: new Date(now.getTime() + 2 * 3600_000).toISOString(),
            end: new Date(now.getTime() + 3 * 3600_000).toISOString(),
            status: 'confirmed',
          };
          const row = toSnapshotRow(event);
          if (!row) throw new Error('Synthetic calendar row missing');
          await pulse.syncCalendarSnapshot(agentId, {
            seen: [row],
            cancelled: [],
            now,
            staleBefore: now,
          });
          if (stage.name === 'in-flight-off') await f.seedCommitment(now);
          if (stage.name === 'on-again-quiet')
            await facade.updatePulseKindSettings(agentId, { 'calendar-cancelled': true });

          const deps: ExecutorDeps = {
            db: f.db,
            persistence: {
              ...f.execution,
              pulse: new Proxy<PulseRepository>(pulse, {
                get(target, key) {
                  if (key !== 'admitNotice') {
                    const member: unknown = Reflect.get(target, key);
                    return typeof member === 'function' ? member.bind(target) : member;
                  }
                  return async (input: Parameters<PulseRepository['admitNotice']>[0]) => {
                    if (
                      stage.name === 'in-flight-off' &&
                      input.moment.kind === 'calendar-cancelled'
                    ) {
                      expect(await cancellation()).toBe(true);
                      await facade.updatePulseKindSettings(agentId, {
                        'calendar-cancelled': false,
                      });
                    }
                    const result = await target.admitNotice(input);
                    observedAdmissions.push({
                      kind: input.moment.kind,
                      outcome: result.status,
                      ...(result.status === 'persisted' ? { momentId: result.momentId } : {}),
                    });
                    return result;
                  };
                },
              }),
            },
            router: {} as ExecutorDeps['router'],
            dispatcher: {} as ExecutorDeps['dispatcher'],
            notifyOwner,
            calendarReader: async () => ({
              complete: true,
              events: [{ ...event, status: 'cancelled' }],
            }),
          };
          const { task } = await f.execution.tasks.createTask({
            agentId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: { source: 'schedule', payload: { job: 'pulse.check' } },
          });
          vi.useFakeTimers({ toFake: ['Date'], now });
          try {
            if (stage.reason === 'daily-cap') {
              await facade.updateDailyAlertLimit(agentId, 1);
              // Consume the owner's local-day phone allowance independently of Pulse admission.
              await notifyOwner({
                urgency: 'ambient',
                text: 'Synthetic independently allowed alert',
                deliveryKey: 'e5-cap-seed',
              });
            }
            const result = await executeTask(deps, task.id);
            expect(result.outcome).toBe('done');
            expect(result.detail).toContain(stage.expected ?? 'kind-disabled');
          } finally {
            vi.useRealTimers();
          }
          const notices = await f.readNotices(task.id);
          expect(notices).toHaveLength(stage.expected ? 1 : 0);
          const pings = await f.readPings();
          const admitted = observedAdmissions.at(-1);
          const call = notifyOwner.mock.calls.findIndex(
            ([input]) => input.pulseMomentId && input.pulseMomentId === admitted?.momentId,
          );
          const ping = pings.find(
            (receipt) => receipt.pulseMomentId && receipt.pulseMomentId === admitted?.momentId,
          );
          if (stage.expected) {
            expect(admitted).toMatchObject({ kind: stage.expected, outcome: 'persisted' });
            expect(call).toBeGreaterThanOrEqual(0);
            expect(await notifyOwner.mock.results[call]?.value).toEqual(
              stage.reason
                ? notificationLeg('out-of-band', 'held', stage.reason)
                : notificationLeg('push', 'delivered'),
            );
            if (stage.reason)
              expect(ping).toMatchObject({ reason: stage.reason, delivered: false });
            else
              expect(pings.find((row) => row.createdAt.getTime() === now.getTime())).toMatchObject({
                reason: null,
                delivered: true,
              });
          } else {
            expect(admitted).toEqual({ kind: 'calendar-cancelled', outcome: 'kind-disabled' });
            expect(call).toBe(-1);
            expect(pings.some(({ createdAt }) => createdAt.getTime() === now.getTime())).toBe(
              false,
            );
          }
          const snapshot = await pulse.calendarSnapshot(agentId);
          expect(snapshot.find(({ eventId }) => eventId === event.eventId)).toBeUndefined();
          expect(await cancellation()).toBe(!['in-flight-off', 'still-off'].includes(stage.name));
          evidence.push({
            stage: stage.name,
            taskId: task.id,
            notices,
            ping,
            delivery: await notifyOwner.mock.results[call]?.value,
          });
        }
        expect(observedAdmissions.map(({ kind, outcome }) => [kind, outcome])).toEqual([
          ['calendar-cancelled', 'persisted'],
          ['calendar-cancelled', 'kind-disabled'],
          ['commitment-due', 'persisted'],
          ['calendar-cancelled', 'kind-disabled'],
          ['calendar-cancelled', 'persisted'],
          ['calendar-cancelled', 'persisted'],
        ]);
        expect(await pulse.momentKeys(agentId, 'calendar-cancelled')).toHaveLength(3);
        expect((await f.readPings()).filter(({ pulseMomentId }) => pulseMomentId)).toHaveLength(2);
        expect(await settings.countHeldPings(agentId, new Date('2026-08-29T07:59:00Z'))).toEqual({
          quietHours: 1,
          dailyCap: 1,
        });
        expect(await settings.getNotificationPrefs(agentId)).toEqual({
          ...quiet,
          ...sleepDefaults,
          ambientDailyCap: 1,
        });
        expect((await settings.getDisabledPulseKinds(agentId)).sort()).toEqual([
          'calendar-moved',
          'mail-action',
          futureKind,
        ]);
        expect(transport).toHaveBeenCalledTimes(3);
        console.info(
          'E5 Pulse kind receipt evidence ' +
            JSON.stringify({ driver, agentId, evidence, observedAdmissions }),
        );
      } finally {
        await f.close();
      }
    },
  );
}
