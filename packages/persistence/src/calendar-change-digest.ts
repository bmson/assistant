import { createHash } from 'node:crypto';
import { horizonUrgency, MOMENT_HORIZON_HOURS, scoreEligibleMoment } from './moment-framework.js';

/** D2 tracks occurrences independently of the interrupt ledger. Only the calendar
 * adapter can establish that an observation belongs to a currently permitted source. */
export const CALENDAR_DIGEST_LOOKAHEAD_MS = MOMENT_HORIZON_HOURS.digest * 3_600_000;

export interface CalendarDigestOccurrence {
  sourceId: string;
  calendarId: string;
  occurrenceId: string;
  providerEventId: string;
  redacted?: true;
  /** Time of the source revision, deliberately independent of worker arrival order. */
  updatedAt: number;
  revision: string;
  event: { title: string; start: string; end: string; location: string | null } | null;
}

export interface CalendarDigestChange {
  previous: NonNullable<CalendarDigestOccurrence['event']>;
  current: CalendarDigestOccurrence['event'];
  detectedAt: number;
  occurrence: CalendarDigestOccurrence;
}

export interface CalendarDigestState {
  baseline: CalendarDigestOccurrence[];
  changes: CalendarDigestChange[];
}

function identity(row: CalendarDigestOccurrence): string {
  return JSON.stringify([row.sourceId, row.calendarId, row.occurrenceId]);
}

function inHorizon(start: string, now: number): boolean {
  const time = Date.parse(start);
  return time >= now && time <= now + CALENDAR_DIGEST_LOOKAHEAD_MS;
}

export function calendarDigestChangeInHorizon(change: CalendarDigestChange, now: number) {
  return (
    inHorizon(change.previous.start, now) ||
    Boolean(change.current && inHorizon(change.current.start, now))
  );
}

function changed(
  before: NonNullable<CalendarDigestOccurrence['event']>,
  after: CalendarDigestOccurrence['event'],
): boolean {
  return (
    after === null ||
    Date.parse(before.start) !== Date.parse(after.start) ||
    Date.parse(before.end) !== Date.parse(after.end) ||
    before.location !== after.location
  );
}

/** Apply positive source evidence. An omitted event or an incomplete page never
 * advances its baseline. The caller must persist both outputs in the same commit. */
export function reconcileCalendarDigest(
  state: CalendarDigestState,
  observations: readonly CalendarDigestOccurrence[],
  detectedAt: number,
): CalendarDigestState {
  const baseline = new Map(state.baseline.map((row) => [identity(row), row]));
  const changes = new Map(
    state.changes
      .filter((change) => calendarDigestChangeInHorizon(change, detectedAt))
      .map((change) => [identity(change.occurrence), change]),
  );
  const present = new Map<string, CalendarDigestOccurrence>();
  const ambiguous = new Set<string>();

  for (const row of observations) {
    if (!Number.isFinite(row.updatedAt) || !row.revision) continue;
    if (
      row.event &&
      (!Number.isFinite(Date.parse(row.event.start)) || !Number.isFinite(Date.parse(row.event.end)))
    )
      continue;
    const key = identity(row);
    const candidate = present.get(key);
    if (!candidate || candidate.updatedAt < row.updatedAt) {
      present.set(key, row);
      ambiguous.delete(key);
    } else if (row.updatedAt === candidate.updatedAt && row.revision !== candidate.revision) {
      ambiguous.add(key);
    }
  }

  for (const [key, row] of present) {
    if (ambiguous.has(key)) continue;
    const previous = baseline.get(key);
    if (previous && row.updatedAt <= previous.updatedAt) continue;
    const relevant = Boolean(
      (previous?.event && inHorizon(previous.event.start, detectedAt)) ||
        (row.event && inHorizon(row.event.start, detectedAt)) ||
        changes.has(key),
    );
    if (!relevant) continue;
    if (row.redacted) {
      baseline.set(key, row);
      changes.delete(key);
      continue;
    }
    baseline.set(key, row);
    const oldChange = changes.get(key);
    // A newer confirmed event supersedes a cancellation. Use its previously
    // known details if it also moved while it was cancelled.
    const before =
      previous?.event ?? (oldChange?.current === null ? oldChange.previous : undefined);
    if (oldChange?.current === null && row.event) changes.delete(key);
    if (before && changed(before, row.event)) {
      changes.set(key, {
        previous: before,
        current: row.event,
        detectedAt,
        occurrence: row,
      });
    }
  }

  return {
    baseline: [...baseline.values()].filter(
      (row) =>
        (row.event && inHorizon(row.event.start, detectedAt)) ||
        changes.has(identity(row)) ||
        (row.redacted && row.updatedAt >= detectedAt - CALENDAR_DIGEST_LOOKAHEAD_MS),
    ),
    changes: [...changes.values()].sort(
      (a, b) =>
        a.detectedAt - b.detectedAt || identity(a.occurrence).localeCompare(identity(b.occurrence)),
    ),
  };
}

