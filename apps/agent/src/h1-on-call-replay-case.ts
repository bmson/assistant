import type { ReplayCase } from './proactive-replay-score.js';

export const onCallReplay = {
  secondary: 'November 22 Sunday review',
  primary: 'November 29 Sunday review',
} as const;

const sundayReview = {
  deliveries: 1,
  kind: 'on-call',
  channel: 'stack',
  earliestMinutes: 0,
  latestMinutes: 0,
} as const;

export const onCallReplayCase = {
  id: 'S11',
  facts: {
    authorizedFamilyReads: 2,
    confirmedCamp: true,
    explicitBlockingChoice: true,
    absentBlockingChoice: true,
    absentChoiceNeedsConfirmation: true,
    explicitChoiceNeedsCare: true,
  },
  ticks: {
    [onCallReplay.secondary]: sundayReview,
    [onCallReplay.primary]: sundayReview,
    'repeat Sunday task': { deliveries: 0, phase: 'suppressed', reason: 'already published' },
    'cancelled before read': { deliveries: 0, phase: 'suppressed', reason: 'weekly review quiet' },
    'cancelled on recheck': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'waiting for source coverage',
    },
    'authorization withdrawn during read': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'waiting for source coverage',
    },
    'authorization withdrawn at publication': {
      deliveries: 0,
      phase: 'suppressed',
      reason: 'waiting for source coverage',
    },
  },
} satisfies ReplayCase;
