import {
  type BirthdayGiftReference,
  type BirthdayGiftTarget,
  birthdayGiftPlanOrigin,
  birthdayGiftPlanSource,
  birthdayGiftPreferenceLimit,
  birthdayGiftReceipt,
  birthdayGiftTarget,
  giftLocalDay,
  sameBirthdayGift,
  sameBirthdayGiftTarget,
  selectBirthdayGift,
  storedBirthdayGiftReference,
} from '@assistant/persistence';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { OWNER_CARD_ADVISORY_LOCK } from './owner-card-compilation-repository.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import {
  agents,
  contacts,
  maintenanceCursors,
  memories,
  memoryTombstones,
  messages,
  occasions,
  suggestions,
} from './schema.js';

type GiftRead = Pick<Db, 'select' | 'execute'>;

export async function lockPostgresBirthdayGiftPreferences(db: GiftRead) {
  await db.execute(sql`select ${OWNER_CARD_ADVISORY_LOCK}`);
}

export async function readPostgresBirthdayGift(
  db: GiftRead,
  agentId: string,
  target: BirthdayGiftTarget,
  now: Date,
  messageId?: string,
) {
  const [receipt] = await db
    .select()
    .from(maintenanceCursors)
    .where(eq(maintenanceCursors.name, birthdayGiftReceipt(agentId, target)));
  if (messageId ? receipt?.cursor !== messageId : receipt) return null;
  const [owner] = await db
    .select({ zone: agents.timezone })
    .from(agents)
    .where(eq(agents.id, agentId));
  if (!owner) return null;
  const today = giftLocalDay(now, owner.zone);
  if (messageId ? today < target.due || today >= target.birthday : today !== target.due)
    return null;
  const [person] = await db
    .select({ name: contacts.name })
    .from(contacts)
    .where(and(eq(contacts.id, target.contactId), eq(contacts.identityAuthority, 'owner')))
    .for('share');
  if (!person?.name.trim()) return null;
  const rows = await db
    .select()
    .from(occasions)
    .where(
      and(
        eq(occasions.agentId, agentId),
        eq(occasions.contactId, target.contactId),
        eq(occasions.kind, 'birthday'),
        eq(occasions.quarantined, false),
      ),
    )
    .limit(2)
    .for('share');
  if (!sameBirthdayGiftTarget(birthdayGiftTarget(rows, target.due, target.stage), target))
    return null;
  const preferences = await db
    .select({
      id: memories.id,
      content: memories.content,
      contentHash: memories.contentHash,
      ownerConfirmed: memories.ownerConfirmed,
      originTrust: memories.originTrust,
      quarantined: memories.quarantined,
      validFrom: memories.validFrom,
      validUntil: memories.validUntil,
      expiresAt: memories.expiresAt,
      supersededById: memories.supersededById,
    })
    .from(memories)
    .where(
      and(
        eq(memories.agentId, agentId),
        eq(memories.subjectContactId, target.contactId),
        eq(memories.source, 'manual'),
        eq(memories.domain, 'preferences'),
      ),
    )
    .orderBy(asc(memories.id))
    .limit(birthdayGiftPreferenceLimit + 1)
    .for('share');
  if (!preferences.length || preferences.length > birthdayGiftPreferenceLimit) return null;
  const forgotten = await db
    .select({ hash: memoryTombstones.contentHash })
    .from(memoryTombstones)
    .where(
      inArray(
        memoryTombstones.contentHash,
        preferences.map(({ contentHash }) => contentHash),
      ),
    );
  const hashes = new Set(forgotten.map(({ hash }) => hash));
  const idea = selectBirthdayGift(
    target,
    preferences.map((row) => ({ ...row, tombstoned: hashes.has(row.contentHash) })),
    now,
    person.name,
  );
  return idea ? { ...idea, name: person.name.trim(), timeZone: owner.zone } : null;
}

export function resolvePostgresBirthdayGift(
  db: Db,
  agentId: string,
  messageId: string,
  reference: BirthdayGiftReference,
  now: Date,
) {
  return db.transaction(async (tx) => {
    await lockPostgresBirthdayGiftPreferences(tx);
    await lockPostgresPrivacyObservationFence(tx, agentId);
    const idea = await readPostgresBirthdayGift(tx, agentId, reference, now, messageId);
    return idea && sameBirthdayGift(idea.reference, reference) ? idea : null;
  });
}

/** Resolve the approved task's saved proposal and recheck D6 inside the pack write transaction. */
export async function readPostgresBirthdayGiftForPlan(
  db: GiftRead,
  agentId: string,
  creationKey: string,
  taskId: string,
) {
  const source = birthdayGiftPlanSource(agentId, creationKey);
  if (!source) return null;
  await lockPostgresBirthdayGiftPreferences(db);
  await lockPostgresPrivacyObservationFence(db, agentId);
  const [proposal] = await db
    .select()
    .from(suggestions)
    .where(and(eq(suggestions.agentId, agentId), eq(suggestions.sourceRef, source)))
    .for('share');
  if (
    !proposal?.conversationId ||
    proposal.origin !== birthdayGiftPlanOrigin ||
    proposal.status !== 'accepted' ||
    proposal.acceptedTaskId !== taskId
  )
    return null;
  const [receipt] = await db
    .select()
    .from(maintenanceCursors)
    .where(eq(maintenanceCursors.name, source));
  if (!receipt?.cursor) return null;
  const [message] = await db
    .select({ parts: messages.parts })
    .from(messages)
    .where(
      and(
        eq(messages.id, receipt.cursor),
        eq(messages.conversationId, proposal.conversationId),
        eq(messages.role, 'assistant'),
        eq(messages.origin, 'assistant'),
      ),
    );
  const reference = storedBirthdayGiftReference(message?.parts);
  if (!reference || birthdayGiftReceipt(agentId, reference) !== source) return null;
  const gift = await readPostgresBirthdayGift(db, agentId, reference, new Date(), receipt.cursor);
  return gift && sameBirthdayGift(gift.reference, reference) ? gift : null;
}
