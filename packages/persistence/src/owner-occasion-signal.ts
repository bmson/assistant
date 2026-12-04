import { createHash } from 'node:crypto';
import { z } from 'zod';
import { FAMILY_OCCASION_SOURCE } from './family-occasion-review.js';
import type { Records } from './records.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.iso.datetime({ precision: 3 });
const disposition = z.enum(['open', 'resolved', 'dismissed']);

export const ownerOccasionSignal = z.strictObject({
  kind: z.literal('occasion'),
  version: z.literal(2),
  id: digest,
  agentId: z.uuid(),
  subjectPersonIds: z.tuple([z.uuid()]),
  sourceRefs: z.tuple([
    z.strictObject({
      kind: z.literal('owner'),
      recordType: z.literal('occasion'),
      id: z.uuid(),
      revision: digest,
    }),
  ]),
  civilDate: z.iso.date(),
  // at is the index projection; the source provides a civil day, not an instant.
  at: instant,
  eventAt: instant.nullable(),
  dueAt: instant.nullable(),
  window: z.strictObject({ start: instant, end: instant }).nullable(),
  placeId: z.string().min(1).nullable(),
  amount: z
    .strictObject({
      value: z.string().regex(/^-?\d+(\.\d+)?$/),
      currency: z.string().regex(/^[A-Z]{3}$/),
    })
    .nullable(),
  confidence: z.number().min(0).max(1).nullable(),
  validFrom: instant,
  validTo: instant.nullable(),
  supersededBy: digest.nullable(),
  replaces: digest.nullable(),
  status: disposition,
  dedupeKey: digest,
});

export type OwnerOccasionSignal = z.infer<typeof ownerOccasionSignal>;

export type OwnerOccasionSource = Pick<
  Records['occasions'],
  | 'agentId'
  | 'contactId'
  | 'id'
  | 'kind'
  | 'month'
  | 'day'
  | 'updatedAt'
  | 'ownerConfirmed'
  | 'quarantined'
  | 'originTrust'
  | 'source'
  | 'deceased'
  | 'recurrence'
>;

export interface OwnerOccasionSignalInput {
  agentId: string;
  sourceId: string;
  expectedRevision: string;
  occurrenceYear: number;
  now: Date;
  disposition?: { status: 'resolved' | 'dismissed'; expectedSignalId: string };
}

