import { configuredGiftArrivalOwnerEmail } from '@assistant/config';
import {
  type GiftThankYouReference,
  giftArrivalNoteLimit,
  giftArrivalSearchStart,
  giftMailThankYouReference,
  giftThankYouIsDue,
  giftThankYouReceiptKeys,
  parseSignal,
  readGiftArrivalNote,
  sameGiftThankYou,
} from '@assistant/persistence';
import { and, asc, desc, eq, gte, inArray, isNotNull, lte } from 'drizzle-orm';
import { lockPostgresBirthdayGiftPreferences } from './birthday-gift-idea.js';
import type { Db } from './client.js';
import { readPostgresGiftArrivalSource } from './gift-arrival-source.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import {
  agents,
  contacts,
  maintenanceCursors,
  memories,
  memoryTombstones,
  signals,
} from './schema.js';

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
  if (expected && 'emailSignalId' in expected)
    return readGiftMail(db, agentId, now, owner.timeZone, expected, messageId);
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
  // Prefer the confirmed arrival closest to expiring. Read order breaks same-day ties.
  let earliest: { reference: GiftThankYouReference; name: string; timeZone: string } | null = null;
  for (const { note, name } of rows) {
    const reference = readGiftArrivalNote(note, agentId, name, now, owner.timeZone);
    if (
      !reference ||
      (expected && !sameGiftThankYou(reference, expected)) ||
      (earliest && reference.arrival >= earliest.reference.arrival)
    )
      continue;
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
    earliest = { reference, name, timeZone: owner.timeZone };
  }
  return earliest ?? (expected ? null : readGiftMail(db, agentId, now, owner.timeZone));
}

async function readGiftMail(
  db: Read,
  agentId: string,
  now: Date,
  timeZone: string,
  expected?: Extract<GiftThankYouReference, { emailSignalId: string }>,
  messageId?: string,
) {
  const ownerEmail = configuredGiftArrivalOwnerEmail();
  if (!ownerEmail) return null;
  const rows = await db
    .select({ record: signals.record })
    .from(signals)
    .where(
      and(
        eq(signals.agentId, agentId),
        eq(signals.kind, 'gift-arrival'),
        expected
          ? eq(signals.id, expected.emailSignalId)
          : and(
              gte(signals.at, giftArrivalSearchStart(now).toISOString()),
              lte(signals.at, now.toISOString()),
            ),
      ),
    )
    .orderBy(asc(signals.at), asc(signals.id))
    .limit(expected ? 1 : giftArrivalNoteLimit);
  for (const row of rows) {
    const signal = parseSignal(row.record);
    if (signal.kind !== 'gift-arrival' || signal.validFrom > now.toISOString()) continue;
    const reference = giftMailThankYouReference(signal);
    if (
      !giftThankYouIsDue(reference, now, timeZone) ||
      (expected && !sameGiftThankYou(reference, expected))
    )
      continue;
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
    const contact = await readPostgresGiftArrivalSource(
      db,
      signal,
      configuredGiftArrivalOwnerEmail(),
    );
    if (contact) return { reference, name: contact.name, timeZone };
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
