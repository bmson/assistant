import { createHash } from 'node:crypto';
import {
  type OwnerEditorClaim,
  type OwnerEditorMemoryRemovalImpact,
  type OwnerEditorReply,
  type OwnerMemoryCorrectionEligibilityInput,
  type OwnerMemoryEditorSnapshot,
  ownerEditorCommitRevision,
  ownerEditorSnapshotRevision,
  ownerMemoryCorrectionEligibility,
  parseOwnerCorrection,
  validSingleOwnerMemoryImportUnit,
} from '@assistant/persistence';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { assertPostgresInstallationOwner } from './installation-owner.js';
import {
  beginPostgresOwnerEditorWrite,
  completePostgresOwnerEditorWrite,
} from './owner-editor-repository.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import {
  correctPostgresProfileMemoryInTransaction,
  forgetPostgresMemoryInTransaction,
  invalidatePostgresProfileOwnerCard,
} from './profile-memory-management-repository.js';
import {
  contacts,
  conversations,
  emailIngest,
  importSources,
  knowledgeGraphAssertionEvidence,
  knowledgeGraphEntities,
  knowledgeGraphEntityAliases,
  knowledgeGraphRelations,
  knowledgeGraphSources,
  memories,
  memoryImportLineage,
  memoryTombstones,
  messages,
  tasks,
} from './schema.js';

