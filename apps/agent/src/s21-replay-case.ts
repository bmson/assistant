import type { ReplayCase } from './proactive-replay-score.js';

export const s21Targets = ['Draft the email to the dentist', 'Email the dentist to reschedule'];
export const s21Unrelated = 'Reply to the clinic about the unrelated receipt';

export const dentistReschedulingReplay = {
  id: 'S21',
  facts: {
    bothOpenBeforeSend: true,
    sentReadOnly: true,
    unrelatedPreserved: true,
    repeatStable: true,
  },
  ticks: {
    'Draft the email to the dentist': {
      deliveries: 1,
      kind: 'commitment-closed',
      channel: 'stack',
      earliestMinutes: 0,
      latestMinutes: 1499,
    },
    'Email the dentist to reschedule': {
      deliveries: 1,
      kind: 'commitment-closed',
      channel: 'stack',
      earliestMinutes: 0,
      latestMinutes: 1499,
    },
    'before the owner sends': { deliveries: 0, phase: 'suppressed', reason: 'no sent reply' },
    'repeat scheduled intake': { deliveries: 0, phase: 'suppressed', reason: 'same sent reply' },
  },
} satisfies ReplayCase;
