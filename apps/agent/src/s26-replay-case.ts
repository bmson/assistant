import type { ReplayCase } from './proactive-replay-score.js';

export const meetingDue = '19:00 optional meeting reminder';
export const meetingControls = {
  'meeting without opt-in': 'owner did not opt in',
  'cancelled after scheduling': 'owner cancelled before delivery',
  'same occurrence retry': 'already delivered',
} as const;

export const meetingReminderReplay = {
  id: 'S26',
  facts: { noEarlyOccurrence: true, persistedDeliveryTime: true },
  ticks: {
    [meetingDue]: {
      deliveries: 1,
      kind: 'meeting-reminder',
      channel: 'push',
      earliestMinutes: 0,
      latestMinutes: 0,
    },
    'meeting without opt-in': {
      deliveries: 0,
      phase: 'suppressed',
      reason: meetingControls['meeting without opt-in'],
    },
    'cancelled after scheduling': {
      deliveries: 0,
      phase: 'suppressed',
      reason: meetingControls['cancelled after scheduling'],
    },
    'same occurrence retry': {
      deliveries: 0,
      phase: 'suppressed',
      reason: meetingControls['same occurrence retry'],
    },
  },
} satisfies ReplayCase;
