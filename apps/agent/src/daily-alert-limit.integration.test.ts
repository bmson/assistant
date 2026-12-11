import { randomUUID } from 'node:crypto';
import {
  createPostgresSettingsPersistence,
  createSettingsFacade,
} from '@assistant/application/settings';
import { type ExecutorDeps, executeTask, runDueSchedules } from '@assistant/core';
import {
  agents,
  assertPostgresInstallationOwner,
  createPostgresExecutionPersistence,
  type Db,
  messages,
  proactivePings,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSettingsPersistence,
} from '@assistant/firestore';
import { notificationLeg } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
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
const quiet = { quietStartMin: 22 * 60, quietEndMin: 23 * 60 };
const changedQuiet = { quietStartMin: 21 * 60, quietEndMin: 23 * 60 };

async function fixture(driver: 'postgres' | 'firestore') {
  if (driver === 'postgres') {
    const { db, close } = await createIsolatedTestDatabase();
    const agentId = await assertPostgresInstallationOwner(db);
    await db.update(agents).set({ timezone }).where(eq(agents.id, agentId));
    return {
      agentId,
      db,
      close,
      settings: createPostgresSettingsPersistence(db),
      execution: createPostgresExecutionPersistence(db),
      async readNotice(taskId: string) {
        return db.select({ text: messages.text }).from(messages).where(eq(messages.taskId, taskId));
      },
      readPings: () => db.select().from(proactivePings).where(eq(proactivePings.agentId, agentId)),
      seedLegacy: null,
    };
  }

  const store = emulatorStore();
  const agentId = randomUUID();
  const now = new Date();
  await store.doc('agents', agentId).set({
    id: agentId,
    name: 'Synthetic Owner',
    timezone,
    locale: 'en-US',
    signature: '',
    createdAt: now,
    updatedAt: now,
  });
  return {
    agentId,
    db: new Proxy(
      {},
      {
        get: () => {
          throw new Error('Unexpected PostgreSQL access');
        },
      },
    ) as Db,
    close: () => disposeStore(store),
    settings: createFirestoreSettingsPersistence(store, agentId),
    execution: createFirestoreExecutionPersistence(store, agentId, {
      provider: 'synthetic',
      model: 'daily-alert-limit-fixture',
      dimensions: 1536,
      revision: '1',
    }),
    async readNotice(taskId: string) {
      const docs = await store.collection('messages').where('taskId', '==', taskId).get();
      return docs.docs.map((doc) => ({ text: doc.get('text') as string }));
    },
    async readPings() {
      const docs = await store.collection('proactivePings').where('agentId', '==', agentId).get();
      return docs.docs.map((doc) => ({
        delivered: doc.get('delivered') as boolean,
        reason: doc.get('reason') as string | null,
        createdAt: doc.get('createdAt').toDate() as Date,
      }));
    },
    seedLegacy: () => store.doc('notificationPrefs', agentId).update({ ambientDailyCap: 0 }),
  };
}

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `${driver} persists the cap and records actual scheduled decisions on the owner's local day`,
    { timeout: 120_000 },
    async () => {
      const f = await fixture(driver);
      try {
        const facade = createSettingsFacade(f.settings);
        const readCap = () => facade.getDailyAlertLimit(f.agentId);
        const rawPrefs = () => f.settings.settings.getNotificationPrefs(f.agentId);
        const initial = await readCap();
        expect(initial).toEqual({ timezone, ambientDailyCap: null });
        const [saved, quietSaved] = await Promise.all([
          facade.updateDailyAlertLimit(f.agentId, 1),
          facade.updateQuietHours(f.agentId, quiet),
        ]);
        expect(saved).toEqual({ timezone, ambientDailyCap: 1 });
        expect(quietSaved).toEqual({ timezone, ...quiet });
        expect(await readCap()).toEqual(saved);
        await expect(facade.updateDailyAlertLimit(f.agentId, 0)).rejects.toThrow('unavailable');
        expect(await readCap()).toEqual(saved);
        const storedWithLimit = await rawPrefs();
        expect(storedWithLimit).toEqual({ ...quiet, ...sleepDefaults, ambientDailyCap: 1 });

        const policy = f.execution.nudgePolicy;
        if (!policy) throw new Error('Nudge policy missing');
        const owner = async () => {
          const row = await f.settings.settings.getOwner();
          if (!row) throw new Error('Synthetic owner missing');
          return row;
        };
        const transport = vi.fn(async () => notificationLeg('push', 'delivered'));
        const notify = vi.fn(
          policyGatedOutOfBand(policy, owner, {
            notifyOwner: transport,
            notifyApprovals: async () => undefined,
          }).notifyOwner,
        );
        const deps: ExecutorDeps = {
          db: f.db,
          persistence: f.execution,
          router: {} as ExecutorDeps['router'],
          dispatcher: {} as ExecutorDeps['dispatcher'],
          notifyOwner: notify,
        };

        const timeline = [
          { time: '2026-08-25T23:55:00Z', label: 'last allowed', reason: null },
          { time: '2026-08-26T00:05:00Z', label: 'after UTC midnight', reason: 'daily-cap' },
          { time: '2026-08-26T05:05:00Z', label: 'inside quiet hours', reason: 'quiet-hours' },
          { time: '2026-08-26T07:05:00Z', label: 'after owner midnight', reason: null },
        ] as const;

        for (const [index, { time, label, reason }] of timeline.entries()) {
          const now = new Date(time);
          const name = `reminder:synthetic-daily-limit-${index}`;
          await f.settings.schedules.ensure({
            agentId: f.agentId,
            name,
            cron: '0 12 * * *',
            nextRunAt: now,
            taskTemplate: {
              type: 'scheduled',
              job: 'reminder.notify',
              reminderKind: 'once',
              reminderText: label,
              timezone,
              maxSteps: 3,
              budgetUsdLimit: '0.05',
            },
          });

          vi.useFakeTimers({ toFake: ['Date'], now });
          let taskId: string;
          try {
            const fired = await runDueSchedules(f.settings.schedules, timezone, { now });
            const task = fired.find((item) => item.schedule === name);
            if (!task) throw new Error('Synthetic reminder did not fire');
            taskId = task.taskId;
            expect(await executeTask(deps, taskId)).toMatchObject({
              outcome: 'done',
              detail: reason ? 'reminder: delivered' : 'reminder: delivered and pinged',
            });
          } finally {
            vi.useRealTimers();
          }
          expect(await f.readNotice(taskId)).toEqual([{ text: label }]);
          const receipt = await notify.mock.results[index]?.value;
          expect(receipt).toEqual(
            reason
              ? notificationLeg('out-of-band', 'held', reason)
              : notificationLeg('push', 'delivered'),
          );
        }

        expect(notify).toHaveBeenCalledTimes(4);
        expect(transport).toHaveBeenCalledTimes(2);
        const pings = (await f.readPings())
          .map(({ createdAt, delivered, reason }) => ({
            time: createdAt.toISOString(),
            delivered,
            reason,
          }))
          .sort((a, b) => a.time.localeCompare(b.time));
        expect(pings).toEqual(
          timeline.map(({ time, reason }) => ({
            time: new Date(time).toISOString(),
            delivered: reason === null,
            reason,
          })),
        );
        const healthTime = new Date(timeline[3].time).getTime();
        const counts = await f.settings.settings.countHeldPings(
          f.agentId,
          new Date(healthTime - 86_400_000),
        );
        expect(counts).toEqual({ quietHours: 1, dailyCap: 1 });
        let legacy = null;
        if (f.seedLegacy) {
          await f.seedLegacy();
          legacy = await readCap();
          expect(legacy).toEqual({ timezone, ambientDailyCap: 0 });
          await expect(facade.updateDailyAlertLimit(f.agentId, 0)).rejects.toThrow('unavailable');
          const now = new Date('2026-08-27T18:00:00Z');
          expect(await policy.evaluate(await owner(), { urgency: 'ambient', now })).toEqual({
            deliver: false,
            reason: 'daily-cap',
          });
          expect(
            (await f.readPings()).find(({ createdAt }) => createdAt.getTime() === now.getTime()),
          ).toMatchObject({ delivered: false, reason: 'daily-cap' });
        }

        const [removed] = await Promise.all([
          facade.updateDailyAlertLimit(f.agentId, null),
          facade.updateQuietHours(f.agentId, changedQuiet),
        ]);
        expect(removed).toEqual(initial);
        expect(await readCap()).toEqual(removed);
        const storedAfterRemove = await rawPrefs();
        expect(storedAfterRemove).toEqual({
          ...changedQuiet,
          ...sleepDefaults,
          ambientDailyCap: null,
        });
        console.info(
          'E5 cap synthetic readback ' +
            JSON.stringify({
              driver,
              initial,
              saved,
              storedWithLimit,
              pings,
              counts,
              legacy,
              removed,
              storedAfterRemove,
              inertTransportCalls: transport.mock.calls.length,
            }),
        );
      } finally {
        await f.close();
      }
    },
  );
}
