import type {
  WeeklyAuditReport,
  WeeklyRenewalAuditFact,
  WeeklySignalEvidence,
} from '@assistant/persistence';
import { recordWeeklyAuditMisses, weeklyAuditHash } from '@assistant/persistence';
import { calendarCivilTime } from '../workflow/calendar-read-window.js';
import type { WeeklyAuditWindow } from './weekly-signal-audit.js';

function sameSourceRevision(left: WeeklyRenewalAuditFact, right: WeeklyRenewalAuditFact) {
  return (
    left.key === right.key && left.revision === right.revision && left.sourceRef === right.sourceRef
  );
}

export function reduceRenewalWeek(
  report: WeeklyAuditReport,
  window: WeeklyAuditWindow,
  evidence: WeeklySignalEvidence[],
) {
  const opportunities = new Map<
    string,
    {
      fact: WeeklyRenewalAuditFact;
      day: string;
      observed: number;
      conflicted: boolean;
      opens: number;
      closes: number;
    }
  >();
  const results = evidence.filter((entry) => entry.kind === 'renewal-lead-result');
  const unboundReceipts = new Set(
    evidence.flatMap((entry) =>
      entry.kind === 'renewal-lead-unbound-receipt' ? [entry.receiptRef] : [],
    ),
  );

  for (const entry of evidence) {
    if (
      entry.kind !== 'renewal-lead-source' ||
      entry.day < window.startDate ||
      entry.day >= window.endDate
    )
      continue;
    const day = new Date(`${entry.day}T00:00:00Z`);
    if (day.getUTCDay() < 2) continue;
    const opens = calendarCivilTime(entry.day, '18:00', report.timeZone);
    day.setUTCDate(day.getUTCDate() + 1);
    const closes = calendarCivilTime(day.toISOString().slice(0, 10), '00:00', report.timeZone);
    if (
      opens === undefined ||
      closes === undefined ||
      entry.at >= opens ||
      entry.at < opens - 18 * 3_600_000
    )
      continue;
    for (const fact of entry.facts) {
      const prior = opportunities.get(fact.key);
      if (!prior || prior.observed < entry.at) {
        opportunities.set(fact.key, {
          fact,
          day: entry.day,
          observed: entry.at,
          opens,
          closes,
          conflicted: false,
        });
      } else if (
        prior.observed === entry.at &&
        (prior.day !== entry.day ||
          !sameSourceRevision(prior.fact, fact) ||
          prior.fact.receiptRef !== fact.receiptRef)
      ) {
        prior.conflicted = true;
      }
    }
  }

  report.coverage = opportunities.size ? 'partial' : 'unavailable';
  const misses: WeeklyAuditReport['top'] = [];
  for (const { fact, day, opens, closes, conflicted } of opportunities.values()) {
    report.eligible++;
    if (conflicted) {
      report.unresolved++;
      continue;
    }
    const relevant = results.filter(
      (entry) => entry.day === day && entry.at >= opens && entry.at < closes,
    );
    const dispositions = relevant.filter((entry) =>
      entry.facts.some((item) => sameSourceRevision(item, fact)),
    );
    const exact = dispositions.filter((entry) =>
      entry.facts.some(
        (item) => sameSourceRevision(item, fact) && item.receiptRef === fact.receiptRef,
      ),
    );
    if (exact.some((entry) => entry.verdict === 'saved' && entry.noticeRef)) {
      report.delivered++;
      continue;
    }
    const attempts = relevant.filter((entry) => entry.verdict === 'attempt');
    const matchesAttempt = (
      attempt: (typeof results)[number],
      disposition: (typeof results)[number],
    ) => attempt.attempt === disposition.attempt && disposition.at >= attempt.at;
    const uniformly = (verdict: 'rollback' | 'held-capacity') =>
      !unboundReceipts.has(fact.receiptRef) &&
      attempts.length > 0 &&
      exact.length === dispositions.length &&
      attempts.every((attempt) => exact.some((result) => matchesAttempt(attempt, result))) &&
      exact.every(
        (result) =>
          result.verdict === verdict && attempts.some((attempt) => matchesAttempt(attempt, result)),
      );

    if (uniformly('held-capacity')) report.quiet++;
    else if (uniformly('rollback')) {
      misses.push({
        key: fact.key,
        sourceRef: weeklyAuditHash(report.scopeKey, fact.sourceRef),
        deadline: new Date(closes).toISOString(),
        stage: 'delivery',
      });
    } else report.unresolved++;
  }
  recordWeeklyAuditMisses(report, misses);
}
