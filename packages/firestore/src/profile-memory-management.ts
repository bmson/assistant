import { randomUUID } from 'node:crypto';
import {
  type EmbeddingSpace,
  type ManagedMemory,
  type MemoryForgetChatBinding,
  type MemoryForgetChatRepository,
  type MemoryForgetChatResult,
  type MemoryForgetReason,
  type MemoryMutation,
  type MemoryProminence,
  nextOwnerCorrection,
  type OwnerChatWriteOperation,
  type PreparedOwnerMemoryCreation,
  type ProfileMemoryManagementRepository,
  type Records,
  runConfirmedOwnerChatWrite,
  snapshotEmbeddingSpace,
  validateEmbedding,
} from '@assistant/persistence';
import { type DocumentSnapshot, FieldValue, type Transaction } from '@google-cloud/firestore';
import { embeddingSpaceKey } from './memory.js';
import { createFirestoreGenericMemoryWriteWitness } from './memory-write-witness.js';
import { firestoreOwnerChatWrite } from './owner-chat-write.js';
import { privacyErasureIsActive } from './privacy-erasure.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';

type Memory = Pick<Records['memories'], 'id' | 'agentId' | 'contentHash'> & {
  importance?: number;
};

function managed(row: Memory): ManagedMemory {
  return { id: row.id, agentId: row.agentId, contentHash: row.contentHash };
}

function validateCreate(input: Parameters<ProfileMemoryManagementRepository['create']>[0]): void {
  if (!input.content || !input.contentHash || !input.subjectContactId)
    throw new Error('Invalid profile memory');
  if (!Number.isInteger(input.importance) || input.importance < 1 || input.importance > 5)
    throw new Error('Invalid memory importance');
}

