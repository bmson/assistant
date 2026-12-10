import {
  addMicros,
  type BriefingCostPublication,
  briefingCostReadLimit,
  costBasis,
  type PulseDeliveryClaim,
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
  const occurrences = verifiedProactiveCohort(claims);
  const byTask = new Map<string, BriefingCostPublication | null>();
  const sharedKeys = new Set<string>();
  for (const publication of publications) {
    const previous = byTask.get(publication.taskId);
    if (previous === undefined) byTask.set(publication.taskId, publication);
    else if (previous?.messageId !== publication.messageId) byTask.set(publication.taskId, null);
    for (const cardKey of publication.cardKeys) sharedKeys.add(cardKey);
  }

  const briefing = {
    saved: byTask.size,
    known: 0,
    provenZero: 0,
    reportedMicros: 0,
    estimatedMicros: 0,
    partialReportedMicros: 0,
    partialEstimatedMicros: 0,
    hasPartialAmount: false,
  };
  for (const publication of byTask.values()) {
    if (!publication?.canonicalPublication) continue;
    const cost = publicationCost(publication);
    if (cost.known) {
      briefing.known++;
      if (cost.provenZero) briefing.provenZero++;
      briefing.reportedMicros = addMicros(briefing.reportedMicros, cost.reportedMicros);
      briefing.estimatedMicros = addMicros(briefing.estimatedMicros, cost.estimatedMicros);
    } else if (cost.hasPricedEvent) {
      briefing.hasPartialAmount = true;
      briefing.partialReportedMicros = addMicros(
        briefing.partialReportedMicros,
        cost.reportedMicros,
      );
      briefing.partialEstimatedMicros = addMicros(
        briefing.partialEstimatedMicros,
        cost.estimatedMicros,
      );
    }
  }

  const byKind = new Map<string, { saved: number; shared: number; unknown: number }>();
  for (const claim of occurrences.values()) {
    if (!claim.hasSavedNotice) continue;
    const label = proactiveKindLabel(claim.kind);
    const count = byKind.get(label) ?? { saved: 0, shared: 0, unknown: 0 };
    count.saved++;
    if (sharedKeys.has(claim.momentKey)) count.shared++;
    else count.unknown++;
    byKind.set(label, count);
  }
  return {
    briefing: { ...briefing, unknown: briefing.saved - briefing.known },
    byKind: [...byKind.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([label, count]) => ({ label, ...count })),
  };
}
