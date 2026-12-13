import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getChatConversationView } from '@assistant/application/chat';
import { pulsePhoneHoldsView } from '@assistant/application/proactive-health';
import { loadConfig } from '@assistant/config';
import { type ExecutorDeps, executeTask, runDueSchedules } from '@assistant/core';
import type { Db } from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreReminderRepository,
  FirestoreScheduleRepository,
  firestorePulsePhoneHoldClaims,
} from '@assistant/firestore';
import { firestoreReminderPhoneOutcomes } from '@assistant/firestore/reminder-cost-publications';
import { remindersModule } from '@assistant/modules';
import {
  notificationDeliveryKey,
  notificationLeg,
  notificationOutboxDeliveryKey,
  reminderOccurrenceOperation,
} from '@assistant/persistence';
import { AmbiguousApnsDeliveryError } from '@assistant/tools/modules/push';
import { ToolRegistry } from '@assistant/tools/registry';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallationStore } from '../../../packages/firestore/src/store.js';
import { decodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { notifyOwnerByPush } from '../../../packages/modules/src/push/channel.js';
import { capturePush, replayAmbientSleepAdmission } from './capture-push.fixture.js';
import { type AgentDeps, agentServices, policyGatedOutOfBand } from './deps.js';

const TIMEZONE = 'America/Los_Angeles';
const CHAT_ID = randomUUID();

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'Firestore scheduled reminder delivery',
  () => {
    const agentId = randomUUID();
    let store: InstallationStore;
    let registry: ToolRegistry;
    let deps: ExecutorDeps;
    let schedules: FirestoreScheduleRepository;
    let sqlAccesses: string[];
    let notifyOwner: ReturnType<typeof vi.fn<NonNullable<ExecutorDeps['notifyOwner']>>>;

    beforeEach(async () => {
      vi.stubEnv('METADATA_SERVER_DETECTION', 'none');
      store = emulatorStore();
      sqlAccesses = [];
      // Any SQL, model, or tool-dispatch access is a migration failure here.
      const unavailable = (name: string) =>
        new Proxy(
          {},
          {
            get: (_target, property) => {
              sqlAccesses.push(`${name}.${String(property)}`);
              throw new Error(`Unexpected ${name} access: ${String(property)}`);
            },
          },
        );
      schedules = new FirestoreScheduleRepository(store);
      registry = new ToolRegistry();
      remindersModule.create({
        config: loadConfig({ ASSISTANT_MODULES: 'reminders' }),
        db: unavailable('db') as Db,
        registry,
        router: {} as never,
        workspace: {} as never,
        workspacePrefix: 'workspace/test',
        workspaceRoot: '/tmp/test',
        repoRoot: '/tmp/test',
        persistence: {} as never,
        portableReminders: {
          schedules,
          reminders: new FirestoreReminderRepository(store),
          getTimezone: async () => TIMEZONE,
        },
      });
      notifyOwner = vi.fn<NonNullable<ExecutorDeps['notifyOwner']>>(async () =>
        notificationLeg('push', 'delivered'),
      );
      deps = {
        db: unavailable('db') as Db,
        router: unavailable('router') as ExecutorDeps['router'],
        dispatcher: unavailable('dispatcher') as ExecutorDeps['dispatcher'],
        persistence: createFirestoreExecutionPersistence(store, agentId, {
          provider: 'synthetic',
          model: 'reminder-fixture',
          dimensions: 1536,
          revision: '1',
        }),
        notifyOwner,
      };
      await store.doc('agents', agentId).set({
        id: agentId,
        name: 'Synthetic owner',
        timezone: TIMEZONE,
        createdAt: new Date(),
      });
      await store.doc('conversations', CHAT_ID).set({
        id: CHAT_ID,
        agentId,
        channel: 'chat',
        trust: 'owner',
        title: 'Chat',
        isPrimary: true,
        archivedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    });

    afterEach(async () => {
      await disposeStore(store);
      vi.unstubAllEnvs();
    });

    function toolContext(now: Date, conversationId?: string) {
      return {
        taskId: randomUUID(),
        agentId,
        trust: 'owner',
        tainted: false,
        db: {} as Db,
        now: () => now,
        signal: new AbortController().signal,
        log: async () => {},
        ...(conversationId ? { conversationId } : {}),
      } as never;
    }

    async function createReminder(
      args: Record<string, unknown>,
      now: Date,
      conversationId?: string,
    ): Promise<string> {
      const tool = registry.get('reminder.create')?.tool;
      if (!tool) throw new Error('reminder.create was not registered');
      const created = (await tool.execute(args, toolContext(now, conversationId))) as {
        reminderId: string;
      };
      return created.reminderId;
    }

    async function fire(now: Date): Promise<string[]> {
      const fired = await runDueSchedules(schedules, TIMEZONE, { now });
      return fired.map((item) => item.taskId);
    }

    async function messagesIn(conversationId: string) {
      const snapshot = await store
        .collection('messages')
        .where('conversationId', '==', conversationId)
        .get();
      return snapshot.docs.map((doc) => doc.data());
    }

    it('delivers a one-time reminder into its chat once, stamps the schedule, and pings ambiently', async () => {
      const created = new Date('2026-09-23T16:00:00.000Z');
      const reminderId = await createReminder(
        { text: 'Pick up the package', inMinutes: 15 },
        created,
        CHAT_ID,
      );
      const firedAt = new Date('2026-09-23T16:16:00.000Z');
      const [taskId] = await fire(firedAt);
      if (!taskId) throw new Error('reminder did not fire');

      const pushes: string[] = [];
      notifyOwner.mockImplementationOnce(async (input) => {
        const target = input.savedMessageTarget;
        if (!target) throw new Error('Missing exact reminder target');
        const [row, schedule, receipts] = await Promise.all([
          store.doc('messages', target.messageId).get(),
          store.doc('schedules', reminderId).get(),
          store.collection('reminderDeliveries').where('taskId', '==', taskId).get(),
        ]);
        expect(row.data()).toMatchObject({ conversationId: CHAT_ID, taskId });
        expect(schedule.get('taskTemplate.reminderDeliveredAt')).toEqual(expect.any(String));
        expect(receipts.docs.map((doc) => doc.get('messageId'))).toEqual([target.messageId]);
        if (!deps.persistence) throw new Error('Missing reminder persistence');
        return notifyOwnerByPush(
          {
            apns: capturePush(pushes),
            owner: async () => ({ id: agentId, name: 'Synthetic owner' }),
            devices: {
              listActive: async () => [{ token: 'synthetic-device', environment: 'sandbox' }],
              invalidate: async () => {},
            },
            notificationOutbox: deps.persistence.notificationOutbox,
            admitAmbientSleepWindow: replayAmbientSleepAdmission(
              deps.persistence.nudgePolicy,
              { id: agentId, timezone: TIMEZONE },
              () => firedAt,
            ),
          },
          input,
        );
      });
      expect(await executeTask(deps, taskId)).toEqual({
        outcome: 'done',
        detail: 'reminder: delivered and pinged',
      });
      const delivered = await messagesIn(CHAT_ID);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({
        taskId,
        role: 'assistant',
        origin: 'assistant',
        text: 'Pick up the package',
      });
      expect(JSON.stringify(delivered[0]?.parts)).toContain(`reminder-fired:${taskId}`);
      const [payload] = pushes;
      if (!payload || pushes.length !== 1) throw new Error('Expected one reminder push');
      const { savedMessageTarget: target } = notifyOwner.mock.calls[0]?.[0] ?? {};
      if (!target) throw new Error('Missing exact reminder target');
      expect(JSON.parse(payload)).toMatchObject({
        aps: { category: 'ASSISTANT_REMINDER_OCCURRENCE' },
        reminderSnoozeOperationId: reminderOccurrenceOperation(target, 'snooze'),
        reminderDoneOperationId: reminderOccurrenceOperation(target, 'done'),
        route: 'chat',
        agentId: target.agentId,
        conversationId: target.conversationId,
        messageId: target.messageId,
        messageKind: 'reminder',
      });
      const chat = new FirestoreApplicationChatPersistence(store, agentId);
      const opened = await getChatConversationView(chat, CHAT_ID, { savedMessageTarget: target });
      expect(opened?.notificationMessageId).toBe(target.messageId);
      expect(opened?.messages[0]?.id).toBe(target.messageId);
      const evidenceDirectory = process.env.ASSISTANT_REMINDER_OPEN_EVIDENCE;
      if (evidenceDirectory) {
        writeFileSync(join(evidenceDirectory, 'reminder.apns'), payload);
        writeFileSync(
          join(evidenceDirectory, 'reminder-saved.json'),
          JSON.stringify({
            target,
            owner: decodeRecord((await store.doc('agents', agentId).get()).data()),
            conversation: opened?.conversation,
            message: decodeRecord(delivered[0]),
          }),
        );
      }
      const schedule = (await store.doc('schedules', reminderId).get()).data();
      expect(schedule?.taskTemplate?.reminderDeliveredAt).toEqual(expect.any(String));
      expect(schedule?.enabled).toBe(false);
      expect(notifyOwner).toHaveBeenCalledExactlyOnceWith({
        taskId,
        conversationId: CHAT_ID,
        text: 'Pick up the package',
        urgency: 'ambient',
        savedMessageTarget: {
          kind: 'reminder',
          agentId,
          conversationId: CHAT_ID,
          messageId: delivered[0]?.id,
          reminderOccurrenceActions: true,
        },
      });
      expect((await store.doc('tasks', taskId).get()).get('status')).toBe('done');
      expect(await executeTask(deps, taskId)).toEqual({ outcome: 'not_claimable' });
      expect(await messagesIn(CHAT_ID)).toHaveLength(1);
      expect(sqlAccesses).toEqual([]);
    });

    it('routes a reminder without a chat to one Notifications conversation', async () => {
      const created = new Date('2026-09-23T16:00:00.000Z');
      await createReminder({ text: 'Water the plants', inMinutes: 5 }, created);
      await createReminder({ text: 'Call the dentist', inMinutes: 6 }, created);
      const taskIds = await fire(new Date('2026-09-23T16:10:00.000Z'));
      expect(taskIds).toHaveLength(2);
      for (const taskId of taskIds) {
        expect((await executeTask(deps, taskId)).outcome).toBe('done');
      }
      const notifications = await store
        .collection('conversations')
        .where('agentId', '==', agentId)
        .where('title', '==', 'Notifications')
        .get();
      expect(notifications.size).toBe(1);
      const conversationId = String(notifications.docs[0]?.get('id') ?? '');
      expect((await messagesIn(conversationId)).map((message) => message.text).sort()).toEqual([
        'Call the dentist',
        'Water the plants',
      ]);
      expect(await messagesIn(CHAT_ID)).toHaveLength(0);
      expect(sqlAccesses).toEqual([]);
    });

    it('reports only exact settled reminder pushes and keeps policy holds separate', async () => {
      const persistence = deps.persistence;
      const policy = persistence?.nudgePolicy;
      if (!persistence || !policy) throw new Error('Missing Firestore reminder persistence');
      const firedAt = new Date('2026-12-20T22:30:00Z');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(firedAt);
      try {
        const owner = { id: agentId, name: 'Synthetic owner', timezone: 'UTC' };
        const pushes: string[] = [];
        const apns = capturePush(pushes);
        const devices = [
          { token: 'fictional-reminder-device-one', environment: 'sandbox' as const },
          { token: 'fictional-reminder-device-two', environment: 'sandbox' as const },
        ];
        const preferences = store.doc('notificationPrefs', agentId);
        let deviceCount = 2;
        let startSleepAtDispatch = false;
        const composed = agentServices({
          config: { PERSISTENCE_DRIVER: 'firestore', FIRESTORE_AGENT_ID: agentId },
          firestoreStore: store,
          persistence,
          modules: { emailObservers: [], durableEmailObservers: [] },
          outOfBandNotifier: policyGatedOutOfBand(policy, async () => owner, {
            notifyApprovals: async () => undefined,
            notifyOwner: (input) =>
              notifyOwnerByPush(
                {
                  owner: async () => owner,
                  apns,
                  notificationOutbox: persistence.notificationOutbox,
                  devices: {
                    listActive: async () => {
                      if (startSleepAtDispatch)
                        await preferences.set({
                          agentId,
                          sleepStartMin: 22 * 60,
                          sleepEndMin: 7 * 60,
                        });
                      return devices.slice(0, deviceCount);
                    },
                    invalidate: async () => {},
                  },
                  admitAmbientSleepWindow: replayAmbientSleepAdmission(
                    policy,
                    owner,
                    () => firedAt,
                  ),
                },
                input,
              ),
          }),
        } as unknown as AgentDeps).ownerNotifier;
        notifyOwner.mockImplementation((input) => composed.notifyOwner(input));
        const asOf = new Date(+firedAt + 1_000);
        const read = (ownerId = agentId) => firestoreReminderPhoneOutcomes(store, ownerId, asOf);

        async function send(text: string) {
          await createReminder({ text, inMinutes: 1 }, new Date(+firedAt - 120_000), CHAT_ID);
          const [taskId] = await fire(firedAt);
          if (!taskId) throw new Error('Reminder did not fire');
          expect(await executeTask(deps, taskId)).toMatchObject({ outcome: 'done' });
          const target = notifyOwner.mock.calls.at(-1)?.[0].savedMessageTarget;
          if (!target) throw new Error('Missing saved reminder target');
          const key = notificationOutboxDeliveryKey(
            agentId,
            notificationDeliveryKey('owner-notice', taskId, CHAT_ID, text),
          );
          const matchingLegs = await store
            .collection('notificationOutbox')
            .where('deliveryKey', '==', key)
            .get();
          return {
            key,
            target,
            taskId,
            legs: matchingLegs.docs.filter((leg) => leg.get('adapter') === 'push'),
          };
        }

        const accepted = await send('Bring the rehearsal script');
        expect(pushes).toHaveLength(2);
        expect(accepted.legs).toHaveLength(2);
        for (const leg of accepted.legs)
          expect(leg.data()).toMatchObject({
            status: 'delivered',
            providerMessageId: 'fictional-push',
            payload: {
              data: {
                agentId,
                conversationId: CHAT_ID,
                messageKind: 'reminder',
                messageId: accepted.target.messageId,
                taskId: accepted.taskId,
              },
            },
          });
        expect(await read()).toEqual({
          saved: 1,
          acknowledged: 1,
          sleepWindowSkipped: 0,
          failedOrSkipped: 0,
          unknown: 0,
        });

        deviceCount = 1;
        startSleepAtDispatch = true;
        const sleepSkipped = await send('Set out a fictional prop');
        expect(sleepSkipped.legs).toHaveLength(1);
        expect(sleepSkipped.legs[0]?.data()).toMatchObject({
          status: 'skipped',
          result: { reason: 'sleep-window' },
        });
        expect(pushes).toHaveLength(2);

        startSleepAtDispatch = false;
        await preferences.set({ agentId, quietStartMin: 22 * 60, quietEndMin: 7 * 60 });
        expect((await send('Check the fictional call sheet')).legs).toEqual([]);
        expect(
          await pulsePhoneHoldsView(firestorePulsePhoneHoldClaims(store), agentId, asOf),
        ).toEqual({
          total: 1,
          byKind: [{ label: 'Scheduled reminders', reasons: [{ label: 'Quiet hours', count: 1 }] }],
        });
        await preferences.delete();
        deviceCount = 0;
        const noDevice = await send('Pack a fictional costume');
        expect(noDevice.legs).toEqual([]);

        deviceCount = 1;
        const dispatch = vi.spyOn(apns, 'send');
        dispatch.mockRejectedValueOnce(
          new AmbiguousApnsDeliveryError('Synthetic dropped response'),
        );
        const ambiguous = await send('Review the fictional seating plan');
        expect(ambiguous.legs[0]?.data()).toMatchObject({ status: 'unknown' });
        dispatch.mockResolvedValueOnce({
          ok: false,
          unregistered: false,
          status: 400,
          reason: 'Synthetic provider rejection',
        });
        const failed = await send('Review the fictional cue sheet');
        expect(failed.legs[0]?.data()).toMatchObject({ status: 'failed', retryable: false });

        const legacy = await send('Collect the fictional tickets');
        const [legacyLeg] = legacy.legs;
        if (!legacyLeg) throw new Error('Missing legacy-control push leg');
        await legacyLeg.ref.update({ 'payload.data.messageKind': null });
        const expected = {
          saved: 7,
          acknowledged: 1,
          sleepWindowSkipped: 1,
          failedOrSkipped: 1,
          unknown: 4,
        };
        expect(await read()).toEqual(expected);

        const [firstAccepted, secondAccepted] = accepted.legs;
        if (!firstAccepted || !secondAccepted) throw new Error('Missing accepted push legs');
        await firstAccepted.ref.update({ status: 'unknown', providerMessageId: null });
        expect(await read()).toEqual(expected);
        await secondAccepted.ref.update({ 'payload.data.messageId': randomUUID() });
        expect(await read()).toEqual({ ...expected, acknowledged: 0, unknown: 5 });
        await secondAccepted.ref.update({ payload: null });
        expect(await read()).toEqual({ ...expected, acknowledged: 0, unknown: 5 });
        await store.doc('messages', ambiguous.target.messageId).update({ hiddenAt: firedAt });
        await store.doc('messages', failed.target.messageId).delete();
        expect(await read()).toEqual({
          saved: 5,
          acknowledged: 0,
          sleepWindowSkipped: 1,
          failedOrSkipped: 0,
          unknown: 4,
        });
        expect(await read(randomUUID())).toEqual({
          saved: 0,
          acknowledged: 0,
          sleepWindowSkipped: 0,
          failedOrSkipped: 0,
          unknown: 0,
        });
        dispatch.mockRestore();
        expect(sqlAccesses).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('never delivers a reminder cancelled after it fired', async () => {
      const created = new Date('2026-09-23T16:00:00.000Z');
      const reminderId = await createReminder(
        { text: 'Move the car', inMinutes: 1 },
        created,
        CHAT_ID,
      );
      const [taskId] = await fire(new Date('2026-09-23T16:02:00.000Z'));
      if (!taskId) throw new Error('reminder did not fire');
      expect(
        (await new FirestoreReminderRepository(store).cancel(agentId, reminderId)).cancelled,
      ).toBe(true);
      expect(await executeTask(deps, taskId)).toEqual({ outcome: 'not_claimable' });
      expect(await messagesIn(CHAT_ID)).toHaveLength(0);
      expect(notifyOwner).not.toHaveBeenCalled();
      expect(sqlAccesses).toEqual([]);
    });

    it('does not append a second message when a recurring occurrence is re-run', async () => {
      // Relative to the real clock: creating a recurring reminder may stamp
      // its first run from the current time, whatever the tool context says.
      const now = new Date();
      await createReminder({ text: 'Stand up and stretch', time: '09:00' }, now, CHAT_ID);
      // At most one occurrence can be due within a day of creation; a pass two
      // days later fires exactly the next due one.
      await fire(now);
      const [taskId] = await fire(new Date(now.getTime() + 2 * 24 * 3_600_000));
      if (!taskId) throw new Error('recurring reminder did not fire');
      expect((await executeTask(deps, taskId)).outcome).toBe('done');

      // A worker that crashed after committing delivery but before completing
      // the task is recovered and runs the same occurrence again.
      await store.doc('tasks', taskId).update({
        status: 'pending',
        lockedUntil: null,
        leaseToken: null,
        runAfter: null,
      });
      expect(await executeTask(deps, taskId)).toEqual({
        outcome: 'done',
        detail: 'reminder: not delivered (cancelled, already delivered, or lease lost)',
      });
      expect(await messagesIn(CHAT_ID)).toHaveLength(1);
      expect(notifyOwner).toHaveBeenCalledOnce();
      expect(sqlAccesses).toEqual([]);
    });
  },
);