/** Transactional Firestore implementation of owner-facing profile fact mutations. */
export class FirestoreProfileMemoryManagementRepository
  implements ProfileMemoryManagementRepository, MemoryForgetChatRepository
{
  readonly kind = 'profile-memory-management-repository' as const;
  readonly embeddingSpace: EmbeddingSpace;

  constructor(
    readonly store: InstallationStore,
    embeddingSpace: EmbeddingSpace,
  ) {
    this.embeddingSpace = snapshotEmbeddingSpace(embeddingSpace);
  }

  private async configuredAgentOrNull(tx: Transaction): Promise<string | null> {
    const configured = await tx.get(this.store.collection('agents').limit(2));
    if (configured.size !== 1 || !configured.docs[0]) return null;
    const snapshot = configured.docs[0];
    const id = snapshot.get('id');
    if (typeof id !== 'string' || !id || documentKey(id) !== snapshot.id)
      throw new Error('Configured agent record is malformed');
    const erasure = await tx.get(this.store.doc('privacyErasureJobs', id));
    if (erasure.exists && privacyErasureIsActive(erasure.get('status')))
      throw new Error('Privacy erasure is in progress');
    return id;
  }

  private async configuredAgent(tx: Transaction): Promise<string> {
    const agentId = await this.configuredAgentOrNull(tx);
    if (!agentId) throw new Error('Memory management requires exactly one configured agent');
    return agentId;
  }

  private owned(snapshot: DocumentSnapshot, agentId: string): Memory | null {
    if (!snapshot.exists) return null;
    const decoded = decodeRecord<unknown>(snapshot.data());
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
    const row = decoded as Record<string, unknown>;
    if (
      typeof row.id !== 'string' ||
      documentKey(row.id) !== snapshot.id ||
      row.agentId !== agentId ||
      typeof row.contentHash !== 'string' ||
      !row.contentHash
    )
      return null;
    return {
      id: row.id,
      agentId,
      contentHash: row.contentHash,
      ...(typeof row.importance === 'number' && Number.isFinite(row.importance)
        ? { importance: row.importance }
        : {}),
    };
  }

  private invalidateOwnerCard(tx: Transaction, agentId: string, now: Date): void {
    tx.set(
      this.store.doc('ownerCards', agentId),
      encodeRecord({ agentId, content: '', compiledAt: now, invalidatedAt: now }),
    );
  }

  private async mutateExisting(
    memoryId: string,
    apply: (input: {
      tx: Transaction;
      row: Memory;
      snapshot: DocumentSnapshot;
      agentId: string;
      now: Date;
    }) => MemoryMutation | Promise<MemoryMutation>,
  ): Promise<MemoryMutation> {
    return this.store.db.runTransaction(async (tx) => {
      const agentId = await this.configuredAgent(tx);
      const snapshot = await tx.get(this.store.doc('memories', memoryId));
      const row = this.owned(snapshot, agentId);
      if (!row) return { status: 'not-found' };
      const tombstone = await tx.get(this.store.doc('memoryTombstones', row.contentHash));
      if (tombstone.exists) return { status: 'tombstoned' };
      return apply({ tx, row, snapshot, agentId, now: this.store.now() });
    });
  }

  async get(memoryId: string): Promise<ManagedMemory | null> {
    return this.store.db.runTransaction(
      async (tx) => {
        const agentId = await this.configuredAgentOrNull(tx);
        if (!agentId) return null;
        const snapshot = await tx.get(this.store.doc('memories', memoryId));
        const row = this.owned(snapshot, agentId);
        if (!row) return null;
        const tombstone = await tx.get(this.store.doc('memoryTombstones', row.contentHash));
        return tombstone.exists ? null : managed(row);
      },
      { readOnly: true },
    );
  }

  async confirm(memoryId: string): Promise<MemoryMutation> {
    return this.mutateExisting(memoryId, ({ tx, row, snapshot, agentId, now }) => {
      tx.update(snapshot.ref, {
        confidence: '1.00',
        ownerConfirmed: true,
        quarantined: false,
        memoryWriteWitness: createFirestoreGenericMemoryWriteWitness(row.contentHash),
      });
      this.invalidateOwnerCard(tx, agentId, now);
      return { status: 'updated', memory: managed(row) };
    });
  }

  async restore(memoryId: string): Promise<MemoryMutation> {
    return this.mutateExisting(memoryId, ({ tx, row, snapshot, agentId, now }) => {
      tx.update(snapshot.ref, {
        expiresAt: null,
        supersededById: null,
        confidence: '1.00',
        ownerConfirmed: true,
        quarantined: false,
        memoryWriteWitness: createFirestoreGenericMemoryWriteWitness(row.contentHash),
      });
      this.invalidateOwnerCard(tx, agentId, now);
      return { status: 'updated', memory: managed(row) };
    });
  }

  async correct(
    input: Parameters<ProfileMemoryManagementRepository['correct']>[0],
  ): Promise<MemoryMutation> {
    if (!input.content || !input.contentHash || !input.expectedContentHash)
      throw new Error('Invalid profile memory correction');
    validateEmbedding(this.embeddingSpace, input.embedding);
    if (input.embeddingSpaceKey !== embeddingSpaceKey(this.embeddingSpace))
      throw new Error('Memory embedding space changed');
    const retrievalRevision = randomUUID();
    return this.store.db.runTransaction(async (tx) => {
      const agentId = await this.configuredAgent(tx);
      return this.correctInTransaction(tx, agentId, input, retrievalRevision);
    });
  }

  /** Caller has already established owner/privacy authority on this exact transaction. */
  async correctInTransaction(
    tx: Transaction,
    agentId: string,
    input: Parameters<ProfileMemoryManagementRepository['correct']>[0],
    retrievalRevision = randomUUID(),
  ): Promise<MemoryMutation> {
    if (!input.content || !input.contentHash || !input.expectedContentHash)
      throw new Error('Invalid profile memory correction');
    validateEmbedding(this.embeddingSpace, input.embedding);
    if (input.embeddingSpaceKey !== embeddingSpaceKey(this.embeddingSpace))
      throw new Error('Memory embedding space changed');
    const snapshot = await tx.get(this.store.doc('memories', input.memoryId));
    const row = this.owned(snapshot, agentId);
    if (!row) return { status: 'not-found' };
    if (row.contentHash !== input.expectedContentHash) return { status: 'stale' };

    const oldTombstoneRef = this.store.doc('memoryTombstones', row.contentHash);
    const newTombstoneRef = this.store.doc('memoryTombstones', input.contentHash);
    const oldHashRef = this.store.doc('memoryContentHashes', row.contentHash);
    const newHashRef = this.store.doc('memoryContentHashes', input.contentHash);
    const sameHash = input.contentHash === row.contentHash;
    const [oldTombstone, oldHash] = await tx.getAll(oldTombstoneRef, oldHashRef);
    const [newTombstone, newHash] = sameHash
      ? [oldTombstone, oldHash]
      : await tx.getAll(newTombstoneRef, newHashRef);
    if (oldTombstone?.exists || newTombstone?.exists) return { status: 'tombstoned' };
    if (newHash?.exists && (!sameHash || newHash.get('memoryId') !== row.id))
      return { status: 'duplicate' };

    const now = this.store.now();
    const raw = decodeRecord<Record<string, unknown>>(snapshot.data());
    const ownerCorrection = nextOwnerCorrection({
      previous: raw.ownerCorrection,
      priorContentHash: row.contentHash,
      currentContentHash: input.contentHash,
      correctedAt: now,
    });
    if (!sameHash) {
      tx.create(
        oldTombstoneRef,
        encodeRecord({
          id: row.contentHash,
          contentHash: row.contentHash,
          reason: 'owner_correct',
          createdAt: now,
        }),
      );
      if (oldHash?.exists && oldHash.get('memoryId') === row.id) tx.delete(oldHashRef);
      tx.create(newHashRef, { memoryId: row.id });
    } else if (!newHash?.exists) {
      tx.create(newHashRef, { memoryId: row.id });
    }
    tx.update(
      snapshot.ref,
      encodeRecord({
        content: input.content,
        contentHash: input.contentHash,
        ownerCorrection,
        embedding: FieldValue.vector(input.embedding),
        embeddingSpaceKey: embeddingSpaceKey(this.embeddingSpace),
        embeddingSpace: embeddingSpaceKey(this.embeddingSpace),
        retrievalRevision,
        confidence: '1.00',
        ownerConfirmed: true,
        originTrust: 'owner',
        quarantined: false,
        memoryWriteWitness: createFirestoreGenericMemoryWriteWitness(input.contentHash),
      }),
    );
    this.invalidateOwnerCard(tx, agentId, now);
    return {
      status: 'updated',
      memory: { id: row.id, agentId, contentHash: input.contentHash },
    };
  }

  async forget(memoryId: string, reason: MemoryForgetReason): Promise<MemoryMutation> {
    return this.store.db.runTransaction(async (tx) => {
      const agentId = await this.configuredAgent(tx);
      return this.forgetInTransaction(tx, agentId, memoryId, reason);
    });
  }

  private async forgetInTransaction(
    tx: Transaction,
    agentId: string,
    memoryId: string,
    reason: MemoryForgetReason,
  ): Promise<MemoryMutation> {
    const intentRef = this.store.doc('graphDeletionIntents', memoryId);
    const [snapshot, existingIntent] = await tx.getAll(
      this.store.doc('memories', memoryId),
      intentRef,
    );
    if (!snapshot || !existingIntent) throw new Error('Memory deletion fence read is incomplete');
    const row = this.owned(snapshot, agentId);
    if (!row) {
      if (
        existingIntent.exists &&
        existingIntent.get('memoryId') === memoryId &&
        existingIntent.get('agentId') === agentId &&
        typeof existingIntent.get('contentHash') === 'string'
      )
        return {
          status: 'updated',
          memory: { id: memoryId, agentId, contentHash: existingIntent.get('contentHash') },
        };
      return { status: 'not-found' };
    }
    const tombstoneRef = this.store.doc('memoryTombstones', row.contentHash);
    const hashRef = this.store.doc('memoryContentHashes', row.contentHash);
    const [tombstone, hash] = await tx.getAll(tombstoneRef, hashRef);
    const now = this.store.now();
    if (!tombstone?.exists)
      tx.create(
        tombstoneRef,
        encodeRecord({
          id: row.contentHash,
          contentHash: row.contentHash,
          reason,
          createdAt: now,
        }),
      );
    if (hash?.exists && hash.get('memoryId') === row.id) tx.delete(hashRef);
    // This intent is the durable per-memory deletion fence. Every Firestore
    // graph projection writer must read it in the same transaction and refuse
    // writes while it exists; that writer port remains a cutover prerequisite.
    tx.set(
      intentRef,
      encodeRecord({
        memoryId: row.id,
        agentId,
        contentHash: row.contentHash,
        reason,
        createdAt: now,
        cleanupCompletedAt: null,
      }),
    );
    tx.delete(snapshot.ref);
    this.invalidateOwnerCard(tx, agentId, now);
    return {
      status: 'updated',
      memory: { id: row.id, agentId: row.agentId, contentHash: row.contentHash },
    };
  }

  private forgetCandidate(doc: DocumentSnapshot, agentId: string, selector: string) {
    const row = this.owned(doc, agentId);
    if (!row) return null;
    const data = decodeRecord<Records['memories']>(doc.data());
    if (
      data.quarantined !== false ||
      data.supersededById != null ||
      (data.expiresAt != null && data.expiresAt.getTime() <= this.store.now().getTime()) ||
      typeof data.content !== 'string' ||
      !data.content.toLowerCase().includes(selector.toLowerCase())
    )
      return null;
    const expectedVersion = doc.updateTime?.valueOf();
    if (typeof expectedVersion !== 'string')
      throw new Error('Canonical memory version unavailable');
    return {
      agentId,
      memoryId: row.id,
      contentHash: row.contentHash,
      content: data.content,
      expectedVersion,
    };
  }

  async prepareForgetByChat(input: { agentId: string; selector: string }) {
    const { agentId, selector } = input;
    return this.store.db.runTransaction(async (tx) => {
      if ((await this.configuredAgent(tx)) !== agentId)
        throw new Error('Saved-note lookup has the wrong owner');
      const limit = 5000;
      const rows = await tx.get(
        this.store
          .collection('memories')
          .where('agentId', '==', agentId)
          .limit(limit + 1),
      );
      if (rows.size > limit) return { outcome: 'lookup_unavailable' } as const;
      let match: MemoryForgetChatBinding | undefined;
      for (const doc of rows.docs) {
        const candidate = this.forgetCandidate(doc, agentId, selector);
        if (!candidate) continue;
        if ((await tx.get(this.store.doc('memoryTombstones', candidate.contentHash))).exists)
          continue;
        if (match) return { outcome: 'ambiguous_memory' } as const;
        match = candidate;
      }
      return match ?? ({ outcome: 'memory_not_found' } as const);
    });
  }

  async forgetByChat(
    { agentId, selector, binding }: Parameters<MemoryForgetChatRepository['forgetByChat']>[0],
    operation: OwnerChatWriteOperation,
  ) {
    if (binding.agentId !== agentId) throw new Error('Saved-note confirmation has the wrong owner');
    return runConfirmedOwnerChatWrite(firestoreOwnerChatWrite(this.store, agentId), {
      agentId,
      operation,
      args: { selector, _approvedNote: binding },
      tool: 'memory.forget',
      expectedTarget: binding.memoryId,
      resultTarget: (result: MemoryForgetChatResult) =>
        'memoryId' in result ? result.memoryId : undefined,
      apply: async (tx): Promise<MemoryForgetChatResult> => {
        const doc = await tx.get(this.store.doc('memories', binding.memoryId));
        const current = this.forgetCandidate(doc, agentId, selector);
        if (
          !current ||
          current.content !== binding.content ||
          current.contentHash !== binding.contentHash ||
          current.expectedVersion !== binding.expectedVersion ||
          (await tx.get(this.store.doc('memoryTombstones', binding.contentHash))).exists
        )
          return { outcome: 'stale_target' };
        const result = await this.forgetInTransaction(
          tx,
          agentId,
          binding.memoryId,
          'owner_forget',
        );
        if (result.status !== 'updated') throw new Error('Bound memory was lost during deletion');
        return { outcome: 'forgotten', memoryId: result.memory.id };
      },
    });
  }

  async setProminence(memoryId: string, level: MemoryProminence): Promise<MemoryMutation> {
    return this.mutateExisting(memoryId, ({ tx, row, snapshot, agentId, now }) => {
      const patch =
        level === 'always'
          ? { pinned: true }
          : level === 'minor'
            ? { pinned: false, importance: 1 }
            : { pinned: false, importance: (row.importance ?? 3) <= 1 ? 3 : (row.importance ?? 3) };
      tx.update(snapshot.ref, patch);
      this.invalidateOwnerCard(tx, agentId, now);
      return { status: 'updated', memory: managed(row) };
    });
  }

  async approveQuarantined(memoryId: string): Promise<MemoryMutation> {
    return this.mutateExisting(memoryId, ({ tx, row, snapshot, agentId, now }) => {
      tx.update(snapshot.ref, {
        quarantined: false,
        memoryWriteWitness: createFirestoreGenericMemoryWriteWitness(row.contentHash),
      });
      this.invalidateOwnerCard(tx, agentId, now);
      return { status: 'updated', memory: managed(row) };
    });
  }

  async create(
    input: Parameters<ProfileMemoryManagementRepository['create']>[0],
  ): Promise<MemoryMutation> {
    validateCreate(input);
    validateEmbedding(this.embeddingSpace, input.embedding);
    if (input.embeddingSpaceKey !== embeddingSpaceKey(this.embeddingSpace))
      throw new Error('Memory embedding space changed');
    const id = randomUUID();
    const retrievalRevision = randomUUID();
    return this.store.db.runTransaction(async (tx) => {
      const agentId = await this.configuredAgent(tx);
      const memoryRef = this.store.doc('memories', id);
      const hashRef = this.store.doc('memoryContentHashes', input.contentHash);
      const tombstoneRef = this.store.doc('memoryTombstones', input.contentHash);
      const contactRef = this.store.doc('contacts', input.subjectContactId);
      const [memorySnapshot, hash, tombstone, contact] = await tx.getAll(
        memoryRef,
        hashRef,
        tombstoneRef,
        contactRef,
      );
      if (tombstone?.exists) return { status: 'tombstoned' };
      if (!contact?.exists || contact.get('id') !== input.subjectContactId)
        return { status: 'not-found' };
      if (hash?.exists) {
        const duplicateId = hash.get('memoryId');
        if (typeof duplicateId === 'string' && duplicateId) {
          const duplicateSnapshot = await tx.get(this.store.doc('memories', duplicateId));
          const duplicate = this.owned(duplicateSnapshot, agentId);
          if (duplicate?.contentHash === input.contentHash)
            return { status: 'duplicate', memory: managed(duplicate) };
        }
        return { status: 'duplicate' };
      }
      if (memorySnapshot?.exists) return { status: 'duplicate' };

      const now = this.store.now();
      return this.createRecordInTransaction(
        tx,
        agentId,
        {
          memoryId: id,
          retrievalRevision,
          subjectContactId: input.subjectContactId,
          content: input.content,
          contentHash: input.contentHash,
          domain: input.domain ?? '',
          importance: input.importance,
          pinned: input.pinned,
          embedding: input.embedding,
          embeddingSpaceKey: embeddingSpaceKey(this.embeddingSpace),
        },
        now,
      );
    });
  }

  /** Shared write primitive; caller has read every transaction guard before calling. */
  createRecordInTransaction(
    tx: Transaction,
    agentId: string,
    input: Omit<PreparedOwnerMemoryCreation, 'expectedSubjectRevision'>,
    now: Date,
  ): MemoryMutation {
    validateCreate(input);
    validateEmbedding(this.embeddingSpace, input.embedding);
    if (input.embeddingSpaceKey !== embeddingSpaceKey(this.embeddingSpace))
      throw new Error('Memory embedding space changed');
    const row: Records['memories'] = {
      id: input.memoryId,
      createdAt: now,
      agentId,
      expiresAt: null,
      embedding: input.embedding,
      embeddingSpaceKey: input.embeddingSpaceKey,
      sourceTaskId: null,
      kind: 'fact',
      confidence: '1.00',
      contentHash: input.contentHash,
      goalId: null,
      originTrust: 'owner',
      category: 'knowledge',
      content: input.content,
      importance: input.importance,
      quarantined: false,
      subjectContactId: input.subjectContactId,
      domain: input.domain || null,
      validFrom: null,
      validUntil: null,
      supersededById: null,
      ownerConfirmed: true,
      pinned: input.pinned,
      source: 'manual',
      lastAccessedAt: null,
      lastConsolidatedAt: null,
    };
    tx.create(
      this.store.doc('memories', input.memoryId),
      encodeRecord({
        ...row,
        embedding: FieldValue.vector(input.embedding),
        embeddingSpaceKey: input.embeddingSpaceKey,
        embeddingSpace: embeddingSpaceKey(this.embeddingSpace),
        retrievalRevision: input.retrievalRevision,
        memoryWriteWitness: createFirestoreGenericMemoryWriteWitness(row.contentHash),
      }),
    );
    tx.create(this.store.doc('memoryContentHashes', input.contentHash), {
      memoryId: input.memoryId,
    });
    this.invalidateOwnerCard(tx, agentId, now);
    return { status: 'updated', memory: managed(row) };
  }
}
