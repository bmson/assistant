import type { ReplayCase } from './proactive-replay-score.js';

export const giftArrivalTick = 'private thank-you within three days';
export const giftThankYouReplay = {
  id: 'S20',
  facts: { arrivalMailAdmitted: true, outwardCalls: 0 },
  ticks: {
    [giftArrivalTick]: {
      deliveries: 1,
      kind: 'thank-you',
      channel: 'stack',
      earliestMinutes: 0,
      latestMinutes: 3 * 24 * 60,
    },
    'no eligible gift': { deliveries: 0, phase: 'suppressed', reason: 'no gift arrival' },
    'gift in transit': { deliveries: 0, phase: 'suppressed', reason: 'arrival unconfirmed' },
    'same occurrence retry': { deliveries: 0, phase: 'suppressed', reason: 'same occurrence' },
  },
} satisfies ReplayCase;