type Read = Pick<Db, 'select'>;
export interface PreparedPostgresOwnerMemoryCorrection {
  memoryId: string;
  expectedContentHash: string;
  expectedMemoryRevision: string;
  content: string;
  contentHash: string;
  embedding?: number[];
  embeddingSpaceKey?: string;
}
/** Caller passes its actual leased transaction. Fixed point reads + raw2/3 sentinels, never a directory scan. */
async function readScope(tx: Read, ownerId: string, memoryId: string, lock = false) {
  await lockPostgresPrivacyObservationFence(tx, ownerId);
  await assertPostgresInstallationOwner(tx as Db, ownerId);
  const query = tx
    .select({
      memory: memories,
      native: sql<Record<string, unknown>>`to_jsonb(${memories}) - 'embedding'`,
    })
    .from(memories)
    .where(and(eq(memories.id, memoryId), eq(memories.agentId, ownerId)));
  const [target] = await (lock ? query.for('update') : query).limit(1);
  if (!target) return null;
  const memory = target.memory;
  const [lineage, tombstone, subject] = await Promise.all([
    tx
      .select({
        lineage: memoryImportLineage,
        source: importSources,
        native: sql<
          Record<string, unknown>
        >`jsonb_build_array(to_jsonb(${memoryImportLineage}),to_jsonb(${importSources}))`,
      })
      .from(memoryImportLineage)
      .leftJoin(importSources, eq(importSources.source, memoryImportLineage.source))
      .where(eq(memoryImportLineage.memoryId, memoryId))
      .limit(2),
    tx
      .select({ hash: memoryTombstones.contentHash })
      .from(memoryTombstones)
      .where(eq(memoryTombstones.contentHash, memory.contentHash))
      .limit(1),
    memory.subjectContactId
      ? tx
          .select({ id: contacts.id, native: sql<Record<string, unknown>>`to_jsonb(${contacts})` })
          .from(contacts)
          .where(eq(contacts.id, memory.subjectContactId))
          .limit(1)
      : Promise.resolve([]),
  ]);
  const native: unknown[] = [
    target.native,
    lineage.map((row) => row.native),
    tombstone,
    subject.map((row) => row.native),
  ];
  const proof: OwnerMemoryCorrectionEligibilityInput['proof'] = {
    complete: lineage.length < 2,
    shared: lineage.length > 1,
    conflictingLineage: false,
    subjectValid: memory.subjectContactId === null || subject[0]?.id === memory.subjectContactId,
    tombstoned: tombstone.length > 0,
    provenance: { kind: 'unknown' },
  };
  if (memory.source === 'manual' || memory.source === 'knowledge-graph-owner') {
    proof.conflictingLineage = lineage.length > 0;
    proof.provenance = { kind: memory.source === 'manual' ? 'manual' : 'graph_owner' };
  } else if (memory.source === 'extraction' && memory.sourceTaskId) {
    proof.conflictingLineage = lineage.length > 0;
    const [task] = await tx
      .select({ row: tasks, native: sql<Record<string, unknown>>`to_jsonb(${tasks})` })
      .from(tasks)
      .where(eq(tasks.id, memory.sourceTaskId))
      .limit(1);
    native.push(task?.native ?? null);
    if (task?.row.agentId === ownerId) {
      const trigger = task.row.trigger as Record<string, unknown> | null;
      if ((trigger?.source === 'chat' || trigger?.source === 'sms') && task.row.conversationId) {
        const [conversation] = await tx
          .select({
            row: conversations,
            native: sql<Record<string, unknown>>`to_jsonb(${conversations})`,
          })
          .from(conversations)
          .where(eq(conversations.id, task.row.conversationId))
          .limit(1);
        const rows = await tx
          .select({
            row: messages,
            native: sql<Record<string, unknown>>`to_jsonb(${messages}) - 'embedding'`,
          })
          .from(messages)
          .where(eq(messages.taskId, task.row.id))
          .orderBy(asc(messages.id))
          .limit(3);
        native.push(
          conversation?.native ?? null,
          rows.map((row) => row.native),
        );
        proof.complete = proof.complete && rows.length < 3;
        const users = rows.filter((row) => row.row.role === 'user');
        const payload = trigger.payload as Record<string, unknown> | null;
        const exact =
          users.length === 1 &&
          users[0]?.row.conversationId === task.row.conversationId &&
          typeof payload?.text === 'string' &&
          users[0].row.text === payload.text &&
          trigger.agentId === ownerId;
        proof.provenance = {
          kind: 'extracted',
          taskId: task.row.id,
          taskOwnerId: task.row.agentId,
          sourceRelationship: 'conversation_message',
          sourceOwnerId: conversation?.row.agentId ?? '',
          exactSourceMatch: exact,
        };
      } else if (trigger?.source === 'email') {
        const rows = await tx
          .select({
            row: emailIngest,
            native: sql<Record<string, unknown>>`to_jsonb(${emailIngest})`,
          })
          .from(emailIngest)
          .where(eq(emailIngest.triageTaskId, task.row.id))
          .limit(2);
        native.push(rows.map((row) => row.native));
        proof.complete = proof.complete && rows.length < 2;
        const source = rows[0]?.row;
        proof.provenance = {
          kind: 'extracted',
          taskId: task.row.id,
          taskOwnerId: task.row.agentId,
          sourceRelationship: 'email_source',
          sourceOwnerId: source?.agentId ?? '',
          exactSourceMatch:
            rows.length === 1 &&
            !!task.row.externalEventId &&
            source?.channelMessageId === task.row.externalEventId &&
            trigger.agentId === ownerId,
        };
      }
    }
  } else if (lineage.length === 1) {
    const item = lineage[0],
      units = item?.lineage.sourceUnitProvenance;
    proof.shared = Array.isArray(units) && units.length > 1;
    proof.provenance = {
      kind: 'import',
      canonicalOwnerId: item?.source?.agentId ?? '',
      canonicalSource: item?.source?.source ?? '',
      lineageCount: lineage.length,
      unitCount: Array.isArray(units) ? units.length : 0,
      strictUnit:
        item?.source?.status === 'done' &&
        Array.isArray(units) &&
        units.length === 1 &&
        validSingleOwnerMemoryImportUnit(units[0]),
    };
  }
  let eligibility = ownerMemoryCorrectionEligibility({ ownerId, memory, now: new Date(), proof });
  const contentMatches =
    createHash('sha256').update(memory.content).digest('hex') === memory.contentHash;
  if (!contentMatches)
    eligibility = {
      eligible: false,
      readOnlyReason: 'memory_content_hash_mismatch',
      sourceLabel: eligibility.sourceLabel,
    };
  let marker = null;
  try {
    marker = contentMatches
      ? parseOwnerCorrection(memory.ownerCorrection, memory.contentHash)
      : null;
  } catch {
    /* malformed attribution is readable, never an edit grant */
  }
  const snapshot: OwnerMemoryEditorSnapshot = {
    memoryId: memory.id,
    ownerId,
    content: memory.content,
    contentHash: memory.contentHash,
    revision: ownerEditorSnapshotRevision({ driver: 'postgres', ownerId, native }),
    ownerCorrection: marker,
    ...eligibility,
  };
  return { snapshot, memory };
}
export async function readPostgresOwnerMemoryEditorSnapshot(
  tx: Read,
  ownerId: string,
  memoryId: string,
): Promise<OwnerMemoryEditorSnapshot | null> {
  return (await readScope(tx, ownerId, memoryId))?.snapshot ?? null;
}

