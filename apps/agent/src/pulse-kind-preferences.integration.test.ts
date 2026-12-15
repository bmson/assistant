import { randomUUID } from 'node:crypto';
import { createSettingsFacade } from '@assistant/application/settings';
import { proactivePublishingCostsView } from '@assistant/application/tasks';
import { resetConfigForTest } from '@assistant/config';
import { type ExecutorDeps, executeTask } from '@assistant/core';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSettingsPersistence,
  FirestoreScheduleRepository,
  firestoreSavedPulseDeliveryClaims,
  proactiveMomentDocumentId,
  readFirestorePulseActivity,
} from '@assistant/firestore';
import { firestorePulseCostPublications } from '@assistant/firestore/pulse-cost-publications';
import {
  billDueMomentKey,
  commitmentDueMomentKey,
  type EmailContentProvenanceSnapshot,
  extractBillEmailEvidence,
  extractPracticeChangeMail,
  momentReceiptId,
  notificationDeliveryKey,
  notificationLeg,
  notificationOutboxDeliveryKey,
  PROACTIVE_AWARENESS_SCHEDULE,
  PULSE_SCHEDULE,
  type PulseRepository,
  pulseNoticeMessageId,
  type Records,
} from '@assistant/persistence';
import { expect, it, vi } from 'vitest';
import { toSnapshotRow } from '../../../packages/core/src/proactive/calendar-diff.js';
import { encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { notifyOwnerByPush } from '../../../packages/modules/src/push/channel.js';
import { capturePush } from './capture-push.fixture.js';
import { policyGatedOutOfBand } from './deps.js';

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

async function fixture() {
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
    ) as ExecutorDeps['db'],
    store,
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
    seedCommitment: async (now: Date) => {
      const row = commitmentAt(now);
      await store.doc('commitments', row.id).set({ ...row, agentId, conversationId: randomUUID() });
      return commitmentDueMomentKey(row.id, row.dueAt);
    },
    seedMail: (row: Partial<Records['emailIngest']> & { id: string }) => {
      return store.doc('emailIngest', row.id).set(encodeRecord(row));
    },
    async readNotices(taskId: string) {
      const docs = await store.collection('messages').where('taskId', '==', taskId).get();
      return docs.docs.map((doc) => ({
        id: doc.get('id') as string,
        text: doc.get('text') as string,
        parts: doc.get('parts') as unknown,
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

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'applies live kind choices at scheduled admission and preserves earlier notices and policy receipts on Firestore',
  { timeout: 150_000 },
  async () => {
    const f = await fixture();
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
      const schedule = new FirestoreScheduleRepository(f.store);
      await schedule.ensure({
        agentId,
        name: PULSE_SCHEDULE,
        enabled: true,
        cron: '0 * * * *',
        nextRunAt: new Date('2026-08-26T16:00:00Z'),
        taskTemplate: { type: 'scheduled', job: 'pulse.check' },
      });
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
        vi.useFakeTimers({ toFake: ['Date'], now });
        let taskId: string;
        try {
          const [fired] = await runScheduleBatch(schedule, timezone, { now });
          if (!fired || fired.schedule !== PULSE_SCHEDULE) throw new Error('Missing Pulse firing');
          taskId = fired.taskId;
          if (stage.reason === 'daily-cap') {
            await facade.updateDailyAlertLimit(agentId, 1);
            // Consume the owner's local-day phone allowance independently of Pulse admission.
            await notifyOwner({
              urgency: 'ambient',
              text: 'Synthetic independently allowed alert',
              deliveryKey: 'e5-cap-seed',
            });
          }
          const result = await executeTask(deps, taskId);
          expect(result.outcome).toBe('done');
          expect(result.detail).toContain(stage.expected ?? 'kind-disabled');
          expect((await executeTask(deps, taskId)).outcome).toBe('not_claimable');
        } finally {
          vi.useRealTimers();
        }
        const observations = await readFirestorePulseActivity(f.store, agentId, new Date(+now + 1));
        const sameRun = observations.filter(({ recordedAt }) => +recordedAt === +now);
        const expectedHold =
          stage.name === 'in-flight-off' || stage.name === 'still-off' ? 'kind-disabled' : null;
        expect(sameRun).toEqual([
          {
            version: 1,
            recordedAt: now,
            candidates: expect.arrayContaining([
              {
                key: expect.stringMatching(/^[0-9a-f]{64}$/u),
                kind: 'calendar-cancelled',
                hold: expectedHold,
                ...(expectedHold === null ? { outcome: 'saved' } : {}),
              },
              ...(stage.name === 'in-flight-off'
                ? [
                    {
                      key: expect.stringMatching(/^[0-9a-f]{64}$/u),
                      kind: 'commitment-due',
                      hold: null,
                      outcome: 'saved',
                    },
                  ]
                : []),
            ]),
          },
        ]);
        expect(sameRun[0]?.candidates).toHaveLength(stage.name === 'in-flight-off' ? 2 : 1);
        const notices = await f.readNotices(taskId);
        expect(notices).toHaveLength(stage.expected ? 1 : 0);
        if (!stage.expected)
          expect(
            (await f.store.doc('tasks', taskId).get()).get('pulsePublicationDigest'),
          ).toBeUndefined();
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
          if (stage.reason) expect(ping).toMatchObject({ reason: stage.reason, delivered: false });
          else
            expect(pings.find((row) => row.createdAt.getTime() === now.getTime())).toMatchObject({
              reason: null,
              delivered: true,
            });
        } else {
          expect(admitted).toEqual({ kind: 'calendar-cancelled', outcome: 'kind-disabled' });
          expect(call).toBe(-1);
          expect(pings.some(({ createdAt }) => createdAt.getTime() === now.getTime())).toBe(false);
        }
        const snapshot = await pulse.calendarSnapshot(agentId);
        expect(snapshot.find(({ eventId }) => eventId === event.eventId)).toBeUndefined();
        expect(await cancellation()).toBe(!['in-flight-off', 'still-off'].includes(stage.name));
        evidence.push({
          stage: stage.name,
          taskId,
          observations: sameRun,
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
          JSON.stringify({ driver: 'firestore', agentId, evidence, observedAdmissions }),
      );
    } finally {
      await f.close();
    }
  },
);

it
  .skipIf(!process.env.FIRESTORE_EMULATOR_HOST)
  .each([PULSE_SCHEDULE, PROACTIVE_AWARENESS_SCHEDULE.name])(
  'proves one saved %s review without model dispatch only for its completed Firestore publication',
  { timeout: 150_000 },
  async (name) => {
    const f = await fixture();
    const { store, agentId } = f;
    const now = new Date('2026-12-18T19:00:00Z');
    const asOf = new Date(+now + 1);
    vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
    resetConfigForTest();
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      const schedule = new FirestoreScheduleRepository(store);
      const definition =
        name === PULSE_SCHEDULE
          ? { name, cron: '0 * * * *', taskTemplate: { type: 'scheduled', job: 'pulse.check' } }
          : PROACTIVE_AWARENESS_SCHEDULE;
      await schedule.ensure({ ...definition, agentId, enabled: true, nextRunAt: now });
      const momentKey = await f.seedCommitment(now);
      const [fired] = await runScheduleBatch(schedule, timezone, { now });
      if (!fired || fired.schedule !== name) throw new Error('Missing scheduled review');
      const { taskId } = fired;
      expect(
        await executeTask(
          {
            db: f.db,
            persistence: f.execution,
            router: {} as ExecutorDeps['router'],
            dispatcher: {} as ExecutorDeps['dispatcher'],
          },
          taskId,
        ),
      ).toMatchObject({ outcome: 'done', detail: expect.stringContaining('commitment-due') });
      const notices = await f.readNotices(taskId);
      expect(notices).toHaveLength(1);
      const [notice] = notices;
      if (!notice) throw new Error('No saved review card');
      const taskRef = store.doc('tasks', taskId);
      const task = (await taskRef.get()).data();
      if (!task) throw new Error('No saved review task');
      expect(task).toMatchObject({ id: taskId, agentId, status: 'done' });
      const { pulsePublicationDigest, ...legacy } = task;
      expect(pulsePublicationDigest).toMatch(/^[0-9a-f]{64}$/u);
      expect(JSON.stringify(notice.parts)).not.toContain(pulsePublicationDigest);
      const read = async () => {
        const { claims, publications } = await firestorePulseCostPublications(store, agentId, asOf);
        return { claims, publications, costs: proactivePublishingCostsView(claims, publications) };
      };
      const verified = await read();
      expect(verified.claims).toEqual([
        { kind: 'commitment-due', momentKey, hasSavedNotice: true },
      ]);
      expect(verified.publications).toMatchObject([
        {
          kind: 'pulse-execution',
          publicationKey: `pulse-execution:${taskId}`,
          taskId,
          messageId: notice.id,
          cardKeys: [momentKey],
          canonicalPublication: true,
          taskDone: true,
          noModelDispatch: true,
          events: [],
          attempts: [],
        },
      ]);
      expect(verified.costs).toMatchObject({
        pulseExecutions: { saved: 1, known: 1, provenZero: 1, unknown: 0 },
        byKind: [{ label: 'Commitments due', saved: 1, shared: 1, unknown: 0 }],
        sharedWithoutDispatch: [{ label: 'Commitments due', covered: 1, saved: 1 }],
      });
      expect(proactivePublishingCostsView([], verified.publications).sharedWithoutDispatch).toEqual(
        [],
      );
      expect(await firestorePulseCostPublications(store, randomUUID(), asOf)).toMatchObject({
        claims: [],
        publications: [],
      });
      const expectUnpriced = async () => {
        const disputed = await read();
        expect(disputed.claims).toEqual(verified.claims);
        expect(disputed.costs).toMatchObject({
          pulseExecutions: { saved: 1, known: 0, provenZero: 0, unknown: 1 },
          sharedWithoutDispatch: [],
        });
        return disputed.publications;
      };
      // Legacy tasks, altered proofs and changed saved candidates cannot establish zero.
      try {
        for (const replacement of [
          legacy,
          { ...task, pulsePublicationDigest: '0'.repeat(64) },
          {
            ...task,
            pulseActivity: {
              ...task.pulseActivity,
              candidates: [
                {
                  key: 'f'.repeat(64),
                  kind: 'commitment-due',
                  hold: null,
                  outcome: 'saved',
                },
              ],
            },
          },
          { ...task, status: 'running' },
        ]) {
          await taskRef.set(replacement);
          expect(await expectUnpriced()).toMatchObject([{ taskId, noModelDispatch: false }]);
        }
      } finally {
        await taskRef.set(task);
      }

      // The task must be unique even when another message falls outside the read window.
      const extraId = randomUUID();
      const extra = store.doc('messages', extraId);
      try {
        const message = (await store.doc('messages', notice.id).get()).data();
        if (!message) throw new Error('Missing saved review');
        await extra.create({ ...message, id: extraId, createdAt: asOf });
        await expectUnpriced();
      } finally {
        await extra.delete();
      }
      const id = randomUUID();
      const call = store.doc('modelCalls', id);
      try {
        await call.create({ id, taskId: randomUUID() });
        expect(await read()).toEqual(verified);
        await call.update({ taskId });
        expect(await expectUnpriced()).toMatchObject([{ taskId, modelCallObserved: true }]);
      } finally {
        await call.delete();
      }
      expect(await read()).toEqual(verified);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      resetConfigForTest();
      await f.close();
    }
  },
);

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'verifies the original ordinary Pulse delivery even when a same-time copy survives on Firestore',
  { timeout: 90_000 },
  async () => {
    const f = await fixture();
    const { store, agentId } = f;
    const now = new Date('2026-12-18T19:00:00Z');
    const asOf = new Date(+now + 1);
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      const schedule = new FirestoreScheduleRepository(store);
      await schedule.ensure({
        agentId,
        name: PULSE_SCHEDULE,
        enabled: true,
        cron: '0 * * * *',
        nextRunAt: now,
        taskTemplate: { type: 'scheduled', job: 'pulse.check' },
      });
      const momentKey = await f.seedCommitment(now);
      const [fired] = await runScheduleBatch(schedule, timezone, { now });
      if (!fired) throw new Error('Missing scheduled Pulse');
      expect(
        await executeTask(
          {
            db: f.db,
            persistence: f.execution,
            router: {} as ExecutorDeps['router'],
            dispatcher: {} as ExecutorDeps['dispatcher'],
          },
          fired.taskId,
        ),
      ).toMatchObject({ outcome: 'done', detail: expect.stringContaining('commitment-due') });
      const messageId = pulseNoticeMessageId(agentId, momentKey);
      const message = store.doc('messages', messageId);
      const original = (await message.get()).data();
      const moment = store.doc('proactiveMoments', proactiveMomentDocumentId(agentId, momentKey));
      const receipt = (await moment.get()).data();
      if (!original || !receipt) throw new Error('Missing saved Pulse delivery');
      const read = firestoreSavedPulseDeliveryClaims(store);
      const expectDelivery = async (delivered: boolean, pricedClaim = delivered) => {
        const claim = { kind: 'commitment-due', momentKey, hasSavedNotice: delivered };
        expect(await read(agentId, asOf)).toEqual([claim]);
        const costs = await firestorePulseCostPublications(store, agentId, asOf);
        expect(costs.claims).toEqual(pricedClaim ? [claim] : []);
        expect(costs.publications).toHaveLength(pricedClaim ? 1 : 0);
      };
      await expectDelivery(true);
      const copyId = randomUUID();
      const copy = store.doc('messages', copyId);
      await copy.create({ ...original, id: copyId, channelMessageId: null, taskId: null });
      await expectDelivery(true);
      await message.update({ hiddenAt: asOf });
      await expectDelivery(false);
      await message.delete();
      await expectDelivery(false);
      await message.set(original);
      await expectDelivery(true);
      await copy.delete();

      const chat = store.doc('conversations', original.conversationId);
      await chat.update({ channel: 'email' });
      await expectDelivery(false);
      await chat.update({ channel: 'chat', agentId: randomUUID() });
      await expectDelivery(false);
      await chat.update({ agentId });
      await expectDelivery(true);

      // A pre-voting delivery can still be verified without an optional rating binding.
      await store.doc('pulseCardRatings', messageId).delete();
      const oldParts = original.parts.map(
        (part: { type: string; data?: Record<string, unknown> }) => {
          if (part.data?.id !== momentKey) return part;
          const { pulseRatingAvailable: _, ...data } = part.data;
          return { ...part, data };
        },
      );
      await message.update({ parts: oldParts });
      await expectDelivery(true);
      await message.update({ parts: [...oldParts, ...oldParts] });
      await expectDelivery(false);
      await message.update({ parts: oldParts });
      await moment.update({ messageId: copyId });
      await expectDelivery(false);
      const { messageId: _, ...withoutBinding } = receipt;
      await moment.set(withoutBinding);
      await expectDelivery(true);

      // Imported receipts use random identities. Preserve their historical Chat lookup
      // without inferring a scheduled cost publication from the timestamp.
      await message.delete();
      await moment.delete();
      const importedId = randomUUID();
      await store.doc('proactiveMoments', importedId).create({ ...withoutBinding, id: importedId });
      await copy.create({
        ...original,
        id: copyId,
        parts: oldParts,
        channelMessageId: null,
        taskId: null,
      });
      await expectDelivery(true, false);
      await chat.update({ channel: 'email' });
      await expectDelivery(false);
    } finally {
      vi.useRealTimers();
      await f.close();
    }
  },
);

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'keeps saved Pulse cards, settled Apple Push outcomes, and initial holds distinct on Firestore',
  { timeout: 150_000 },
  async () => {
    const f = await fixture();
    const { store, agentId, execution } = f;
    const policy = execution.nudgePolicy;
    const outbox = execution.notificationOutbox;
    if (!policy || !outbox) throw new Error('Synthetic phone persistence missing');
    try {
      const first = new Date('2026-12-18T16:00:00Z');
      const interval = 2 * 3_600_000;
      const schedule = new FirestoreScheduleRepository(store);
      await schedule.ensure({
        agentId,
        name: PULSE_SCHEDULE,
        enabled: true,
        cron: '0 */2 * * *',
        nextRunAt: first,
        taskTemplate: { type: 'scheduled', job: 'pulse.check' },
      });
      const owner = { id: agentId, timezone, name: 'Synthetic owner' };
      const settings = createSettingsFacade(f.settings);
      await settings.updateDailyAlertLimit(agentId, 10);
      const pushes: string[] = [];
      const apns = capturePush(pushes);
      const send = vi.spyOn(apns, 'send');
      const devices = ['fictional-pulse-a', 'fictional-pulse-b'].map((token) => ({
        token,
        environment: 'sandbox' as const,
      }));
      const results = [
        'accepted',
        'skipped',
        'rejected',
        'retry',
        'sms-only',
        'policy-held',
      ] as const;
      let hiddenMessageId: string | undefined;
      let acknowledgedLegIds: string[] = [];
      vi.useFakeTimers({ toFake: ['Date'] });
      for (const [index, result] of results.entries()) {
        const now = new Date(+first + index * interval);
        vi.setSystemTime(now);
        await f.seedCommitment(now);
        if (result === 'policy-held')
          await settings.updateQuietHours(agentId, {
            quietStartMin: 17 * 60,
            quietEndMin: 19 * 60,
          });
        if (result === 'rejected' || result === 'retry')
          send.mockResolvedValueOnce({
            ok: false,
            status: result === 'rejected' ? 400 : 503,
            unregistered: false,
            reason: 'Synthetic provider rejection',
          });
        const notifier = policyGatedOutOfBand(policy, async () => owner, {
          notifyApprovals: async () => undefined,
          notifyOwner: (input) =>
            result === 'sms-only'
              ? Promise.resolve(notificationLeg('sms', 'delivered'))
              : notifyOwnerByPush(
                  {
                    apns,
                    owner: async () => owner,
                    notificationOutbox: outbox,
                    devices: {
                      listActive: async () => devices.slice(0, result === 'accepted' ? 2 : 1),
                      invalidate: async () => {},
                    },
                    admitAmbientSleepWindow: async () =>
                      result === 'skipped'
                        ? { deliver: false, reason: 'sleep-window' }
                        : { deliver: true },
                  },
                  input,
                ),
        });
        const [fired] = await runScheduleBatch(schedule, timezone, { now });
        if (!fired) throw new Error('Expected a scheduled Pulse task');
        expect(
          await executeTask(
            {
              db: f.db,
              persistence: execution,
              router: {} as ExecutorDeps['router'],
              dispatcher: {} as ExecutorDeps['dispatcher'],
              notifyOwner: notifier.notifyOwner,
            },
            fired.taskId,
          ),
        ).toMatchObject({ outcome: 'done', detail: expect.stringContaining('commitment-due') });
        const [message] = await f.readNotices(fired.taskId);
        if (!message) throw new Error('Missing scheduled Pulse card');
        const moments = await store
          .collection('proactiveMoments')
          .where('agentId', '==', agentId)
          .where('deliveredAt', '==', now)
          .get();
        expect(moments.size).toBe(1);
        const [moment] = moments.docs;
        if (!moment) throw new Error('Missing saved Pulse occurrence');
        if (result === 'sms-only') expect(moment.get('pinged')).toBe(true);
        const key = notificationOutboxDeliveryKey(
          agentId,
          notificationDeliveryKey('pulse-notice', moment.get('momentKey')),
        );
        const legs = await store
          .collection('notificationOutbox')
          .where('deliveryKey', '==', key)
          .get();
        if (result === 'accepted') {
          expect(legs.size).toBe(2);
          expect(
            legs.docs.every(
              (leg) =>
                leg.get('providerMessageId') === 'fictional-push' &&
                leg.get('payload.data.commitmentMessageId') === message.id &&
                leg.get('payload.data.taskId') === fired.taskId,
            ),
          ).toBe(true);
          hiddenMessageId = message.id;
          acknowledgedLegIds = legs.docs.map(({ id }) => id);
        }
        if (result === 'skipped') expect(legs.docs[0]?.get('result.reason')).toBe('sleep-window');
        if (result === 'rejected') expect(legs.docs[0]?.get('status')).toBe('failed');
        if (result === 'retry') expect(legs.docs[0]?.get('retryable')).toBe(true);
        if (result === 'sms-only' || result === 'policy-held') expect(legs.size).toBe(0);
      }
      expect(pushes).toHaveLength(2);
      expect(await f.readPings()).toContainEqual(
        expect.objectContaining({ delivered: false, reason: 'quiet-hours' }),
      );
      const asOf = new Date(+first + results.length * interval);
      const read = () => firestorePulseCostPublications(store, agentId, asOf, true);
      const full = await read();
      expect(full.phoneOutcomes).toEqual([
        { kind: 'commitment-due', saved: 6, acknowledged: 1, skipped: 1, failed: 1, unknown: 3 },
      ]);
      expect(full.claims).toHaveLength(6);
      expect(full.publications).toHaveLength(6);
      expect(proactivePublishingCostsView(full.claims, full.publications)).toMatchObject({
        pulseExecutions: { saved: 6, provenZero: 6 },
        sharedWithoutDispatch: [{ label: 'Commitments due', covered: 6, saved: 6 }],
      });
      if (!hiddenMessageId) throw new Error('Missing acknowledged Pulse message');
      const corrupt = store.db.batch();
      for (const id of acknowledgedLegIds)
        corrupt.update(store.collection('notificationOutbox').doc(id), {
          'payload.data.commitmentMessageId': randomUUID(),
        });
      await corrupt.commit();
      expect((await read()).phoneOutcomes).toEqual([
        { kind: 'commitment-due', saved: 6, acknowledged: 0, skipped: 1, failed: 1, unknown: 4 },
      ]);
      await store.doc('messages', hiddenMessageId).update({ hiddenAt: asOf });
      expect((await read()).phoneOutcomes).toEqual([
        { kind: 'commitment-due', saved: 5, acknowledged: 0, skipped: 1, failed: 1, unknown: 3 },
      ]);
      await store.doc('privacyErasureJobs', agentId).set({ agentId, status: 'pending' });
      expect((await read()).phoneOutcomes).toBeNull();
    } finally {
      vi.useRealTimers();
      await f.close();
    }
  },
);

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'lets enabled mail kinds compete within the scheduled provider budget on Firestore',
  { timeout: 150_000 },
  async () => {
    const f = await fixture();
    const { agentId, pulse } = f;
    const facade = createSettingsFacade(f.settings);
    vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
    resetConfigForTest();
    try {
      await facade.updatePulseKindSettings(agentId, { 'mail-action': false });
      const heads = new Map<string, { latestMessageId: string; latestReceivedAt: Date }>();
      const seedSources = async (now: Date, day: number) => {
        const receivedAt = new Date(now.getTime() - 4 * 3600_000);
        const seed = async (name: string, importance: number, body = '') => {
          const id = randomUUID();
          const providerThreadId = `thread-${name}-${day}`;
          const fromEmail = `${name}@example.test`;
          const provenance: EmailContentProvenanceSnapshot = {
            version: 1,
            mode: 'direct',
            authenticated: true,
            sourceLength: body.length,
            storedLength: body.length,
            sourceHash: id,
            bodyHash: id,
            messageHash: id,
            prefixLength: 0,
            hasExternalOrUnknown: false,
            spans: [{ start: 0, end: body.length, author: 'sender' }],
            parts: [],
          };
          const practice = extractPracticeChangeMail(body, provenance, receivedAt, timezone);
          const billEvidence = extractBillEmailEvidence({
            agentId,
            issuer: fromEmail,
            body,
            provenance,
          });
          const channelMessageId = `gmail:${id}`;
          await f.seedMail({
            id,
            agentId,
            channelMessageId,
            providerThreadId,
            providerMessageId: id,
            providerReceivedAt: receivedAt,
            fromEmail,
            subject: name,
            contentTrust: 'known',
            authenticated: true,
            ingestMode: 'direct',
            hasExternalOrUnknown: false,
            admittedSourceId: id,
            admittedSourceKind: 'message',
            pipelineStage: 'message_persisted',
            scoreStatus: 'prepared',
            messagePersisted: true,
            actionable: true,
            importance,
            dates: practice ? [practice] : [],
            billEvidence,
            obligationStatus: 'unknown',
            obligationVersion: 0,
            createdAt: receivedAt,
            updatedAt: receivedAt,
          });
          heads.set(providerThreadId, { latestMessageId: id, latestReceivedAt: receivedAt });
          return { channelMessageId, providerThreadId, practice, billEvidence };
        };
        for (let index = 0; index < 5; index++) await seed(`routine-${index}`, 5);
        const practice = await seed(
          'practice',
          4,
          'Thursday, November ' +
            day +
            ' practice has moved from 4:30 PM at South Field to 5:30 PM at North Field.',
        );
        const bill = await seed(
          'invoice',
          4,
          `Invoice ALDER-${day}: USD 24.00 is due on November ${day}, 2026.`,
        );
        if (!practice.practice || bill.billEvidence?.kind !== 'invoice')
          throw new Error('Synthetic practice and bill facts must qualify');
        return {
          practiceKey: `mail-action:${practice.channelMessageId}`,
          practiceThread: practice.providerThreadId,
          billKey: billDueMomentKey(bill.billEvidence.identity),
          billThread: bill.providerThreadId,
        };
      };

      const admissions: Array<{ kind: string; key: string; status: string }> = [];
      let optOutKey: string | undefined;
      let failProvisionalRead = false;
      const rankingReads: number[] = [];
      const pulseWithProbe = new Proxy<PulseRepository>(pulse, {
        get(target, key) {
          if (key === 'rankingState' && failProvisionalRead) {
            return async (owner: string, keys: string[]) => {
              rankingReads.push(keys.length);
              if (!keys.length && rankingReads.length === 1)
                throw new Error('Synthetic provisional preference read failed');
              return target.rankingState?.(owner, keys);
            };
          }
          if (key === 'admitNotice') {
            return async (input: Parameters<PulseRepository['admitNotice']>[0]) => {
              if (input.moment.key === optOutKey) {
                await facade.updatePulseKindSettings(agentId, { 'bill-due': false });
              }
              const result = await target.admitNotice(input);
              admissions.push({
                kind: input.moment.kind,
                key: input.moment.key,
                status: result.status,
              });
              return result;
            };
          }
          const member: unknown = Reflect.get(target, key);
          return typeof member === 'function' ? member.bind(target) : member;
        },
      });
      const reader = vi.fn(async ({ threadId }: { threadId: string }) => {
        const head = heads.get(threadId);
        return head ? { threadId, ...head } : null;
      });
      const notifyOwner = vi.fn(async () => notificationLeg('push', 'delivered'));
      const firstDay = new Date('2026-11-19T22:30:00Z');
      const schedule = new FirestoreScheduleRepository(f.store);
      await schedule.ensure({
        agentId,
        name: PULSE_SCHEDULE,
        enabled: true,
        cron: '*/5 * * * *',
        nextRunAt: firstDay,
        taskTemplate: { type: 'scheduled', job: 'pulse.check' },
      });
      const run = async (now: Date, expected: string) => {
        reader.mockClear();
        vi.useFakeTimers({ toFake: ['Date'], now });
        let taskId: string;
        try {
          const [fired] = await runScheduleBatch(schedule, timezone, { now });
          if (!fired || fired.schedule !== PULSE_SCHEDULE) throw new Error('Missing Pulse firing');
          taskId = fired.taskId;
          const result = await executeTask(
            {
              db: f.db,
              persistence: { ...f.execution, pulse: pulseWithProbe },
              router: {} as ExecutorDeps['router'],
              dispatcher: {} as ExecutorDeps['dispatcher'],
              emailThreadReader: reader,
              notifyOwner,
            },
            taskId,
          );
          expect(result.outcome).toBe('done');
          expect(result.detail).toContain(expected);
        } finally {
          vi.useRealTimers();
        }
        const reads = reader.mock.calls.map(([{ threadId }]) => threadId);
        expect(reads.length).toBeLessThanOrEqual(5);
        return { taskId, notices: await f.readNotices(taskId), reads };
      };
      const expectSaved = (runResult: Awaited<ReturnType<typeof run>>, key: string) => {
        expect(runResult.notices).toHaveLength(1);
        expect(runResult.notices[0]?.parts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'data-card',
              data: expect.objectContaining({ id: key }),
            }),
          ]),
        );
      };

      const first = await seedSources(firstDay, 19);
      const bill = await run(firstDay, 'bill-due');
      expect(bill.reads).toContain(first.practiceThread);
      expect(bill.reads).toContain(first.billThread);
      expectSaved(bill, first.billKey);
      const firstRun = await readFirestorePulseActivity(f.store, agentId, new Date(+firstDay + 1));
      expect(firstRun).toEqual([
        {
          version: 1,
          recordedAt: firstDay,
          candidates: expect.arrayContaining([
            {
              kind: 'bill-due',
              key: momentReceiptId(agentId, first.billKey),
              hold: null,
              outcome: 'saved',
            },
            {
              kind: 'practice-change',
              key: momentReceiptId(agentId, first.practiceKey),
              // Admission stops at the bill. The later candidate has no hold decision yet.
              hold: null,
              outcome: 'unresolved',
            },
          ]),
        },
      ]);
      const practiceAt = new Date('2026-11-19T23:35:00Z');
      const practice = await run(practiceAt, 'practice-change');
      expectSaved(practice, first.practiceKey);
      const nextRun = await readFirestorePulseActivity(f.store, agentId, new Date(+practiceAt + 1));
      expect(
        nextRun.find(({ recordedAt }) => +recordedAt === +practiceAt)?.candidates,
      ).toContainEqual({
        kind: 'practice-change',
        key: momentReceiptId(agentId, first.practiceKey),
        hold: null,
        outcome: 'saved',
      });
      const repeat = await run(new Date('2026-11-20T00:40:00Z'), 'kind-disabled');
      expect(repeat.notices).toEqual([]);
      expect(await f.readNotices(bill.taskId)).toEqual(bill.notices);
      expect(await f.readNotices(practice.taskId)).toEqual(practice.notices);

      // One execution can observe both kinds. Only its actual winner can receive cost coverage.
      const readCosts = async () => {
        const { claims, publications } = await firestorePulseCostPublications(
          f.store,
          agentId,
          new Date('2026-11-20T00:41:00Z'),
        );
        return proactivePublishingCostsView(claims, publications);
      };
      const costs = await readCosts();
      expect(costs).toMatchObject({
        pulseExecutions: { saved: 2, provenZero: 2, unknown: 0 },
        sharedWithoutDispatch: [
          { label: 'Bills due', saved: 1, covered: 1 },
          { label: 'Practice changes', saved: 1, covered: 1 },
        ],
      });
      const billRef = f.store.doc('tasks', bill.taskId);
      const billDigest = (await billRef.get()).get('pulsePublicationDigest');
      const otherDigest = (await f.store.doc('tasks', practice.taskId).get()).get(
        'pulsePublicationDigest',
      );
      expect(otherDigest).toMatch(/^[a-f0-9]{64}$/u);
      try {
        await billRef.update({ pulsePublicationDigest: otherDigest });
        expect(await readCosts()).toMatchObject({
          pulseExecutions: { saved: 2, provenZero: 1, unknown: 1 },
          byKind: costs.byKind,
          sharedWithoutDispatch: [{ label: 'Practice changes', saved: 1, covered: 1 }],
        });
      } finally {
        await billRef.update({ pulsePublicationDigest: billDigest });
      }
      expect(await readCosts()).toEqual(costs);

      const laterDay = new Date('2026-11-26T22:30:00Z');
      const later = await seedSources(laterDay, 26);
      optOutKey = later.billKey;
      const afterOptOut = await run(laterDay, 'practice-change');
      expect(afterOptOut.reads).toContain(later.billThread);
      expect(afterOptOut.reads).toContain(later.practiceThread);
      expectSaved(afterOptOut, later.practiceKey);
      expect(admissions).toEqual([
        { kind: 'bill-due', key: first.billKey, status: 'persisted' },
        { kind: 'practice-change', key: first.practiceKey, status: 'persisted' },
        { kind: 'bill-due', key: later.billKey, status: 'kind-disabled' },
        { kind: 'practice-change', key: later.practiceKey, status: 'persisted' },
      ]);
      expect(await pulse.momentKeys(agentId, 'bill-due')).toEqual([first.billKey]);
      expect((await pulse.momentKeys(agentId, 'practice-change')).sort()).toEqual(
        [first.practiceKey, later.practiceKey].sort(),
      );
      expect(await pulse.momentKeys(agentId, 'mail-action')).toEqual([]);

      vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'false');
      resetConfigForTest();
      failProvisionalRead = true;
      const recoveryAt = new Date('2026-11-26T23:35:00Z');
      await f.seedCommitment(recoveryAt);
      const afterReadFailure = await run(recoveryAt, 'commitment-due');
      expect(rankingReads).toEqual([0]);
      expect(afterReadFailure.reads).toHaveLength(5);
      const commitmentKeys = await pulse.momentKeys(agentId, 'commitment-due');
      expect(commitmentKeys).toHaveLength(1);
      expectSaved(afterReadFailure, commitmentKeys[0] as string);
      expect(await pulse.momentKeys(agentId, 'bill-due')).toEqual([first.billKey]);
      expect(await pulse.momentKeys(agentId, 'mail-action')).toEqual([]);
      console.info(
        'D1 Pulse mail budget receipts ' +
          JSON.stringify({
            driver: 'firestore',
            bill,
            practice,
            repeat,
            afterOptOut,
            admissions,
            afterReadFailure,
            rankingReads,
          }),
      );
    } finally {
      vi.unstubAllEnvs();
      resetConfigForTest();
      await f.close();
    }
  },
);
