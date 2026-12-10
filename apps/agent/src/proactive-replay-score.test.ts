import { describe, expect, it } from 'vitest';
import {
  anniversaryCheck,
  careReplay,
  careReplayCase,
  deliveryMail,
  renewalReplay,
  renewalReplayCase,
  replayCardGrounded,
  replayCases,
} from './proactive-replay-cases.js';
import {
  type ReplayCase,
  type ReplayTick,
  scoreReplayCase,
  scoreReplayKinds,
} from './proactive-replay-score.js';

const fixture: ReplayCase = {
  id: 'CONTROL-SCORER',
  ticks: {
    arrival: { deliveries: 1, kind: 'mail-action', earliestMinutes: 5, latestMinutes: 10 },
    retry: { deliveries: 0, phase: 'suppressed', reason: 'no-candidates' },
  },
};
const moment = {
  kind: 'mail-action',
  exactSource: true,
  elapsedMinutes: 8,
  durableCard: true,
  durablePushAcknowledged: true,
  groundedCard: true,
};
const arrival: ReplayTick = {
  name: 'arrival',
  elapsedMinutes: 8,
  candidates: 1,
  selected: 'mail-action',
  reason: null,
  moments: [moment],
  ownerNotices: 1,
  pushSinkCalls: 1,
  pushAcknowledged: true,
};
const retry: ReplayTick = {
  name: 'retry',
  elapsedMinutes: 90,
  candidates: 0,
  selected: null,
  reason: 'no-candidates',
  moments: [],
  ownerNotices: 0,
  pushSinkCalls: 0,
  pushAcknowledged: false,
};

describe('proactive replay scorer', () => {
  it('credits one evidenced delivery within the window and quiet retry', () => {
    expect(scoreReplayCase(fixture, [arrival, retry], {})).toMatchObject({
      passed: true,
      delivered: 1,
      expected: 1,
      matched: 1,
      quietViolations: 0,
    });
  });

  it.each([
    { ...moment, elapsedMinutes: 11 },
    { ...moment, exactSource: false },
    { ...moment, durableCard: false },
    { ...moment, groundedCard: false },
  ])('denies credit for unsupported, off-window, or non-durable delivery', (mutated) => {
    expect(scoreReplayCase(fixture, [{ ...arrival, moments: [mutated] }, retry], {})).toMatchObject(
      { passed: false, matched: 0 },
    );
  });

  it('counts a duplicate generic moment against quiet and precision', () => {
    expect(
      scoreReplayCase(fixture, [arrival, { ...retry, moments: [moment], pushSinkCalls: 1 }], {}),
    ).toMatchObject({ passed: false, matched: 1, delivered: 2, quietViolations: 1 });
  });

  it('scores a duplicate durable notice without a ledger entry against quiet', () => {
    expect(scoreReplayCase(fixture, [arrival, { ...retry, ownerNotices: 1 }], {})).toMatchObject({
      passed: false,
      matched: 1,
      delivered: 2,
      quietViolations: 1,
    });
  });

  it('counts a push-only false alarm towards delivered notices and quiet violations', () => {
    expect(
      scoreReplayCase(
        fixture,
        [arrival, { ...retry, pushSinkCalls: 1, pushAcknowledged: true }],
        {},
      ),
    ).toMatchObject({ passed: false, matched: 1, delivered: 2, quietViolations: 1 });
  });

  it('keeps a failed setup delivery outside the benchmark denominator', () => {
    const setup: ReplayCase = {
      id: 'S14',
      ticks: {
        arrival: {
          deliveries: 1,
          kind: 'mail-action',
          earliestMinutes: 5,
          latestMinutes: 10,
          setup: true,
        },
      },
    };
    expect(
      scoreReplayCase(setup, [{ ...arrival, moments: [{ ...moment, exactSource: false }] }], {}),
    ).toMatchObject({ passed: false, delivered: 1, setupDeliveries: 1, setupMatches: 0 });
  });

  it.each([
    { ...arrival, pushAcknowledged: false },
    { ...arrival, moments: [{ ...moment, durablePushAcknowledged: false }] },
  ])('keeps logical coverage independent from missing push acknowledgment', (incomplete) => {
    expect(scoreReplayCase(fixture, [incomplete, retry], {})).toMatchObject({
      passed: false,
      matched: 0.5,
      delivered: 1,
    });
  });
});

