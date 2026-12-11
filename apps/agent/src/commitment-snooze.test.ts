import { randomUUID } from 'node:crypto';
import {
  maintainCommitments,
  resolveCommitmentReminder,
  snoozeCommitmentReminder,
} from '@assistant/core/memory/commitments';
import {
  agents,
  commitmentSnoozeReceipts,
  commitments,
  conversations,
  createPostgresPrivacyErasureRepository,
  maintenanceCursors,
} from '@assistant/db';
import { exportWorkspaceSnapshot } from '@assistant/db/workspace-migration';
import {
  FirestoreCommitmentMaintenanceRepository,
  FirestoreCommitmentMutationRepository,
  FirestorePrivacyErasureRepository,
} from '@assistant/firestore';
import { importWorkspaceBundle } from '@assistant/firestore/workspace-migration';
import {
  type CommitmentReminderDecision,
  commitmentReminderOperationId,
  commitmentSnoozeOperationId,
  commitmentSnoozeReceiptId,
  type Records,
  validateMigrationReferences,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { decodeRecord, encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `replays exact Snooze receipts until owner erasure on ${driver}`,
    { timeout: 30_000 },
    async () => {
      let now = new Date('2026-12-20T16:00:00.000Z');
      const pg = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
      const store = pg ? undefined : emulatorStore(() => now);
      const [seededOwner] = pg ? await pg.db.select({ id: agents.id }).from(agents) : [];
      if (pg && !seededOwner) throw new Error('Missing seeded test owner');
      const agentId = seededOwner?.id ?? randomUUID();
      const foreignOwner = randomUUID();
      const conversationId = randomUUID();
      const id = randomUUID();
      const dueAt = new Date('2026-12-20T20:30:00.000Z');
      const updatedAt = new Date('2026-12-20T15:45:00.000Z');
      const owner = {
        id: agentId,
        name: 'Fixture owner',
        email: 'owner@example.test',
        workspacePrefix: 'snooze-test',
      };
      const source = {
        id,
        agentId,
        conversationId,
        kind: 'promise',
        title: 'Return library books',
        details: '',
        nextAction: '',
        confidence: '1.00',
        contentHash: 'fixture',
        status: 'open',
        dueAt,
        updatedAt,
        resolvedAt: null,
        snoozedUntil: null,
      };
      const foreign = {
        ...source,
        id: randomUUID(),
        agentId: foreignOwner,
        conversationId: randomUUID(),
      };
      const repo = store ? new FirestoreCommitmentMutationRepository(store, agentId) : undefined;
      const decide = (input: CommitmentReminderDecision, apply: boolean) =>
        pg
          ? snoozeCommitmentReminder(pg.db, agentId, input, apply, () => now)
          : repo!.snoozeReminder(input, apply);
      const command = (
        revision: Date,
        targetId = id,
        deadline = dueAt,
      ): CommitmentReminderDecision => {
        const target = {
          id: targetId,
          dueAt: deadline.toISOString(),
          expectedUpdatedAt: revision.toISOString(),
        };
        return { ...target, operationId: commitmentSnoozeOperationId(agentId, target) };
      };
      const read = async () => {
        if (pg) return (await pg.db.select().from(commitments).where(eq(commitments.id, id)))[0];
        const row = (await store!.doc('commitments', id).get()).data();
        return row ? decodeRecord<Records['commitments']>(row) : undefined;
      };
      try {
        if (pg) {
          await pg.db
            .insert(agents)
            .values({ ...owner, id: foreignOwner, email: 'other@example.test' });
          await pg.db.insert(conversations).values([
            { id: conversationId, agentId, channel: 'chat', trust: 'owner' },
            { id: foreign.conversationId, agentId: foreignOwner, channel: 'chat', trust: 'owner' },
          ]);
          await pg.db.insert(commitments).values([source, foreign]);
        } else if (store) {
          await store.doc('agents', agentId).set(encodeRecord(owner));
          await store.doc('commitments', id).set(encodeRecord(source));
          await store.doc('commitments', foreign.id).set(encodeRecord(foreign));
        }

        const first = command(updatedAt);
        expect(await decide(first, false)).toBeNull();
        expect(await decide(command(updatedAt, foreign.id), true)).toBeNull();
        expect(
          await decide(command(updatedAt, id, new Date(dueAt.getTime() + 60_000)), true),
        ).toBeNull();
        expect(await decide(command(now), true)).toBeNull();
        now = new Date('2026-12-20T19:30:00.000Z');
        expect(await decide(first, true)).toBeNull(); // Wake would reach the due time.
        now = new Date('2026-12-20T16:00:00.000Z');
        const [receipt, duplicate] = await Promise.all([decide(first, true), decide(first, true)]);
        expect(receipt).toEqual({
          ...first,
          status: 'snoozed',
          snoozedUntil: '2026-12-20T17:00:00.000Z',
        });
        expect(duplicate).toEqual(receipt);
        expect(await read()).toMatchObject({
          status: 'snoozed',
          dueAt,
          snoozedUntil: new Date('2026-12-20T17:00:00.000Z'),
        });
        now = new Date('2026-12-20T17:00:00.000Z');
        const maintenance = pg?.db ?? new FirestoreCommitmentMaintenanceRepository(store!);
        expect(await maintainCommitments(maintenance, agentId, now)).toMatchObject({ woken: 1 });
        expect(await read()).toMatchObject({ status: 'open', dueAt, snoozedUntil: null });
        expect(await decide(first, true)).toEqual(receipt);
        expect(await read()).toMatchObject({ status: 'open', snoozedUntil: null });

        const second = command(now);
        now = new Date('2026-12-20T17:15:00.000Z');
        const later = await decide(second, true);
        expect(later).toEqual({
          ...second,
          status: 'snoozed',
          snoozedUntil: '2026-12-20T18:15:00.000Z',
        });
        expect(await decide(first, true)).toEqual(receipt);
        expect(await read()).toMatchObject({
          dueAt,
          snoozedUntil: new Date('2026-12-20T18:15:00.000Z'),
        });
        const snoozed = await read();
        if (!snoozed) throw new Error('Missing commitment after Snooze');
        const resolveTarget = {
          id,
          dueAt: dueAt.toISOString(),
          expectedUpdatedAt: snoozed.updatedAt.toISOString(),
        };
        const resolveOperation = {
          ...resolveTarget,
          operationId: commitmentReminderOperationId(agentId, resolveTarget),
        };
        const resolved = pg
          ? await resolveCommitmentReminder(pg.db, agentId, resolveOperation, true, () => now)
          : await repo?.resolveReminder(resolveOperation, true);
        expect(resolved).toMatchObject({ ...resolveOperation, status: 'resolved' });
        expect(await decide(second, false)).toEqual(later);
        expect(await decide(first, true)).toEqual(receipt);
        expect(await read()).toMatchObject({ status: 'resolved', dueAt, snoozedUntil: null });

        if (pg) {
          const marker = `privacy-erasure-active:${agentId}`;
          await pg.db.insert(maintenanceCursors).values({ name: marker, cursor: 'fixture' });
          await expect(decide(first, false)).rejects.toThrow('Privacy erasure');
          await expect(decide(first, true)).rejects.toThrow('Privacy erasure');
          await pg.db.delete(maintenanceCursors).where(eq(maintenanceCursors.name, marker));
          expect(
            await pg.db
              .select()
              .from(commitmentSnoozeReceipts)
              .where(eq(commitmentSnoozeReceipts.commitmentId, id)),
          ).toHaveLength(2);
          await pg.db.delete(commitments).where(eq(commitments.id, foreign.id));
          await pg.db.delete(conversations).where(eq(conversations.id, foreign.conversationId));
          await pg.db.delete(agents).where(eq(agents.id, foreignOwner));
          const transferStore = process.env.FIRESTORE_EMULATOR_HOST
            ? emulatorStore(() => now)
            : null;
          if (transferStore) {
            try {
              const target = {
                projectId: 'demo-assistant-test',
                databaseId: transferStore.databaseId,
                installationId: transferStore.installationId,
              };
              // Use the default exporter and ordinary importer, including destination verification.
              const bundle = await exportWorkspaceSnapshot({
                databaseUrl: pg.databaseUrl,
                agentId,
                target,
              });
              expect(bundle.manifest.coverage.omittedTables).not.toContain(
                'commitment_snooze_receipts',
              );
              expect(bundle.manifest.tables.commitment_snooze_receipts?.count).toBe(2);
              expect(() =>
                validateMigrationReferences(
                  bundle.records.filter((record) => record.table !== 'commitments'),
                  agentId,
                ),
              ).toThrow('reference commitmentId');
              expect(() =>
                validateMigrationReferences(
                  bundle.records.map((record) =>
                    record.table === 'commitment_snooze_receipts'
                      ? {
                          ...record,
                          data: {
                            ...record.data,
                            receipt: { ...first, status: 'snoozed', snoozedUntil: first.dueAt },
                          },
                        }
                      : record,
                  ),
                  agentId,
                ),
              ).toThrow('Invalid commitment Snooze receipt');
              const imported = await importWorkspaceBundle(transferStore, bundle, {
                sourceAgentId: agentId,
                target,
                mode: 'write',
              });
              expect(imported.verified).toBe(true);
              const destination = new FirestoreCommitmentMutationRepository(transferStore, agentId);
              expect(await destination.snoozeReminder(first, true)).toEqual(receipt);
              expect(await destination.snoozeReminder(second, false)).toEqual(later);
              expect(await destination.resolveReminder(resolveOperation, false)).toEqual(resolved);
              expect(
                decodeRecord((await transferStore.doc('commitments', id).get()).data()),
              ).toMatchObject({ status: 'resolved', dueAt, snoozedUntil: null });
              const destinationErasure = new FirestorePrivacyErasureRepository(
                transferStore,
                agentId,
              );
              await destinationErasure.erase();
              await destinationErasure.complete();
              expect((await transferStore.collection('commitmentSnoozeReceipts').get()).size).toBe(
                0,
              );
              expect(await destination.snoozeReminder(first, false)).toBeNull();
              expect(await destination.snoozeReminder(second, true)).toBeNull();
            } finally {
              await disposeStore(transferStore);
            }
          }
          const ownerErasure = createPostgresPrivacyErasureRepository(pg.db);
          await ownerErasure.erase();
          await ownerErasure.complete();
          expect(await read()).toMatchObject({ status: 'resolved', dueAt, snoozedUntil: null });
          expect(
            await pg.db
              .select()
              .from(commitmentSnoozeReceipts)
              .where(eq(commitmentSnoozeReceipts.commitmentId, id)),
          ).toEqual([]);
        } else if (store) {
          const erasure = store.doc('privacyErasureJobs', agentId);
          await erasure.set({ agentId, status: 'running' });
          await expect(decide(first, false)).rejects.toThrow('Privacy erasure');
          await expect(decide(first, true)).rejects.toThrow('Privacy erasure');
          await erasure.delete();
          const row = store.doc('commitments', id);
          const receipts = store.collection('commitmentSnoozeReceipts');
          expect((await row.get()).get('notificationSnoozeReceipts')).toBeUndefined();
          expect((await receipts.get()).size).toBe(2);

          const priorRef = store.doc(
            'commitmentSnoozeReceipts',
            commitmentSnoozeReceiptId(id, first.operationId),
          );
          await row.update({ notificationSnoozeReceipts: { [first.operationId]: receipt } });
          await priorRef.delete();
          expect(await decide(first, false)).toEqual(receipt);
          expect((await priorRef.get()).exists).toBe(false);
          expect(await decide(first, true)).toEqual(receipt);
          expect((await priorRef.get()).get('receipt')).toEqual(receipt);
          expect((await row.get()).get('notificationSnoozeReceipts')).toEqual({});

          // Erasure also scrubs legacy receipts that were never replayed or relocated.
          await row.update({ notificationSnoozeReceipts: { [second.operationId]: later } });
          const ownerErasure = new FirestorePrivacyErasureRepository(store, agentId);
          await ownerErasure.erase();
          await ownerErasure.complete();
          expect((await receipts.get()).size).toBe(0);
          expect((await row.get()).get('notificationSnoozeReceipts')).toBeUndefined();
          expect(await read()).toMatchObject({ status: 'resolved', dueAt, snoozedUntil: null });
        }
        expect(await decide(first, false)).toBeNull();
        expect(await decide(second, false)).toBeNull();
      } finally {
        if (pg) await pg.close();
        if (store) await disposeStore(store);
      }
    },
  );
}
