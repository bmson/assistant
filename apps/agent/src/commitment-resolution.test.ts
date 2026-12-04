import { randomUUID } from 'node:crypto';
import { reopenCommitment, resolveCommitmentReminder } from '@assistant/core/memory/commitments';
import { agents, commitments, conversations } from '@assistant/db';
import { FirestoreCommitmentMutationRepository } from '@assistant/firestore';
import {
  type CommitmentReminderDecision,
  commitmentReminderOperationId,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `resolves and recovers the same commitment occurrence on ${driver}`,
    async () => {
      const pg = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
      const store = pg ? undefined : emulatorStore();
      const ownerId = randomUUID();
      const conversationId = randomUUID();
      const updatedAt = new Date('2026-12-20T19:00:00.000Z');
      const dueAt = new Date('2026-12-20T20:30:00.000Z');
      const owner = {
        id: ownerId,
        name: 'Fictional owner',
        email: 'owner@example.test',
        workspacePrefix: 'resolve-test',
      };
      const seed = {
        agentId: ownerId,
        conversationId,
        kind: 'promise',
        title: 'Return library books',
        details: '',
        nextAction: '',
        confidence: '1.00',
        contentHash: 'fictional-source',
        status: 'open',
        dueAt,
        updatedAt,
        resolvedAt: null,
        snoozedUntil: null,
      };
      const targetId = randomUUID();
      const foreignOwnerId = randomUUID();
      const foreignChatId = randomUUID();
      const foreign = {
        ...seed,
        agentId: foreignOwnerId,
        conversationId: foreignChatId,
        id: randomUUID(),
      };
      const source = { ...seed, id: targetId };
      const changed = { ...seed, id: randomUUID(), dueAt: new Date('2026-12-21T20:30:00.000Z') };
      const revised = {
        ...seed,
        id: randomUUID(),
        updatedAt: new Date('2026-12-20T19:01:00.000Z'),
      };
      const withdrawn = { ...seed, id: randomUUID(), status: 'dismissed', resolvedAt: updatedAt };
      const resolved = { ...seed, id: randomUUID(), status: 'resolved', resolvedAt: updatedAt };
      const rows = [source, changed, revised, withdrawn, resolved].map((row) => ({
        ...row,
        contentHash: `fictional-source:${row.id}`,
      }));
      const repository = store
        ? new FirestoreCommitmentMutationRepository(store, ownerId)
        : undefined;
      const command = (id: string): CommitmentReminderDecision => {
        const input = {
          id,
          dueAt: dueAt.toISOString(),
          expectedUpdatedAt: updatedAt.toISOString(),
        };
        return { ...input, operationId: commitmentReminderOperationId(ownerId, input) };
      };
      const decide = async (input: CommitmentReminderDecision, apply: boolean) => {
        if (pg)
          return resolveCommitmentReminder(
            pg.db,
            ownerId,
            input,
            apply,
            () => new Date('2026-12-20T19:02:00.000Z'),
          );
        return repository?.resolveReminder(input, apply);
      };
      try {
        if (pg) {
          await pg.db.insert(agents).values(owner);
          await pg.db
            .insert(conversations)
            .values({ id: conversationId, agentId: ownerId, channel: 'chat', trust: 'owner' });
          await pg.db
            .insert(agents)
            .values({ ...owner, id: foreignOwnerId, email: 'foreign@example.test' });
          await pg.db.insert(conversations).values({
            id: foreignChatId,
            agentId: foreignOwnerId,
            channel: 'chat',
            trust: 'owner',
          });
          await pg.db.insert(commitments).values([...rows, foreign]);
        } else if (store) {
          await store.doc('agents', ownerId).set(encodeRecord(owner));
          for (const row of [...rows, foreign])
            await store.doc('commitments', row.id).set(encodeRecord(row));
        }

        const original = command(targetId);
        expect(await decide(original, false)).toBeNull();
        for (const row of [changed, revised, withdrawn, resolved, foreign])
          expect(await decide(command(row.id), true)).toBeNull();
        const conflicting = { ...original, operationId: randomUUID() };
        expect(await decide(conflicting, true)).toBeNull();
        const otherOwner = randomUUID();
        expect(
          await decide(
            { ...original, operationId: commitmentReminderOperationId(otherOwner, original) },
            true,
          ),
        ).toBeNull();
        const [receipt, repeated] = await Promise.all([
          decide(original, true),
          decide(original, true),
        ]);
        expect(receipt).toMatchObject({ ...original, status: 'resolved' });
        expect(repeated).toEqual(receipt);
        expect(await decide(original, false)).toEqual(receipt);
        if (!receipt) throw new Error('Missing resolution receipt');

        const reopenId = randomUUID();
        const closedRevision = new Date(receipt.resolvedAt);
        const reopened = pg
          ? await reopenCommitment(pg.db, ownerId, targetId, closedRevision, reopenId)
          : await repository?.reopen(targetId, closedRevision, reopenId);
        expect(reopened).toMatchObject({ commitmentId: expect.any(String) });
        expect(reopened?.commitmentId).not.toBe(targetId);
        if (!reopened) throw new Error('Missing reopened commitment');
        if (pg) {
          const [child] = await pg.db
            .select()
            .from(commitments)
            .where(eq(commitments.id, reopened.commitmentId));
          expect(child).toMatchObject({
            status: 'open',
            reopenedFromId: targetId,
            notificationResolveReceipt: null,
          });
        } else if (store) {
          const child = await store.doc('commitments', reopened.commitmentId).get();
          expect(child.data()).toMatchObject({ status: 'open', reopenedFromId: targetId });
          expect(child.get('notificationResolveReceipt')).toBeUndefined();
        }
        expect(await decide(original, false)).toEqual(receipt);
        expect(await decide(original, true)).toEqual(receipt);
        const later = { ...original, expectedUpdatedAt: receipt.resolvedAt };
        later.operationId = commitmentReminderOperationId(ownerId, later);
        expect(await decide(later, true)).toBeNull();
        if (pg) {
          const [row] = await pg.db.select().from(commitments).where(eq(commitments.id, targetId));
          expect(row).toMatchObject({ status: 'resolved', notificationResolveReceipt: receipt });
        } else if (store) {
          const saved = await store.doc('commitments', targetId).get();
          expect(saved.data()).toMatchObject({
            status: 'resolved',
            notificationResolveReceipt: receipt,
          });
        }
      } finally {
        if (pg) await pg.close();
        if (store) await disposeStore(store);
      }
    },
  );
}
