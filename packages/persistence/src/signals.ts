import { createHash } from 'node:crypto';
import { z } from 'zod';
import { admittedBillEmailEvidence } from './bill-email-evidence.js';
import {
  type C2MailNotice,
  c2MailNoticeFields,
  c2MailNoticeId,
  isC2MailNoticeKind,
  validC2MailNotice,
} from './c2-mail-notice.js';
import {
  type GiftArrivalSignal,
  giftArrivalFields,
  giftArrivalSignalId,
  validGiftArrivalSignal,
} from './gift-arrival-email.js';
import {
  type InvitationSignal,
  invitationSignalFields,
  invitationSignalId,
  validInvitationSignal,
} from './invitation-signal.js';
import {
  type OwnerOccasionPreviewInput,
  type OwnerOccasionSignal,
  type OwnerOccasionSignalInput,
  ownerOccasionSignal,
  validOwnerOccasionSignal,
} from './owner-occasion-signal.js';
import type { Records } from './records.js';
import { extractRenewalEvidence, renewalEvidenceFields } from './renewal-email.js';
import { extractDeliveryEmailEvidence, validDeliveryWindow } from './rescheduled-delivery.js';
import type { SchoolDeadlineCandidate } from './school-deadline-reminder.js';
import {
  type SchoolDeadlineSignal,
  schoolDeadlineFields,
  schoolDeadlineId,
  validSchoolDeadline,
} from './school-form-deadline.js';
import { vehicleServiceFields, vehicleServiceSignalId } from './vehicle-service.js';

export type SignalFields = {
  version: 1;
  id: string;
  agentId: string;
  subjectPersonIds: string[];
  sourceRefs: [{ kind: 'email'; id: string }];
  at: string;
  validFrom: string;
  validTo: string | null;
  supersededBy: string | null;
};

export type BillSignal = SignalFields & {
  billIdentity: string;
  amountMinor: number;
  currency: 'USD';
} & ({ kind: 'bill'; dueDate: string } | { kind: 'payment'; dueDate: null });

export type DeliverySignal = SignalFields & {
  kind: 'delivery';
  shipmentIdentity: string;
  previousDeliveryDate: string | null;
  deliveryDate: string;
  carrier: string | null;
  signatureRequired: boolean | null;
  window?: { startsAt: string; endsAt: string; evidence: string };
  replaces: string | null;
};

type LegacySchoolDeadlineSignal = SignalFields & {
  kind: 'legacy-school-form-deadline';
  cutoffDate: string;
  ingestId: string;
};
const renewalSignalFields = {
  kind: z.literal('renewal'),
  issuer: z.string().min(1).max(320),
  ...renewalEvidenceFields,
};

export type RenewalSignal = SignalFields & z.infer<z.ZodObject<typeof renewalSignalFields>>;

export type Signal =
  | BillSignal
  | C2MailNotice
  | DeliverySignal
  | GiftArrivalSignal
  | InvitationSignal
  | RenewalSignal
  | SchoolDeadlineSignal
  | LegacySchoolDeadlineSignal
  | OwnerOccasionSignal
  | VehicleServiceSignal;
export type VehicleServiceSignal = SignalFields & z.infer<z.ZodObject<typeof vehicleServiceFields>>;

const signalId = z.string().regex(/^[a-f0-9]{64}$/);
const signalInstant = z.string().datetime({ precision: 3 });
const signalFields = z
  .object({
    version: z.literal(1),
    id: signalId,
    agentId: z.string().min(1),
    subjectPersonIds: z.array(z.string().refine((id) => Boolean(id.trim()))).min(1),
    sourceRefs: z.tuple([z.object({ kind: z.literal('email'), id: z.string().min(1) }).strict()]),
    at: signalInstant,
    validFrom: signalInstant,
    validTo: signalInstant.nullable(),
    supersededBy: signalId.nullable(),
  })
  .strict();