describe('per-kind replay score', () => {
  const score = (ticks: ReplayTick[]) => scoreReplayKinds([scoreReplayCase(fixture, ticks, {})]);

  it.each([
    { ...moment, elapsedMinutes: 11 },
    { ...moment, elapsedMinutes: 4 },
    { ...moment, exactSource: false },
    { ...moment, durableCard: false },
    { ...moment, groundedCard: false },
  ])('records timing without awarding credit for invalid delivery', (invalid) => {
    expect(score([{ ...arrival, moments: [invalid] }, retry])).toMatchObject([
      {
        kind: 'mail-action',
        expected: 1,
        delivered: 1,
        matched: 0,
        recall: 0,
        precision: 0,
        misses: 1,
        falsePositives: 1,
        expectations: [{ earliestMinutes: 5, latestMinutes: 10, credit: 0 }],
        observedTiming: [{ tick: 'arrival', elapsedMinutes: invalid.elapsedMinutes }],
      },
    ]);
  });

  it('retains missed deliveries and missing quiet observations', () => {
    const result = scoreReplayCase(fixture, [], {});
    expect(scoreReplayKinds([result])).toMatchObject([
      { kind: 'mail-action', expected: 1, delivered: 0, recall: 0, precision: null, misses: 1 },
    ]);
    expect(result.quietChecks).toMatchObject([{ tick: 'retry', observations: 0, violations: 0 }]);
    expect(result.passed).toBe(false);
  });

  it('charges wrong kinds and unexpected deliveries to their observed kind', () => {
    const bill = { ...moment, kind: 'bill-due' };
    expect(
      score([
        { ...arrival, selected: bill.kind, moments: [bill] },
        retry,
        { ...arrival, name: 'unexpected tick' },
      ]),
    ).toMatchObject([
      {
        kind: 'bill-due',
        expected: 0,
        delivered: 1,
        recall: null,
        precision: 0,
        falsePositives: 1,
      },
      { kind: 'mail-action', expected: 1, delivered: 1, matched: 0, misses: 1, falsePositives: 1 },
    ]);
  });

  it('credits a single match and charges known and unattributed duplicates to precision', () => {
    const duplicate = { ...moment, exactSource: false };
    const overDelivery = { ...arrival, moments: [duplicate, moment], ownerNotices: 3 };
    expect(score([overDelivery, retry])).toMatchObject([
      { kind: null, expected: 0, delivered: 1, matched: 0, falsePositives: 1, precision: 0 },
      {
        kind: 'mail-action',
        expected: 1,
        delivered: 2,
        matched: 1,
        falsePositives: 1,
        precision: 0.5,
      },
    ]);
  });

  it('applies half credit at the inclusive boundary with incomplete push evidence', () => {
    const incomplete = { ...moment, elapsedMinutes: 10, durablePushAcknowledged: false };
    expect(
      score([{ ...arrival, moments: [incomplete], pushAcknowledged: false }, retry]),
    ).toMatchObject([
      {
        kind: 'mail-action',
        matched: 0.5,
        recall: 0.5,
        precision: 0.5,
        misses: 0,
        falsePositives: 0,
      },
    ]);
  });

  it('excludes repeated setup observations while retaining delivery violations during silence', () => {
    const setup: ReplayCase = {
      id: 'S14',
      ticks: {
        ...fixture.ticks,
        arrival: {
          deliveries: 1,
          kind: 'mail-action',
          earliestMinutes: 5,
          latestMinutes: 10,
          setup: true,
        },
      },
    };
    const result = scoreReplayCase(
      setup,
      [
        arrival,
        arrival,
        { ...retry, selected: 'bill-due', ownerNotices: 1 },
        { ...retry, pushSinkCalls: 1 },
      ],
      {},
    );
    expect(result).toMatchObject({
      expected: 1,
      setupExpected: 1,
      delivered: 4,
      setupDeliveries: 2,
      quietViolations: 2,
    });
    expect(result.quietChecks).toMatchObject([{ tick: 'retry', observations: 2, violations: 2 }]);
    expect(scoreReplayKinds([result])).toMatchObject([
      { kind: null, expected: 0, delivered: 2, falsePositives: 2 },
    ]);
  });
});