export interface CalendarDigestAuthority {
  sourceId: string;
  selectionRevision: string;
  calendarIds: string[];
}

export interface CalendarDigestObservation {
  authority: CalendarDigestAuthority;
  observedAt: number;
  erasureFence: string | null;
  occurrences: CalendarDigestOccurrence[];
  revokedCalendarIds: string[];
}

export interface CalendarDigestRead {
  authority: CalendarDigestAuthority;
  erasureFence: string | null;
  state: CalendarDigestState;
  /** Present only when an observation exists for this exact source and selection. */
  observedAt?: number;
}

export interface CalendarDigestRepository {
  readCalendarDigest(ownerId: string): Promise<CalendarDigestRead | null>;
  commitCalendarDigest(ownerId: string, input: CalendarDigestObservation): Promise<boolean>;
}

/** A finite per-owner payload shared by the two stores. No description,
 * attendees, private events, or free/busy ranges are persisted. */
export function applyCalendarDigestObservation(
  previous: CalendarDigestState,
  input: CalendarDigestObservation,
): CalendarDigestState {
  const eligible = new Set(
    input.authority.calendarIds.filter((id) => !input.revokedCalendarIds.includes(id)),
  );
  const permits = (row: CalendarDigestOccurrence) =>
    row.sourceId === input.authority.sourceId && eligible.has(row.calendarId);
  const result = reconcileCalendarDigest(
    {
      baseline: previous.baseline.filter(permits),
      changes: previous.changes.filter((change) => permits(change.occurrence)),
    },
    input.occurrences.filter(permits),
    input.observedAt,
  );
  // Firestore documents have a fixed size limit. Bound the shared format
  // before either driver writes, and leave the prior baseline intact on overflow.
  if (new TextEncoder().encode(JSON.stringify(result)).length > 650_000)
    throw new Error('Calendar digest storage capacity exceeded');
  return result;
}

export function sameCalendarDigestAuthority(
  a: CalendarDigestAuthority | null | undefined,
  b: CalendarDigestAuthority,
): boolean {
  return Boolean(
    a &&
      a.sourceId === b.sourceId &&
      a.selectionRevision === b.selectionRevision &&
      JSON.stringify(a.calendarIds) === JSON.stringify(b.calendarIds),
  );
}

const MORNING_CALENDAR_CHANGE_LIMIT = 32;
const CALENDAR_CHANGE_INTERRUPT_WINDOW_MS = 24 * 3_600_000;

export interface MorningCalendarChange {
  key: string;
  startsAt: string;
}

export function isMorningCalendarChangeKey(value: unknown): value is string {
  return typeof value === 'string' && /^change-digest:[a-f0-9]{64}$/u.test(value);
}

export function currentMorningCalendarChanges(digest: CalendarDigestRead, at: Date) {
  const { authority, state } = digest;
  const calendars = new Set(authority.calendarIds);
  return state.changes.flatMap((change) => {
    const { occurrence, previous, current, detectedAt } = change;
    if (
      occurrence.redacted ||
      occurrence.sourceId !== authority.sourceId ||
      !calendars.has(occurrence.calendarId) ||
      !occurrence.occurrenceId ||
      !occurrence.revision ||
      !Number.isFinite(detectedAt) ||
      detectedAt > +at ||
      !calendarDigestChangeInHorizon(change, +at)
    )
      return [];
    const before = Date.parse(previous.start);
    const after = current ? Date.parse(current.start) : before;
    if (!Number.isFinite(before) || !Number.isFinite(after)) return [];
    const key = `change-digest:${createHash('sha256')
      .update(
        JSON.stringify([
          authority.sourceId,
          authority.selectionRevision,
          occurrence.calendarId,
          occurrence.occurrenceId,
          occurrence.revision,
          occurrence.updatedAt,
          [previous.start, previous.end, previous.title, previous.location],
          current && [current.start, current.end, current.title, current.location],
        ]),
      )
      .digest('hex')}`;
    const first = Math.min(before, after);
    const next = first >= +at ? first : Math.max(before, after);
    return [{ key, startsAt: new Date(next).toISOString(), change }];
  });
}

/**
 * Notifications shows the full authorized group in detection order. Eligibility uses
 * the same revision and remaining slot as the two delivery paths, without their caps.
 * A second rendering is a read, never a new delivery or a change to the baseline.
 */
export function groupedCalendarChanges(digest: CalendarDigestRead, at: Date) {
  const observedAt = digest.observedAt;
  if (observedAt === undefined || !Number.isFinite(observedAt)) return [];
  const seen = new Set<string>();
  return currentMorningCalendarChanges(digest, at).flatMap(({ change, key, startsAt }) => {
    const score = scoreEligibleMoment('change-digest', {
      urgency: horizonUrgency(new Date(startsAt), at, 'digest'),
      confidence: change.detectedAt <= observedAt ? 1 : 0,
      novelty: seen.has(key) ? 0 : 1,
      // The current owner selection is already required by the shared reader.
      preference: 1,
    });
    if (score <= 0) return [];
    seen.add(key);
    return [change];
  });
}

