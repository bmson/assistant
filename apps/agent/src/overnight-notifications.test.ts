import { randomUUID } from 'node:crypto';
import {
  createPostgresSettingsPersistence,
  createSettingsFacade,
} from '@assistant/application/settings';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  createPostgresDeviceTokenRepository,
  createPostgresNotificationOutboxRepository,
  createPostgresNudgePolicyRepository,
  createPostgresScheduleRepository,
  type Db,
  messages,
  notificationOutbox,
  schedules,
} from '@assistant/db';
import {
  createFirestoreSettingsPersistence,
  FirestoreDeviceTokenRepository,
  FirestoreNotificationOutboxRepository,
  FirestoreOwnerNoticeRepository,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import { hasEffectiveNotificationDelivery, notificationDeliveryKey } from '@assistant/persistence';
import {
  registerBuiltinTools,
  registerPortableOwnerNotifyTool,
  type ToolContext,
  ToolRegistry,
} from '@assistant/tools';
import type { ApnsClient } from '@assistant/tools/modules/push';
import { and, eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { FirestoreNudgePolicyRepository } from '../../../packages/firestore/src/nudge-policy.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  drainPushNotificationOutbox,
  notifyOwnerByPush,
  type PushChannelDeps,
} from '../../../packages/modules/src/push/channel.js';
import { policyGatedOutOfBand } from './deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

type NotifyEveningOwner = NonNullable<Parameters<typeof registerBuiltinTools>[1]['notifyOwner']>;

async function postgres() {
  const { db, close } = await createIsolatedTestDatabase();
  const settings = createPostgresSettingsPersistence(db);
  const owner = await settings.settings.getOwner();
  if (!owner) throw new Error('Missing synthetic PostgreSQL owner');
  return {
    settings,
    agentId: owner.id,
    async prepareEvening(now: Date, notifyOwner: NotifyEveningOwner) {
      await db
        .update(schedules)
        .set({ enabled: true, nextRunAt: now })
        .where(and(eq(schedules.agentId, owner.id), eq(schedules.name, 'tomorrow-check')));
      const registry = registerBuiltinTools(new ToolRegistry(), {
        embed: async () => [],
        workspace: {} as Parameters<typeof registerBuiltinTools>[1]['workspace'],
        notifyOwner,
      });
      return { db, registry, repo: createPostgresScheduleRepository(db) };
    },
    async savedEvening(taskId: string) {
      return (
        await db.select({ text: messages.text }).from(messages).where(eq(messages.taskId, taskId))
      ).map((row) => row.text);
    },
    policy: createPostgresNudgePolicyRepository(db),
    devices: createPostgresDeviceTokenRepository(db),
    outbox: createPostgresNotificationOutboxRepository(db),
    readLeg: async (deliveryKey: string) =>
      (
        await db
          .select()
          .from(notificationOutbox)
          .where(
            and(
              eq(notificationOutbox.agentId, owner.id),
              eq(notificationOutbox.deliveryKey, deliveryKey),
            ),
          )
      )[0],
    close,
  };
}

async function firestore() {
  const store = emulatorStore();
  const agentId = randomUUID();
  const now = new Date();
  await store.doc('agents', agentId).set({
    id: agentId,
    name: 'Fixture',
    timezone: 'UTC',
    locale: 'en',
    signature: '',
    createdAt: now,
    updatedAt: now,
  });
  const settings = createFirestoreSettingsPersistence(store, agentId);
  const policy = new FirestoreNudgePolicyRepository(store, agentId);
  return {
    settings,
    agentId,
    async prepareEvening(now: Date, notifyOwner: NotifyEveningOwner) {
      const repo = new FirestoreScheduleRepository(store);
      await repo.ensure({
        agentId,
        name: 'tomorrow-check',
        enabled: true,
        cron: '30 19 * * *',
        nextRunAt: now,
        taskTemplate: { type: 'scheduled', instruction: 'Check the synthetic agenda.' },
      });
      const notices = new FirestoreOwnerNoticeRepository(store, agentId);
      const registry = registerPortableOwnerNotifyTool(new ToolRegistry(), {
        post: (input) => notices.postToolNotice(input),
        notifyOwner,
      });
      return { db: {} as Db, repo, registry };
    },
    async savedEvening(taskId: string) {
      return (await store.collection('messages').where('taskId', '==', taskId).get()).docs.map(
        (doc) => doc.get('text'),
      );
    },
    policy,
    devices: new FirestoreDeviceTokenRepository(store),
    outbox: new FirestoreNotificationOutboxRepository(store, agentId),
    readLeg: async (deliveryKey: string) =>
      (
        await store
          .collection('notificationOutbox')
          .where('agentId', '==', agentId)
          .where('deliveryKey', '==', deliveryKey)
          .get()
      ).docs[0]?.data(),
    close: () => disposeStore(store),
  };
}

const cases = [
  { name: 'PostgreSQL', setup: postgres, skip: !process.env.ASSISTANT_TEST_TARGET_TOKEN },
  { name: 'Firestore', setup: firestore, skip: !process.env.FIRESTORE_EMULATOR_HOST },
];

for (const { name, setup, skip } of cases) {
  it.skipIf(skip)(
    `${name}: saves an independent overnight window and rechecks a queued phone send`,
    async () => {
      const {
        settings,
        policy,
        agentId,
        devices,
        outbox,
        readLeg,
        prepareEvening,
        savedEvening,
        close,
      } = await setup();
      try {
        const facade = createSettingsFacade(settings);
        const owner = { id: agentId, timezone: 'UTC', name: 'Fixture' };
        await facade.updateAssistantSettings({ timezone: 'UTC', locale: 'en', signature: '' });
        await facade.updateQuietHours(agentId, { quietStartMin: 8 * 60, quietEndMin: 9 * 60 });
        const selection = { sleepStart: '22:00', sleepEnd: '07:00' };
        await expect(facade.updateSleepWindow('foreign-owner', selection)).resolves.toHaveProperty(
          'error',
        );
        await expect(
          facade.updateSleepWindow(agentId, { ...selection, sleepStart: '06:00' }),
        ).resolves.toHaveProperty('error');
        await expect(facade.updateSleepWindow(agentId, selection)).resolves.toEqual({});
        await expect(createSettingsFacade(settings).getOverview()).resolves.toMatchObject({
          notificationPrefs: {
            ...selection,
            quietStart: '08:00',
            quietEnd: '09:00',
            windDownEnabled: false,
            shortNightEnabled: false,
          },
        });

        // Exercise the production gate and durable push outbox with a synthetic provider.
        const token = 'a'.repeat(64);
        await devices.register(agentId, { token, platform: 'ios', environment: 'sandbox' });
        const send = vi
          .fn()
          .mockResolvedValueOnce({ ok: false, status: 503 })
          .mockResolvedValueOnce({ ok: false, status: 503 })
          .mockResolvedValue({ ok: true, apnsId: 'synthetic-acceptance' });
        const push: PushChannelDeps = {
          apns: { configured: () => true, send } as unknown as ApnsClient,
          devices,
          notificationOutbox: outbox,
          owner: async () => owner,
          admitAmbientSleepWindow: (id, now) =>
            policy.evaluate({ ...owner, id }, { urgency: 'ambient', sleepWindowOnly: true, now }),
        };
        const phone = policyGatedOutOfBand(policy, async () => owner, {
          notifyOwner: (input) => notifyOwnerByPush(push, input),
          notifyApprovals: async () => {},
        });
        const conversationId = randomUUID();
        const messageId = randomUUID();
        const pending = {
          urgency: 'ambient' as const,
          text: 'Synthetic invoice review',
          deliveryKey: 'd12:retry',
          conversationId,
          savedMessageTarget: { kind: 'pulse-review' as const, agentId, conversationId, messageId },
        };
        const evening = new Date('2026-08-25T21:59:50Z');
        const start = new Date('2026-08-25T22:00:00Z');
        vi.useFakeTimers({ toFake: ['Date'], now: evening });
        await expect(phone.notifyOwner(pending)).resolves.toMatchObject({
          legs: [{ status: 'failed' }],
        });
        expect(send.mock.calls[0]?.[0]).toMatchObject({
          category: 'ASSISTANT_PULSE_REVIEW',
          data: { agentId, conversationId, messageId, messageKind: 'pulse-review' },
        });
        // Before the upgrade, ordinary push intents did not encode urgency.
        const legacy = { text: 'Synthetic unclassified notice', deliveryKey: 'd12:legacy' };
        await expect(notifyOwnerByPush(push, legacy)).resolves.toMatchObject({
          legs: [{ status: 'failed' }],
        });
        const legacyKey = notificationDeliveryKey('outbox', agentId, legacy.deliveryKey);
        const legacyLeg = await readLeg(legacyKey);
        expect(legacyLeg?.payload).not.toHaveProperty('urgency');
        expect(send).toHaveBeenCalledTimes(2);

        vi.setSystemTime(start);
        await expect(
          phone.notifyOwner({ ...pending, deliveryKey: 'd12:bedtime' }),
        ).resolves.toEqual({
          legs: [{ channel: 'out-of-band', status: 'held', reason: 'sleep-window' }],
        });
        vi.setSystemTime(new Date('2026-08-25T22:00:06Z'));
        expect(await drainPushNotificationOutbox(push)).toBe(2);
        await expect(
          readLeg(notificationDeliveryKey('outbox', agentId, pending.deliveryKey)),
        ).resolves.toMatchObject({
          status: 'skipped',
          attempts: 2,
          result: { reason: 'sleep-window' },
        });
        await expect(readLeg(legacyKey)).resolves.toMatchObject({
          status: 'delivered',
          attempts: 2,
          providerMessageId: 'synthetic-acceptance',
        });
        expect(send).toHaveBeenCalledTimes(3);
        expect(send.mock.calls[2]?.[0]).toMatchObject({ body: legacy.text });
        await expect(phone.notifyOwner(pending)).resolves.toMatchObject({
          legs: [{ status: 'held', reason: 'sleep-window' }],
        });
        await expect(
          phone.notifyOwner({ text: 'Owner reminder', urgency: 'interrupt' }),
        ).resolves.toMatchObject({
          legs: [{ status: 'delivered' }],
        });
        expect(send).toHaveBeenCalledTimes(4);

        vi.setSystemTime(new Date('2026-08-26T07:00:00Z'));
        expect(await drainPushNotificationOutbox(push)).toBe(0);
        await expect(
          phone.notifyOwner({ ...pending, deliveryKey: 'd12:morning' }),
        ).resolves.toMatchObject({
          legs: [{ status: 'delivered' }],
        });
        expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
          category: 'ASSISTANT_PULSE_REVIEW',
          data: { agentId, conversationId, messageId, messageKind: 'pulse-review' },
        });
        vi.setSystemTime(new Date('2026-08-26T08:00:00Z'));
        await expect(
          phone.notifyOwner({ ...pending, deliveryKey: 'd12:quiet' }),
        ).resolves.toMatchObject({
          legs: [{ status: 'held', reason: 'quiet-hours' }],
        });
        await expect(
          facade.updateSleepWindow(agentId, { sleepStart: '', sleepEnd: '' }),
        ).resolves.toEqual({});
        await expect(settings.settings.getNotificationPrefs(agentId)).resolves.toMatchObject({
          sleepStartMin: null,
          sleepEndMin: null,
          quietStartMin: 8 * 60,
          quietEndMin: 9 * 60,
        });
        vi.setSystemTime(new Date('2026-08-26T22:00:00Z'));
        await expect(
          phone.notifyOwner({ ...pending, deliveryKey: 'd12:after-opt-out' }),
        ).resolves.toMatchObject({ legs: [{ status: 'delivered' }] });
        expect(send).toHaveBeenCalledTimes(6);

        const enabled = {
          ...selection,
          sleepStart: '20:00',
          windDownEnabled: true,
          shortNightEnabled: true,
        };
        await expect(facade.updateSleepWindow(agentId, enabled)).resolves.toEqual({});
        await expect(createSettingsFacade(settings).getOverview()).resolves.toMatchObject({
          notificationPrefs: enabled,
        });
        const lookAheadAt = new Date('2026-08-27T19:30:00Z');
        vi.setSystemTime(lookAheadAt);
        const toolDeps = await prepareEvening(lookAheadAt, async (input) => {
          if (!hasEffectiveNotificationDelivery(await phone.notifyOwner(input))) {
            throw new Error('No synthetic phone delivery');
          }
        });
        const [eveningTask] = (
          await runScheduleBatch(toolDeps.repo, 'UTC', { now: lookAheadAt })
        ).filter((entry) => entry.schedule === 'tomorrow-check');
        if (!eveningTask) throw new Error('Missing the daily look-ahead task');
        const ownerNotify = toolDeps.registry.get('owner.notify')?.tool;
        if (!ownerNotify) throw new Error('Missing evening owner notification tool');
        const text = 'Synthetic look-ahead: confirm tomorrow’s appointment.';
        // Script only the model's tool arguments. The schedule, chat save, and phone policy are real.
        await expect(
          ownerNotify.execute({ message: text, ping: true }, {
            taskId: eveningTask.taskId,
            agentId,
            db: toolDeps.db,
            trust: 'assistant',
            tainted: false,
            now: () => lookAheadAt,
          } as ToolContext),
        ).resolves.toMatchObject({ notified: true, pinged: false });
        expect(await savedEvening(eveningTask.taskId)).toEqual([text]);
        expect(send).toHaveBeenCalledTimes(6);
        expect(await runScheduleBatch(toolDeps.repo, 'UTC', { now: lookAheadAt })).toEqual([]);
      } finally {
        vi.useRealTimers();
        await close();
      }
    },
    30_000,
  );
}
