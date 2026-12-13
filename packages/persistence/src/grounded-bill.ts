import { createHash } from 'node:crypto';
import {
  type BillEmailEvidence,
  billDueMomentKey,
  extractBillEmailEvidence,
} from './bill-email-evidence.js';
import type { BillPaymentPage } from './bill-notice.js';
import { deliveryMorning } from './briefing-delivery.js';
import { emailProvenanceText, emailTextHash } from './email-provenance-text.js';
import { ownerLocalDay } from './nudge-policy.js';
import { pulseBillMailCandidate } from './pulse.js';
import type { Records } from './records.js';

export interface GroundedBillWindow {
  day: string;
  timeZone: string;
  now: Date;
}

export interface GroundedBill {
  channelMessageId: string;
  momentKey: string;
  revision: string;
  paymentPage?: BillPaymentPage;
  invoice: Extract<BillEmailEvidence, { kind: 'invoice' }>;
}

export function groundedBillNoteId(agentId: string, day: string): string {
  const hex = createHash('sha256')
    .update(JSON.stringify(['dream-bill', agentId, day]))
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function groundedBillMorning(window: GroundedBillWindow): boolean {
  return deliveryMorning(window.now, window.timeZone)?.date === window.day;
}

/** The nomination is bound to the exact admitted message and sender-authored evidence. */
export function groundedBillFromSource(
  row: Records['emailIngest'],
  canonicalText: string,
  agentId: string,
  { day, now }: GroundedBillWindow,
): GroundedBill | null {
  const candidate = pulseBillMailCandidate(row, {
    now,
    ingestedBy: now,
    dueThrough: day,
    minImportance: 0,
    limit: 1,
  });
  if (
    !candidate ||
    row.agentId !== agentId ||
    row.channelMessageId !== `gmail:${candidate.providerMessageId}` ||
    candidate.billInvoice.dueDate !== day ||
    (row.admittedSourceKind !== 'message' && row.admittedSourceKind !== 'automated_source')
  )
    return null;
  const provenance = row.emailContentProvenance;
  if (
    !provenance ||
    provenance.hasExternalOrUnknown ||
    provenance.storedLength !== provenance.sourceLength ||
    !emailProvenanceText(provenance, canonicalText)
  )
    return null;
  const invoice = extractBillEmailEvidence({
    agentId,
    issuer: row.fromEmail,
    body:
      emailTextHash(canonicalText) === provenance.bodyHash
        ? canonicalText
        : canonicalText.slice(provenance.prefixLength),
    provenance,
  });
  if (invoice?.kind !== 'invoice' || invoice.evidenceLine !== candidate.billInvoice.evidenceLine)
    return null;
  return {
    channelMessageId: row.channelMessageId,
    momentKey: billDueMomentKey(invoice.identity),
    revision: createHash('sha256')
      .update(
        JSON.stringify([
          row.id,
          row.admittedSourceKind,
          row.admittedSourceId,
          row.channelMessageId,
          row.providerThreadId,
          row.providerReceivedAt?.toISOString(),
          row.obligationVersion,
          invoice.evidenceLine,
        ]),
      )
      .digest('hex'),
    invoice,
  };
}

export function groundedBillDueDayKey(bill: GroundedBill, window: GroundedBillWindow): string {
  return `${bill.momentKey}:due-day:${window.day}`;
}

/** A notice delivered on the due day already satisfies the stack stage. An
 * earlier notice leaves an independent occurrence for the due day. */
export function groundedBillDueDay(
  bill: GroundedBill,
  window: GroundedBillWindow,
  prior: readonly Pick<Records['proactiveMoments'], 'momentKey' | 'deliveredAt'>[],
): GroundedBill | null {
  if (prior.length === 0) return bill;
  // Multiple matching rows or missing timestamps leave the previous occurrence consumed.
  const [previous] = prior;
  if (
    prior.length !== 1 ||
    previous?.momentKey !== bill.momentKey ||
    !(previous.deliveredAt instanceof Date) ||
    !Number.isFinite(previous.deliveredAt.getTime()) ||
    ownerLocalDay(window.timeZone, previous.deliveredAt) >= window.day
  )
    return null;
  return { ...bill, momentKey: groundedBillDueDayKey(bill, window) };
}