/** A change with a still-upcoming near-term appointment belongs to the interrupt path. */
export function morningCalendarChangeIsAdvance(change: MorningCalendarChange, at: Date) {
  return Date.parse(change.startsAt) > +at + CALENDAR_CHANGE_INTERRUPT_WINDOW_MS;
}

export function upcomingMorningCalendarChanges(digest: CalendarDigestRead, at: Date) {
  return currentMorningCalendarChanges(digest, at)
    .filter((candidate) => morningCalendarChangeIsAdvance(candidate, at))
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.key.localeCompare(b.key))
    .slice(0, MORNING_CALENDAR_CHANGE_LIMIT);
}

export function pastPulseCalendarChangeKeys(change: CalendarDigestChange): string[] {
  const { occurrence, previous, current } = change;
  // The legacy Pulse key uses colons as delimiters. Only match unambiguous IDs.
  if ([occurrence.calendarId, occurrence.providerEventId].some((id) => !id || id.includes(':')))
    return [];
  const identity = `${occurrence.calendarId}:${occurrence.providerEventId}`;
  if (!current) return [`calendar-cancelled:${identity}`];
  if (Date.parse(current.start) === Date.parse(previous.start)) return [];
  const iso = new Date(current.start).toISOString();
  const starts = [
    current.start,
    iso,
    iso.replace(/\.000Z$/u, 'Z'),
    iso.replace(/\.000Z$/u, '+00:00'),
  ];
  return [...new Set(starts.map((start) => `calendar-moved:${identity}:${start}`))];
}

function calendarDigestVenueMove(change: CalendarDigestChange): boolean {
  const { previous, current } = change;
  if (!current || Date.parse(current.start) !== Date.parse(previous.start)) return false;
  const venue = (value: string | null) =>
    value?.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
  const before = venue(previous.location);
  const after = venue(current.location);
  // An omitted venue does not establish a new place.
  return Boolean(before && after && before !== after);
}

/** The first key is the current receipt. Older destination-only receipts cannot be bound to a revision. */
export function calendarDigestPulseKeys(item: { key: string; change: CalendarDigestChange }) {
  const legacyKeys = pastPulseCalendarChangeKeys(item.change);
  return item.change.current &&
    (legacyKeys.length || calendarDigestVenueMove(item.change)) &&
    isMorningCalendarChangeKey(item.key)
    ? [`calendar-moved:d2:${item.key.slice('change-digest:'.length)}`, ...legacyKeys]
    : legacyKeys;
}

export type CalendarDigestInterruptWitness = {
  digestKey: string;
  observedAt: number;
};

/** A confirmed move or cancellation can interrupt while either remaining slot matters. */
export function calendarDigestInterrupts(digest: CalendarDigestRead, now: Date) {
  const { observedAt } = digest;
  if (observedAt === undefined || !Number.isFinite(observedAt)) return [];
  // The scan can finish just after Pulse captures its start clock.
  const at = new Date(Math.max(+now, observedAt));
  return currentMorningCalendarChanges(digest, at)
    .flatMap((item) => {
      const { change } = item;
      const startsAt = Date.parse(item.startsAt);
      if (
        startsAt < +at ||
        startsAt > +at + CALENDAR_CHANGE_INTERRUPT_WINDOW_MS ||
        change.occurrence.updatedAt > +at ||
        +at - change.occurrence.updatedAt > 3_600_000
      )
        return [];
      const keys = calendarDigestPulseKeys(item);
      const [momentKey] = keys;
      if (!momentKey) return [];
      return [
        {
          change,
          startsAt,
          kind: change.current ? ('calendar-moved' as const) : ('calendar-cancelled' as const),
          momentKey,
          venueMove: calendarDigestVenueMove(change),
          keys,
          witness: { digestKey: item.key, observedAt },
        },
      ];
    })
    .sort((a, b) => a.startsAt - b.startsAt || a.momentKey.localeCompare(b.momentKey))
    .slice(0, MORNING_CALENDAR_CHANGE_LIMIT);
}

export function currentCalendarDigestInterrupt(
  digest: CalendarDigestRead | null,
  witness: CalendarDigestInterruptWitness,
  moment: { kind: string; key: string },
  now: Date,
) {
  return digest?.observedAt === witness.observedAt
    ? calendarDigestInterrupts(digest, now).find(
        (item) =>
          item.witness.digestKey === witness.digestKey &&
          item.kind === moment.kind &&
          item.momentKey === moment.key,
      )
    : undefined;
}

const PREVIOUS_PULSE_CRON = '*/20 * * * *';

export const CALENDAR_DIGEST_PULSE_SCHEDULE = {
  name: 'pulse',
  cron: '*/10 * * * *',
  previousCron: PREVIOUS_PULSE_CRON,
  priorCrons: { 1: PREVIOUS_PULSE_CRON } as Readonly<Record<number, string>>,
  revision: 2,
  taskTemplate: { type: 'scheduled', budgetUsdLimit: '0.02', job: 'pulse.check' },
} as const;
