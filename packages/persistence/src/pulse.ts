import { createHash } from 'node:crypto';
import {
  admittedBillEmailEvidence,
  type BillEmailEvidence,
  billDueMomentKey,
  type EmailBillStatus,
} from './bill-email-evidence.js';
import type { BillNoticeScope } from './bill-notice.js';
import type { BriefingBookingOccurrence } from './briefing.js';
import type { CalendarDigestInterruptWitness } from './calendar-change-digest.js';
import {
  calendarConflictInterruptKey,
  type PulseCalendarConflictWitness,
} from './calendar-conflict-pulse.js';
import type { CalendarRecoveryObservation } from './calendar-recovery.js';
import { commitmentIsActive } from './commitment-maintenance.js';
import type { FixedLeaveLead, LeaveTripAdmission } from './leave-trip.js';
import { inMomentHorizon, MOMENT_HORIZON_HOURS } from './moment-framework.js';
import { ownerLocalDay } from './nudge-policy.js';
import { type PracticeChangeMailFact, practiceChangeFromMail } from './practice-change-mail.js';
import type { ReadPulseCardRatings } from './pulse-card-rating.js';
import { isPulseKindDisabled } from './pulse-kind-preferences.js';
import type { Records } from './records.js';
import { RENEWAL_DIGEST_MESSAGE_PART } from './renewal-schedule.js';
import type { SituationPackView } from './situations-schema.js';

export const PULSE_COMMITMENT_HORIZON_HOURS = MOMENT_HORIZON_HOURS.interrupt;

/** A rescheduled deadline is a new observation, unlike a retry of the same deadline. */
export function commitmentDueMomentKey(id: string, dueAt: Date): string {
  if (!Number.isFinite(dueAt.getTime())) throw new Error('Invalid commitment due occurrence');
  return `commitment-due:${id}:${dueAt.toISOString()}`;
}

export function commitmentDigestMomentKey(id: string, dueAt: Date): string {
  return `commitment-digest:${id}:${dueAt.toISOString()}`;
}

export function commitmentInterruptIsCurrent(
  current: Records['commitments'] | undefined,
  agentId: string,
  expected: PulseCommitment,
  now: Date,
): boolean {
  return Boolean(
    current &&
      current.id === expected.id &&
      current.agentId === agentId &&
      current.dueAt instanceof Date &&
      current.dueAt.getTime() === expected.dueAt.getTime() &&
      current.title === expected.title &&
      current.nextAction === expected.nextAction &&
      (expected.confidence === undefined || current.confidence === expected.confidence) &&
      (!expected.updatedAt || current.updatedAt?.getTime() === expected.updatedAt.getTime()) &&
      commitmentIsActive(current, now) &&
      inMomentHorizon(current.dueAt, now, 'interrupt'),
  );
}

