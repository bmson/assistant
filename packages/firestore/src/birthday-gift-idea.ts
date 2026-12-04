import {
  type BirthdayGiftReference,
  type BirthdayGiftTarget,
  birthdayGiftPreferenceLimit,
  birthdayGiftReceipt,
  birthdayGiftTarget,
  giftLocalDay,
  type Records,
  sameBirthdayGift,
  sameBirthdayGiftTarget,
  selectBirthdayGift,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, type InstallationStore } from './store.js';

export async function readFirestoreBirthdayGift(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  target: BirthdayGiftTarget,
  now: Date,
  messageId?: string,
) {
  const [owner, person, receipt] = await tx.getAll(
    store.doc('agents', agentId),
    store.doc('contacts', target.contactId),
    store.doc('maintenanceCursors', birthdayGiftReceipt(agentId, target)),
  );
  if (messageId ? receipt?.get('cursor') !== messageId : receipt?.exists) return null;
  const timeZone = owner?.get('timezone');
  const name = person?.get('name');
  const contactOwner = person?.get('agentId');
  if (
    owner?.get('id') !== agentId ||
    typeof timeZone !== 'string' ||
    person?.get('id') !== target.contactId ||
    person?.get('identityAuthority') !== 'owner' ||
    (contactOwner !== undefined && contactOwner !== agentId) ||
    typeof name !== 'string' ||
    !name.trim()
  )
    return null;
  const today = giftLocalDay(now, timeZone);
  if (messageId ? today < target.due || today >= target.birthday : today !== target.due)
    return null;
  const rows = await tx.get(
    store
      .collection('occasions')
      .where('agentId', '==', agentId)
      .where('contactId', '==', target.contactId)
      .where('kind', '==', 'birthday')
      .where('quarantined', '==', false)
      .limit(2),
  );
  const birthdays = rows.docs.map((doc) => decodeRecord<Records['occasions']>(doc.data()));
  if (
    birthdays.some(
      (row, index) =>
        typeof row.id !== 'string' ||
        rows.docs[index]?.ref.path !== store.doc('occasions', row.id).path,
    )
  )
    return null;
  if (!sameBirthdayGiftTarget(birthdayGiftTarget(birthdays, target.due), target)) return null;
  const notes = await tx.get(
    store
      .collection('memories')
      .where('agentId', '==', agentId)
      .where('subjectContactId', '==', target.contactId)
      .where('source', '==', 'manual')
      .where('domain', '==', 'preferences')
      .limit(birthdayGiftPreferenceLimit + 1),
  );
  if (notes.size > birthdayGiftPreferenceLimit || notes.empty) return null;
  const bindings = notes.docs.map((doc) => decodeRecord<Records['memories']>(doc.data()));
  if (
    bindings.some(
      (row, index) =>
        typeof row.id !== 'string' ||
        notes.docs[index]?.ref.path !== store.doc('memories', row.id).path ||
        !/^[0-9a-f]{64}$/u.test(row.contentHash),
    )
  )
    return null;
  const tombstones = await tx.getAll(
    ...bindings.map(({ contentHash }) => store.doc('memoryTombstones', contentHash)),
  );
  const idea = selectBirthdayGift(
    target,
    bindings.map((row, index) => ({
      ...row,
      tombstoned: Boolean(tombstones[index]?.exists),
    })),
    now,
    name,
  );
  return idea ? { ...idea, name: name.trim(), timeZone } : null;
}

export function resolveFirestoreBirthdayGift(
  store: InstallationStore,
  agentId: string,
  messageId: string,
  reference: BirthdayGiftReference,
  now: Date,
) {
  return store.db.runTransaction(async (tx) => {
    await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
    const idea = await readFirestoreBirthdayGift(store, tx, agentId, reference, now, messageId);
    return idea && sameBirthdayGift(idea.reference, reference) ? idea : null;
  });
}
