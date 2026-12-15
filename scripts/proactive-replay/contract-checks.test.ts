import { expect, it } from 'vitest';
import { householdTimingReplays } from '../../apps/agent/src/h1-household-replay-cases.js';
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
