import { randomUUID } from 'node:crypto';
import {
  type MemoryForgetChatRepository,
  type MemoryForgetChatResult,
  type MemoryForgetReason,
  type MemoryMutation,
  nextOwnerCorrection,
  type ProfileMemoryManagementRepository,
  runConfirmedOwnerChatWrite,
} from '@assistant/persistence';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { assertPostgresInstallationOwner } from './installation-owner.js';
import { OWNER_CARD_ADVISORY_LOCK } from './owner-card-compilation-repository.js';
import { postgresOwnerChatWrite } from './owner-chat-write.js';
import { agents, contacts, memories, memoryTombstones, ownerCard } from './schema.js';

const ownedForMutation = async (tx: Db, agentId: string, id: string) =>
  (
    await tx
      .select()
      .from(memories)
      .where(and(eq(memories.id, id), eq(memories.agentId, agentId)))
      .for('update')
      .limit(1)
  )[0];
const tombstoned = async (tx: Pick<Db, 'select'>, contentHash: string) =>
  Boolean(
    (
      await tx
        .select({ id: memoryTombstones.id })
        .from(memoryTombstones)
        .where(eq(memoryTombstones.contentHash, contentHash))
        .limit(1)
    )[0],
  );

/** Existing correction primitive: caller owns the transaction/serialization policy. No nested lease or advisory lock. */
export async function correctPostgresProfileMemoryInTransaction(
  tx: Db,
  agentId: string,
  input: Parameters<ProfileMemoryManagementRepository['correct']>[0],
): Promise<MemoryMutation> {
  const current = await ownedForMutation(tx, agentId, input.memoryId);
  if (!current) return { status: 'not-found' };
  if (current.contentHash !== input.expectedContentHash) return { status: 'stale' };
  if (await tombstoned(tx, current.contentHash)) return { status: 'tombstoned' };
  const ownerCorrection = nextOwnerCorrection({
    previous: current.ownerCorrection,
    priorContentHash: current.contentHash,
    currentContentHash: input.contentHash,
    correctedAt: new Date(),
  });
  if (input.contentHash !== current.contentHash) {
    if (await tombstoned(tx, input.contentHash)) return { status: 'tombstoned' };
    const duplicate = (
      await tx
        .select({ id: memories.id })
        .from(memories)
        .where(eq(memories.contentHash, input.contentHash))
        .limit(1)
    )[0];
    if (duplicate) return { status: 'duplicate' };
    await tx
      .insert(memoryTombstones)
      .values({ contentHash: current.contentHash, reason: 'owner_correct' })
      .onConflictDoNothing();
  }
  const row = (
    await tx
      .update(memories)
      .set({
        content: input.content,
        contentHash: input.contentHash,
        ownerCorrection,
        embedding: input.embedding,
        embeddingSpaceKey: input.embeddingSpaceKey ?? null,
        confidence: '1.00',
        ownerConfirmed: true,
        originTrust: 'owner',
        quarantined: false,
      })
      .where(
        and(
          eq(memories.id, input.memoryId),
          eq(memories.agentId, agentId),
          eq(memories.contentHash, input.expectedContentHash),
        ),
      )
      .returning({
        id: memories.id,
        agentId: memories.agentId,
        contentHash: memories.contentHash,
      })
  )[0];
  return row ? { status: 'updated', memory: row } : { status: 'stale' };
}

type PostgresProfileMemoryCreateInput = Parameters<
  ProfileMemoryManagementRepository['create']
>[0] & { memoryId: string };

/** Transaction-local create primitive shared by the legacy writer and owner-editor commit. */
export async function createPostgresProfileMemoryInTransaction(
  tx: Db,
  agentId: string,
  input: PostgresProfileMemoryCreateInput,
): Promise<MemoryMutation> {
  if (await tombstoned(tx, input.contentHash)) return { status: 'tombstoned' };
  if (
    !(
      await tx
        .select({ id: contacts.id })
        .from(contacts)
        .where(eq(contacts.id, input.subjectContactId))
        .limit(1)
    )[0]
  )
    return { status: 'not-found' };
  const duplicate = (
    await tx
      .select({ id: memories.id, agentId: memories.agentId, contentHash: memories.contentHash })
      .from(memories)
      .where(eq(memories.contentHash, input.contentHash))
      .limit(1)
  )[0];
  if (duplicate)
    return duplicate.agentId === agentId
      ? { status: 'duplicate', memory: duplicate }
      : { status: 'duplicate' };
  const row = (
    await tx
      .insert(memories)
      .values({
        id: input.memoryId,
        agentId,
        category: 'knowledge',
        kind: 'fact',
        content: input.content,
        contentHash: input.contentHash,
        embedding: input.embedding,
        embeddingSpaceKey: input.embeddingSpaceKey ?? null,
        importance: input.importance,
        confidence: '1.00',
        originTrust: 'owner',
        ownerConfirmed: true,
        pinned: input.pinned,
        subjectContactId: input.subjectContactId,
        domain: input.domain,
        source: 'manual',
      })
      .onConflictDoNothing({ target: memories.contentHash })
      .returning({ id: memories.id, agentId: memories.agentId, contentHash: memories.contentHash })
  )[0];
  if (row) return { status: 'updated', memory: row };
  const racedDuplicate = (
    await tx
      .select({ id: memories.id, agentId: memories.agentId, contentHash: memories.contentHash })
      .from(memories)
      .where(eq(memories.contentHash, input.contentHash))
      .limit(1)
  )[0];
  return racedDuplicate?.agentId === agentId
    ? { status: 'duplicate', memory: racedDuplicate }
    : { status: 'duplicate' };
}

