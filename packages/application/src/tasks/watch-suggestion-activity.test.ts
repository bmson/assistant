import { expect, it } from 'vitest';
import { watchSuggestionActivityView } from './watch-suggestion-activity.js';

it('keeps delivered watch votes separate from decisions, missing pricing and unverified ratings', () => {
  const cost = {
    taskDone: true,
    noModelDispatch: false,
    events: [
      {
        id: 'charge',
        reservationId: 'attempt',
        usd: '0.017000',
        evidence: { basis: 'provider_reported' as const },
      },
    ],
    attempts: [{ id: 'attempt', status: 'reconciled', attemptStartedAt: new Date() }],
  };
  expect(
    watchSuggestionActivityView([
      { delivered: true, dismissed: true, vote: 'useful', cost: null },
      { delivered: true, dismissed: false, vote: 'not_useful', cost: null },
      { delivered: true, dismissed: true, vote: null, cost: null },
      { delivered: true, dismissed: false, vote: 'unknown', cost },
      { delivered: false, dismissed: true, vote: 'useful', cost },
      { delivered: false, dismissed: false, vote: 'unknown', cost: null },
    ]),
  ).toEqual({
    produced: 6,
    delivered: 4,
    dismissed: 2,
    useful: 1,
    notUseful: 1,
    voteUnknown: 1,
    knownCost: 1,
    unknownCost: 3,
    reportedMicros: 17000,
    estimatedMicros: 0,
  });
});
