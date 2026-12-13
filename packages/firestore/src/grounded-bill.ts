import { createHash } from 'node:crypto';
import {
  billPaymentPageFromSource,
  type GroundedBillWindow,
  groundedBillDueDay,
  groundedBillDueDayKey,
  groundedBillFromSource,
  groundedBillNoteId,
  type Records,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { readFirestoreEmailBillStatus } from './bill-email-evidence.js';
import { readFirestoreDeliveryText } from './briefing.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

export async function readFirestoreGroundedBill(
  store: InstallationStore,
  agentId: string,
  channelMessageId: string,
  window: GroundedBillWindow,
  tx?: Transaction,
) {
  const ingestQuery = store
    .collection('emailIngest')
    .where('agentId', '==', agentId)
    .where('channelMessageId', '==', channelMessageId)
    .limit(2);
  const result = await (tx ? tx.get(ingestQuery) : ingestQuery.get());
  const doc = result.docs[0];
  if (result.size !== 1 || !doc) return null;
  const row = decodeRecord<Records['emailIngest']>(doc.data());
  if (typeof row.id !== 'string' || documentKey(row.id) !== doc.id || !row.providerThreadId)
    return null;

  const visibleText = await readFirestoreDeliveryText(store, agentId, row, tx, true);
  const text = visibleText ?? (await readFirestoreDeliveryText(store, agentId, row, tx));
  const candidate = text === null ? null : groundedBillFromSource(row, text, agentId, window);
  if (!candidate) return null;
  const paymentPage =
    visibleText === null
      ? null
      : billPaymentPageFromSource(candidate.invoice, visibleText, row.emailContentProvenance);
  const bill = paymentPage
    ? {
        ...candidate,
        paymentPage,
        revision: createHash('sha256')
          .update(JSON.stringify([candidate.revision, paymentPage.url]))
          .digest('hex'),
      }
    : candidate;
  const threadQuery = store
    .collection('emailIngest')
    .where('agentId', '==', agentId)
    .where('providerThreadId', '==', row.providerThreadId)
    .limit(10_001);
  const thread = await (tx ? tx.get(threadQuery) : threadQuery.get());
  if (thread.size > 10_000) return null;
  const head = thread.docs
    .map((item) => decodeRecord<Records['emailIngest']>(item.data()))
    .sort(
      (a, b) =>
        +(b.providerReceivedAt ?? b.createdAt) - +(a.providerReceivedAt ?? a.createdAt) ||
        (b.providerMessageId ?? b.channelMessageId).localeCompare(
          a.providerMessageId ?? a.channelMessageId,
        ),
    )[0];
  if (
    head?.id !== row.id ||
    (await readFirestoreEmailBillStatus(store, agentId, bill.invoice, window.now, tx)).kind !==
      'due'
  )
    return null;
  // Imported delivery rows may have historical document IDs.
  const priorQuery = store
    .collection('proactiveMoments')
    .where('agentId', '==', agentId)
    .where('momentKey', 'in', [bill.momentKey, groundedBillDueDayKey(bill, window)])
    .select('momentKey', 'deliveredAt')
    .limit(2);
  const prior = await (tx ? tx.get(priorQuery) : priorQuery.get());
  return groundedBillDueDay(
    bill,
    window,
    prior.docs.map((doc) =>
      decodeRecord<Pick<Records['proactiveMoments'], 'momentKey' | 'deliveredAt'>>(doc.data()),
    ),
  );
}

export async function readFirestoreGroundedBillNomination(
  store: InstallationStore,
  agentId: string,
  window: GroundedBillWindow,
  tx?: Transaction,
) {
  const id = groundedBillNoteId(agentId, window.day);
  const ref = store.doc('dreamNotes', id);
  const snapshot = await (tx ? tx.get(ref) : ref.get());
  if (!snapshot.exists) return null;
  const note = decodeRecord<Records['dreamNotes']>(snapshot.data());
  if (
    note.id !== id ||
    note.agentId !== agentId ||
    note.kind !== 'anticipation' ||
    !(note.expiresAt instanceof Date) ||
    note.expiresAt <= window.now ||
    !Array.isArray(note.refIds) ||
    !note.refIds[0]
  )
    return null;
  const bill = await readFirestoreGroundedBill(store, agentId, note.refIds[0], window, tx);
  return bill?.revision === note.refIds[1] ? bill : null;
}
