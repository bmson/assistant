import { resetConfigForTest } from '@assistant/config';
import type { CostTotals, ProactiveHealthRepository } from '@assistant/persistence';
import { expect, it, vi } from 'vitest';
import { dailyBudgetHoldHealth, proactiveHealthView } from './proactive-health.js';

const totals = (dailyHeldUsd: number | undefined, dailyLimitUsd: number): CostTotals => ({
  dailySpentUsd: 0,
  monthlySpentUsd: 0,
  heldUsd: 45,
  dailyHeldUsd,
  dailyLimitUsd,
  monthlyLimitUsd: 50,
  softPct: 80,
});

it.each([
  [0, 4, 'within_limit'],
  [0.999999, 4, 'within_limit'],
  [1, 4, 'at_threshold'],
  [1.000001, 4, 'above_threshold'],
  [0, 0, 'paused'],
  [1, 0, 'above_threshold'],
  [2, Infinity, 'uncapped'],
  [undefined, 4, 'unavailable'],
  [NaN, 4, 'unavailable'],
  [-1, 4, 'unavailable'],
  [1, -1, 'unavailable'],
  [1, NaN, 'unavailable'],
] as const)('compares today’s holds %s with today’s cap %s', async (held, cap, expected) => {
  expect(await dailyBudgetHoldHealth(async () => totals(held, cap))).toBe(expected);
});

it('preserves an unavailable ledger reading', async () => {
  expect(
    await dailyBudgetHoldHealth(async () => {
      throw new Error('ledger unavailable');
    }),
  ).toBe('unavailable');
});

it('changes an otherwise healthy view when a readable message has an unconfirmed score', async () => {
  vi.stubEnv('ASSISTANT_MODULES', 'google');
  resetConfigForTest();
  try {
    const read = (unconfirmed: number) => {
      const repository: ProactiveHealthRepository = {
        kind: 'proactive-health-repository',
        counts: async () => ({
          mailReceived7d: 2,
          mailProcessed7d: 2,
          mailPendingOver6h7d: 0,
          mailAwaitingAdmissionOver6h7d: 0,
          mailScored24h: 2 - unconfirmed,
          mailScored7d: 2 - unconfirmed,
          mailUnconfirmedScores7d: unconfirmed,
          lastMailAt: new Date(),
          momentsDelivered24h: 0,
          pingsDelivered24h: 0,
          pingsHeld24h: 0,
          pushDevices: 1,
        }),
      };
      return proactiveHealthView(repository, 'test-owner', async () => totals(0, 4));
    };
    expect(await read(0)).toMatchObject({ healthy: true, warnings: [] });
    expect(await read(1)).toMatchObject({
      healthy: false,
      warnings: ['Scoring could not be confirmed for 1 available message in the last week.'],
    });
  } finally {
    vi.unstubAllEnvs();
    resetConfigForTest();
  }
});
