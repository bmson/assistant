import {
  type GiftThankYouReference,
  giftArrivalNoteLimit,
  giftArrivalSearchStart,
  giftThankYouReceiptKeys,
  readGiftArrivalNote,
  sameGiftThankYou,
} from '@assistant/persistence';
import { and, asc, desc, eq, gte, inArray, isNotNull } from 'drizzle-orm';
import { lockPostgresBirthdayGiftPreferences } from './birthday-gift-idea.js';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { agents, contacts, maintenanceCursors, memories, memoryTombstones } from './schema.js';

type Read = Pick<Db, 'select'>;

export async function readPostgresGiftThankYou(
  db: Read,
  agentId: string,
  now: Date,
  expected?: GiftThankYouReference,
  messageId?: string,
) {
  const [owner] = await db
    .select({ timeZone: agents.timezone })
    .from(agents)
    .where(eq(agents.id, agentId));
  if (!owner) return null;
  const rows = await db
    .select({ note: memories, name: contacts.name })
    .from(memories)
    .innerJoin(
      contacts,
      and(eq(contacts.id, memories.subjectContactId), eq(contacts.identityAuthority, 'owner')),
    )
    .where(
      and(
        eq(memories.agentId, agentId),
        eq(memories.source, 'manual'),
        eq(memories.domain, 'relationships'),
        isNotNull(memories.subjectContactId),
        expected
          ? eq(memories.id, expected.memoryId)
          : gte(memories.createdAt, giftArrivalSearchStart(now)),
      ),
    )
    .orderBy(desc(memories.createdAt), asc(memories.id))
    .limit(expected ? 1 : giftArrivalNoteLimit)
    .for('share');
  for (const { note, name } of rows) {
    const reference = readGiftArrivalNote(note, agentId, name, now, owner.timeZone);
    if (!reference || (expected && !sameGiftThankYou(reference, expected))) continue;
    const [forgotten] = await db
      .select({ hash: memoryTombstones.contentHash })
      .from(memoryTombstones)
      .where(eq(memoryTombstones.contentHash, reference.contentHash))
      .limit(1);
    if (forgotten) continue;
    const keys = giftThankYouReceiptKeys(agentId, reference);
    const receipts = await db
      .select({ cursor: maintenanceCursors.cursor })
      .from(maintenanceCursors)
      .where(inArray(maintenanceCursors.name, keys));
    if (
      messageId
        ? receipts.length !== keys.length || receipts.some((row) => row.cursor !== messageId)
        : receipts.length
    )
      continue;
    return { reference, name, timeZone: owner.timeZone };
  }
  return null;
}

export function resolvePostgresGiftThankYou(
  db: Db,
  agentId: string,
  messageId: string,
  reference: GiftThankYouReference,
  now: Date,
) {
  return db.transaction(async (tx) => {
    await lockPostgresBirthdayGiftPreferences(tx);
    await lockPostgresPrivacyObservationFence(tx, agentId);
    return readPostgresGiftThankYou(tx, agentId, now, reference, messageId);
  });
}