/** Shared primary invalidation; compilation happens only after the durable correction. */
export async function invalidatePostgresProfileOwnerCard(tx: Pick<Db, 'insert'>): Promise<void> {
  await tx
    .insert(ownerCard)
    .values({ id: 1, content: '', compiledAt: sql`now()` })
    .onConflictDoUpdate({ target: ownerCard.id, set: { content: '', compiledAt: sql`now()` } });
}

export function createPostgresProfileMemoryManagementRepository(
  db: Db,
  configuredAgentId?: string,
): ProfileMemoryManagementRepository {
  const mutate = (run: (tx: Db, agentId: string) => Promise<MemoryMutation>) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`select ${OWNER_CARD_ADVISORY_LOCK}`);
      const configured = configuredAgentId
        ? await tx
            .select({ id: agents.id })
            .from(agents)
            .where(eq(agents.id, configuredAgentId))
            .limit(1)
        : await tx.select({ id: agents.id }).from(agents).limit(2);
      if (configuredAgentId ? !configured[0] : configured.length !== 1 || !configured[0])
        throw new Error('Memory management requires exactly one configured agent');
      const ownerId = configuredAgentId ?? configured[0]?.id;
      if (!ownerId) throw new Error('Memory management requires exactly one configured agent');
      const result = await run(tx as unknown as Db, ownerId);
      if (result.status === 'updated') await invalidatePostgresProfileOwnerCard(tx);
      return result;
    });
  const owned = async (tx: Db, agentId: string, id: string) =>
    (
      await tx
        .select()
        .from(memories)
        .where(and(eq(memories.id, id), eq(memories.agentId, agentId)))
        .limit(1)
    )[0];
  // Legacy profile writers do not share the owner-card advisory lock. Lock the
  // source row before reading its hash so a stale CAS cannot commit a tombstone.
  const changed = (
    row: { id: string; agentId: string; contentHash: string } | undefined,
  ): MemoryMutation => (row ? { status: 'updated', memory: row } : { status: 'not-found' });
  const existingMutation =
    (run: (tx: Db, agentId: string, id: string) => Promise<MemoryMutation>) => (id: string) =>
      mutate(async (tx, agentId) => {
        const current = await ownedForMutation(tx, agentId, id);
        if (!current) return { status: 'not-found' };
        if (await tombstoned(tx, current.contentHash)) return { status: 'tombstoned' };
        return run(tx, agentId, id);
      });
  return {
    kind: 'profile-memory-management-repository',
    async get(memoryId) {
      const configured = configuredAgentId
        ? await db
            .select({ id: agents.id })
            .from(agents)
            .where(eq(agents.id, configuredAgentId))
            .limit(1)
        : await db.select({ id: agents.id }).from(agents).limit(2);
      if (configuredAgentId ? !configured[0] : configured.length !== 1 || !configured[0])
        return null;
      const ownerId = configuredAgentId ?? configured[0]?.id;
      if (!ownerId) return null;
      const row = await owned(db, ownerId, memoryId);
      if (row && (await tombstoned(db, row.contentHash))) return null;
      return row ? { id: row.id, agentId: row.agentId, contentHash: row.contentHash } : null;
    },
    confirm: existingMutation(async (tx, agentId, id) =>
      changed(
        (
          await tx
            .update(memories)
            .set({ confidence: '1.00', ownerConfirmed: true, quarantined: false })
            .where(and(eq(memories.id, id), eq(memories.agentId, agentId)))
            .returning({
              id: memories.id,
              agentId: memories.agentId,
              contentHash: memories.contentHash,
            })
        )[0],
      ),
    ),
    restore: existingMutation(async (tx, agentId, id) =>
      changed(
        (
          await tx
            .update(memories)
            .set({
              expiresAt: null,
              supersededById: null,
              confidence: '1.00',
              ownerConfirmed: true,
              quarantined: false,
            })
            .where(and(eq(memories.id, id), eq(memories.agentId, agentId)))
            .returning({
              id: memories.id,
              agentId: memories.agentId,
              contentHash: memories.contentHash,
            })
        )[0],
      ),
    ),
    correct: (input) =>
      mutate((tx, agentId) => correctPostgresProfileMemoryInTransaction(tx, agentId, input)),
    forget: (id, reason) =>
      mutate((tx, agentId) => forgetPostgresMemoryInTransaction(tx, agentId, id, reason)),
    setProminence: (id, level) =>
      existingMutation(async (tx, agentId, ownedId) =>
        changed(
          (
            await tx
              .update(memories)
              .set(
                level === 'always'
                  ? { pinned: true }
                  : level === 'minor'
                    ? { pinned: false, importance: 1 }
                    : {
                        pinned: false,
                        importance: sql`CASE WHEN ${memories.importance} <= 1 THEN 3 ELSE ${memories.importance} END`,
                      },
              )
              .where(and(eq(memories.id, ownedId), eq(memories.agentId, agentId)))
              .returning({
                id: memories.id,
                agentId: memories.agentId,
                contentHash: memories.contentHash,
              })
          )[0],
        ),
      )(id),
    approveQuarantined: (id) =>
      existingMutation(async (tx, agentId, ownedId) =>
        changed(
          (
            await tx
              .update(memories)
              .set({ quarantined: false })
              .where(and(eq(memories.id, ownedId), eq(memories.agentId, agentId)))
              .returning({
                id: memories.id,
                agentId: memories.agentId,
                contentHash: memories.contentHash,
              })
          )[0],
        ),
      )(id),
    create: (input) =>
      mutate((tx, agentId) =>
        createPostgresProfileMemoryInTransaction(tx, agentId, {
          ...input,
          memoryId: randomUUID(),
        }),
      ),
  };
}

