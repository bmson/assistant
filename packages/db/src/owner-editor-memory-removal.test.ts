import { createHash, randomUUID } from 'node:crypto';
import { type OwnerEditorScope, ownerEditorPrivacyDigest } from '@assistant/persistence';
import { eq, inArray } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createDb } from './client.js';
import {
  commitPostgresOwnerMemoryRemoval,
  readPostgresOwnerMemoryRemovalSnapshot,
} from './owner-editor-memory.js';
import { createPostgresOwnerEditorOperationRepository } from './owner-editor-repository.js';
import {
  agents,
  knowledgeGraphEntities,
  knowledgeGraphEntityAliases,
  knowledgeGraphRelations,
  maintenanceCursors,
  memories,
  memoryTombstones,
  ownerCard,
  ownerEditorOperations,
} from './schema.js';
import { assertAllocatedTestTarget } from './test-target.js';

describe.skipIf(!process.env.ASSISTANT_TEST_TARGET_TOKEN)(
  'PostgreSQL reviewed note removal',
  () => {
    it('rechecks graph impact and commits only the exact reviewed removal with its durable receipt', async () => {
      const databaseUrl = process.env.DATABASE_URL;
      assertAllocatedTestTarget({
        databaseUrl,
        testDatabaseUrl: process.env.TEST_DATABASE_URL,
        token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
      });
      if (!databaseUrl || process.env.ASSISTANT_TEST_NO_EXTERNAL_CREDENTIALS !== '1')
        throw new Error('Run against an isolated test database.');
      const db = createDb(databaseUrl);
      const [owner] = await db.select({ id: agents.id }).from(agents).limit(2);
      if (!owner) throw new Error('Synthetic owner missing.');
      const ownerId = owner.id;
      const epochName = `owner-editor-epoch:${ownerId}`;
      const [priorEpoch] = await db
        .select()
        .from(maintenanceCursors)
        .where(eq(maintenanceCursors.name, epochName));
      const [priorPrivacy] = await db
        .select()
        .from(maintenanceCursors)
        .where(eq(maintenanceCursors.name, `privacy-erasure-generation:${ownerId}`));
      const [priorCard] = await db.select().from(ownerCard).where(eq(ownerCard.id, 1));
      const privacyGeneration = priorPrivacy?.cursor ?? null;
      const epoch = randomUUID();
      const now = new Date();
      const memoryId = randomUUID();
      const retainedId = randomUUID();
      const [orphan, shared, retained, unrelated] = Array.from({ length: 4 }, () => randomUUID());
      if (!orphan || !shared || !retained || !unrelated)
        throw new Error('Fixture IDs unavailable.');
      const ids = [orphan, shared, retained, unrelated];
      const operationIds: string[] = [];
      const content = 'Synthetic blanket permission for the fictional review.';
      const hash = (text: string) => createHash('sha256').update(text).digest('hex');
      const contentHash = hash(content);
      const cursor = JSON.stringify({
        ownerId,
        epoch,
        ready: true,
        privacyGenerationDigest: ownerEditorPrivacyDigest(privacyGeneration),
      });
      const operations = createPostgresOwnerEditorOperationRepository(db);
      const preview = () =>
        db.transaction((tx) => readPostgresOwnerMemoryRemovalSnapshot(tx, ownerId, memoryId));
      async function reserve() {
        const scope: OwnerEditorScope = {
          ownerId,
          epoch,
          privacyGeneration,
          command: 'remove_owner_memory',
          operationId: randomUUID(),
          targetId: memoryId,
          sessionDigest: 'a'.repeat(64),
          nonce: randomUUID(),
          issuedAt: now.getTime(),
          expiresAt: now.getTime() + 600_000,
        };
        operationIds.push(scope.operationId);
        const reservation = await operations.reserve(scope, 'b'.repeat(64), now);
        if (reservation.kind !== 'claimed')
          throw new Error('Could not reserve a synthetic removal.');
        return reservation.claim;
      }
      try {
        await db
          .insert(maintenanceCursors)
          .values({ name: epochName, cursor })
          .onConflictDoUpdate({ target: maintenanceCursors.name, set: { cursor } });
        await db.insert(memories).values([
          {
            id: memoryId,
            agentId: ownerId,
            content,
            contentHash,
            category: 'knowledge',
            kind: 'fact',
            source: 'manual',
          },
          {
            id: retainedId,
            agentId: ownerId,
            content: 'Synthetic ordinary preference.',
            contentHash: hash('Synthetic ordinary preference.'),
            category: 'knowledge',
            kind: 'preference',
            source: 'manual',
          },
        ]);
        await db.insert(knowledgeGraphEntities).values(
          ids.map((id) => ({
            id,
            agentId: ownerId,
            kind: 'topic',
            canonicalKey: `topic:${id}`,
            label: 'Synthetic topic',
          })),
        );
        await db
          .insert(knowledgeGraphEntityAliases)
          .values({ agentId: ownerId, entityId: orphan, canonicalKey: `topic:alias-${orphan}` });
        await db.insert(knowledgeGraphRelations).values([
          {
            agentId: ownerId,
            subjectEntityId: orphan,
            objectEntityId: shared,
            sourceMemoryId: memoryId,
            predicate: 'related_to',
            sourceFingerprint: randomUUID(),
            ordinal: 0,
          },
          {
            agentId: ownerId,
            subjectEntityId: shared,
            objectEntityId: retained,
            sourceMemoryId: retainedId,
            predicate: 'related_to',
            sourceFingerprint: randomUUID(),
            ordinal: 0,
          },
        ]);
        const original = await preview();
        if (!original?.impact) throw new Error('Synthetic graph impact missing.');
        expect(original.impact).toMatchObject({
          connectionCount: 1,
          orphanedItems: [{ id: orphan, label: 'Synthetic topic' }],
        });
        const prepared = {
          memoryId,
          expectedContentHash: contentHash,
          expectedMemoryRevision: original.snapshot.revision,
          expectedImpactRevision: original.impact.revision,
        };

        await db
          .update(knowledgeGraphEntities)
          .set({ preferredLabel: 'Revised synthetic topic' })
          .where(eq(knowledgeGraphEntities.id, orphan));
        const stale = await commitPostgresOwnerMemoryRemoval(db, await reserve(), prepared, now);
        expect(stale).toMatchObject({
          authority: 'operation_receipt',
          outcome: 'conflict',
          reason: 'memory_removal_impact_changed',
        });
        expect(
          await db
            .select()
            .from(memoryTombstones)
            .where(eq(memoryTombstones.contentHash, contentHash)),
        ).toEqual([]);

        const updated = await preview();
        if (!updated?.impact) throw new Error('Updated synthetic impact missing.');
        expect(updated.impact.orphanedItems).toEqual([
          { id: orphan, label: 'Revised synthetic topic' },
        ]);
        const claim = await reserve();
        const receipt = await commitPostgresOwnerMemoryRemoval(
          db,
          claim,
          {
            ...prepared,
            expectedImpactRevision: updated.impact.revision,
          },
          now,
        );
        expect(receipt).toMatchObject({
          authority: 'operation_receipt',
          operationId: claim.scope.operationId,
          outcome: 'saved',
          ids: { memoryId },
        });
        expect((await operations.lookup(claim.scope, now)).reply).toEqual(receipt);
        expect(await preview()).toBeNull();
        expect(
          await db
            .select()
            .from(memoryTombstones)
            .where(eq(memoryTombstones.contentHash, contentHash)),
        ).toEqual([expect.objectContaining({ reason: 'owner_forget' })]);
        const remaining = await db
          .select({ id: knowledgeGraphEntities.id })
          .from(knowledgeGraphEntities)
          .where(inArray(knowledgeGraphEntities.id, ids));
        expect(remaining.map(({ id }) => id).sort()).toEqual([shared, retained, unrelated].sort());
        expect(
          await db
            .select()
            .from(knowledgeGraphEntityAliases)
            .where(eq(knowledgeGraphEntityAliases.entityId, orphan)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(knowledgeGraphRelations)
            .where(eq(knowledgeGraphRelations.sourceMemoryId, retainedId)),
        ).toHaveLength(1);
      } finally {
        await db.delete(memories).where(inArray(memories.id, [memoryId, retainedId]));
        await db.delete(knowledgeGraphEntities).where(inArray(knowledgeGraphEntities.id, ids));
        await db
          .delete(ownerEditorOperations)
          .where(inArray(ownerEditorOperations.operationId, operationIds));
        await db.delete(memoryTombstones).where(eq(memoryTombstones.contentHash, contentHash));
        if (priorEpoch)
          await db
            .update(maintenanceCursors)
            .set(priorEpoch)
            .where(eq(maintenanceCursors.name, epochName));
        else await db.delete(maintenanceCursors).where(eq(maintenanceCursors.name, epochName));
        if (priorCard) await db.update(ownerCard).set(priorCard).where(eq(ownerCard.id, 1));
        else await db.delete(ownerCard).where(eq(ownerCard.id, 1));
        await db.$client.end({ timeout: 5 });
      }
    });
  },
);
