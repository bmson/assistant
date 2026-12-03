import { randomUUID } from 'node:crypto';
import {
  assertPostgresInstallationOwner,
  contacts,
  createPostgresFamilyOccasionWriter,
  createPostgresSignalRepository,
  occasions,
} from '@assistant/db';
import { exportWorkspaceSnapshot } from '@assistant/db/workspace-migration';
import {
  createFirestoreSignalRepository,
  FirestoreProfileOccasionCommandRepository,
} from '@assistant/firestore';
import { importWorkspaceBundle } from '@assistant/firestore/workspace-migration';
import {
  familyOccasionRevision,
  ownerOccasionSourceRevision,
  profileContactIdentityRevision,
  type Records,
  validateMigrationReferences,
} from '@assistant/persistence';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `admits and reopens owner-confirmed anniversary revisions on ${driver}`,
    async () => {
      const pg = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const store = driver === 'firestore' ? emulatorStore() : null;
      const agentId = pg ? await assertPostgresInstallationOwner(pg.db) : randomUUID();
      const contactId = randomUUID();
      const profile = { id: contactId, name: 'Synthetic owner', trust: 'owner' };
      let previous: Records['occasions'][] = [];
      try {
        if (pg) await pg.db.insert(contacts).values(profile);
        else if (store) {
          await store
            .doc('agents', agentId)
            .set({ id: agentId, name: 'Synthetic owner', email: 'owner@example.test' });
          await store.doc('contacts', contactId).set({ ...profile, agentId });
        }

        const writer = pg
          ? createPostgresFamilyOccasionWriter(pg.db, agentId)
          : store
            ? new FirestoreProfileOccasionCommandRepository(store, agentId)
            : null;
        const createReader = (allowSignalV2Writes = false) =>
          pg
            ? createPostgresSignalRepository(pg.db, { allowSignalV2Writes })
            : store
              ? createFirestoreSignalRepository(store, { allowSignalV2Writes })
              : null;
        const reader = createReader(true);
        const defaultReader = createReader();
        if (!writer || !reader || !defaultReader) throw new Error('Missing disposable store');
        async function confirm(day: number) {
          let identity: string;
          if (pg) {
            const [contact] = await pg.db
              .select({ native: sql<Record<string, unknown>>`to_jsonb(${contacts})` })
              .from(contacts)
              .where(eq(contacts.id, contactId));
            if (!contact) throw new Error('Missing fixture contact');
            identity = profileContactIdentityRevision({
              driver: 'postgres',
              ownerId: agentId,
              native: contact.native,
            });
          } else if (store) {
            const contact = await store.doc('contacts', contactId).get();
            if (!contact.updateTime) throw new Error('Missing fixture contact revision');
            identity = profileContactIdentityRevision({
              driver: 'firestore',
              ownerId: agentId,
              id: contact.id,
              updateTime: {
                seconds: contact.updateTime.seconds,
                nanoseconds: contact.updateTime.nanoseconds,
              },
            });
          } else throw new Error('Missing fixture source');
          const saved = await writer?.confirmFamilyOccasion({
            contactId,
            kind: 'anniversary',
            month: 6,
            day,
            year: null,
            deceased: false,
            label: '',
            notes: 'Synthetic source notes must stay in the occasion',
            leadDays: 7,
            expected: familyOccasionRevision(previous, identity),
          });
          if (!saved) throw new Error('Owner confirmation did not persist');
          previous = [saved];
          const expectedRevision = ownerOccasionSourceRevision(saved, agentId);
          if (!expectedRevision) throw new Error('Missing authorized source revision');
          return { sourceId: saved.id, expectedRevision, now: saved.updatedAt };
        }

        const observed = await confirm(12);
        const input = { ...observed, agentId, occurrenceYear: 2027 };
        await expect(defaultReader.recordOwnerOccasion(input)).rejects.toThrow(
          'Signal v2 writes are disabled',
        );
        expect(await defaultReader.list({ agentId, personId: contactId, asOf: input.now })).toEqual(
          [],
        );
        await expect(
          reader.recordOwnerOccasion({ ...input, expectedRevision: '0'.repeat(64) }),
        ).rejects.toThrow('stale');
        const [first, replay] = await Promise.all([
          reader.recordOwnerOccasion(input),
          reader.recordOwnerOccasion(input),
        ]);
        expect(replay).toEqual(first);
        expect(first).toMatchObject({
          kind: 'occasion',
          version: 2,
          civilDate: '2027-06-12',
          eventAt: null,
          status: 'open',
          subjectPersonIds: [contactId],
          sourceRefs: [{ kind: 'owner', id: observed.sourceId }],
        });
        expect(JSON.stringify(first)).not.toContain('Synthetic source notes');
        expect(await defaultReader.list({ agentId, personId: contactId, asOf: input.now })).toEqual(
          [first],
        );
        expect(
          await defaultReader.list({
            agentId,
            from: new Date(first.at),
            to: new Date('2027-06-13T00:00Z'),
            asOf: input.now,
          }),
        ).toEqual([first]);
        const query = {
          agentId,
          kind: 'occasion' as const,
          personId: contactId,
          asOf: observed.now,
        };
        expect(
          await reader.list({
            ...query,
            from: new Date(first.at),
            to: new Date('2027-06-13T00:00Z'),
          }),
        ).toEqual([first]);
        expect(
          await reader.list({
            ...query,
            from: new Date('2027-06-11T00:00Z'),
            to: new Date(first.at),
          }),
        ).toEqual([]);
        expect(await reader.list({ ...query, personId: randomUUID() })).toEqual([]);

        const dispositionTime = new Date(first.validFrom).getTime() + 1;
        const disposition = {
          ...input,
          now: new Date(dispositionTime),
          disposition: { status: 'dismissed' as const, expectedSignalId: first.id },
        };
        const dismissed = await reader.recordOwnerOccasion(disposition);
        expect(await reader.recordOwnerOccasion(disposition)).toEqual(dismissed);
        expect(await reader.list({ ...query, asOf: disposition.now })).toEqual([dismissed]);
        expect(await reader.get(agentId, first.id)).toMatchObject({ supersededBy: dismissed.id });
        expect(await reader.list(query)).toMatchObject([{ id: first.id, status: 'open' }]);

        const corrected = await confirm(13);
        const replacementTime = new Date(Math.max(dispositionTime + 1, corrected.now.getTime()));
        const revised = await reader.recordOwnerOccasion({
          ...input,
          ...corrected,
          now: replacementTime,
        });
        expect(revised).toMatchObject({
          civilDate: '2027-06-13',
          replaces: dismissed.id,
          status: 'open',
        });
        expect(revised.dedupeKey).toBe(first.dedupeKey);
        expect(await reader.get(agentId, first.id)).toBeNull();
        expect(await reader.list(query)).toEqual([]);
        expect(await reader.list({ ...query, asOf: replacementTime })).toEqual([revised]);

        const resolutionTime = new Date(replacementTime.getTime() + 1);
        const resolved = await reader.recordOwnerOccasion({
          ...input,
          ...corrected,
          now: resolutionTime,
          disposition: { status: 'resolved', expectedSignalId: revised.id },
        });
        expect(resolved).toMatchObject({ status: 'resolved', replaces: revised.id });
        expect(await reader.list({ ...query, asOf: resolutionTime })).toEqual([resolved]);

        if (pg && process.env.FIRESTORE_EMULATOR_HOST) {
          const destination = emulatorStore();
          try {
            const target = {
              projectId: 'demo-assistant-test',
              databaseId: '(default)',
              installationId: destination.installationId,
            };
            const bundle = await exportWorkspaceSnapshot({
              databaseUrl: pg.databaseUrl,
              agentId,
              target,
            });
            expect(
              bundle.records
                .filter(({ table }) => table === 'signals')
                .map(({ id }) => id)
                .sort(),
            ).toEqual([revised.id, resolved.id].sort());
            const withdrawn = bundle.records.map((record) =>
              record.table === 'occasions' && record.id === corrected.sourceId
                ? { ...record, data: { ...record.data, ownerConfirmed: false } }
                : record,
            );
            expect(() => validateMigrationReferences(withdrawn, agentId)).toThrow(
              'Invalid anniversary source authority',
            );
            await expect(
              importWorkspaceBundle(destination, bundle, { sourceAgentId: agentId, target }),
            ).resolves.toMatchObject({ mode: 'preview' });
            await expect(
              importWorkspaceBundle(destination, bundle, {
                sourceAgentId: agentId,
                target,
                mode: 'write',
              }),
            ).rejects.toThrow('Signal v2 writes are disabled');
            expect((await destination.doc('coordination', 'migration').get()).exists).toBe(false);
            await importWorkspaceBundle(destination, bundle, {
              sourceAgentId: agentId,
              target,
              mode: 'write',
              allowSignalV2Writes: true,
            });
            const imported = createFirestoreSignalRepository(destination);
            expect(await imported.get(agentId, revised.id)).toEqual({
              ...revised,
              replaces: null,
              supersededBy: resolved.id,
              validTo: resolutionTime.toISOString(),
            });
            expect(await imported.list({ ...query, asOf: resolutionTime })).toEqual([resolved]);
            expect(await imported.get(agentId, first.id)).toBeNull();
          } finally {
            await disposeStore(destination);
          }
        }

        if (pg)
          await pg.db
            .update(occasions)
            .set({ ownerConfirmed: false })
            .where(eq(occasions.id, corrected.sourceId));
        else if (store)
          await store.doc('occasions', corrected.sourceId).update({ ownerConfirmed: false });
        expect(await reader.get(agentId, resolved.id)).toBeNull();
        expect(await reader.list({ ...query, asOf: replacementTime })).toEqual([]);
        await expect(
          reader.recordOwnerOccasion({ ...input, ...corrected, now: replacementTime }),
        ).rejects.toThrow('stale');

        if (pg) {
          const afterWithdrawal = await exportWorkspaceSnapshot({
            databaseUrl: pg.databaseUrl,
            agentId,
            target: {
              projectId: 'demo-assistant-test',
              databaseId: '(default)',
              installationId: 'anniversary-withdrawn',
            },
          });
          expect(afterWithdrawal.records.filter(({ table }) => table === 'signals')).toEqual([]);
        }
        if (pg) await pg.db.delete(occasions).where(eq(occasions.id, corrected.sourceId));
        else if (store) await store.doc('occasions', corrected.sourceId).delete();
        expect(await reader.get(agentId, revised.id)).toBeNull();
      } finally {
        if (store) await disposeStore(store);
        if (pg) await pg.close();
      }
    },
    60_000,
  );
}