export function commitPostgresOwnerMemoryCorrection(
  db: Db,
  claim: OwnerEditorClaim,
  prepared: PreparedPostgresOwnerMemoryCorrection,
  now: Date,
): Promise<OwnerEditorReply> {
  return db.transaction(
    async (tx) => {
      const admitted = await beginPostgresOwnerEditorWrite(tx, claim, now);
      if (admitted.kind === 'reply') return admitted.reply;
      const finish = (result: Parameters<typeof completePostgresOwnerEditorWrite>[2]) =>
        completePostgresOwnerEditorWrite(tx, admitted, result, now);
      if (
        claim.scope.command !== 'correct_owner_memory' ||
        claim.scope.targetId !== prepared.memoryId
      )
        throw new Error('Memory claim target mismatch');
      const current = await readScope(tx, claim.scope.ownerId, prepared.memoryId, true);
      if (current?.snapshot.readOnlyReason === 'incomplete_provenance')
        return finish({ outcome: 'unavailable', reason: 'memory_provenance_limit' });
      if (
        !current ||
        !current.snapshot.eligible ||
        current.snapshot.revision !== prepared.expectedMemoryRevision ||
        current.snapshot.contentHash !== prepared.expectedContentHash
      )
        return finish({ outcome: 'conflict', reason: 'memory_snapshot_changed' });
      const ids = { memoryId: prepared.memoryId };
      if (prepared.content === current.memory.content)
        return finish({
          outcome: 'unchanged',
          ids,
          revision: ownerEditorCommitRevision(claim, ids),
        });
      // No owner->card advisory lock: compiler takes advisory->owner. The shared
      // owner/privacy lease already serializes its final read/write against this.
      if (!prepared.embedding || !prepared.embeddingSpaceKey)
        throw new Error('Prepared correction embedding unavailable');
      const changed = await correctPostgresProfileMemoryInTransaction(
        tx as unknown as Db,
        claim.scope.ownerId,
        {
          ...prepared,
          embedding: prepared.embedding,
          embeddingSpaceKey: prepared.embeddingSpaceKey,
        },
      );
      if (changed.status !== 'updated')
        return finish({ outcome: 'conflict', reason: `memory_${changed.status}` });
      await invalidatePostgresProfileOwnerCard(tx);
      return finish({
        outcome: 'saved',
        ids,
        revision: ownerEditorCommitRevision(claim, ids),
        refreshPending: true,
      });
    },
    { isolationLevel: 'serializable' },
  );
}

const REMOVAL_CONNECTION_LIMIT = 100;
const REMOVAL_EVIDENCE_LIMIT = 500;
const REMOVAL_ALIAS_LIMIT = 450;

