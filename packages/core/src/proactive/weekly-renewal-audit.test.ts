import type { WeeklyAuditReport, WeeklySignalEvidence } from '@assistant/persistence';
import { expect, it } from 'vitest';
import { reduceRenewalWeek } from './weekly-renewal-audit.js';

const startDate = '2027-01-04';
const endDate = '2027-01-11';
const window = {
  startDate,
  endDate,
  start: new Date(startDate),
  end: new Date(endDate),
  cutoff: new Date('2027-01-11T09:00:00Z'),
};
const day = '2027-01-05';
const fact = { key: 'cycle', revision: 'original', sourceRef: 'source', receiptRef: 'receipt' };
const replacement = { ...fact, revision: 'replacement' };
const source = (item = fact): WeeklySignalEvidence => ({
  kind: 'renewal-lead-source',
  day,
  at: Date.parse(`${day}T17:40:00Z`),
  facts: [item],
});
const attempt: WeeklySignalEvidence = {
  kind: 'renewal-lead-result',
  day,
  at: Date.parse(`${day}T18:00:00Z`),
  attempt: 'publisher-attempt',
  verdict: 'attempt',
  facts: [],
};
const rollback: WeeklySignalEvidence = {
  ...attempt,
  at: attempt.at + 1000,
  verdict: 'rollback',
  facts: [fact],
};
const saved: WeeklySignalEvidence = { ...rollback, verdict: 'saved', noticeRef: 'notice' };
const receipt: WeeklySignalEvidence = {
  kind: 'renewal-lead-unbound-receipt',
  at: window.cutoff.getTime(),
  receiptRef: fact.receiptRef,
};

function evaluate(evidence: WeeklySignalEvidence[]) {
  const report: WeeklyAuditReport = {
    family: 'renewal',
    scheduleId: 'synthetic-schedule',
    grantRevision: 'synthetic-grant',
    scopeKey: 'synthetic-scope',
    startDate,
    endDate,
    timeZone: 'UTC',
    coverage: 'unavailable',
    eligible: 0,
    delivered: 0,
    quiet: 0,
    misses: 0,
    unresolved: 0,
    top: [],
  };
  reduceRenewalWeek(report, window, evidence);
  return report;
}

it('counts duplicate source and rollback rows as one issue and one stage credit', () => {
  expect(evaluate([source(), source(), attempt, attempt, rollback, rollback])).toMatchObject({
    eligible: 1,
    misses: 1,
    missesByStage: { delivery: 1 },
    unresolved: 0,
  });
});

it.each([
  [source(), source(replacement)],
  [source(replacement), source()],
])(
  'keeps tied conflicting source revisions unresolved regardless of input order',
  (first, second) => {
    expect(evaluate([first, second, attempt, rollback])).toMatchObject({
      eligible: 1,
      misses: 0,
      unresolved: 1,
    });
  },
);

it('keeps a rollback with no matching attempt unresolved even alongside a matched rollback', () => {
  expect(
    evaluate([source(), attempt, rollback, { ...rollback, attempt: 'missing-attempt' }]),
  ).toMatchObject({ eligible: 1, misses: 0, unresolved: 1 });
});

it('does not accept a rollback bound to another receipt', () => {
  expect(
    evaluate([source(), attempt, { ...rollback, facts: [{ ...fact, receiptRef: 'other' }] }]),
  ).toMatchObject({ eligible: 1, misses: 0, unresolved: 1 });
});

it('withholds a rollback when canonical storage has an unbound receipt', () => {
  expect(evaluate([source(), attempt, rollback, receipt])).toMatchObject({
    eligible: 1,
    delivered: 0,
    misses: 0,
    unresolved: 1,
  });
});

it('counts a later exact save once after a witnessed rollback', () => {
  const retry = { ...attempt, at: rollback.at + 1000, attempt: 'retry' };
  const retrySave = { ...saved, at: retry.at + 1000, attempt: retry.attempt };
  expect(
    evaluate([source(), attempt, rollback, retry, retrySave, retrySave, receipt]),
  ).toMatchObject({
    eligible: 1,
    delivered: 1,
    misses: 0,
    unresolved: 0,
  });
});
