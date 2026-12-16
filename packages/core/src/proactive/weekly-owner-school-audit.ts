import {
  ownerLocalDay,
  recordWeeklyAuditMisses,
  schoolDeadlineDay,
  type WeeklyAuditReport,
  type WeeklySignalEvidence,
  weeklyAuditHash,
} from '@assistant/persistence';
import { calendarCivilBoundary } from '../workflow/calendar-read-window.js';
import type { WeeklyAuditWindow } from './weekly-signal-audit.js';

export function reduceOwnerSchoolWeek(
  report: WeeklyAuditReport,
  window: WeeklyAuditWindow,
  evidence: WeeklySignalEvidence[],
) {
  const sources = new Map<
    string,
    {
      fact: Extract<WeeklySignalEvidence, { kind: 'owner-school-source' }>['facts'][number];
      day: string;
      at: number;
      conflicted: boolean;
    }
  >();
  const phases = evidence.filter((item) => item.kind === 'owner-school-phase');
  for (const source of evidence) {
    if (
      source.kind !== 'owner-school-source' ||
      source.cutoffDate < window.startDate ||
      source.cutoffDate >= window.endDate ||
      schoolDeadlineDay(report.timeZone, new Date(source.at), 3) !== source.cutoffDate
    )
      continue;
    for (const fact of source.facts) {
      const previous = sources.get(fact.key);
      if (!previous || previous.at < source.at)
        sources.set(fact.key, { fact, day: source.cutoffDate, at: source.at, conflicted: false });
      else if (
        previous.at === source.at &&
        (previous.day !== source.cutoffDate ||
          previous.fact.revision !== fact.revision ||
          previous.fact.sourceRef !== fact.sourceRef)
      )
        previous.conflicted = true;
    }
  }
  report.coverage = sources.size ? 'partial' : 'unavailable';
  const misses: WeeklyAuditReport['top'] = [];
  for (const { fact, day, at, conflicted } of sources.values()) {
    report.eligible++;
    if (conflicted) {
      report.unresolved++;
      continue;
    }
    const observed = phases.filter(
      (phase) =>
        phase.at > at &&
        phase.cutoffDate === day &&
        schoolDeadlineDay(
          report.timeZone,
          new Date(phase.at),
          phase.phase === 'morning' ? 2 : 1,
        ) === day &&
        phase.facts.some(
          (item) =>
            item.key === fact.key &&
            item.revision === fact.revision &&
            item.sourceRef === fact.sourceRef,
        ),
    );
    if (observed.some((phase) => phase.verdict === 'saved' && phase.noticeRef)) {
      report.delivered++;
      continue;
    }
    const dispositions = observed.filter(({ verdict }) => verdict !== 'attempt');
    const attempts = observed.filter(({ verdict }) => verdict === 'attempt');
    const completes = (
      attempt: (typeof attempts)[number],
      disposition: (typeof dispositions)[number],
    ) => disposition.attempt === attempt.attempt && disposition.at >= attempt.at;
    const fullyWitnessed = (phase: 'morning' | 'evening') => {
      const begun = attempts.filter((entry) => entry.phase === phase);
      const completed = dispositions.filter((entry) => entry.phase === phase);
      return (
        begun.length > 0 &&
        begun.every((attempt) => completed.some((entry) => completes(attempt, entry))) &&
        completed.every((entry) => begun.some((attempt) => completes(attempt, entry)))
      );
    };
    const both = fullyWitnessed('morning') && fullyWitnessed('evening');
    if (both && dispositions.every((phase) => phase.verdict === 'quiet')) {
      report.quiet++;
      continue;
    }
    const deadline = calendarCivilBoundary(day, report.timeZone);
    if (
      both &&
      deadline !== undefined &&
      ownerLocalDay(report.timeZone, new Date(deadline)) === day &&
      dispositions.every((phase) => phase.verdict === 'rollback')
    ) {
      misses.push({
        key: fact.key,
        sourceRef: weeklyAuditHash(report.scopeKey, fact.sourceRef),
        deadline: new Date(deadline).toISOString(),
        stage: 'delivery',
      });
    } else report.unresolved++;
  }
  recordWeeklyAuditMisses(report, misses);
}