const billSignalFields = signalFields.extend({
  billIdentity: signalId,
  amountMinor: z.number().int().nonnegative(),
  currency: z.literal('USD'),
});
const storedSignal = z.discriminatedUnion('kind', [
  billSignalFields.extend({ kind: z.literal('bill'), dueDate: z.iso.date() }),
  billSignalFields.extend({ kind: z.literal('payment'), dueDate: z.null() }),
  signalFields.extend({
    kind: z.literal('delivery'),
    shipmentIdentity: signalId,
    previousDeliveryDate: z.iso.date().nullable(),
    deliveryDate: z.iso.date(),
    carrier: z.string().min(1).max(80).nullable(),
    signatureRequired: z.boolean().nullable(),
    window: z
      .object({
        startsAt: z.iso.datetime({ offset: true }),
        endsAt: z.iso.datetime({ offset: true }),
        evidence: z.string().min(1).max(275),
      })
      .strict()
      .optional(),
    replaces: signalId.nullable(),
  }),
  signalFields.extend(c2MailNoticeFields),
  signalFields.extend(giftArrivalFields),
  signalFields.extend(invitationSignalFields),
  signalFields.extend(renewalSignalFields),
  signalFields.extend(schoolDeadlineFields),
  signalFields.extend({
    kind: z.literal('legacy-school-form-deadline'),
    cutoffDate: z.iso.date(),
    ingestId: z.string().min(1),
  }),
  ownerOccasionSignal,
  signalFields.extend(vehicleServiceFields),
]);

export function parseSignal(value: unknown): Signal {
  const signal = storedSignal.parse(value);
  const expectedId =
    'noticeIdentity' in signal
      ? c2MailNoticeId(signal)
      : signal.kind === 'vehicle-service'
        ? vehicleServiceSignalId(signal.agentId, signal.sourceRefs[0].id)
        : signal.kind === 'occasion'
          ? signal.id
          : signal.kind === 'gift-arrival'
            ? giftArrivalSignalId(signal)
            : signal.kind === 'invitation'
              ? invitationSignalId(signal)
              : signal.kind === 'school-form-deadline'
                ? schoolDeadlineId(signal)
                : signal.kind === 'legacy-school-form-deadline'
                  ? legacySchoolDeadlineId(signal)
                  : signal.kind === 'delivery'
                    ? deliverySignalId(signal)
                    : signal.kind === 'renewal'
                      ? renewalSignalId(signal)
                      : signalHash([signal.agentId, signal.kind, signal.billIdentity]);
  if (
    signal.id !== expectedId ||
    (signal.kind === 'occasion' && !validOwnerOccasionSignal(signal)) ||
    (isC2MailNoticeKind(signal.kind) && 'noticeIdentity' in signal && !validC2MailNotice(signal)) ||
    JSON.stringify(signal.subjectPersonIds) !==
      JSON.stringify([...new Set(signal.subjectPersonIds)].sort()) ||
    (signal.validTo === null) !== (signal.supersededBy === null) ||
    (signal.validTo !== null && signal.validTo <= signal.validFrom) ||
    ((signal.kind === 'payment' || signal.kind === 'renewal') && signal.supersededBy !== null) ||
    (signal.kind === 'renewal' && !validRenewalSignal(signal)) ||
    (signal.kind === 'gift-arrival' && !validGiftArrivalSignal(signal)) ||
    (signal.kind === 'invitation' && !validInvitationSignal(signal)) ||
    (signal.kind === 'school-form-deadline' && !validSchoolDeadline(signal)) ||
    (signal.kind === 'legacy-school-form-deadline' &&
      (signal.at !== deliveryDayKey(signal.cutoffDate) ||
        signal.validTo !== null ||
        signal.subjectPersonIds.length !== 1 ||
        signal.subjectPersonIds[0] !== signal.agentId)) ||
    (signal.kind === 'vehicle-service' &&
      (signal.validTo !== null || signal.at !== signal.validFrom)) ||
    (signal.kind === 'delivery' &&
      (signal.at !== deliveryDayKey(signal.deliveryDate) ||
        (signal.window !== undefined && !validDeliveryWindow(signal.deliveryDate, signal.window)) ||
        signal.previousDeliveryDate === signal.deliveryDate ||
        (signal.replaces !== null && signal.previousDeliveryDate === null)))
  )
    throw new Error('Invalid signal migration or stored identity');
  return signal;
}

export interface RecordBillSignal {
  agentId: string;
  /** Durable email-ingest row, checked against the admitted bill evidence contract. */
  emailIngestId: string;
  subjectPersonIds: readonly string[];
  at: Date;
  /** The invoice signal ID explicitly selected by the caller for a payment. */
  replaces?: string;
}

export interface SignalQuery {
  agentId: string;
  kind?: Signal['kind'];
  personId?: string;
  /** Specify both endpoints for an event-time range [from, to). */
  from?: Date;
  to?: Date;
  /** Validity instant. Producers supply their current clock or a historical instant. */
  asOf: Date;
}

