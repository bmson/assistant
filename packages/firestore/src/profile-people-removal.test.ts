import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { occasionDateKeyRef } from './occasion-identity.js';
import { FirestoreProfileOccasionCommandRepository } from './profile-occasion-command.js';
import { FirestoreProfilePeopleRemovalRepository } from './profile-people-removal.js';
import { disposeStore, emulatorStore } from './test-store.js';

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'Firestore profile people removal occasions',
  () => {
    it('moves the date marker atomically during person merge and preserves corrected identity', async () => {
      const store = emulatorStore();
      const agentId = randomUUID();
      const sourceId = randomUUID();
      const targetId = randomUUID();
      await store.doc('agents', agentId).set({ id: agentId });
      const now = new Date();
      const person = (id: string, name: string) => ({
        id,
        agentId,
        name,
        aliases: [],
        emails: [],
        phones: [],
        relationship: 'friend',
        notes: '',
        trust: 'unknown',
        createdAt: now,
        updatedAt: now,
      });
      await Promise.all([
        store.doc('contacts', sourceId).set(person(sourceId, 'Source')),
        store.doc('contacts', targetId).set(person(targetId, 'Target')),
      ]);
      const commands = new FirestoreProfileOccasionCommandRepository(store, agentId);
      const marker = (contactId: string, day: number) =>
        occasionDateKeyRef(store, agentId, { contactId, kind: 'birthday', month: 4, day });
      try {
        await commands.create({
          contactId: sourceId,
          kind: 'birthday',
          label: 'Birthday',
          month: 4,
          day: 12,
          year: 1980,
          leadDays: 7,
          notes: 'Owner date correction',
        });
        const sourceRow = (
          await store.collection('occasions').where('contactId', '==', sourceId).get()
        ).docs[0];
        if (!sourceRow) throw new Error('Expected source occasion');
        const sourceOccasionId = String(sourceRow.get('id'));
        await commands.update(sourceOccasionId, {
          kind: 'birthday',
          label: 'Birthday',
          month: 4,
          day: 13,
          year: 1980,
          leadDays: 7,
          notes: 'Explicit corrected date',
        });

        expect((await marker(sourceId, 12).get()).data()).toMatchObject({
          occasionId: sourceOccasionId,
          superseded: true,
        });

        const moved = await new FirestoreProfilePeopleRemovalRepository(store, agentId).finishMerge(
          sourceId,
          targetId,
        );
        expect(moved.movedOccasions).toBe(1);
        expect((await store.doc('contacts', sourceId).get()).exists).toBe(false);
        expect((await store.doc('contacts', targetId).get()).data()).toMatchObject({
          id: targetId,
          aliases: ['Source'],
          identityAuthority: 'owner',
        });
        expect((await marker(sourceId, 13).get()).exists).toBe(false);
        expect((await marker(targetId, 13).get()).data()).toMatchObject({
          contactId: targetId,
          occasionId: sourceOccasionId,
          day: 13,
        });
        expect((await marker(targetId, 12).get()).exists).toBe(false);
        const existing = await store.doc('occasions', sourceOccasionId).get();
        expect(existing.data()).toMatchObject({
          id: sourceOccasionId,
          contactId: targetId,
          day: 13,
          notes: 'Explicit corrected date',
          ownerConfirmed: true,
        });
        // The old source tuple has no marker on the survivor. Rejection follows
        // from the surviving confirmed birthday, even without a superseded key.
        for (const day of [12, 13]) {
          const reingested = await commands.record(
            {
              contactId: targetId,
              kind: 'birthday',
              label: 'Birthday',
              month: 4,
              day,
              year: 1981,
              leadDays: 7,
              notes: '',
            },
            {
              originTrust: 'assistant',
              quarantined: true,
              ownerConfirmed: false,
              source: 'extraction',
            },
          );
          expect(reingested.created).toBe(false);
        }
        const rows = await store.collection('occasions').where('contactId', '==', targetId).get();
        expect(rows.docs.map((row) => row.data())).toEqual([existing.data()]);
        expect((await marker(targetId, 12).get()).exists).toBe(false);
        expect((await marker(targetId, 13).get()).get('occasionId')).toBe(sourceOccasionId);
      } finally {
        await disposeStore(store);
      }
    });
  },
);
