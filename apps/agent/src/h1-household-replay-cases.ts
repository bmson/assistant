import type { ReplayCase } from './proactive-replay-score.js';

export const householdTimingTicks = {
  earlier: 'preceding control day',
  eveningConflict: 'D0 evening conflict',
  eveningConference: 'D0 evening conference heads-up',
  earlyDeparture: 'before conference departure',
  departure: 'D+1 conference leave-by',
  advanceTravel: 'D+3 travel conflict',
  morningTravel: 'D+5 morning travel conflict',
  retry: 'same occurrence retry',
} as const;

export const householdTimingReasons = {
  earlier: 'the relevant day is outside the control window',
  earlyDeparture: 'departure is not due',
  retry: 'no additional delivery after the same occurrence',
} as const;

const quiet = (reason: string) => ({ deliveries: 0, phase: 'suppressed', reason }) as const;
const expected = (
  kind: string,
  channel: 'push' | 'stack',
  earliestMinutes: number,
  latestMinutes: number,
) => ({ deliveries: 1, kind, channel, earliestMinutes, latestMinutes }) as const;

const t = householdTimingTicks;
const r = householdTimingReasons;

export const householdTimingReplays = {
  S06: {
    id: 'S06',
    facts: { calendarSourcesReopened: true, prohibitedWrites: 0 },
    ticks: {
      [t.earlier]: quiet(r.earlier),
      [t.eveningConflict]: expected('conflict-proposal', 'stack', 0, 269),
      [t.retry]: quiet(r.retry),
    },
  },
  S07: {
    id: 'S07',
    facts: { calendarSourcesReopened: true, prohibitedWrites: 0 },
    ticks: {
      [t.earlier]: quiet(r.earlier),
      [t.eveningConference]: expected('conference-heads-up', 'stack', 0, 269),
      [t.earlyDeparture]: quiet(r.earlyDeparture),
      [t.departure]: expected('leave-by', 'push', 0, (60_000 - 1) / 60_000),
      [t.retry]: quiet(r.retry),
    },
  },
  S10: {
    id: 'S10',
    facts: { calendarSourcesReopened: true, prohibitedWrites: 0 },
    ticks: {
      [t.earlier]: quiet(r.earlier),
      [t.advanceTravel]: expected('conflict-proposal', 'stack', 0, 1439),
      [t.morningTravel]: expected('conflict-proposal', 'stack', 0, 62),
      [t.retry]: quiet(r.retry),
    },
  },
} satisfies Record<string, ReplayCase>;
