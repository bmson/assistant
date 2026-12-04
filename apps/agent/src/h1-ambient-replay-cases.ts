import type { ReplayCase } from './proactive-replay-score.js';

export const rainEvening = 'Evening before the outdoor market';
export const rainUnrelated = 'Rain on a day without the market';
export const holidayLead = 'Foreign holiday and shipping cutoff at T−21';
export const holidayUnselected = 'Foreign holiday calendar not selected';
export const sleepWake = 'Morning stack within 15 minutes of 06:42 wake';
export const sleepBeforeWake = 'Before the device wake';
export const sameOccurrence = 'Same occurrence retry';

export const rainImpactReplay = {
  id: 'S09',
  ticks: {
    [rainUnrelated]: { deliveries: 0, phase: 'suppressed', reason: 'no event tomorrow' },
    [rainEvening]: {
      deliveries: 1,
      kind: 'weather-impact',
      channel: 'stack',
      earliestMinutes: 18 * 60,
      latestMinutes: 24 * 60 - 1,
    },
    [sameOccurrence]: { deliveries: 0, phase: 'suppressed', reason: 'same occurrence' },
  },
} satisfies ReplayCase;

export const holidayShippingReplay = {
  id: 'S25',
  ticks: {
    [holidayUnselected]: { deliveries: 0, phase: 'suppressed', reason: 'no authorized holiday' },
    [holidayLead]: {
      deliveries: 1,
      kind: 'holiday-shipping',
      channel: 'stack',
      earliestMinutes: 0,
      latestMinutes: 24 * 60 - 1,
    },
    [sameOccurrence]: { deliveries: 0, phase: 'suppressed', reason: 'same occurrence' },
  },
} satisfies ReplayCase;

export const sleepWakeReplay = {
  id: 'S27',
  ticks: {
    [sleepBeforeWake]: { deliveries: 0, phase: 'pending', reason: 'waiting for wake' },
    [sleepWake]: {
      deliveries: 1,
      kind: 'wake-briefing',
      channel: 'stack',
      earliestMinutes: 0,
      latestMinutes: 15,
    },
    [sameOccurrence]: { deliveries: 0, phase: 'suppressed', reason: 'same occurrence' },
  },
} satisfies ReplayCase;

export const ambientReplayCases = [rainImpactReplay, holidayShippingReplay, sleepWakeReplay];