export function isCanonicalNotificationDueAt(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

export function matchesCommitmentDueOccurrence(
  row:
    | Pick<Records['commitments'], 'id' | 'agentId' | 'dueAt' | 'status' | 'resolvedAt'>
    | undefined,
  target: { agentId: string; id: string; dueAt: string },
): boolean {
  return Boolean(
    row &&
      row.agentId === target.agentId &&
      row.id === target.id &&
      row.resolvedAt == null &&
      ['open', 'stale', 'snoozed'].includes(row.status) &&
      row.dueAt instanceof Date &&
      Number.isFinite(row.dueAt.getTime()) &&
      row.dueAt.toISOString() === target.dueAt,
  );
}

/** One stored calendar event: what the previous read saw, to diff the next read against. */
export interface PulseCalendarSnapshot {
  calendarId: string;
  eventId: string;
  iCalUID: string | null;
  summary: string;
  start: string;
  end: string;
  status: string | null;
  attendeeResponseHash: unknown;
}

export interface PulseMail {
  channelMessageId: string;
  providerThreadId?: string | null;
  providerMessageId?: string | null;
  obligationVersion?: number;
  fromEmail: string;
  fromName: string | null;
  subject: string;
  /** The scorer's category, which decides what the follow-up offers to do. */
  category: string;
  importance: number;
  obligationStatus?: string;
  /** Verified direct message from a known contact, without quoted or untrusted content. */
  knownDirectSender?: boolean;
  practiceChange?: PracticeChangeMailFact;
  billInvoice?: Extract<BillEmailEvidence, { kind: 'invoice' }>;
  securityIncidentId?: string | null;
  securityRevision?: number | null;
  securityDisposition?: string | null;
  securityDecisionRevision?: number | null;
}

export function knownDirectPulseSender(
  row: Pick<
    Records['emailIngest'],
    | 'authenticated'
    | 'ingestMode'
    | 'contentTrust'
    | 'admittedSourceKind'
    | 'admittedSourceId'
    | 'messagePersisted'
    | 'hasExternalOrUnknown'
  >,
) {
  return (
    row.ingestMode === 'direct' &&
    row.authenticated === true &&
    row.contentTrust === 'known' &&
    row.hasExternalOrUnknown === false &&
    row.admittedSourceKind === 'message' &&
    !!row.admittedSourceId &&
    row.messagePersisted === true
  );
}

/**
 * Retain the ordinary first page of eligible mail observations for an in-flight
 * re-enable. Muted mail cannot consume the entire discovery allowance for
 * enabled practice changes or incident follow-ups.
 */
export function pulseMailCandidatePool(limit: number, disabledKinds: string[]) {
  const rows: PulseMail[] = [];
  let enabled = 0;
  return {
    rows,
    add(row: PulseMail): boolean {
      const muted = isPulseKindDisabled(
        row.practiceChange ? 'practice-change' : 'mail-action',
        Boolean(row.securityIncidentId && row.securityRevision),
        disabledKinds,
      );
      if (!muted) enabled++;
      if (!muted || rows.length < limit) rows.push(row);
      return enabled >= limit;
    },
  };
}

export interface PulseBillMailQuery {
  now: Date;
  ingestedBy: Date;
  dueThrough: string;
  /** Discover candidates for the separately deduped due-day stack stage. */
  dueDayOnly?: true;
  minImportance: number;
  limit: number;
}

export const PULSE_BILL_DISCOVERY_LIMIT = 500;

/** Invoice due dates are civil dates, so the lead does not depend on DST or the worker's zone. */
export function pulseBillDueThrough(timeZone: string, now: Date): string {
  const day = new Date(`${ownerLocalDay(timeZone, now)}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 3);
  return day.toISOString().slice(0, 10);
}

export function pulseBillMailCandidate(
  row: Records['emailIngest'],
  input: PulseBillMailQuery,
):
  | (PulseMail & { providerThreadId: string; billInvoice: NonNullable<PulseMail['billInvoice']> })
  | null {
  const invoice = admittedBillEmailEvidence(row);
  if (
    invoice?.kind !== 'invoice' ||
    (input.dueDayOnly
      ? invoice.dueDate !== input.dueThrough
      : invoice.dueDate > input.dueThrough) ||
    !row.actionable ||
    !Number.isFinite(row.importance) ||
    row.importance < input.minImportance ||
    !(row.createdAt instanceof Date) ||
    !Number.isFinite(row.createdAt.getTime()) ||
    row.createdAt > input.ingestedBy ||
    !row.providerReceivedAt ||
    !Number.isFinite(row.providerReceivedAt.getTime()) ||
    row.providerReceivedAt > input.now ||
    !row.providerMessageId ||
    !row.providerThreadId ||
    row.securityIncidentId ||
    row.obligationDecision ||
    !['unknown', 'open'].includes(row.obligationStatus ?? 'unknown') ||
    practiceChangeFromMail(row)
  )
    return null;
  return {
    channelMessageId: row.channelMessageId,
    providerThreadId: row.providerThreadId,
    providerMessageId: row.providerMessageId,
    obligationVersion: row.obligationVersion ?? 0,
    fromEmail: row.fromEmail,
    fromName: row.fromName ?? null,
    subject: row.subject,
    category: row.category,
    importance: row.importance,
    obligationStatus: row.obligationStatus ?? 'unknown',
    billInvoice: invoice,
  };
}

/** A bounded metadata read of the owner's current Gmail thread; no body or model output. */
export type EmailThreadHeadReader = (input: {
  threadId: string;
  signal: AbortSignal;
}) => Promise<{ threadId: string; latestMessageId: string; latestReceivedAt: Date } | null>;

export interface PulseEmailSourceFence {
  channelMessageId: string;
  threadId: string;
  providerMessageId: string;
  obligationVersion: number;
  practiceChange?: PracticeChangeMailFact;
  billInvoice?: Extract<BillEmailEvidence, { kind: 'invoice' }>;
}

export type PulseTripBooking = BriefingBookingOccurrence;
export interface PulseBookingSourceFence {
  bookingKey: string;
  version: number;
}
export const PULSE_TRIP_BOOKING_SCAN_LIMIT = 2_000;
export const PULSE_TRIP_PROPOSAL_HISTORY_LIMIT = 40;

export function tripPackMomentKey(bookingKey: string, version?: number): string {
  return `trip-pack:${bookingKey}${version === undefined ? '' : `:r${version}`}`;
}

/** Evaluate owner decision history inside admission, after checking the booking revision. */
export function tripPackMayPublish(
  current: { lifecycle: string; version: number; departure: Date },
  previous: readonly Pick<Records['suggestions'], 'status' | 'bookingVersion' | 'expiresAt'>[],
): boolean {
  if (!previous.length) return true;
  if (
    current.lifecycle !== 'rescheduled' ||
    previous.length > PULSE_TRIP_PROPOSAL_HISTORY_LIMIT ||
    previous.some(
      (proposal) =>
        !['superseded', 'accepted', 'expired'].includes(proposal.status) ||
        proposal.bookingVersion === null ||
        proposal.bookingVersion >= current.version,
    )
  )
    return false;
  const latest = [...previous].sort((a, b) => (b.bookingVersion ?? 0) - (a.bookingVersion ?? 0))[0];
  return latest !== undefined && latest.expiresAt.getTime() !== current.departure.getTime();
}

export interface PulseCommitment {
  updatedAt?: Date;
  /** Older persisted commitments can predate the recorded confidence. */
  confidence?: string;
  id: string;
  title: string;
  nextAction: string;
  dueAt: Date;
}

/** A renewal revision and the exact consented message resolved from its email source ref. */
export type SubscriptionPriceChange = {
  effectiveDate: string | null;
  previousAmountMinor: number;
  newAmountMinor: number;
  currency: string;
  cadence: 'month' | 'year' | null;
};

export type PulseRenewalFence = {
  issuer: string;
  subscriptionReference: string;
  signalId: string;
  sourceId: string;
  providerMessageId: string;
  revision: string;
} & ({ renewalDate: string } | { renewalDate: null; priceChange: SubscriptionPriceChange });

export function renewalMomentKey(agentId: string, source: PulseRenewalFence): string {
  const identity = [
    agentId,
    source.issuer.toLowerCase(),
    source.subscriptionReference,
    source.renewalDate,
  ];
  if (source.renewalDate === null) {
    const { effectiveDate, previousAmountMinor, newAmountMinor, currency, cadence } =
      source.priceChange;
    return `renewal:price-change:${createHash('sha256')
      .update(
        JSON.stringify([
          ...identity,
          effectiveDate,
          previousAmountMinor,
          newAmountMinor,
          currency,
          cadence,
        ]),
      )
      .digest('hex')}`;
  }
  return `renewal:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}

export type PulseRenewalCheck =
  | { status: 'permission-revoked' }
  | { status: 'checked'; current: readonly boolean[] };
export type PulseRenewalRecheck<T> = (
  transaction: T,
  owner: { agentId: string; timeZone: string },
  fences: readonly PulseRenewalFence[],
  now: Date,
) => Promise<PulseRenewalCheck>;

export function renewalDigestMomentKey(timeZone: string, now: Date): string {
  return `renewal:digest:${ownerLocalDay(timeZone, now).slice(0, 7)}`;
}

export type RenewalDigestItem = {
  fence: PulseRenewalFence;
  text: string;
  card?: { title: string; summary: string; urgencyLabel: string };
};
const RENEWAL_LEDGER_PREFIX = 'renewal-items:v1:';
export const RENEWAL_LEDGER_LIMIT = 5_000;

/** Keep item deduplication in the same ledger entry that accounts for the one delivery. */
export async function prepareRenewalDigestNotice(
  input: PulseNoticeInput & { renewalDigest: readonly RenewalDigestItem[] },
  timeZone: string,
  history: readonly { momentKey: string; summary: string }[],
  recheck: (fences: readonly PulseRenewalFence[]) => Promise<PulseRenewalCheck>,
  observeCandidates?: (produced: number, previouslyReported?: number) => void,
) {
  if (input.moment.key !== renewalDigestMomentKey(timeZone, input.now))
    return { status: 'stale-source' as const };
  const delivered = new Set<string>();
  for (const { momentKey, summary } of history) {
    delivered.add(momentKey);
    if (!momentKey.startsWith('renewal:digest:')) continue;
    const keys = renewalDigestLedgerKeys(summary);
    if (!keys) throw new Error('Invalid renewal digest delivery ledger');
    for (const key of keys) delivered.add(key);
  }
  const unseen = input.renewalDigest.filter(
    ({ fence }) => !delivered.has(renewalMomentKey(input.agentId, fence)),
  );
  const previouslyReported = input.renewalDigest.length - unseen.length;
  if (!unseen.length) {
    // The adapter must verify the grant before retaining a repeat-only decision.
    observeCandidates?.(0, previouslyReported);
    return { status: 'already-said' as const };
  }
  const result = await recheck(unseen.map(({ fence }) => fence));
  if (result.status === 'permission-revoked') {
    observeCandidates?.(unseen.length);
    return result;
  }
  if (result.current.length === unseen.length)
    observeCandidates?.(unseen.length, previouslyReported);
  const items = unseen.filter((_, index) => result.current[index] === true);
  if (!items.length) return { status: 'stale-source' as const };
  const text = [input.notice.text, ...items.map((item) => item.text)].join('\n\n---\n\n');
  if (text.length > 10_000) throw new Error('Renewal digest exceeded pulse notice bounds');
  const part = {
    type: RENEWAL_DIGEST_MESSAGE_PART,
    data: {
      items: items.map(({ fence }) => ({
        signalId: fence.signalId,
        sourceId: fence.sourceId,
        revision: fence.revision,
        renewalDate: fence.renewalDate,
        ...(fence.renewalDate === null ? { effectiveDate: fence.priceChange.effectiveDate } : {}),
      })),
    },
  };
  if (JSON.stringify(part).length > 65_536)
    throw new Error('Renewal digest exceeded pulse part bounds');
  return {
    status: 'ready' as const,
    items,
    summary:
      RENEWAL_LEDGER_PREFIX +
      JSON.stringify(items.map(({ fence }) => renewalMomentKey(input.agentId, fence))),
    notice: { text, extraParts: [part] },
  };
}

function isRenewalItemKey(key: unknown): key is string {
  return typeof key === 'string' && /^renewal:(?:price-change:)?[a-f0-9]{64}$/u.test(key);
}

export function renewalDigestLedgerKeys(summary: unknown): string[] | null {
  if (typeof summary !== 'string' || !summary.startsWith(RENEWAL_LEDGER_PREFIX)) return null;
  try {
    const keys: unknown = JSON.parse(summary.slice(RENEWAL_LEDGER_PREFIX.length));
    return Array.isArray(keys) && keys.every(isRenewalItemKey) ? keys : null;
  } catch {
    return null;
  }
}

export type RecoveryMailSource = Pick<Records['emailIngest'], 'id' | 'channelMessageId'>;

/** Only durable handling of this exact email clears its ordinary catch-up mention. */
export function handledRecoveryMail(status: unknown): boolean {
  return status === 'resolved' || status === 'superseded';
}

/** Source observation and its inert proposal; no external effect is authorized here. */
export interface PulseNoticeInput {
  agentId: string;
  taskId?: string;
  now: Date;
  /** Opaque erasure generation captured BEFORE reading candidate source data. */
  observationFence: string | null;
  pacing: { gapSince: Date; windowSince: Date; dailyCap: number };
  moment: { kind: string; key: string; summary: string };
  notice: { text: string; extraParts: readonly unknown[] };
  suggestion?: {
    summary: string;
    proposedAction: string;
    sourceRef: string;
    origin: string;
    expiresAt: Date;
  };
  /** Optional incident fence; admission shares it with mail arrival/briefing. */
  securityIncident?: { id: string; revision: number };
  /** Recheck the current ingested source and owner decision inside admission. */
  emailSource?: PulseEmailSourceFence;
  commitmentDeadline?: PulseCommitment;
  calendarDigestInterrupt?: CalendarDigestInterruptWitness;
  calendarConflictInterrupt?: PulseCalendarConflictWitness;
  leaveTripSource?: LeaveTripAdmission;
  fixedLeaveLead?: FixedLeaveLead & { allowWhileTripPending?: boolean };
  renewalDigest?: readonly RenewalDigestItem[];
  /** Ordinary managed awareness requires its saved enabled schedule and its exact queued task. */
  awarenessScheduleId?: string;
  bookingSource?: PulseBookingSourceFence;
  /** Ordinary mail in this draft. Recheck the selected rows and Pulse receipts before saving. */
  recoveryMailSources?: readonly RecoveryMailSource[];
}

export type PulseNoticeOutcome =
  | {
      status: 'persisted';
      momentId: string;
      messageId: string;
      conversationId: string;
      suggestionCreated: boolean;
      mailResolutionVersion?: number;
    }
  | {
      status:
        | 'already-said'
        | 'min-gap'
        | 'daily-cap'
        | 'stale-source'
        | 'kind-disabled'
        | 'permission-revoked';
    };

/** Shared bounds and preference semantics for both transactional adapters. */
export function pulseDailyCap(maximum: number, owner: number | null): number {
  if (!Number.isInteger(maximum) || maximum < 0 || maximum > 6)
    throw new Error('Pulse daily cap must be an integer from zero to six');
  // Existing Firestore installations can use zero to suppress ambient notices;
  // PostgreSQL's settings constraint starts at one. Preserve the stricter value.
  if (owner !== null && (!Number.isSafeInteger(owner) || owner < 0))
    throw new Error('Invalid owner ambient daily cap');
  return owner === null ? maximum : Math.min(maximum, owner);
}

export function validatePulseNotice(input: PulseNoticeInput): void {
  const conflict = input.calendarConflictInterrupt;
  if (
    (input.moment.kind === 'conflict-proposal') !== !!conflict ||
    (conflict &&
      (!/^morning-calendar-conflict:[a-f0-9]{64}$/u.test(conflict.pairKey) ||
        input.moment.key !== calendarConflictInterruptKey(conflict.pairKey) ||
        !conflict.selection.connectionId ||
        !conflict.selection.revision ||
        !conflict.calendarIds.length ||
        conflict.calendarIds.length > 50 ||
        new Set(conflict.calendarIds).size !== conflict.calendarIds.length ||
        conflict.calendarIds.some((id) => !id || id.length > 512 || id.startsWith('iphone:')) ||
        input.awarenessScheduleId ||
        input.securityIncident ||
        input.suggestion))
  )
    throw new Error('Invalid Pulse Calendar conflict occurrence');

  if (
    input.recoveryMailSources &&
    (input.moment.kind !== 'sweep-recovery' ||
      input.recoveryMailSources.length > 6 ||
      input.recoveryMailSources.some(
        ({ id, channelMessageId }) =>
          typeof id !== 'string' ||
          !id ||
          typeof channelMessageId !== 'string' ||
          !channelMessageId,
      ))
  )
    throw new Error('Invalid catch-up mail deduplication scope');

  if (
    input.awarenessScheduleId !== undefined &&
    (!input.taskId || !input.awarenessScheduleId || input.awarenessScheduleId.length > 256)
  )
    throw new Error('Invalid awareness schedule source');
  if (
    (input.moment.kind === 'leave-by') !== !!input.leaveTripSource ||
    (input.fixedLeaveLead && input.moment.kind !== 'event-lead')
  )
    throw new Error('Invalid leave-trip admission source');
  if (input.moment.kind === 'renewal' || input.renewalDigest) {
    const items = input.renewalDigest;
    if (
      !items?.length ||
      input.moment.kind !== 'renewal' ||
      input.emailSource ||
      input.securityIncident ||
      input.suggestion ||
      items.some(
        ({ fence, text }) =>
          !/^[a-f0-9]{64}$/u.test(fence.revision) || !text || text.length > 10_000,
      ) ||
      new Set(items.map(({ fence }) => renewalMomentKey(input.agentId, fence))).size !==
        items.length
    )
      throw new Error('Invalid pulse renewal digest');
  }
  if (input.emailSource) {
    const source = input.emailSource;
    if (
      [source.channelMessageId, source.threadId, source.providerMessageId].some(
        (value) => typeof value !== 'string' || !value || value.length > 256,
      ) ||
      !Number.isSafeInteger(source.obligationVersion) ||
      source.obligationVersion < 0
    )
      throw new Error('Invalid pulse email source fence');
    const expectedKey = input.securityIncident
      ? `security-incident:${input.securityIncident.id}:r${input.securityIncident.revision}`
      : source.billInvoice
        ? billDueMomentKey(source.billInvoice.identity)
        : `mail-action:${source.channelMessageId}`;
    if (
      input.moment.kind !==
        (source.practiceChange
          ? 'practice-change'
          : source.billInvoice
            ? 'bill-due'
            : 'mail-action') ||
      input.moment.key !== expectedKey
    )
      throw new Error('Pulse email source does not match the moment');
  }
  if (input.moment.kind === 'trip-pack' || input.bookingSource) {
    const source = input.bookingSource;
    if (
      input.moment.kind !== 'trip-pack' ||
      !source ||
      !/^[a-f0-9]{64}$/.test(source.bookingKey) ||
      !Number.isSafeInteger(source.version) ||
      source.version < 1 ||
      ![
        tripPackMomentKey(source.bookingKey),
        tripPackMomentKey(source.bookingKey, source.version),
      ].includes(input.moment.key) ||
      input.suggestion?.sourceRef !== input.moment.key
    )
      throw new Error('Invalid Pulse trip booking binding');
  }
  const dates = [input.now, input.pacing.gapSince, input.pacing.windowSince];
  if (dates.some((date) => !(date instanceof Date) || !Number.isFinite(date.getTime())))
    throw new Error('Pulse admission requires valid timestamps');
  if (input.pacing.windowSince > input.pacing.gapSince || input.pacing.gapSince > input.now)
    throw new Error('Invalid pulse pacing window');
  pulseDailyCap(input.pacing.dailyCap, null);
  for (const [label, text, maximum] of [
    ['owner', input.agentId, 1000],
    ['kind', input.moment.kind, 100],
    ['key', input.moment.key, 1000],
    ['summary', input.moment.summary, 400],
    ['notice', input.notice.text, 10_000],
  ] as const) {
    if (typeof text !== 'string' || !text || text.length > maximum)
      throw new Error(`Invalid pulse ${label}`);
  }
  if (
    !Array.isArray(input.notice.extraParts) ||
    JSON.stringify(input.notice.extraParts).length > 65_536
  )
    throw new Error('Pulse notice parts exceeded bounds');
  if (input.suggestion) {
    const suggestion = input.suggestion;
    if (
      !suggestion.summary ||
      suggestion.summary.length > 500 ||
      !suggestion.proposedAction ||
      suggestion.proposedAction.length > 2000 ||
      !suggestion.sourceRef ||
      suggestion.sourceRef.length > 1000 ||
      !suggestion.origin ||
      suggestion.origin.length > 100 ||
      !(suggestion.expiresAt instanceof Date) ||
      !Number.isFinite(suggestion.expiresAt.getTime()) ||
      suggestion.expiresAt <= input.now
    )
      throw new Error('Invalid pulse proposal');
  }
  if (
    input.securityIncident &&
    (!input.securityIncident.id ||
      input.securityIncident.id.length > 100 ||
      !Number.isSafeInteger(input.securityIncident.revision) ||
      input.securityIncident.revision < 1)
  )
    throw new Error('Invalid pulse security incident fence');
}

/** The `pulse.check` job's ledger and reads. Choosing and phrasing a moment stay in core. */
export interface PulseRepository {
  readonly kind: 'pulse-repository';
  /** Moments delivered at or after `since`, for pacing. */
  deliveredSince(agentId: string, since: Date): Promise<number>;
  /** The owner's own ambient daily cap, or null when they set none. */
  ambientDailyCap(agentId: string): Promise<number | null>;
  /** Current Upcoming events choice, read only for an active weekly audit. */
  eventLeadDisabled?(agentId: string): Promise<boolean>;
  commitmentDueDisabled?(agentId: string): Promise<boolean>;
  /** Read owner preferences and the exact delivered occurrences for this observation. */
  rankingState?(
    agentId: string,
    keys: string[],
    digestKeys?: string[],
  ): Promise<{ disabledKinds: string[]; saidKeys: string[] }>;
  readCardRatings?: ReadPulseCardRatings;
  /** Keys of every moment of this kind already delivered. */
  momentKeys(agentId: string, kind: string): Promise<string[]>;
  recordCalendarRecovery?(
    agentId: string,
    fence: string | null,
    at: Date,
    complete: boolean,
    observations: readonly CalendarRecoveryObservation[],
  ): Promise<void>;
  calendarSnapshot(agentId: string): Promise<PulseCalendarSnapshot[]>;
  /**
   * Bring the stored snapshot up to date with one successful read: drop the
   * cancelled events, upsert the events seen, and forget rows not seen since
   * `staleBefore`.
   */
  syncCalendarSnapshot(
    agentId: string,
    input: {
      cancelled: Array<{ calendarId: string; eventId: string }>;
      seen: PulseCalendarSnapshot[];
      staleBefore: Date;
      now: Date;
    },
  ): Promise<void>;
  /**
   * Actionable mail at or above `minImportance` ingested inside
   * `[since, until]` or an authenticated practice change received by now, not already admitted to the moment ledger, ordered by importance, age and identity.
   */
  actionableMail(
    agentId: string,
    input: { since: Date; until: Date; now: Date; minImportance: number; limit: number },
  ): Promise<PulseMail[]>;
  /** Independently discover actionable invoices by their verified civil deadline. */
  dueBillMail?(agentId: string, input: PulseBillMailQuery): Promise<PulseMail[]>;
  /** Derive current bill state from exact, durably admitted issuer evidence. */
  billStatus?(
    agentId: string,
    invoice: Extract<BillEmailEvidence, { kind: 'invoice' }>,
    now: Date,
  ): Promise<EmailBillStatus>;
  /** Revalidate the exact saved invoice and require an initial, active Snooze state. */
  billNoticeSnoozeAvailable?(agentId: string, scope: BillNoticeScope): Promise<boolean>;
  /** Active obligations due inside `[now, until]`, excluding admitted deadline occurrences, earliest deadline then identity. */
  dueCommitments(
    agentId: string,
    input: { now: Date; until: Date; limit: number },
  ): Promise<PulseCommitment[]>;
  observationFence(agentId: string): Promise<string | null>;
  /**
   * Serialize owner admission, recheck current preferences and pacing, and
   * atomically persist moment + owner message + new proposal. A throw leaves
   * ALL of those absent. Duplicate legacy moments are never reconstructed.
   * No network work occurs inside this transaction; phone delivery is separate.
   */
  admitNotice(input: PulseNoticeInput): Promise<PulseNoticeOutcome>;
  markPinged(agentId: string, momentId: string, pinged: boolean): Promise<void>;
  /** Existing owner-scoped booking lifecycles; null when the bounded read is incomplete. */
  tripBookings?(agentId: string): Promise<PulseTripBooking[] | null>;
  /** The owner's unarchived situation packs, with their source changes. */
  situationPacks(agentId: string): Promise<SituationPackView[]>;
}
