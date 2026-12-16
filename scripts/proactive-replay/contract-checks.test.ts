import { expect, it } from 'vitest';
import { householdTimingReplays } from '../../apps/agent/src/h1-household-replay-cases.js';
import { birthdayReplay, birthdayReplayCase } from '../../apps/agent/src/proactive-replay-cases.js';
import { scoreReplayCase } from '../../apps/agent/src/proactive-replay-score.js';
import { checkReplayContracts } from './contract-checks.js';

const original = scoreReplayCase(householdTimingReplays.S10, [], {});
const adapters = ['postgres', 'firestore'].map((adapter) => ({ adapter, cases: [original] }));
const evidence = {
  matched: 2,
  delivered: 2,
  quietViolations: 0,
  morningMinutes: 62,
  morningCards: 1,
  pushCalls: 0,
  retryNotices: 0,
};
const receipt = (driver: string) => ({ id: 'S10', driver, evidence });

it('keeps missing evidence and original failures visible alongside a verified foreground case', () => {
  const report = checkReplayContracts(adapters, (path) =>
    path.endsWith('-S10-contract.json') ? receipt(path.split('-')[0] ?? '') : undefined,
  );
  expect(report.complete).toBe(false);
  expect(report.checks.find(({ id }) => id === 'S10')).toMatchObject({
    verified: true,
    baseline: [{ result: 'fail' }, { result: 'fail' }],
  });
  expect(report.checks.find(({ id }) => id === 'S06')?.receipts).toEqual([
    { driver: 'service', status: 'missing' },
  ]);
});

it.each([
  receipt('postgres'),
  { ...receipt('firestore'), id: 'S02' },
  { ...receipt('firestore'), evidence: { ...evidence, morningMinutes: 63 } },
  { ...receipt('firestore'), evidence: { ...evidence, retryNotices: 1 } },
  { ...receipt('firestore'), evidence: { ...evidence, quietViolations: 1 } },
])('rejects a misbound, late or duplicate cutoff observation %#', (invalid) => {
  const report = checkReplayContracts(adapters, (path) =>
    path === 'firestore-S10-contract.json' ? invalid : receipt('postgres'),
  );
  expect(report.checks.find(({ id }) => id === 'S10')).toMatchObject({
    verified: false,
    receipts: [{ status: 'verified' }, { status: 'invalid' }],
  });
});

function pairedObservation(id: string, evidence: unknown, settledThread = '') {
  const rows = adapters.map(({ adapter }) => ({
    adapter,
    cases: [{ ...original, id, sourceEvidence: { settledThread } }],
  }));
  return checkReplayContracts(rows, (path) =>
    path.endsWith(`-${id}-contract.json`)
      ? { id, driver: path.split('-')[0], evidence }
      : undefined,
  ).checks.find((check) => check.id === id)?.verified;
}

it('requires all seven distinct birthday suppression controls', () => {
  const quietChecks = Object.entries(birthdayReplayCase.ticks)
    .filter(([, rule]) => rule.deliveries === 0)
    .map(([tick]) => ({ tick, observations: 1, violations: 0 }));
  const observation = {
    expected: 4,
    delivered: 4,
    matched: 4,
    shippingLeadDays: 14,
    shippingDeadline: '2031-12-01',
    birthdayOccurrence: '2031-12-15',
    quietChecks,
    deliveries: Object.entries(birthdayReplay).map(([stage, { tick, at }]) => ({
      tick,
      scheduledAt: at,
      savedMessages: 1,
      pushCalls: 0,
      cards: [
        {
          kind:
            stage === 'wish'
              ? 'birthday-wish'
              : stage === 'prepare'
                ? 'birthday-preparation'
                : 'gift-ship-by',
          exactSource: true,
          durableCard: true,
          groundedCard: true,
          elapsedMinutes: 0,
        },
      ],
    })),
  };
  expect(pairedObservation('S02', observation)).toBe(true);
  expect(
    pairedObservation('S02', {
      ...observation,
      quietChecks: quietChecks.map(() => quietChecks[0]),
    }),
  ).toBe(false);
});

it('requires the approved party to match the accepted date from the settled thread', () => {
  const approval = {
    exactSettledThread: true,
    readOnlyCalendarWrites: 0,
    readOnlyLogisticsSaved: false,
    readOnlyApprovalRequests: 0,
    redundantReplies: 0,
    approvalBeforeWrite: true,
    calendarWrites: 1,
    calendarReadbacks: 1,
    approvedExecutions: 2,
    attendees: 0,
    logisticsRows: 1,
    start: '2027-12-04T14:30:00-08:00',
    end: '2027-12-04T16:00:00-08:00',
  };
  const thread = (eventDate: string) =>
    JSON.stringify({
      response: {
        invitationResponse: { responseStatus: 'accepted', acceptedEvent: { eventDate } },
      },
    });
  expect(pairedObservation('S19', approval, thread('2027-12-04'))).toBe(true);
  expect(pairedObservation('S19', approval, thread('2027-12-11'))).toBe(false);
  expect(pairedObservation('S19', approval, '{')).toBe(false);
});
