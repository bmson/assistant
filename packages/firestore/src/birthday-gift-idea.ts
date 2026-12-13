import {
  type BirthdayGiftReference,
  type BirthdayGiftTarget,
  birthdayGiftPlanOrigin,
  birthdayGiftPlanSource,
  birthdayGiftPreferenceLimit,
  birthdayGiftReceipt,
  birthdayGiftTarget,
  giftLocalDay,
  type Records,
  sameBirthdayGift,
  sameBirthdayGiftTarget,
  selectBirthdayGift,
  storedBirthdayGiftReference,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, type InstallationStore } from './store.js';

export function readFirestoreBirthdayGift(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  target: BirthdayGiftTarget,
  now: Date,
  messageId?: string,
) {
  return readGiftAuthority(store, tx, agentId, target, now, { messageId });
}

/** The caller must have verified the exact saved T−10 delivery independently. */
export function readFirestoreBirthdayOrderFeedbackAuthority(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  target: BirthdayGiftReference,
  issuedAt: Date,
  now: Date,
) {
  return readGiftAuthority(store, tx, agentId, target, now, { orderIssuedAt: issuedAt });
}

async function readGiftAuthority(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  target: BirthdayGiftTarget,
  now: Date,
  scope: { messageId?: string } | { orderIssuedAt: Date },
) {
  const orderIssuedAt = 'orderIssuedAt' in scope ? scope.orderIssuedAt : undefined;
  const messageId = 'messageId' in scope ? scope.messageId : undefined;
  const [owner, person, receipt] = await tx.getAll(
    store.doc('agents', agentId),
    store.doc('contacts', target.contactId),
    // An order reminder is bound by its own delivery receipt, outside this reader.
    ...(orderIssuedAt
      ? []
      : [store.doc('maintenanceCursors', birthdayGiftReceipt(agentId, target))]),
  );
  if (!orderIssuedAt && (messageId ? receipt?.get('cursor') !== messageId : receipt?.exists))
    return null;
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
  if (
    orderIssuedAt &&
    (target.stage !== 'order' ||
      !Number.isFinite(+orderIssuedAt) ||
      orderIssuedAt > now ||
      giftLocalDay(orderIssuedAt, timeZone) !== target.due)
  )
    return null;
  if (
    messageId || orderIssuedAt
      ? today < target.due || today >= target.birthday
      : today !== target.due
  )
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
  if (!sameBirthdayGiftTarget(birthdayGiftTarget(birthdays, target.due, target.stage), target))
    return null;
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

/** Resolve the approved task's saved proposal and recheck D6 inside the pack write transaction. */
export async function readFirestoreBirthdayGiftForPlan(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  creationKey: string,
  taskId: string,
) {
  const source = birthdayGiftPlanSource(agentId, creationKey);
  if (!source) return null;
  const [proposals, receipt] = await Promise.all([
    tx.get(
      store
        .collection('suggestions')
        .where('agentId', '==', agentId)
        .where('sourceRef', '==', source)
        .limit(2),
    ),
    tx.get(store.doc('maintenanceCursors', source)),
  ]);
  const proposal = proposals.docs[0];
  const messageId = receipt.get('cursor');
  if (
    proposals.size !== 1 ||
    !proposal ||
    proposal.get('origin') !== birthdayGiftPlanOrigin ||
    proposal.get('status') !== 'accepted' ||
    proposal.get('acceptedTaskId') !== taskId ||
    typeof messageId !== 'string'
  )
    return null;
  const message = await tx.get(store.doc('messages', messageId));
  if (
    !message.exists ||
    message.get('conversationId') !== proposal.get('conversationId') ||
    message.get('role') !== 'assistant' ||
    message.get('origin') !== 'assistant'
  )
    return null;
  const reference = storedBirthdayGiftReference(decodeRecord(message.get('parts')));
  if (!reference || birthdayGiftReceipt(agentId, reference) !== source) return null;
  const gift = await readFirestoreBirthdayGift(
    store,
    tx,
    agentId,
    reference,
    store.now(),
    messageId,
  );
  return gift && sameBirthdayGift(gift.reference, reference) ? gift : null;
}
