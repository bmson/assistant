import { randomUUID } from 'node:crypto';
import {
  pulseNoticeMessageId,
  RENEWAL_DIGEST_MESSAGE_PART,
  WATCHDOG_OUTAGE_TEXT,
} from '@assistant/persistence';
import { describe, expect, it } from 'vitest';
import { firestoreSavedPulseDeliveryClaims } from './pulse-deliveries.js';
import { proactiveMomentDocumentId } from './store.js';
import { disposeStore, emulatorStore } from './test-store.js';

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)('Firestore saved Pulse deliveries', () => {
  it.each([
    ['sweep-recovery', 'sweep-recovery:1795000000000'],
    ['watchdog-outage', 'watchdog-outage:1795000000000'],
    ['renewal', 'renewal:digest:2026-11'],
  ])('keeps a conflicting %s message reference record-only', async (kind, momentKey) => {
    const now = new Date('2026-11-18T12:00:00Z');
    const store = emulatorStore(() => now);
    const agentId = randomUUID();
    const conversationId = randomUUID();
    const messageId = pulseNoticeMessageId(agentId, momentKey);
    const id = proactiveMomentDocumentId(agentId, momentKey);
    const moment = store.doc('proactiveMoments', id);
    const text = kind === 'watchdog-outage' ? WATCHDOG_OUTAGE_TEXT.sweep : 'Scheduled update';
    const parts: unknown[] = [{ type: 'text', text }];
    if (kind === 'sweep-recovery')
      parts.push({ type: 'data-card', data: { kind: 'proactive-alert', id: momentKey } });
    if (kind === 'renewal')
      parts.push({ type: RENEWAL_DIGEST_MESSAGE_PART, data: { items: [{ text: 'Renewal' }] } });
    try {
      await store
        .doc('conversations', conversationId)
        .set({ id: conversationId, agentId, channel: 'chat' });
      await store.doc('messages', messageId).set({
        id: messageId,
        conversationId,
        role: 'assistant',
        origin: 'assistant',
        hiddenAt: null,
        text,
        parts,
        createdAt: now,
      });
      await moment.set({
        id,
        agentId,
        kind,
        momentKey,
        summary: text,
        pinged: false,
        deliveredAt: now,
      });
      const read = () => firestoreSavedPulseDeliveryClaims(store)(agentId, new Date(+now + 1));
      const verified = [{ kind, momentKey, hasSavedNotice: true }];
      expect(await read()).toEqual(verified);
      await moment.update({ messageId: randomUUID() });
      expect(await read()).toEqual([{ kind, momentKey, hasSavedNotice: false }]);
      await moment.update({ messageId });
      expect(await read()).toEqual(verified);
    } finally {
      await disposeStore(store);
    }
  });
});
