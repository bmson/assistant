import { createHash } from 'node:crypto';
import {
  type BillEmailEvidence,
  billDueMomentKey,
  extractBillEmailEvidence,
} from './bill-email-evidence.js';
import { deliveryMorning } from './briefing-delivery.js';
import { emailProvenanceText, emailTextHash } from './email-provenance-text.js';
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
