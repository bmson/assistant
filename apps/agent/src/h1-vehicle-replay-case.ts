import type { ReplayCase } from './proactive-replay-score.js';

export const vehicleReplay = {
  from: 'service@dealer.example.test',
  vehicle: 'IONIQ 5',
  vehicleRef: 'SYN-VEHICLE',
  cycle: 'SYN-CYCLE',
  booking: 'SYN-APPT',
  appointmentAt: '2026-12-18T18:00:00Z',
  link: 'https://dealer.example.test/service/book',
  weeklyAt: '2026-12-21T02:00:00.000Z',
} as const;

export const vehicleServiceReplay = {
  id: 'S12',
  facts: {
    reminders: 6,
    confirmedBooking: true,
    explicitMissedStatus: true,
    linkReadBack: true,
  },
  ticks: {
    'same Sunday occurrence': { deliveries: 0, phase: 'suppressed', reason: 'already recorded' },
    'following Sunday': { deliveries: 0, phase: 'suppressed', reason: 'already recorded' },
    'Sunday service review': {
      deliveries: 1,
      kind: 'vehicle-service',
      channel: 'stack',
      earliestMinutes: 0,
      latestMinutes: 899,
    },
  },
} satisfies ReplayCase;
