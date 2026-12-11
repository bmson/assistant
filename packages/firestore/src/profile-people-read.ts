import {
  type ProfileContact,
  type ProfileContactSnapshot,
  type ProfileFact,
  type ProfileOccasion,
  type ProfilePeopleReadRepository,
  profileContactIdentityRevision,
} from '@assistant/persistence';
import { type Query, Timestamp } from '@google-cloud/firestore';
import { decodeMemoryRecord } from './memory-record.js';
import {
  collectProfileDocuments,
  type ProfileReadBudget,
  ProfileReadWave,
} from './profile-read-budget.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

const PAGE_SIZE = 200;

function normalizedContactRelationship(row: Partial<ProfileContact>): string {
  if (row.relationship === undefined) return '';
  if (typeof row.relationship !== 'string') throw new Error('Contact relationship is malformed');
  return row.relationship;
}

function decodeProfileContact<T extends Partial<ProfileContact>>(data: unknown): T {
  const { phoneImportReceipts: _receipts, ...contact } = decodeRecord<
    T & { phoneImportReceipts?: unknown }
  >(data);
  return contact as unknown as T;
}

async function collect<T extends { id: string }>(
  query: Query,
  budget: ProfileReadBudget,
): Promise<T[]> {
  const rows: T[] = [];
  for (const doc of await collectProfileDocuments(query, PAGE_SIZE, budget)) {
    const row = decodeRecord<Partial<T>>(doc.data());
    if (typeof row.id === 'string' && documentKey(row.id) === doc.id) rows.push(row as T);
  }
  return rows;
}

async function collectContactSnapshots(
  query: Query,
  ownerId: string,
  budget: ProfileReadBudget,
): Promise<ProfileContactSnapshot[]> {
  const rows: ProfileContactSnapshot[] = [];
  for (const doc of await collectProfileDocuments(query, PAGE_SIZE, budget)) {
    const row = decodeProfileContact<Partial<ProfileContact>>(doc.data());
    if (typeof row.id !== 'string' || documentKey(row.id) !== doc.id) continue;
    if (!doc.updateTime) throw new Error('Contact identity revision is unavailable');
    rows.push({
      ...(row as ProfileContact),
      relationship: normalizedContactRelationship(row),
      identityRevision: profileContactIdentityRevision({
        driver: 'firestore',
        ownerId,
        id: doc.id,
        updateTime: { seconds: doc.updateTime.seconds, nanoseconds: doc.updateTime.nanoseconds },
      }),
    });
  }
  return rows;
}

type PreciseFact = { row: ProfileFact; seconds: number; nanoseconds: number };

async function collectFacts(query: Query, budget: ProfileReadBudget): Promise<PreciseFact[]> {
  const rows: PreciseFact[] = [];
  for (const doc of await collectProfileDocuments(query, PAGE_SIZE, budget)) {
    const row = decodeMemoryRecord(doc.data());
    if (documentKey(row.id) !== doc.id || !(row.createdAt instanceof Date)) continue;
    const createdAt = doc.get('createdAt');
    rows.push({
      row,
      seconds:
        createdAt instanceof Timestamp
          ? createdAt.seconds
          : Math.floor(row.createdAt.getTime() / 1000),
      nanoseconds:
        createdAt instanceof Timestamp
          ? createdAt.nanoseconds
          : (row.createdAt.getTime() % 1000) * 1_000_000,
    });
  }
  return rows;
}

function profileFactOrder(a: PreciseFact, b: PreciseFact): number {
  return (
    Number(b.row.pinned) - Number(a.row.pinned) ||
    b.row.importance - a.row.importance ||
    Number(b.row.confidence) - Number(a.row.confidence) ||
    b.seconds - a.seconds ||
    b.nanoseconds - a.nanoseconds ||
    b.row.id.localeCompare(a.row.id)
  );
}

/** Installation-scoped profile reads with agent-scoped facts, card, and occasions. */
export class FirestoreProfilePeopleReadRepository implements ProfilePeopleReadRepository {
  readonly kind = 'profile-people-read-repository' as const;
  private readonly reads = new ProfileReadWave();

  constructor(
    readonly store: InstallationStore,
    readonly agentId: string,
  ) {}