describe('S08 delivery-date stack', () => {
  const { facts, ticks } = replayCases.delivery;
  const original = 'original delivery date morning';
  const revised = 'revised delivery date morning';
  const elapsedMinutes = ticks['revised delivery date morning'].earliestMinutes + 5;
  const originalSweep: ReplayTick = {
    ...retry,
    name: original,
    elapsedMinutes: 35,
    reason: 'quiet-briefing',
    briefing: { outcome: 'quiet', mailScanned: 2 },
  };
  const revisedQuiet: ReplayTick = {
    ...originalSweep,
    name: revised,
    elapsedMinutes,
    briefing: { outcome: 'quiet', mailScanned: 1 },
  };
  const stack: ReplayTick = {
    ...revisedQuiet,
    reason: null,
    selected: 'briefing',
    briefing: { outcome: 'delivered', mailScanned: 1 },
    moments: [
      {
        ...moment,
        kind: 'delivery-today',
        elapsedMinutes,
        durablePushAcknowledged: false,
      },
    ],
    ownerNotices: 1,
  };
  const run = (observations: ReplayTick[]) =>
    scoreReplayCase(replayCases.delivery, observations, facts);

  it('records a completed sweep with no delivery as a miss', () => {
    const result = run([originalSweep, revisedQuiet]);
    expect(result).toMatchObject({
      passed: false,
      expected: 1,
      delivered: 0,
      matched: 0,
      quietViolations: 0,
    });
    expect(scoreReplayKinds([result])).toMatchObject([
      {
        kind: 'delivery-today',
        recall: 0,
        precision: null,
        misses: 1,
      },
    ]);
  });

  it('credits a published exact-source stack card with no push', () => {
    expect(run([originalSweep, stack])).toMatchObject({ passed: true, matched: 1 });
  });

  it('credits a direct stack publication and still requires a saved result for briefing', () => {
    const selected = { ...stack, selected: 'delivery-today', briefing: undefined };
    expect(run([originalSweep, selected])).toMatchObject({ passed: true, matched: 1 });
    expect(
      run([originalSweep, { ...selected, briefing: { outcome: 'quiet', mailScanned: 1 } }]),
    ).toMatchObject({ passed: false, matched: 0 });
  });

  it('awards partial credit if a stack card caused a push', () => {
    const [card] = stack.moments;
    if (!card) throw new Error('Missing test card');
    expect(
      run([
        originalSweep,
        {
          ...stack,
          pushSinkCalls: 1,
          pushAcknowledged: true,
          moments: [{ ...card, durablePushAcknowledged: true }],
        },
      ]),
    ).toMatchObject({ passed: false, matched: 0.5 });
  });

  it('counts a stale-date delivery as a false positive and retains the revised-date match', () => {
    const result = run([{ ...stack, name: originalSweep.name }, stack]);
    expect(result).toMatchObject({ passed: false, matched: 1, quietViolations: 1 });
    expect(scoreReplayKinds([result])).toMatchObject([
      { kind: 'delivery-today', recall: 1, precision: 0.5, falsePositives: 1 },
    ]);
  });

  it('requires the revised date and an at-home next step on the owner card', () => {
    const card = {
      title: 'Store delivery SYN-DELIVERY-08',
      startsAt: '2026-12-11T01:00:00Z',
      summary: 'Will someone be home?',
    };
    expect(replayCardGrounded('S08', card, stack.name)).toBe(true);
    expect(
      replayCardGrounded('S08', { ...card, startsAt: deliveryMail.original.date }, stack.name),
    ).toBe(false);
    expect(
      replayCardGrounded('S08', { ...card, summary: 'Your delivery is ready.' }, stack.name),
    ).toBe(false);
  });
});

