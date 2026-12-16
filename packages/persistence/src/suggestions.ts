import type { PulseCardVerdict } from './pulse-card-rating.js';
import type { Records } from './records.js';

export type SuggestionRecord = Records['suggestions'];

export const morningSuggestionKinds = [
  'morning-booking-suggestion',
  'morning-payment-suggestion',
  'morning-cancellation-suggestion',
] as const;
export type MorningSuggestionKind = (typeof morningSuggestionKinds)[number];
export const suggestionUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export function isMorningSuggestionKind(kind: unknown): kind is MorningSuggestionKind {
  return morningSuggestionKinds.some((candidate) => candidate === kind);
}

export type SuggestionRatingTarget = { conversationId: string; messageId: string };
export type SuggestionVote = { suggestionId: string; verdict: PulseCardVerdict };
export type SuggestionRating = { suggestionId: string; verdict: PulseCardVerdict | null };

/** An opinion on a saved proposal never accepts, snoozes, or dismisses it. */
export interface SuggestionRatingRepository {
  read(target: SuggestionRatingTarget): Promise<SuggestionRating[]>;
  rate(choice: SuggestionRatingTarget & SuggestionVote): Promise<SuggestionVote | null>;
}

export type MorningSuggestionRatingTarget = SuggestionRatingTarget;
export type MorningSuggestionVote = SuggestionVote;
export type MorningSuggestionRating = SuggestionRating;
export type MorningSuggestionRatingRepository = SuggestionRatingRepository;

export interface BookingCancellationBinding {
  /** Exact provider event selected from the owner's primary calendar. */
  calendarEventId: string;
  /** Exact booking marker copied from authenticated source evidence. */
  bookingIdentity: string;
}

// Creation and publication must classify the same source revision identically.
export function ordinaryMorningSuggestionKind(
  row: Pick<
    SuggestionRecord,
    'origin' | 'sourceRef' | 'bookingKey' | 'bookingVersion' | 'bookingCancellation'
  >,
): MorningSuggestionKind | null {
  if (row.origin !== 'briefing' || typeof row.sourceRef !== 'string') return null;
  if (row.bookingKey != null || row.bookingVersion != null || row.bookingCancellation != null) {
    if (!/^[a-f0-9]{64}$/u.test(row.bookingKey ?? '') || !Number.isSafeInteger(row.bookingVersion))
      return null;
    const prefix = `booking:${row.bookingKey}:${row.bookingVersion}:`;
    if (row.bookingCancellation)
      return row.sourceRef.startsWith(`${prefix}cancel:`) &&
        typeof row.bookingCancellation.calendarEventId === 'string' &&
        row.bookingCancellation.calendarEventId &&
        typeof row.bookingCancellation.bookingIdentity === 'string' &&
        row.bookingCancellation.bookingIdentity
        ? 'morning-cancellation-suggestion'
        : null;
    return row.sourceRef.startsWith(`${prefix}event_start:`) ? 'morning-booking-suggestion' : null;
  }
  return /^gmail:[A-Za-z0-9_-]{1,180}:payment_due:\d{4}-\d{2}-\d{2}/u.test(row.sourceRef)
    ? 'morning-payment-suggestion'
    : null;
}

export interface CreateSuggestionRecord {
  agentId: string;
  conversationId?: string;
  summary: string;
  proposedAction: string;
  /** Stable per proposal, so a producer that re-runs proposes nothing twice. */
  sourceRef: string;
  origin: string;
  expiresAt: Date;
  bookingKey?: string;
  bookingVersion?: number;
  bookingCancellation?: BookingCancellationBinding;
  /**
   * `dismissed` records a ledger-only row that never surfaces as a card, for a
   * producer that only needs the `(agentId, sourceRef)` fence. Pending otherwise.
   */
  status?: 'pending' | 'dismissed';
}

/** Proposals a producer offers the owner as one-tap suggestions. */
export interface SuggestionRepository {
  readonly kind: 'suggestion-repository';
  /**
   * Record a proposal unless one with the same `(agentId, sourceRef)` exists,
   * whatever its status. Returns the new row, or null when it already existed.
   */
  create(input: CreateSuggestionRecord): Promise<SuggestionRecord | null>;
  /** Pending or snoozed, unexpired, and not snoozed past `now`; oldest first. */
  listOpen(agentId: string, now: Date): Promise<SuggestionRecord[]>;
  /** Bounded exact identities the owner already decided or snoozed; no history scan. */
  inactiveSourceRefs(agentId: string, sourceRefs: readonly string[]): Promise<string[]>;
  /** Retire only unaccepted proposals for this exact booking occurrence. */
  supersedeBooking(agentId: string, bookingKey: string, now: Date): Promise<number>;
  /** Return a proposal only when its durable acceptance is bound to this task. */
  acceptedForTask(input: {
    agentId: string;
    suggestionId: string;
    taskId: string;
  }): Promise<SuggestionRecord | null>;
}
