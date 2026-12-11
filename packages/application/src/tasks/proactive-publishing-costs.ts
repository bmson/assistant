import {
  addMicros,
  type BriefingCostPublication,
  briefingCostReadLimit,
  costBasis,
  type PulseDeliveryClaim,
  savedScheduledCardClaims,
  storedLedgerUsdToMicros,
} from '@assistant/persistence';
import { proactiveKindLabel, verifiedProactiveCohort } from './pulse-deliveries.js';

function publicationCost(publication: BriefingCostPublication) {
  const { events, attempts } = publication;
  if (events.length > briefingCostReadLimit || attempts.length > briefingCostReadLimit)
    throw new Error('Briefing cost read exceeded its bound');

  const eventIds = new Set<string>();
  const settled = new Set<string>();
  let reportedMicros = 0;
  let estimatedMicros = 0;
  let hasPricedEvent = false;
  let incomplete = !publication.taskDone;
  const attemptsById = new Map(attempts.map((attempt) => [attempt.id, attempt]));
  if (attemptsById.size !== attempts.length) throw new Error('Duplicate Briefing cost reservation');
  for (const event of events) {
    if (eventIds.has(event.id)) continue;
    eventIds.add(event.id);
    if (event.reservationId) {
      if (settled.has(event.reservationId)) throw new Error('Conflicting Briefing cost settlement');
      if (attemptsById.get(event.reservationId)?.status !== 'reconciled') {
        incomplete = true;
        continue;
      }
      settled.add(event.reservationId);
    }
    const micros = storedLedgerUsdToMicros(event.usd);
    switch (costBasis(event.evidence)) {
      case 'provider_reported':
        reportedMicros = addMicros(reportedMicros, micros);
        hasPricedEvent = true;
        break;
      case 'token_rate':
        estimatedMicros = addMicros(estimatedMicros, micros);
        hasPricedEvent = true;
        break;
      case 'preflight_estimate':
        estimatedMicros = addMicros(estimatedMicros, micros);
        hasPricedEvent = true;
        incomplete = true;
        break;
      default:
        incomplete = true;
    }
  }
  let dispatched = false;
  for (const attempt of attempts) {
    dispatched ||= attempt.attemptStartedAt != null;
    if (
      (attempt.status === 'reconciled' && !settled.has(attempt.id)) ||
      (attempt.status === 'released' && attempt.attemptStartedAt != null) ||
      (attempt.status !== 'released' && attempt.status !== 'reconciled')
    )
      incomplete = true;
  }
  const noDispatch = publication.noModelDispatch && !dispatched && events.length === 0;
  return {
    hasPricedEvent,
    known: !incomplete && (hasPricedEvent || noDispatch),
    provenZero: !incomplete && noDispatch,
    reportedMicros,
    estimatedMicros,
  };
}

export function proactivePublishingCostsView(
  claims: readonly PulseDeliveryClaim[],
  publications: readonly BriefingCostPublication[],
) {
  if (publications.length > briefingCostReadLimit)
    throw new Error('Briefing publication read exceeded its bound');
  const occurrences = verifiedProactiveCohort([
    ...claims,
    ...savedScheduledCardClaims(publications),
  ]);
  const byTask = new Map<string, BriefingCostPublication | null>();
  const taskKinds = new Map<string, BriefingCostPublication['kind']>();
  for (const publication of publications) {
    const previous = byTask.get(publication.taskId);
    if (previous === undefined) {
      byTask.set(publication.taskId, publication);
      taskKinds.set(publication.taskId, publication.kind);
    } else if (previous?.messageId !== publication.messageId) byTask.set(publication.taskId, null);
  }

  const empty = () => ({
    saved: 0,
    known: 0,
    unknown: 0,
    provenZero: 0,
    reportedMicros: 0,
    estimatedMicros: 0,
    partialReportedMicros: 0,
    partialEstimatedMicros: 0,
    hasPartialAmount: false,
  });
  const briefing = empty();
  const evening = empty();
  const sharedKeys = new Map<string, string | null>();
  for (const [taskId, publication] of byTask) {
    const totals = taskKinds.get(taskId) === 'evening-look-ahead' ? evening : briefing;
    totals.saved++;
    if (!publication?.canonicalPublication) {
      totals.unknown++;
      continue;
    }
    for (const cardKey of publication.cardKeys) {
      const parent = sharedKeys.get(cardKey);
      if (parent === undefined) sharedKeys.set(cardKey, taskId);
      else if (parent !== taskId) sharedKeys.set(cardKey, null);
    }
    const cost = publicationCost(publication);
    if (cost.known) {
      totals.known++;
      if (cost.provenZero) totals.provenZero++;
      totals.reportedMicros = addMicros(totals.reportedMicros, cost.reportedMicros);
      totals.estimatedMicros = addMicros(totals.estimatedMicros, cost.estimatedMicros);
    } else {
      totals.unknown++;
      if (cost.hasPricedEvent) {
        totals.hasPartialAmount = true;
        totals.partialReportedMicros = addMicros(totals.partialReportedMicros, cost.reportedMicros);
        totals.partialEstimatedMicros = addMicros(
          totals.partialEstimatedMicros,
          cost.estimatedMicros,
        );
      }
    }
  }

  const byKind = new Map<string, { saved: number; shared: number; unknown: number }>();
  for (const claim of occurrences.values()) {
    if (!claim.hasSavedNotice) continue;
    const label = proactiveKindLabel(claim.kind);
    const count = byKind.get(label) ?? { saved: 0, shared: 0, unknown: 0 };
    count.saved++;
    if (sharedKeys.get(claim.momentKey)) count.shared++;
    else count.unknown++;
    byKind.set(label, count);
  }
  return {
    briefing,
    evening,
    byKind: [...byKind.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([label, count]) => ({ label, ...count })),
  };
}
