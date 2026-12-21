import { createHash } from 'node:crypto';
import {
  type CalendarOccurrenceIdentity,
  calendarConflictDetailLimit as MAX_CONFLICTS,
} from '@assistant/persistence';
import type { BriefingCalendarEvent } from './briefing.js';
import {
  type CalendarRelationship,
  calendarGroupRelationship,
  classifyCalendarOverlap,
  isCalendarAdvisoryRelationship,
  possibleCalendarIdentityDisagreement,
  presentationOccurrenceGroups,
  verifiedOwnerParticipation,
} from './calendar-relationship.js';
import { hasVerifiedEventStart } from './outdoor-event-weather.js';

export interface CalendarConflict {
  a: BriefingCalendarEvent[];
  b: BriefingCalendarEvent[];
  overlapStart: string;
  overlapEnd: string;
  attendance?: 'confirmed' | 'unresolved';
  relationship?: CalendarRelationship;
  classification?:
    | 'personal_commitment_conflict'
    | 'commitments_policy_overlap'
    | 'attendance_unconfirmed';
  sourceIdentityDisagreement?: boolean;
}
export type CalendarConflictResults = CalendarConflict[] & {
  /** All timed overlap pairs after presentation grouping, including possible copies. */
  totalCount: number;
  /** Distinct overlap pairs kept as actionable conflicts after copy filtering. */
  conflictCount: number;
  detailsOmitted: boolean;
};

interface TimedCalendarEvent extends BriefingCalendarEvent {
  startMs: number;
  endMs: number;
}

interface CalendarOccurrenceGroup {
  events: TimedCalendarEvent[];
  startMs: number;
  endMs: number;
}

/**
 * Overlapping timed events, computed deterministically — a conflict is a fact
 * the owner would want named, and the composer may only ever relay the pairs
 * found here. All-day rows carry no overlap meaning and are excluded.
 */
export function findConflicts(
  events: ReadonlyArray<BriefingCalendarEvent>,
  timeZone = 'UTC',
): CalendarConflictResults {
  const timed = events
    .map((event) => ({ ...event, startMs: Date.parse(event.start), endMs: Date.parse(event.end) }))
    .filter(
      (event) =>
        !event.allDay &&
        event.status !== 'cancelled' &&
        event.blocksTime !== false &&
        verifiedOwnerParticipation(event) !== 'declined' &&
        !Number.isNaN(event.startMs) &&
        !Number.isNaN(event.endMs) &&
        event.endMs > event.startMs,
    )
    .sort((a, b) => a.startMs - b.startMs);
  const groups: CalendarOccurrenceGroup[] = (
    presentationOccurrenceGroups(timed, timeZone) as TimedCalendarEvent[][]
  )
    .map((group) => ({
      events: group,
      startMs: Math.min(...group.map((event) => event.startMs)),
      endMs: Math.max(...group.map((event) => event.endMs)),
    }))
    .sort((a, b) => a.startMs - b.startMs);
  const conflicts: CalendarConflict[] = [];
  const duplicateListings: CalendarConflict[] = [];
  let totalCount = 0;
  let conflictCount = 0;
  for (let i = 0; i < groups.length; i++) {
    const earlier = groups[i];
    if (!earlier) continue;
    for (let j = i + 1; j < groups.length; j++) {
      const later = groups[j];
      if (!later || later.startMs >= earlier.endMs) break;
      totalCount += 1;
      const relationship = calendarGroupRelationship(earlier.events, later.events, timeZone);
      const isDuplicateListing = isCalendarAdvisoryRelationship(relationship);
      if (!isDuplicateListing) conflictCount += 1;
      if (
        isDuplicateListing
          ? duplicateListings.length >= MAX_CONFLICTS
          : conflicts.length >= MAX_CONFLICTS
      )
        continue;
      const sourceIdentityDisagreement = earlier.events.some((left) =>
        later.events.some((right) =>
          possibleCalendarIdentityDisagreement(left as CalendarOccurrenceIdentity, right),
        ),
      );
      const aggregate = (group: TimedCalendarEvent[]) => ({
        blocksTime: group.every((event) => event.blocksTime === true),
        status: group.some((event) => event.status === 'cancelled') ? 'cancelled' : 'confirmed',
        calendarPurpose: group.every((event) => event.calendarPurpose === 'commitments')
          ? 'commitments'
          : 'unspecified',
        sourceVariants: group,
      });
      const classification =
        sourceIdentityDisagreement || isDuplicateListing
          ? 'attendance_unconfirmed'
          : classifyCalendarOverlap(aggregate(earlier.events), aggregate(later.events));
      const detail: CalendarConflict = {
        a: earlier.events,
        b: later.events,
        relationship,
        attendance: classification === 'personal_commitment_conflict' ? 'confirmed' : 'unresolved',
        classification,
        ...(sourceIdentityDisagreement ? { sourceIdentityDisagreement: true } : {}),
        overlapStart: new Date(Math.max(earlier.startMs, later.startMs)).toISOString(),
        overlapEnd: new Date(Math.min(earlier.endMs, later.endMs)).toISOString(),
      };
      if (isDuplicateListing) duplicateListings.push(detail);
      else conflicts.push(detail);
    }
  }
  const details = [...conflicts, ...duplicateListings].slice(
    0,
    MAX_CONFLICTS,
  ) as CalendarConflictResults;
  Object.defineProperties(details, {
    totalCount: { value: totalCount, enumerable: false },
    conflictCount: { value: conflictCount, enumerable: false },
    detailsOmitted: { value: totalCount > details.length, enumerable: false },
  });
  return details;
}

export function morningCalendarConflictKey(conflict: CalendarConflict): string | null {
  if (
    conflict.sourceIdentityDisagreement ||
    conflict.classification !== 'personal_commitment_conflict'
  )
    return null;
  const identity = (events: readonly BriefingCalendarEvent[]) => {
    if (
      !events.length ||
      events.some(
        (event) =>
          !event.calendarId ||
          !event.eventId ||
          event.status !== 'confirmed' ||
          !hasVerifiedEventStart(event) ||
          !/(?:Z|[+-]\d{2}:\d{2})$/u.test(event.end) ||
          !Number.isFinite(Date.parse(event.end)),
      )
    )
      return null;
    return events
      .map(({ calendarId, eventId, start, end }) =>
        JSON.stringify([calendarId, eventId, Date.parse(start), Date.parse(end)]),
      )
      .sort();
  };
  const a = identity(conflict.a);
  const b = identity(conflict.b);
  if (!a || !b) return null;
  const digest = createHash('sha256')
    .update(JSON.stringify([JSON.stringify(a), JSON.stringify(b)].sort()))
    .digest('hex');
  return `morning-calendar-conflict:${digest}`;
}
