import { randomUUID } from 'node:crypto';
import {
  briefingMessageKey,
  DAILY_BRIEFING,
  EVENING_SCHOOL_DEADLINE_LIMIT,
  savedScheduledCardClaims,
  TOMORROW_CHECK_SCHEDULE,
} from '@assistant/persistence';
import { expect, it } from 'vitest';
import { firestoreBriefingCostPublications } from './proactive-publishing-costs.js';
import {
  firestoreSavedPulseDeliveryClaims,
  firestoreSavedRankedMorningClaims,
} from './pulse-deliveries.js';
import { proactiveMomentDocumentId } from './store.js';
import { disposeStore, emulatorStore } from './test-store.js';

for (const kind of ['delivery-today', 'school-form-deadline'] as const) {
  it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
    `verifies ranked and section ${kind} occurrences beyond seven without crediting unrelated receipts`,
    async () => {
      const at = new Date('2031-02-04T15:00:00Z');
      const asOf = new Date(+at + 1);
      const store = emulatorStore(() => at);
      const agentId = randomUUID();
      const conversationId = randomUUID();
      const taskId = randomUUID();
      const messageId = briefingMessageKey(taskId);
      const shipment = kind === 'delivery-today';
      const keys = Array.from({ length: 16 }, (_, i) =>
        shipment
          ? `delivery-today:gmail:parcel-${i}`
          : `school-form-deadline:${i.toString(16).padStart(64, '0')}`,
      );
      const ref = (key: string) =>
        store.doc('proactiveMoments', proactiveMomentDocumentId(agentId, key));
      const message = store.doc('messages', messageId);
      try {
        await store
          .doc('conversations', conversationId)
          .set({ id: conversationId, agentId, channel: 'chat' });
        await store.doc('tasks', taskId).set({
          id: taskId,
          agentId,
          type: 'scheduled',
          status: 'done',
          trust: 'assistant',
          createdAt: at,
          trigger: {
            source: 'schedule',
            payload: {
              job: 'briefing.compose',
              schedule: DAILY_BRIEFING,
              scheduleId: randomUUID(),
            },
          },
        });
        const receipts = store.db.batch();
        for (const momentKey of keys) {
          receipts.create(ref(momentKey), {
            id: proactiveMomentDocumentId(agentId, momentKey),
            agentId,
            kind,
            momentKey,
            messageId,
            deliveredAt: shipment ? new Date(+at - 86400000) : at,
          });
        }
        await receipts.commit();
        const publish = async (size: number) => {
          const rows = keys
            .slice(7, size)
            .map((publishedMomentKey) => ({ publishedMomentKey, title: 'Synthetic reminder' }));
          const section = shipment
            ? { type: 'upcoming', title: 'Other deliveries today', items: rows }
            : { type: 'attention', title: 'School deadlines', items: rows };
          const cards = keys.slice(0, 7).map((id) => ({
            type: 'data-card',
            data: {
              id,
              kind: 'proactive-alert',
              category: shipment ? 'email' : 'school',
              title: 'Synthetic reminder',
              details: [{ label: 'Delivery date', value: '2031-02-04' }],
            },
          }));
          await message.set({
            id: messageId,
            agentId,
            role: 'assistant',
            origin: 'assistant',
            conversationId,
            taskId,
            createdAt: at,
            parts: [
              {
                type: 'data-card',
                data: {
                  kind: 'briefing',
                  id: `briefing-${taskId}`,
                  timeZone: 'UTC',
                  morningStackCount: 7,
                  sections: [section],
                },
              },
              ...cards,
            ],
          });
        };
        const verify = async (expected: string[]) => {
          const [activity, costs, parents] = await Promise.all([
            firestoreSavedPulseDeliveryClaims(store)(agentId, asOf),
            firestoreSavedRankedMorningClaims(store)(agentId, asOf),
            firestoreBriefingCostPublications(store)(agentId, asOf),
          ]);
          for (const reader of [activity, costs])
            expect(
              reader
                .filter((c) => c.hasSavedNotice && c.kind === kind)
                .map((c) => c.momentKey)
                .sort(),
            ).toEqual([...expected].sort());
          expect(parents).toHaveLength(1);
          expect(parents[0]?.verifiedMorningKeys?.slice().sort()).toEqual([...expected].sort());
        };
        await publish(8);
        await verify(keys.slice(0, 8));
        await publish(16);
        await verify(keys);
        const [first, second] = keys;
        if (!first || !second) throw new Error('Missing fixture keys');
        await ref(first).update({ messageId: briefingMessageKey(randomUUID()) });
        await ref(second).update({ deliveredAt: new Date(+at + 1) });
        await verify(keys.slice(2));
        await store.doc('tasks', taskId).update({ agentId: randomUUID() });
        for (const read of [firestoreSavedPulseDeliveryClaims, firestoreSavedRankedMorningClaims]) {
          expect((await read(store)(agentId, asOf)).filter((c) => c.hasSavedNotice)).toEqual([]);
        }
      } finally {
        await disposeStore(store);
      }
    },
  );
}

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'preserves unbound imports and verifies an on-demand shipment only at the bound visible message',
  async () => {
    const store = emulatorStore();
    const agentId = randomUUID();
    const conversationId = randomUUID();
    const at = new Date('2031-02-04T15:00:00Z');
    const original = randomUUID();
    const momentKey = 'delivery-today:gmail:package';
    const id = proactiveMomentDocumentId(agentId, momentKey);
    const receipt = store.doc('proactiveMoments', id);
    const card = {
      type: 'data-card',
      data: {
        kind: 'proactive-alert',
        category: 'email',
        id: momentKey,
        title: 'Shipment',
        details: [{ label: 'Delivery date', value: '2031-02-04' }],
      },
    };
    const saved = {
      id: original,
      conversationId,
      role: 'assistant',
      origin: 'assistant',
      createdAt: at,
      parts: [card],
    };
    const read = async () => firestoreSavedPulseDeliveryClaims(store)(agentId, new Date(+at + 1));
    const kind = 'delivery-today';
    const expectSaved = async (hasSavedNotice: boolean) =>
      expect(await read()).toEqual([{ momentKey, kind, hasSavedNotice }]);
    try {
      await store
        .doc('conversations', conversationId)
        .set({ id: conversationId, agentId, channel: 'chat' });
      await store.doc('messages', original).set(saved);
      await receipt.set({ id, agentId, kind, momentKey, deliveredAt: at, messageId: original });
      await expectSaved(true);
      const copy = randomUUID();
      await store.doc('messages', copy).set({ ...saved, id: copy });
      await store.doc('messages', original).update({ hiddenAt: at });
      await expectSaved(false);
      await receipt.delete();
      const legacy = randomUUID();
      await store
        .doc('proactiveMoments', legacy)
        .set({ id: legacy, agentId, kind, momentKey, deliveredAt: at });
      await expectSaved(true);
      expect(await firestoreSavedRankedMorningClaims(store)(agentId, new Date(+at + 1))).toEqual(
        [],
      );
      await store.doc('messages', copy).update({ hiddenAt: at });
      await expectSaved(false);
    } finally {
      await disposeStore(store);
    }
  },
);

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'verifies only unique Evening deadlines tied to the original message and scheduled owner task',
  async () => {
    const at = new Date('2031-02-04T19:30:00Z');
    const asOf = new Date(+at + 1);
    const store = emulatorStore(() => at);
    const agentId = randomUUID();
    const taskId = randomUUID();
    const conversationId = randomUUID();
    const scheduleId = randomUUID();
    const occurrenceId = `schedule:${scheduleId}:${at.toISOString()}`;
    const day = '2031-02-05';
    const messageId = `evening-look-ahead:combined:${agentId}:${day}`;
    const kind = 'school-form-deadline';
    const first = `${kind}:evening:${'a'.repeat(64)}`;
    const second = `${kind}:evening:${'b'.repeat(64)}`;
    const card = (publishedMomentKey: string) => ({
      type: 'data-card',
      data: {
        kind: 'proactive-alert',
        category: 'event',
        id: `evening-school-deadline:${randomUUID()}`,
        publishedMomentKey,
        title: 'School form due tomorrow',
        details: [{ label: 'Due date', value: day }],
      },
    });
    const a = card(first);
    const b = card(second);
    const notice = {
      id: messageId,
      conversationId,
      taskId,
      role: 'assistant',
      origin: 'assistant',
      createdAt: at,
      parts: [a, b],
    };
    const task = store.doc('tasks', taskId);
    const message = store.doc('messages', messageId);
    const receipt = (momentKey: string) => ({
      id: proactiveMomentDocumentId(agentId, momentKey),
      momentKey,
      agentId,
      kind,
      messageId,
      deliveredAt: at,
    });
    const original = store.doc('proactiveMoments', receipt(first).id);
    const verify = async (expected: string[]) => {
      const [claims, parents] = await Promise.all([
        firestoreSavedPulseDeliveryClaims(store)(agentId, asOf),
        firestoreBriefingCostPublications(store)(agentId, asOf),
      ]);
      expect(
        claims
          .filter(({ hasSavedNotice }) => hasSavedNotice)
          .map(({ momentKey }) => momentKey)
          .sort(),
      ).toEqual(expected);
      expect(parents.flatMap(({ cardKeys }) => cardKeys).sort()).toEqual(expected);
      expect(
        savedScheduledCardClaims(parents)
          .map(({ momentKey }) => momentKey)
          .sort(),
      ).toEqual(expected);
    };
    try {
      await store
        .doc('conversations', conversationId)
        .create({ id: conversationId, agentId, channel: 'chat' });
      await task.create({
        id: taskId,
        agentId,
        type: 'scheduled',
        status: 'done',
        trust: 'assistant',
        externalEventId: occurrenceId,
        trigger: {
          source: 'schedule',
          externalEventId: occurrenceId,
          payload: {
            scheduleId,
            occurrenceId,
            schedule: TOMORROW_CHECK_SCHEDULE.name,
            eveningCommitmentCheck: true,
          },
        },
      });
      await message.create(notice);
      await original.create(receipt(first));
      await store.doc('proactiveMoments', receipt(second).id).create(receipt(second));
      await verify([first, second]);
      await message.update({ parts: [a, b, card(first)] });
      await verify([second]);
      await message.update({
        parts: [a, b, { ...a, data: { ...a.data, publishedMomentKey: second } }],
      });
      await verify([]);
      await message.update({ parts: [b, { ...a, data: { ...a.data, id: first } }] });
      await verify([second]);
      await message.update({
        parts: [
          a,
          b,
          ...Array.from({ length: EVENING_SCHOOL_DEADLINE_LIMIT - 1 }, () => card(first)),
        ],
      });
      await verify([]);
      await message.set(notice);
      await original.delete();
      const detached = randomUUID();
      await store.doc('proactiveMoments', detached).create({ ...receipt(first), id: detached });
      await verify([second]);
      await store.doc('proactiveMoments', detached).delete();
      await original.set(receipt(first));
      await task.update({ agentId: randomUUID() });
      await verify([]);
      await task.update({ agentId });
      const copy = randomUUID();
      await store
        .doc('messages', copy)
        .create({ ...notice, id: copy, channelMessageId: messageId });
      await message.update({ hiddenAt: asOf });
      await verify([]);
      await message.update({ hiddenAt: null });
      await verify([first, second]);
    } finally {
      await disposeStore(store);
    }
  },
);
