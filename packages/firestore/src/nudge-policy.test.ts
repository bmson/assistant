import { randomUUID } from 'node:crypto';
import { nudgePolicyContract } from '@assistant/persistence/testing';
import { expect, it } from 'vitest';
import { FirestoreNudgePolicyRepository } from './nudge-policy.js';
import { decodeRecord } from './store.js';
import { disposeStore, emulatorStore } from './test-store.js';

const emulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);

nudgePolicyContract(
  'Firestore nudge policy contract',
  async () => {
    const store = emulatorStore();
    const agentId = randomUUID();
    await store.doc('agents', agentId).set({ id: agentId, timezone: 'Atlantic/Reykjavik' });
    return {
      agentId,
      repository: new FirestoreNudgePolicyRepository(store, agentId),
      async setPrefs(prefs) {
        const ref = store.doc('notificationPrefs', agentId);
        if (!prefs) {
          await ref.delete();
          return;
        }
        const now = new Date();
        await ref.set({
          agentId,
          quietStartMin: prefs.quietStartMin ?? null,
          quietEndMin: prefs.quietEndMin ?? null,
          sleepStartMin: prefs.sleepStartMin ?? null,
          sleepEndMin: prefs.sleepEndMin ?? null,
          ...(prefs.windDownEnabled !== undefined
            ? { windDownEnabled: prefs.windDownEnabled }
            : {}),
          ambientDailyCap: prefs.ambientDailyCap ?? null,
          createdAt: now,
          updatedAt: now,
        });
      },
      async pings() {
        const rows = await store.collection('proactivePings').where('agentId', '==', agentId).get();
        return rows.docs.map((doc) => {
          const row = decodeRecord<{
            urgency: string;
            channel: string;
            delivered: boolean;
            reason: string | null;
            createdAt: Date;
          }>(doc.data());
          return {
            urgency: row.urgency,
            channel: row.channel,
            delivered: row.delivered,
            reason: row.reason,
            createdAt: row.createdAt,
          };
        });
      },
      dispose: () => disposeStore(store),
    };
  },
  !emulator,
);

it.skipIf(!emulator)('refuses an owner other than the configured one', async () => {
  const store = emulatorStore();
  try {
    const agentId = randomUUID();
    const foreignId = randomUUID();
    await store.doc('agents', agentId).set({ id: agentId });
    await store.doc('agents', foreignId).set({ id: foreignId });
    const repository = new FirestoreNudgePolicyRepository(store, agentId);
    await expect(
      repository.evaluate({ id: foreignId, timezone: 'UTC' }, { urgency: 'interrupt' }),
    ).rejects.toThrow('configured agent');
    expect((await store.collection('proactivePings').get()).empty).toBe(true);
  } finally {
    await disposeStore(store);
  }
});

it.skipIf(!emulator)(
  'holds a reserved answer when a stored Firestore cap drops to zero',
  async () => {
    const store = emulatorStore();
    try {
      const agentId = randomUUID();
      const owner = { id: agentId, timezone: 'UTC' };
      await store.doc('agents', agentId).set(owner);
      const prefs = store.doc('notificationPrefs', agentId);
      await prefs.set({ agentId, sleepStartMin: 1320, sleepEndMin: 420, ambientDailyCap: 1 });
      const repository = new FirestoreNudgePolicyRepository(store, agentId);
      const options = {
        urgency: 'ambient' as const,
        channel: 'answer-ready:retry',
        now: new Date('2026-08-26T21:59:59Z'),
      };
      expect(await repository.evaluate(owner, options)).toEqual({
        deliver: true,
        avoidProviderStorage: true,
      });
      await prefs.update({ ambientDailyCap: 0 });
      expect(await repository.evaluate(owner, options)).toEqual({
        deliver: false,
        reason: 'daily-cap',
      });
      expect((await store.collection('proactivePings').get()).size).toBe(1);
    } finally {
      await disposeStore(store);
    }
  },
);