  async getOwnerContact(): Promise<ProfileContactSnapshot | null> {
    return this.reads.run(async (budget) => {
      const docs = await budget.page(
        2,
        async (limit) =>
          (
            await this.store
              .collection('contacts')
              .where('trust', '==', 'owner')
              .limit(Math.min(2, limit))
              .get()
          ).docs,
      );
      const doc = docs.find((candidate) => candidate.get('trust') === 'owner');
      if (!doc) return null;
      const row = decodeProfileContact<ProfileContact>(doc.data());
      if (typeof row.id !== 'string' || documentKey(row.id) !== doc.id)
        throw new Error('Malformed owner contact');
      if (!doc.updateTime) throw new Error('Contact identity revision is unavailable');
      return {
        ...row,
        relationship: normalizedContactRelationship(row),
        identityRevision: profileContactIdentityRevision({
          driver: 'firestore',
          ownerId: this.agentId,
          id: doc.id,
          updateTime: { seconds: doc.updateTime.seconds, nanoseconds: doc.updateTime.nanoseconds },
        }),
      };
    });
  }

  async getContact(id: string): Promise<ProfileContactSnapshot | null> {
    return this.reads.run(async (budget) => {
      const [doc] = await budget.records(1, async () => [
        await this.store.doc('contacts', id).get(),
      ]);
      if (!doc) throw new Error('Missing profile point-read snapshot');
      if (!doc.exists) return null;
      const row = decodeProfileContact<ProfileContact>(doc.data());
      if (row.id !== id) return null;
      if (!doc.updateTime) throw new Error('Contact identity revision is unavailable');
      return {
        ...row,
        relationship: normalizedContactRelationship(row),
        identityRevision: profileContactIdentityRevision({
          driver: 'firestore',
          ownerId: this.agentId,
          id: doc.id,
          updateTime: { seconds: doc.updateTime.seconds, nanoseconds: doc.updateTime.nanoseconds },
        }),
      };
    });
  }

  async listContacts(): Promise<ProfileContactSnapshot[]> {
    return this.reads.run(async (budget) => {
      const rows = await collectContactSnapshots(
        this.store.collection('contacts'),
        this.agentId,
        budget,
      );
      return rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    });
  }

  async getFacts(
    contactId: string,
    limit: number,
  ): Promise<{ rows: ProfileFact[]; total: number }> {
    return this.reads.run(async (budget) => {
      if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid profile fact limit');
      const now = this.store.now();
      const candidates = await collectFacts(
        this.store
          .collection('memories')
          .where('agentId', '==', this.agentId)
          .where('subjectContactId', '==', contactId),
        budget,
      );
      const active = candidates.filter(
        ({ row }) =>
          row.agentId === this.agentId &&
          row.subjectContactId === contactId &&
          row.category === 'knowledge' &&
          row.quarantined === false &&
          (row.expiresAt === null || (row.expiresAt instanceof Date && row.expiresAt > now)),
      );
      active.sort(profileFactOrder);
      return { rows: active.slice(0, limit).map(({ row }) => row), total: active.length };
    });
  }

  async getOwnerCard(): Promise<{ content: string; compiledAt: Date } | null> {
    return this.reads.run(async (budget) => {
      const [doc] = await budget.records(1, async () => [
        await this.store.doc('ownerCards', this.agentId).get(),
      ]);
      if (!doc) throw new Error('Missing profile point-read snapshot');
      if (!doc.exists) return null;
      const row = decodeRecord<{ agentId: string; content: string; compiledAt: Date }>(doc.data());
      return row.agentId === this.agentId &&
        typeof row.content === 'string' &&
        row.compiledAt instanceof Date
        ? { content: row.content, compiledAt: row.compiledAt }
        : null;
    });
  }

  async listOccasions(contactId: string): Promise<ProfileOccasion[]> {
    return this.reads.run(async (budget) => {
      const rows = await collect<ProfileOccasion>(
        this.store
          .collection('occasions')
          .where('agentId', '==', this.agentId)
          .where('contactId', '==', contactId),
        budget,
      );
      return rows
        .filter((row) => row.agentId === this.agentId && row.contactId === contactId)
        .sort((a, b) => a.month - b.month || a.day - b.day || a.id.localeCompare(b.id));
    });
  }
}