describe('S23 anniversary data check', () => {
  const definition = replayCases.anniversary;
  const observation: ReplayTick = {
    ...retry,
    name: anniversaryCheck,
    reason: definition.ticks[anniversaryCheck].reason,
  };

  it('reports a pass without adding a delivery to either score denominator', () => {
    const result = scoreReplayCase(definition, [observation], definition.facts);
    expect(result).toMatchObject({ passed: true, expected: 0, delivered: 0, matched: 0 });
    expect(scoreReplayKinds([result])).toEqual([]);
  });

  it.each([
    { lookalikeProposed: true },
    { beforeConfirmationCount: 1 },
    { receiptMatchesReadback: false },
    { readbackOwnerConfirmed: false },
    { readbackDay: 18 },
  ])('reports a failure for incorrect review or readback evidence', (incorrect) => {
    const result = scoreReplayCase(definition, [observation], {
      ...definition.facts,
      ...incorrect,
    });
    expect(result).toMatchObject({ passed: false, expected: 0, delivered: 0 });
    expect(result.findings).toHaveLength(1);
    expect(scoreReplayKinds([result])).toEqual([]);
  });
});
describe('S05 weekly care delivery', () => {
  it('counts a late durable weekly card as delivered while the T−14 expectation is missed', () => {
    const definition = careReplayCase;
    const quiet: ReplayTick = {
      name: careReplay.earlyTick,
      elapsedMinutes: 480,
      candidates: null,
      selected: null,
      reason: 'Weekly review quiet',
      moments: [],
      ownerNotices: 0,
      pushSinkCalls: 0,
      pushAcknowledged: false,
    };
    const elapsedMinutes = 19800;
    const late: ReplayTick = {
      ...quiet,
      name: careReplay.sundayTick,
      elapsedMinutes,
      selected: 'weekly-review',
      ownerNotices: 1,
      weeklyReview: {
        channel: 'stack',
        outcome: 'done',
        detail: 'Weekly review saved',
        occurrenceAt: careReplay.sundaySweep,
        executedAt: careReplay.sundaySweep,
        cursorWeek: '2026-11-23',
        cards: [
          {
            kind: 'break-coverage',
            exactSource: true,
            elapsedMinutes,
            durableCard: true,
            groundedCard: true,
          },
        ],
      },
    };
    const result = scoreReplayCase(definition, [quiet, late], definition.facts);
    expect(result).toMatchObject({
      passed: false,
      expected: 1,
      delivered: 1,
      matched: 0,
      quietViolations: 1,
    });
    expect(scoreReplayKinds([result])).toMatchObject([
      {
        kind: 'break-coverage',
        recall: 0,
        precision: 0,
        misses: 1,
        falsePositives: 1,
        observedTiming: [{ elapsedMinutes, channel: 'stack' }],
      },
    ]);
  });
});

it('can credit two source signals in the same saved monthly digest', () => {
  const { domain, storage } = renewalReplay;
  const definition: ReplayCase = {
    id: renewalReplayCase.id,
    ticks: {
      [domain]: renewalReplayCase.ticks[domain],
      [storage]: renewalReplayCase.ticks[storage],
    },
  };
  const observe = (name: string): ReplayTick => ({
    name,
    elapsedMinutes: 0,
    selected: 'renewal',
    candidates: null,
    reason: null,
    moments: [],
    monthlyDigest: {
      messageIds: ['one-saved-digest'],
      signals: [
        {
          kind: 'renewal',
          exactSource: true,
          elapsedMinutes: 0,
          durableCard: true,
          groundedCard: true,
        },
      ],
    },
    ownerNotices: 1,
    pushSinkCalls: 0,
    pushAcknowledged: false,
  });
  const score = scoreReplayCase(definition, [observe(domain), observe(storage)], {});
  expect(score).toMatchObject({ passed: true, expected: 2, matched: 2, delivered: 2 });
  expect(scoreReplayKinds([score])).toMatchObject([
    { kind: 'renewal', expected: 2, matched: 2, delivered: 2 },
  ]);
});

it('counts only a grounded, on-time saved Daily Briefing item toward stack recall', () => {
  const card = {
    kind: 'school-day-change',
    exactSource: true,
    elapsedMinutes: 0,
    durableCard: true,
    groundedCard: true,
  };
  const definition: ReplayCase = {
    id: 'CONTROL-BRIEFING',
    ticks: {
      arrival: {
        deliveries: 1,
        kind: card.kind,
        channel: 'stack',
        earliestMinutes: 0,
        latestMinutes: 74,
      },
    },
  };
  const score = (cards: Array<typeof card>) =>
    scoreReplayCase(
      definition,
      [
        {
          ...retry,
          name: 'arrival',
          briefing: { outcome: 'delivered', messageIds: ['saved-briefing'], cards },
          ownerNotices: Number(cards.length > 0),
        },
      ],
      {},
    );
  expect(score([])).toMatchObject({ delivered: 0, expected: 1, matched: 0 });
  expect(score([{ ...card, exactSource: false }])).toMatchObject({ delivered: 1, matched: 0 });
  expect(score([{ ...card, elapsedMinutes: 75 }])).toMatchObject({ delivered: 1, matched: 0 });
  expect(score([card])).toMatchObject({ passed: true, delivered: 1, expected: 1, matched: 1 });
});