export interface SignalRepository {
  record(input: RecordBillSignal): Promise<BillSignal>;
  /** Canonical record, including its durable supersession metadata. */
  get(agentId: string, id: string): Promise<Signal | null>;
  /** Apply one or more filters within the agent and return signals valid at asOf. */
  list(query: SignalQuery): Promise<Signal[]>;
}

export interface OwnerOccasionSignalRepository extends SignalRepository {
  previewOwnerOccasion(input: OwnerOccasionPreviewInput): Promise<OwnerOccasionSignal>;
  recordOwnerOccasion(input: OwnerOccasionSignalInput): Promise<OwnerOccasionSignal>;
}

export function prepareBillSignal(
  input: RecordBillSignal,
  source: Partial<Records['emailIngest']> | undefined,
): BillSignal {
  if (
    !source ||
    source.agentId !== input.agentId ||
    source.id !== input.emailIngestId ||
    !source.admittedSourceId ||
    !(source.providerReceivedAt instanceof Date)
  )
    throw new Error('Signal source is unavailable');
  const evidence = admittedBillEmailEvidence(source);
  if (!evidence) throw new Error('Signal source is not admitted bill evidence');

  const subjectPersonIds = [...new Set(input.subjectPersonIds)].sort();
  if (!subjectPersonIds.length || subjectPersonIds.some((id) => !id.trim()))
    throw new Error('Signal requires explicit people');

  const kind = evidence.kind === 'invoice' ? 'bill' : 'payment';
  const fields = {
    version: 1,
    id: createHash('sha256')
      .update(JSON.stringify([input.agentId, kind, evidence.identity]))
      .digest('hex'),
    agentId: input.agentId,
    subjectPersonIds,
    sourceRefs: [{ kind: 'email', id: source.admittedSourceId }],
    billIdentity: evidence.identity,
    amountMinor: evidence.amountMinor,
    currency: evidence.currency,
    at: input.at.toISOString(),
    validFrom: source.providerReceivedAt.toISOString(),
    validTo: null,
    supersededBy: null,
  } satisfies Omit<BillSignal, 'kind' | 'dueDate'>;
  return evidence.kind === 'invoice'
    ? { ...fields, kind: 'bill', dueDate: evidence.dueDate }
    : { ...fields, kind: 'payment', dueDate: null };
}

export function planSignalWrite(
  input: RecordBillSignal,
  signal: BillSignal,
  existing: Signal | null,
  prior: Signal | null,
): { signal: BillSignal; insert: boolean; close: BillSignal | null } {
  if (signal.kind === 'bill' && input.replaces !== undefined)
    throw new Error('Only a payment can supersede a bill');
  if (signal.kind === 'payment') {
    if (
      prior?.kind !== 'bill' ||
      prior.id !== input.replaces ||
      prior.agentId !== signal.agentId ||
      prior.billIdentity !== signal.billIdentity ||
      prior.amountMinor !== signal.amountMinor ||
      prior.currency !== signal.currency ||
      prior.validFrom >= signal.validFrom ||
      JSON.stringify(prior.subjectPersonIds) !== JSON.stringify(signal.subjectPersonIds)
    )
      throw new Error('Payment does not match the selected prior bill');
    if (prior.supersededBy !== (existing ? signal.id : null))
      throw new Error('Bill already superseded');
  }

  if (existing && existing.kind !== 'bill' && existing.kind !== 'payment')
    throw new Error('Conflicting replay for signal');
  if (existing) {
    // Equivalent evidence retains the first admitted source and validity. JSONB can reorder keys.
    const matches = [
      'version',
      'agentId',
      'kind',
      'billIdentity',
      'amountMinor',
      'currency',
      'at',
      'dueDate',
    ] as const;
    if (
      matches.some((key) => existing[key] !== signal[key]) ||
      JSON.stringify(existing.subjectPersonIds) !== JSON.stringify(signal.subjectPersonIds)
    )
      throw new Error('Conflicting replay for signal');
    return { signal: existing, insert: false, close: null };
  }
  return {
    signal,
    insert: true,
    close:
      prior?.kind === 'bill'
        ? { ...prior, validTo: signal.validFrom, supersededBy: signal.id }
        : null,
  };
}