function hash(values: readonly string[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function ownerOccasionSourceRevision(
  source: OwnerOccasionSource,
  expectedAgentId: string,
): string | null {
  if (
    source.agentId !== expectedAgentId ||
    source.kind !== 'anniversary' ||
    source.recurrence !== 'annual' ||
    source.source !== FAMILY_OCCASION_SOURCE ||
    source.originTrust !== 'owner' ||
    source.ownerConfirmed !== true ||
    source.quarantined !== false ||
    source.deceased !== false ||
    !(source.updatedAt instanceof Date) ||
    !Number.isFinite(source.updatedAt.getTime())
  )
    return null;

  return hash([
    'owner-anniversary-source-v1',
    source.agentId,
    source.contactId,
    source.id,
    String(source.month),
    String(source.day),
    source.updatedAt.toISOString(),
  ]);
}

function lineage(agentId: string, personId: string, year: string) {
  return hash(['owner-anniversary-v1', agentId, personId, year]);
}

function revisionId(signal: Pick<OwnerOccasionSignal, 'dedupeKey' | 'sourceRefs' | 'status'>) {
  return hash([signal.dedupeKey, signal.sourceRefs[0].revision, signal.status]);
}

export function validOwnerOccasionSignal(signal: OwnerOccasionSignal) {
  return (
    signal.id === revisionId(signal) &&
    signal.dedupeKey ===
      lineage(signal.agentId, signal.subjectPersonIds[0], signal.civilDate.slice(0, 4)) &&
    signal.at === `${signal.civilDate}T00:00:00.000Z` &&
    signal.eventAt === null &&
    signal.dueAt === null &&
    signal.window === null &&
    signal.placeId === null &&
    signal.amount === null &&
    signal.confidence === null &&
    (signal.status === 'open' || signal.replaces !== null)
  );
}

export function admitsOwnerOccasionSignal(
  signal: OwnerOccasionSignal,
  source: OwnerOccasionSource | null | undefined,
) {
  return (
    source != null &&
    source.id === signal.sourceRefs[0].id &&
    source.contactId === signal.subjectPersonIds[0] &&
    ownerOccasionSourceRevision(source, signal.agentId) === signal.sourceRefs[0].revision &&
    civilDay(Number(signal.civilDate.slice(0, 4)), source) === signal.civilDate
  );
}

function civilDay(year: number, source: Pick<OwnerOccasionSource, 'month' | 'day'>) {
  return `${String(year).padStart(4, '0')}-${String(source.month).padStart(2, '0')}-${String(source.day).padStart(2, '0')}`;
}

export type OwnerOccasionPreviewInput = Pick<
  OwnerOccasionSignalInput,
  'agentId' | 'sourceId' | 'occurrenceYear' | 'now'
>;

export function previewOwnerOccasionSignal(
  input: OwnerOccasionPreviewInput,
  source: OwnerOccasionSource | null | undefined,
) {
  const revision = source && ownerOccasionSourceRevision(source, input.agentId);
  if (!revision) throw new Error('Owner occasion source is unavailable or stale');
  return prepareOwnerOccasionSignal({ ...input, expectedRevision: revision }, source);
}

export function prepareOwnerOccasionSignal(
  input: OwnerOccasionSignalInput,
  source: OwnerOccasionSource | null | undefined,
) {
  if (
    !source ||
    source.id !== input.sourceId ||
    ownerOccasionSourceRevision(source, input.agentId) !== input.expectedRevision
  )
    throw new Error('Owner occasion source is unavailable or stale');
  if (
    !Number.isInteger(input.occurrenceYear) ||
    input.occurrenceYear < 1 ||
    input.occurrenceYear > 9999
  )
    throw new Error('Invalid anniversary occurrence year');
  const date = z.iso.date().parse(civilDay(input.occurrenceYear, source));
  const signal: OwnerOccasionSignal = {
    version: 2,
    kind: 'occasion',
    id: '',
    agentId: input.agentId,
    subjectPersonIds: [source.contactId],
    sourceRefs: [
      { kind: 'owner', recordType: 'occasion', id: source.id, revision: input.expectedRevision },
    ],
    civilDate: date,
    at: `${date}T00:00:00.000Z`,
    eventAt: null,
    dueAt: null,
    window: null,
    placeId: null,
    amount: null,
    confidence: null,
    status: input.disposition?.status ?? 'open',
    validFrom: input.now.toISOString(),
    validTo: null,
    supersededBy: null,
    replaces: null,
    dedupeKey: lineage(input.agentId, source.contactId, date.slice(0, 4)),
  };
  if (input.now < source.updatedAt) throw new Error('Anniversary observation predates the source');
  return ownerOccasionSignal.parse({ ...signal, id: revisionId(signal) });
}

export function isOwnerOccasionReplacement(prior: OwnerOccasionSignal, next: OwnerOccasionSignal) {
  return (
    prior.agentId === next.agentId &&
    prior.dedupeKey === next.dedupeKey &&
    next.replaces === prior.id &&
    prior.validFrom < next.validFrom &&
    (prior.sourceRefs[0].revision !== next.sourceRefs[0].revision
      ? next.status === 'open'
      : prior.status === 'open' && next.status !== 'open')
  );
}

export function planOwnerOccasionSignal(
  input: OwnerOccasionSignalInput,
  candidate: OwnerOccasionSignal,
  existing: OwnerOccasionSignal | null,
  current: OwnerOccasionSignal | null,
) {
  if (existing) {
    if (input.disposition && existing.replaces !== input.disposition.expectedSignalId)
      throw new Error('Anniversary disposition predecessor changed');
    return { signal: existing, insert: false, close: null };
  }
  if (
    input.disposition &&
    (current?.id !== input.disposition.expectedSignalId ||
      current.sourceRefs[0].revision !== input.expectedRevision)
  )
    throw new Error('Anniversary disposition predecessor changed');

  const next = { ...candidate, replaces: current?.id ?? null };
  if (current && !isOwnerOccasionReplacement(current, next))
    throw new Error('Invalid anniversary replacement');
  return {
    signal: next,
    insert: true,
    close: current ? { ...current, validTo: next.validFrom, supersededBy: next.id } : null,
  };
}
