import { configuredGiftArrivalOwnerEmail } from '@assistant/config';
import {
  type GiftThankYouReference,
  giftArrivalNoteLimit,
  giftArrivalSearchStart,
  giftMailThankYouReference,
  giftThankYouIsDue,
  giftThankYouReceiptKeys,
  parseSignal,
  type Records,
  readGiftArrivalNote,
  sameGiftThankYou,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { readFirestoreGiftArrivalSource } from './gift-arrival-source.js';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, type InstallationStore } from './store.js';

export async function readFirestoreGiftThankYou(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  now: Date,
  expected?: GiftThankYouReference,
  messageId?: string,
) {
  const owner = await tx.get(store.doc('agents', agentId));
  const timeZone = owner.get('timezone');
  if (owner.get('id') !== agentId || typeof timeZone !== 'string') return null;
  if (expected && 'emailSignalId' in expected)
    return readGiftMail(store, tx, agentId, now, timeZone, expected, messageId);
  const notes = expected
    ? [await tx.get(store.doc('memories', expected.memoryId))]
    : (
        await tx.get(
          store
            .collection('memories')
            .where('agentId', '==', agentId)
            .where('source', '==', 'manual')
            .where('domain', '==', 'relationships')
            .where('createdAt', '>=', giftArrivalSearchStart(now))
            .orderBy('createdAt', 'desc')
            .limit(giftArrivalNoteLimit),
        )
      ).docs;
  // Prefer the confirmed arrival closest to expiring. Read order breaks same-day ties.
  let earliest: { reference: GiftThankYouReference; name: string; timeZone: string } | null = null;
  for (const doc of notes) {
    if (!doc.exists) continue;
    const note = decodeRecord<Records['memories']>(doc.data());
    if (
      typeof note.id !== 'string' ||
      store.doc('memories', note.id).path !== doc.ref.path ||
      !note.subjectContactId ||
      !/^[a-f0-9-]{36}$/u.test(note.subjectContactId)
    )
      continue;
    if (
      typeof note.content !== 'string' ||
      !note.content.trim().toLowerCase().startsWith('gift from ')
    )
      continue;
    const person = await tx.get(store.doc('contacts', note.subjectContactId));
    const contactOwner = person.get('agentId');
    const name = person.get('name');
    if (
      person.get('id') !== note.subjectContactId ||
      person.get('identityAuthority') !== 'owner' ||
      (contactOwner !== undefined && contactOwner !== agentId) ||
      typeof name !== 'string'
    )
      continue;
    const reference = readGiftArrivalNote(note, agentId, name, now, timeZone);
    if (
      !reference ||
      (expected && !sameGiftThankYou(reference, expected)) ||
      (earliest && reference.arrival >= earliest.reference.arrival)
    )
      continue;
    const [forgotten, ...receipts] = await tx.getAll(
      store.doc('memoryTombstones', reference.contentHash),
      ...giftThankYouReceiptKeys(agentId, reference).map((key) =>
        store.doc('maintenanceCursors', key),
      ),
    );
    if (
      forgotten?.exists ||
      receipts.some((receipt) => (messageId ? receipt.get('cursor') !== messageId : receipt.exists))
    )
      continue;
    earliest = { reference, name, timeZone };
  }
  return earliest ?? (expected ? null : readGiftMail(store, tx, agentId, now, timeZone));
}

async function readGiftMail(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  now: Date,
  timeZone: string,
  expected?: Extract<GiftThankYouReference, { emailSignalId: string }>,
  messageId?: string,
) {
  if (!configuredGiftArrivalOwnerEmail()) return null;
  const rows = expected
    ? [await tx.get(store.doc('signals', expected.emailSignalId))]
    : (
        await tx.get(
          store
            .collection('signals')
            .where('agentId', '==', agentId)
            .where('kind', '==', 'gift-arrival')
            .where('at', '>=', giftArrivalSearchStart(now).toISOString())
            .where('at', '<=', now.toISOString())
            .orderBy('at')
            .limit(giftArrivalNoteLimit),
        )
      ).docs;
  for (const row of rows) {
    if (!row.exists) continue;
    const signal = parseSignal(decodeRecord(row.data()));
    if (
      signal.kind !== 'gift-arrival' ||
      signal.agentId !== agentId ||
      row.ref.path !== store.doc('signals', signal.id).path ||
      signal.validFrom > now.toISOString()
    )
      continue;
    const reference = giftMailThankYouReference(signal);
    if (
      !giftThankYouIsDue(reference, now, timeZone) ||
      (expected && !sameGiftThankYou(reference, expected))
    )
      continue;
    const receipts = await tx.getAll(
      ...giftThankYouReceiptKeys(agentId, reference).map((key) =>
        store.doc('maintenanceCursors', key),
      ),
    );
    if (
      receipts.some((receipt) => (messageId ? receipt.get('cursor') !== messageId : receipt.exists))
    )
      continue;
    const contact = await readFirestoreGiftArrivalSource(
      store,
      tx,
      signal,
      configuredGiftArrivalOwnerEmail(),
    );
    if (contact) return { reference, name: contact.name, timeZone };
  }
  return null;
}

export function resolveFirestoreGiftThankYou(
  store: InstallationStore,
  agentId: string,
  messageId: string,
  reference: GiftThankYouReference,
  now: Date,
) {
  return store.db.runTransaction(async (tx) => {
    await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
    return readFirestoreGiftThankYou(store, tx, agentId, now, reference, messageId);
  });
}