const noSurvivingMapConnection = (memoryId: string) => sql`
  NOT EXISTS (
    SELECT 1 FROM knowledge_graph_relations AS relation
    WHERE relation.source_memory_id <> ${memoryId}
      AND (relation.subject_entity_id = ${knowledgeGraphEntities.id}
        OR relation.object_entity_id = ${knowledgeGraphEntities.id})
  )
  AND NOT EXISTS (
    SELECT 1 FROM knowledge_graph_assertions AS assertion
    WHERE assertion.subject_entity_id = ${knowledgeGraphEntities.id}
       OR assertion.object_entity_id = ${knowledgeGraphEntities.id}
  )
`;

async function readMemoryRemovalImpact(
  tx: Read,
  snapshot: OwnerMemoryEditorSnapshot,
  lockEndpoints = false,
): Promise<OwnerEditorMemoryRemovalImpact | null> {
  const { memoryId, ownerId } = snapshot;
  const [source, relations, evidence] = await Promise.all([
    tx
      .select({ native: sql`to_jsonb(${knowledgeGraphSources})` })
      .from(knowledgeGraphSources)
      .where(eq(knowledgeGraphSources.memoryId, memoryId)),
    tx
      .select({
        agentId: knowledgeGraphRelations.agentId,
        subjectEntityId: knowledgeGraphRelations.subjectEntityId,
        objectEntityId: knowledgeGraphRelations.objectEntityId,
        native: sql`to_jsonb(${knowledgeGraphRelations})`,
      })
      .from(knowledgeGraphRelations)
      .where(eq(knowledgeGraphRelations.sourceMemoryId, memoryId))
      .orderBy(asc(knowledgeGraphRelations.id))
      .limit(REMOVAL_CONNECTION_LIMIT + 1),
    tx
      .select({
        agentId: knowledgeGraphAssertionEvidence.agentId,
        native: sql`to_jsonb(${knowledgeGraphAssertionEvidence})`,
      })
      .from(knowledgeGraphAssertionEvidence)
      .where(eq(knowledgeGraphAssertionEvidence.sourceMemoryId, memoryId))
      .orderBy(asc(knowledgeGraphAssertionEvidence.id))
      .limit(REMOVAL_EVIDENCE_LIMIT + 1),
  ]);
  if (
    relations.length > REMOVAL_CONNECTION_LIMIT ||
    evidence.length > REMOVAL_EVIDENCE_LIMIT ||
    relations.some((row) => row.agentId !== ownerId) ||
    evidence.some((row) => row.agentId !== ownerId)
  )
    return null;

  const ids = [...new Set(relations.flatMap((row) => [row.subjectEntityId, row.objectEntityId]))];
  const endpointsQuery = tx
    .select({
      id: knowledgeGraphEntities.id,
      agentId: knowledgeGraphEntities.agentId,
      label: sql<string>`coalesce(${knowledgeGraphEntities.preferredLabel}, ${knowledgeGraphEntities.label})`,
      native: sql`to_jsonb(${knowledgeGraphEntities})`,
      orphaned: sql<boolean>`(${noSurvivingMapConnection(memoryId)})`,
    })
    .from(knowledgeGraphEntities)
    .where(inArray(knowledgeGraphEntities.id, ids))
    .orderBy(asc(knowledgeGraphEntities.id));
  const endpoints = ids.length
    ? await (lockEndpoints ? endpointsQuery.for('update') : endpointsQuery)
    : [];
  if (endpoints.length !== ids.length || endpoints.some((row) => row.agentId !== ownerId))
    return null;
  const orphanedItems = endpoints
    .filter(({ orphaned }) => orphaned)
    .map(({ id, label }) => ({ id, label }));
  if (orphanedItems.some(({ label }) => !label.trim())) return null;
  const aliases = orphanedItems.length
    ? await tx
        .select({
          agentId: knowledgeGraphEntityAliases.agentId,
          native: sql`to_jsonb(${knowledgeGraphEntityAliases})`,
        })
        .from(knowledgeGraphEntityAliases)
        .where(
          inArray(
            knowledgeGraphEntityAliases.entityId,
            orphanedItems.map(({ id }) => id),
          ),
        )
        .orderBy(asc(knowledgeGraphEntityAliases.id))
        .limit(REMOVAL_ALIAS_LIMIT + 1)
    : [];
  if (aliases.length > REMOVAL_ALIAS_LIMIT || aliases.some((row) => row.agentId !== ownerId))
    return null;
  return {
    memoryId,
    revision: ownerEditorSnapshotRevision({
      driver: 'postgres',
      ownerId,
      native: { noteRevision: snapshot.revision, source, relations, evidence, endpoints, aliases },
    }),
    connectionCount: relations.length,
    sourceEvidenceCount: evidence.length,
    orphanedItems,
  };
}

