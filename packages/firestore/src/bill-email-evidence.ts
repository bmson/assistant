import {
  type BillEmailEvidence,
  type EmailBillStatus,
  emailBillStatus,
  type Records,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

export async function readFirestoreEmailBillStatus(
  store: InstallationStore,
  agentId: string,
  invoice: Extract<BillEmailEvidence, { kind: 'invoice' }>,
  now: Date,
  tx?: Transaction,
): Promise<EmailBillStatus> {
  const rows = await readFirestoreBillEvidenceRows(store, agentId, invoice.identity, tx);
  return rows ? emailBillStatus(invoice, rows, now) : { kind: 'conflicting-evidence' };
}

export async function readFirestoreBillEvidenceRows(
  store: InstallationStore,
  agentId: string,
  identity: string,
  tx?: Transaction,
) {
  // Identity includes the owner. Keep it to a single indexed equality and
  // independently verify both owner and source document on readback.
  const query = store
    .collection('emailIngest')
    .where('billEvidence.identity', '==', identity)
    .limit(51);
  const result = tx ? await tx.get(query) : await query.get();
  if (result.size > 50) return null;
  return result.docs.map((doc) => {
    const row = decodeRecord<Records['emailIngest']>(doc.data());
    if (typeof row.id !== 'string' || documentKey(row.id) !== doc.id || row.agentId !== agentId)
      throw new Error('Bill evidence source identity mismatch');
    return row;
  });
}
