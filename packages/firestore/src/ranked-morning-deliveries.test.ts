import { randomUUID } from 'node:crypto';
import { briefingMessageKey, DAILY_BRIEFING } from '@assistant/persistence';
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
