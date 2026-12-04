import type { ReplayCase } from './proactive-replay-score.js';

export const birthdayMorning = 'birthday morning';
export const familyBirthdayReplay = {
  id: 'S01',
  facts: { selectedBirthdayRead: true, excludedCalendarRead: false, outwardWrites: 0 },
  ticks: {
    [birthdayMorning]: {
      deliveries: 1,
      kind: 'occasion-lead',
      channel: 'stack',
      earliestMinutes: 0,
      latestMinutes: 719,
    },
    'before the birthday window': { deliveries: 0, phase: 'pending', reason: 'not birthday day' },
    'repeat birthday briefing': { deliveries: 0, phase: 'suppressed', reason: 'same occurrence' },
  },
} satisfies ReplayCase;

export const settledParty = 'settled party logistics';
export const familyPartyReplay = {
  id: 'S19',
  facts: {
    exactSettledThread: true,
    calendarAdded: true,
    logisticsSaved: true,
    redundantReplies: 0,
  },
  ticks: {
    'unsettled party thread': { deliveries: 0, phase: 'pending', reason: 'thread unsettled' },
    [settledParty]: {
      deliveries: 1,
      kind: 'party-logistics',
      channel: 'stack',
      earliestMinutes: 0,
      latestMinutes: 0,
    },
    'repeat settled party': { deliveries: 0, phase: 'suppressed', reason: 'same occurrence' },
  },
} satisfies ReplayCase;