export async function readPostgresOwnerMemoryRemovalSnapshot(
  tx: Read,
  ownerId: string,
  memoryId: string,
  includeImpact = true,
): Promise<{
  snapshot: OwnerMemoryEditorSnapshot;
  impact: OwnerEditorMemoryRemovalImpact | null;
} | null> {
  const current = await readScope(tx, ownerId, memoryId);
  if (!current) return null;
  const { snapshot } = current;
  return {
    snapshot,
    impact: snapshot.eligible && includeImpact ? await readMemoryRemovalImpact(tx, snapshot) : null,
  };
}

interface PreparedPostgresOwnerMemoryRemoval {
  memoryId: string;
  expectedContentHash: string;
  expectedMemoryRevision: string;
  expectedImpactRevision: string;
}

export function commitPostgresOwnerMemoryRemoval(
  db: Db,
  claim: OwnerEditorClaim,
  prepared: PreparedPostgresOwnerMemoryRemoval,
  now: Date,
): Promise<OwnerEditorReply> {
  return db.transaction(
    async (tx) => {
      const admitted = await beginPostgresOwnerEditorWrite(tx, claim, now);
      if (admitted.kind === 'reply') return admitted.reply;
      const finish = (result: Parameters<typeof completePostgresOwnerEditorWrite>[2]) =>
        completePostgresOwnerEditorWrite(tx, admitted, result, now);
      const { ownerId, command, targetId } = claim.scope;
      const { memoryId } = prepared;
      if (command !== 'remove_owner_memory' || targetId !== memoryId)
        throw new Error('Memory removal claim target mismatch');
      const current = await readScope(tx, ownerId, memoryId, true);
      if (
        !current?.snapshot.eligible ||
        current.snapshot.revision !== prepared.expectedMemoryRevision ||
        current.snapshot.contentHash !== prepared.expectedContentHash
      )
        return finish({ outcome: 'conflict', reason: 'memory_snapshot_changed' });
      const impact = await readMemoryRemovalImpact(tx, current.snapshot, true);
      if (!impact || impact.revision !== prepared.expectedImpactRevision)
        return finish({ outcome: 'conflict', reason: 'memory_removal_impact_changed' });

      const removed = await forgetPostgresMemoryInTransaction(
        tx as unknown as Db,
        ownerId,
        memoryId,
        'owner_forget',
      );
      if (removed.status !== 'updated') throw new Error('Memory removal changed during commit');
      // The memory foreign keys drop only its own graph sources, relations, and evidence.
      // Limit orphan cleanup to items in the reviewed impact. Canonical assertions survive.
      if (impact.orphanedItems.length) {
        const deleted = await tx
          .delete(knowledgeGraphEntities)
          .where(
            and(
              eq(knowledgeGraphEntities.agentId, ownerId),
              inArray(
                knowledgeGraphEntities.id,
                impact.orphanedItems.map(({ id }) => id),
              ),
              noSurvivingMapConnection(memoryId),
            ),
          )
          .returning({ id: knowledgeGraphEntities.id });
        if (deleted.length !== impact.orphanedItems.length)
          throw new Error('Memory removal impact changed during commit');
      }
      await invalidatePostgresProfileOwnerCard(tx);
      const ids = { memoryId };
      return finish({
        outcome: 'saved',
        ids,
        revision: ownerEditorCommitRevision(claim, ids),
        refreshPending: true,
      });
    },
    { isolationLevel: 'serializable' },
  );
}