export async function forgetPostgresMemoryInTransaction(
  tx: Db,
  agentId: string,
  id: string,
  reason: MemoryForgetReason,
): Promise<MemoryMutation> {
  const current = await ownedForMutation(tx, agentId, id);
  if (!current) return { status: 'not-found' };
  await tx
    .insert(memoryTombstones)
    .values({ contentHash: current.contentHash, reason })
    .onConflictDoNothing();
  const [deleted] = await tx
    .delete(memories)
    .where(
      and(
        eq(memories.id, id),
        eq(memories.agentId, agentId),
        eq(memories.contentHash, current.contentHash),
      ),
    )
    .returning({ id: memories.id, agentId: memories.agentId, contentHash: memories.contentHash });
  return deleted ? { status: 'updated', memory: deleted } : { status: 'stale' };
}

const memoryVersion = sql<string>`xmin::text`;

function eligibleForgetNote(agentId: string, selector: string) {
  return and(
    eq(memories.agentId, agentId),
    eq(memories.quarantined, false),
    isNull(memories.supersededById),
    or(isNull(memories.expiresAt), gt(memories.expiresAt, sql`now()`)),
    sql`position(lower(${selector}) in lower(${memories.content})) > 0`,
    sql`not exists (select 1 from ${memoryTombstones} where ${memoryTombstones.contentHash} = ${memories.contentHash})`,
  );
}

export function createPostgresMemoryForgetChatRepository(db: Db): MemoryForgetChatRepository {
  return {
    async prepareForgetByChat({ agentId, selector }) {
      await assertPostgresInstallationOwner(db, agentId);
      const matches = await db
        .select({
          agentId: memories.agentId,
          memoryId: memories.id,
          content: memories.content,
          contentHash: memories.contentHash,
          expectedVersion: memoryVersion,
        })
        .from(memories)
        .where(eligibleForgetNote(agentId, selector))
        .limit(2);
      if (matches.length > 1) return { outcome: 'ambiguous_memory' };
      return matches[0] ?? { outcome: 'memory_not_found' };
    },
    async forgetByChat({ agentId, selector, binding }, operation) {
      if (binding.agentId !== agentId)
        throw new Error('Saved-note confirmation has the wrong owner');
      return runConfirmedOwnerChatWrite(postgresOwnerChatWrite(db), {
        agentId,
        operation,
        args: { selector, _approvedNote: binding },
        tool: 'memory.forget',
        expectedTarget: binding.memoryId,
        resultTarget: (result: MemoryForgetChatResult) =>
          'memoryId' in result ? result.memoryId : undefined,
        async apply(tx): Promise<MemoryForgetChatResult> {
          await tx.execute(sql`select ${OWNER_CARD_ADVISORY_LOCK}`);
          const [current] = await tx
            .select({ id: memories.id })
            .from(memories)
            .where(
              and(
                eligibleForgetNote(agentId, selector),
                eq(memories.id, binding.memoryId),
                eq(memories.content, binding.content),
                eq(memories.contentHash, binding.contentHash),
                sql`${memoryVersion} = ${binding.expectedVersion}`,
              ),
            )
            .for('update');
          if (!current) return { outcome: 'stale_target' };
          const result = await forgetPostgresMemoryInTransaction(
            tx as unknown as Db,
            agentId,
            binding.memoryId,
            'owner_forget',
          );
          if (result.status !== 'updated') throw new Error('Bound memory was lost during deletion');
          await invalidatePostgresProfileOwnerCard(tx);
          return { outcome: 'forgotten', memoryId: result.memory.id };
        },
      });
    },
  };
}
