import type { WeeklyAuditReport, WeeklySignalEvidence } from '@assistant/persistence';
import { expect, it } from 'vitest';
import { reduceOwnerSchoolWeek } from './weekly-owner-school-audit.js';

const startDate = '2027-01-04';
const endDate = '2027-01-11';
const cutoffDate = '2027-01-07';
const window = {
  startDate,
  endDate,
  start: new Date(startDate),
  end: new Date(endDate),
  cutoff: new Date('2027-01-11T09:00:00Z'),
};
const fact = { key: 'form', revision: 'revision', sourceRef: 'source' };
const source: WeeklySignalEvidence = {
  kind: 'owner-school-source',
  at: Date.parse('2027-01-04T12:00:00Z'),
  cutoffDate,
  facts: [fact],
};

function phase(
  name: 'morning' | 'evening',
  verdict: 'attempt' | 'rollback' | 'quiet' | 'saved',
  offset: number,
): WeeklySignalEvidence {
  return {
    kind: 'owner-school-phase',
    at: Date.parse(name === 'morning' ? '2027-01-05T08:00:00Z' : '2027-01-06T19:30:00Z') + offset,
    phase: name,
    verdict,
    attempt: name,
    cutoffDate,
    facts: [fact],
    ...(verdict === 'saved' ? { noticeRef: 'saved-school-notice' } : {}),
  };
}

function evaluate(...evidence: WeeklySignalEvidence[]) {
  const report: WeeklyAuditReport = {
    family: 'school',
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
  reduceOwnerSchoolWeek(report, window, [source, ...evidence]);
  return report;
}

const morning = phase('morning', 'attempt', 0);
const evening = phase('evening', 'attempt', 0);

it.each(['morning', 'evening'] as const)(
  'leaves a %s rollback before its matching attempt unresolved',
  (name) => {
    expect(
      evaluate(
        morning,
        evening,
        phase('morning', 'rollback', name === 'morning' ? -1 : 1),
        phase('evening', 'rollback', name === 'evening' ? -1 : 1),
      ),
    ).toMatchObject({ eligible: 1, misses: 0, unresolved: 1, top: [] });
  },
);

it('leaves an early quiet disposition unresolved', () => {
  expect(
    evaluate(morning, evening, phase('morning', 'quiet', 1), phase('evening', 'quiet', -1)),
  ).toMatchObject({ eligible: 1, quiet: 0, misses: 0, unresolved: 1 });
});

it('requires a disposition for both attempted phases', () => {
  expect(evaluate(morning, evening, phase('morning', 'rollback', 1))).toMatchObject({
    eligible: 1,
    misses: 0,
    unresolved: 1,
  });
});

it('counts one delivery miss for complete rollbacks, including equal timestamps', () => {
  expect(
    evaluate(evening, phase('morning', 'rollback', 0), morning, phase('evening', 'rollback', 1)),
  ).toMatchObject({ eligible: 1, misses: 1, missesByStage: { delivery: 1 }, unresolved: 0 });
});

it('lets an exact saved notice establish delivery when the other phase is incomplete', () => {
  expect(evaluate(morning, phase('evening', 'saved', 1))).toMatchObject({
    eligible: 1,
    delivered: 1,
    misses: 0,
    unresolved: 0,
  });
});
