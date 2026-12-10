import type { ReplayCase } from './proactive-replay-score.js';

export const conflictTick = 'Wednesday morning conflict stack';
export const departureTick = '14:40 conference leave-by interrupt';
export const s03Controls = {
  'cancelled conference': 'no delivery after event cancellation',
  'withdrawn trip grant': 'no delivery without route permission',
  'before leave-by': 'no early leave-by delivery',
  'same occurrence retry': 'no additional delivery',
} as const;

export const householdConflictReplay = {
  id: 'S03',
  facts: { conferenceTripAdmitted: true },
  ticks: {
    [conflictTick]: {
      deliveries: 1,
      kind: 'conflict-proposal',
      channel: 'stack',
      earliestMinutes: 0,
      latestMinutes: 138,
    },
    [departureTick]: {
      deliveries: 1,
      kind: 'leave-by',
      channel: 'push',
      earliestMinutes: 0,
      latestMinutes: (60_000 - 1) / 60_000,
    },
    'cancelled conference': {
      deliveries: 0,
      phase: 'suppressed',
      reason: s03Controls['cancelled conference'],
    },
    'withdrawn trip grant': {
      deliveries: 0,
      phase: 'suppressed',
      reason: s03Controls['withdrawn trip grant'],
    },
    'before leave-by': {
      deliveries: 0,
      phase: 'suppressed',
      reason: s03Controls['before leave-by'],
    },
    'same occurrence retry': {
      deliveries: 0,
      phase: 'suppressed',
      reason: s03Controls['same occurrence retry'],
    },
  },
} satisfies ReplayCase;
