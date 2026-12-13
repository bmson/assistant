import type {
  WeeklyAuditReport,
  WeeklyRenewalAuditFact,
  WeeklySignalEvidence,
} from '@assistant/persistence';
import { weeklyAuditHash } from '@assistant/persistence';
import { calendarCivilTime } from '../workflow/calendar-read-window.js';
import type { WeeklyAuditWindow } from './weekly-signal-audit.js';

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
      if (!prior || prior.observed < entry.at)
        opportunities.set(fact.key, { fact, day: entry.day, observed: entry.at, opens, closes });
    }
  }

  report.coverage = opportunities.size ? 'partial' : 'unavailable';
  const misses: WeeklyAuditReport['top'] = [];
  for (const { fact, day, opens, closes } of opportunities.values()) {
    report.eligible++;
    const relevant = results.filter(
      (entry) => entry.day === day && entry.at >= opens && entry.at < closes,
    );
    const exact = relevant.filter((entry) =>
      entry.facts.some(
        (item) =>
          item.key === fact.key &&
          item.revision === fact.revision &&
          item.sourceRef === fact.sourceRef,
      ),
    );
    if (exact.some((entry) => entry.verdict === 'saved' && entry.noticeRef)) {
      report.delivered++;
      continue;
    }
    const attempts = relevant.filter((entry) => entry.verdict === 'attempt');
    const uniformly = (verdict: 'rollback' | 'held-capacity') =>
      !unboundReceipts.has(fact.receiptRef) &&
      attempts.length > 0 &&
      attempts.every((attempt) =>
        exact.some(
          (result) =>
            result.attempt === attempt.attempt &&
            result.at >= attempt.at &&
            result.verdict === verdict,
        ),
      ) &&
      exact.every((result) => result.verdict === verdict);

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
  report.misses = misses.length;
  report.top = misses
    .sort((a, b) => a.deadline.localeCompare(b.deadline) || a.key.localeCompare(b.key))
    .slice(0, 5);
}
