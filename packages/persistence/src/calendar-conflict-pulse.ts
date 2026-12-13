import { createHash } from 'node:crypto';
import {
  calendarDigestAuthority,
  type GoogleCalendarConnectionState,
} from './google-calendar-connection.js';
import { inMomentHorizon } from './moment-framework.js';
import { ownerLocalDay } from './nudge-policy.js';

export interface PulseCalendarConflictWitness {
  pairKey: string;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  selection: { connectionId: string; revision: string };
  calendarIds: readonly string[];
}

export function calendarConflictInterruptKey(pairKey: string): string {
  const identity = createHash('sha256').update(JSON.stringify([pairKey, 'day-of-interrupt']));
  return `calendar-conflict:${identity.digest('hex')}`;
}

export function calendarConflictInterruptIsDue(startsAt: string, timeZone: string, now: Date) {
  const start = new Date(startsAt);
  return (
    start > now &&
    inMomentHorizon(start, now, 'interrupt') &&
    ownerLocalDay(timeZone, start) === ownerLocalDay(timeZone, now)
  );
}

export function currentPulseCalendarConflict(
  state: GoogleCalendarConnectionState | null,
  witness: PulseCalendarConflictWitness,
  agentId: string,
  timeZone: unknown,
  now: Date,
): boolean {
  // Reuse B2's selected-detail source policy. The D2 observation feature and
  // its saved changes are independent and supply no conflict authority.
  const authority = calendarDigestAuthority(state);
  return Boolean(
    state?.ownerId === agentId &&
      authority?.sourceId === witness.selection.connectionId &&
      authority.selectionRevision === witness.selection.revision &&
      witness.calendarIds.every((id) => authority.calendarIds.includes(id)) &&
      witness.timeZone === timeZone &&
      calendarConflictInterruptIsDue(witness.startsAt, witness.timeZone, now) &&
      Date.parse(witness.endsAt) > Date.parse(witness.startsAt),
  );
}