export function signalQueryTimes(query: SignalQuery) {
  const from = query.from?.toISOString();
  const to = query.to?.toISOString();
  if (query.personId !== undefined && !query.personId.trim())
    throw new Error('Signal query person is empty');
  if (
    (from === undefined) !== (to === undefined) ||
    (from !== undefined && to !== undefined && from >= to)
  )
    throw new Error('Signal query requires a nonempty time range with both endpoints');
  if (query.kind === undefined && query.personId === undefined && from === undefined)
    throw new Error('Signal query requires at least one filter');
  return { from, to, asOf: query.asOf.toISOString() };
}

export function signalsValidAt(rows: Signal[], asOf: string): Signal[] {
  return rows
    .filter((row) => row.validFrom <= asOf && (row.validTo === null || asOf < row.validTo))
    .sort((left, right) => left.at.localeCompare(right.at) || left.id.localeCompare(right.id));
}

/** UTC ISO sort marker for a civil delivery day; it makes no claim about an hour or time zone. */
export function deliveryDayKey(date: string): string {
  return `${date}T00:00:00.000Z`;
}

function signalHash(parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function deliveryShipmentIdentity(
  agentId: string,
  fromEmail: string,
  shipmentReference: string,
): string {
  return signalHash([agentId, fromEmail.toLowerCase(), shipmentReference]);
}

function legacySchoolDeadlineId(signal: LegacySchoolDeadlineSignal) {
  return signalHash([signal.agentId, signal.kind, signal.sourceRefs[0].id, signal.cutoffDate]);
}

export function schoolDeadlineSignalFromCandidate(
  ownerId: string,
  candidate: SchoolDeadlineCandidate,
) {
  const signal: LegacySchoolDeadlineSignal = {
    id: '',
    version: 1,
    agentId: ownerId,
    kind: 'legacy-school-form-deadline',
    subjectPersonIds: [ownerId],
    sourceRefs: [{ kind: 'email', id: candidate.messageId }],
    ingestId: candidate.ingestId,
    cutoffDate: candidate.cutoff.iso,
    // This is a civil-date index key. The source supplies no cutoff time.
    at: deliveryDayKey(candidate.cutoff.iso),
    validFrom: candidate.receivedAt.toISOString(),
    validTo: null,
    supersededBy: null,
  };
  return { ...signal, id: legacySchoolDeadlineId(signal) };
}

export function deliverySignalId(signal: DeliverySignal): string {
  // A shipment's first fact has a deterministic ID so concurrent first admissions
  // contend on the same physical record even before a current fact exists.
  return signalHash(
    signal.replaces === null
      ? [signal.agentId, 'delivery', signal.shipmentIdentity]
      : [signal.agentId, 'delivery', signal.shipmentIdentity, signal.sourceRefs[0].id],
  );
}

export function prepareDeliverySignal(
  row: Partial<Records['emailIngest']>,
  canonicalText: string,
  sourceId: string,
): DeliverySignal | null {
  const { agentId, fromEmail, providerReceivedAt, emailContentProvenance: provenance } = row;
  if (
    row.ingestMode !== 'direct' ||
    row.authenticated !== true ||
    (row.contentTrust !== 'owner' && row.contentTrust !== 'known') ||
    !agentId ||
    !fromEmail ||
    !sourceId ||
    !provenance ||
    !(providerReceivedAt instanceof Date) ||
    !Number.isFinite(providerReceivedAt.getTime())
  )
    return null;
  const evidence = extractDeliveryEmailEvidence(canonicalText, provenance);
  if (!evidence) return null;
  const signal: DeliverySignal = {
    version: 1,
    id: '',
    agentId,
    kind: 'delivery',
    subjectPersonIds: [agentId],
    sourceRefs: [{ kind: 'email', id: sourceId }],
    shipmentIdentity: deliveryShipmentIdentity(agentId, fromEmail, evidence.shipmentReference),
    carrier: evidence.carrier,
    signatureRequired: evidence.signatureRequired,
    ...(evidence.window ? { window: evidence.window } : {}),
    previousDeliveryDate: evidence.previousDeliveryDate,
    deliveryDate: evidence.iso,
    at: deliveryDayKey(evidence.iso),
    validFrom: providerReceivedAt.toISOString(),
    validTo: null,
    supersededBy: null,
    replaces: null,
  };
  return { ...signal, id: deliverySignalId(signal) };
}

export function isDeliveryReplacement(prior: DeliverySignal, next: DeliverySignal): boolean {
  return (
    prior.agentId === next.agentId &&
    prior.shipmentIdentity === next.shipmentIdentity &&
    prior.deliveryDate === next.previousDeliveryDate &&
    next.replaces === prior.id &&
    prior.validFrom < next.validFrom &&
    prior.sourceRefs[0].id !== next.sourceRefs[0].id &&
    JSON.stringify(prior.subjectPersonIds) === JSON.stringify(next.subjectPersonIds)
  );
}

export function planDeliveryAdmission(signal: DeliverySignal, history: readonly Signal[]) {
  const versions = history.filter(
    (item): item is DeliverySignal =>
      item.kind === 'delivery' &&
      item.agentId === signal.agentId &&
      item.shipmentIdentity === signal.shipmentIdentity,
  );
  if (versions.length !== history.length) throw new Error('Delivery signal identity mismatch');
  if (versions.some((item) => item.sourceRefs[0].id === signal.sourceRefs[0].id)) return null;
  if (!versions.length) return { next: signal, close: null };
  const current = versions.filter((item) => item.validTo === null && item.supersededBy === null);
  if (current.length !== 1) throw new Error('Shipment has no unique current delivery signal');
  const prior = current[0];
  if (!prior) throw new Error('Current delivery signal is missing');
  const next = { ...signal, replaces: prior.id };
  if (!isDeliveryReplacement(prior, next)) return null;
  const id = deliverySignalId(next);
  return {
    next: { ...next, id },
    close: { ...prior, validTo: next.validFrom, supersededBy: id },
  };
}

function renewalSignalId(signal: RenewalSignal): string {
  return signalHash([signal.agentId, 'renewal', signal.sourceRefs[0].id]);
}

function validRenewalSignal(signal: RenewalSignal): boolean {
  const { evidence, previousAmountMinor, newAmountMinor, amountChangeMinor } = signal;
  return (
    (signal.renewalDate === null
      ? signal.at === signal.validFrom &&
        previousAmountMinor !== null &&
        newAmountMinor !== null &&
        previousAmountMinor !== newAmountMinor
      : signal.at === `${signal.renewalDate}T00:00:00.000Z`) &&
    (signal.renewalDate === null) === (evidence.renewalDate === null) &&
    (signal.statementDate === null) === (evidence.statementDate === null) &&
    (signal.effectiveDate === null) === (evidence.effectiveDate === null) &&
    (signal.cadence === null) === (evidence.cadence === null) &&
    (signal.currency === null) === (newAmountMinor === null) &&
    (previousAmountMinor === null) === (evidence.priceChange === null) &&
    (newAmountMinor === null) ===
      (evidence.priceChange === null && evidence.renewalPrice === null) &&
    (amountChangeMinor === null ||
      (signal.cadence !== null &&
        previousAmountMinor !== null &&
        newAmountMinor !== null &&
        amountChangeMinor === newAmountMinor - previousAmountMinor))
  );
}

export function prepareRenewalSignal(
  row: Partial<Records['emailIngest']>,
  canonicalText: string,
  sourceId: string,
): RenewalSignal | null {
  const { agentId, fromEmail, providerReceivedAt, emailContentProvenance: provenance } = row;
  if (
    row.ingestMode !== 'direct' ||
    row.authenticated !== true ||
    (row.contentTrust !== 'owner' && row.contentTrust !== 'known') ||
    !agentId ||
    !fromEmail ||
    fromEmail.length > 320 ||
    !sourceId ||
    !provenance ||
    !(providerReceivedAt instanceof Date) ||
    !Number.isFinite(providerReceivedAt.getTime())
  )
    return null;
  const evidence = extractRenewalEvidence(canonicalText, provenance);
  if (!evidence) return null;
  const signal: RenewalSignal = {
    ...evidence,
    version: 1,
    id: '',
    agentId,
    kind: 'renewal',
    issuer: fromEmail.toLowerCase(),
    subjectPersonIds: [agentId],
    sourceRefs: [{ kind: 'email', id: sourceId }],
    // A price-only announcement is indexed by receipt, never by an inferred effective date.
    at:
      evidence.renewalDate === null
        ? providerReceivedAt.toISOString()
        : `${evidence.renewalDate}T00:00:00.000Z`,
    validFrom: providerReceivedAt.toISOString(),
    validTo: null,
    supersededBy: null,
  };
  return { ...signal, id: renewalSignalId(signal) };
}
