import {
  addMicros,
  briefingCostReadLimit,
  costBasis,
  type ProactivePublishingCostEvidence,
  type PublicationModelCostEvidence,
  type PulseDeliveryClaim,
  pulseDeliveryReadLimit,
  savedScheduledCardClaims,
  storedLedgerUsdToMicros,
} from '@assistant/persistence';
import { proactiveKindLabel, verifiedProactiveCohort } from './pulse-deliveries.js';

export function publicationModelCost(publication: PublicationModelCostEvidence) {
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
  const dispatchEvidence = dispatched || publication.modelCallObserved || events.length > 0;
  if (publication.noModelDispatch && dispatchEvidence) incomplete = true;
  const noDispatch = publication.noModelDispatch && !dispatchEvidence;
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
  publications: readonly ProactivePublishingCostEvidence[],
) {
  if (publications.length > 5 * briefingCostReadLimit + pulseDeliveryReadLimit)
    throw new Error('Proactive publication read exceeded its bound');
  const occurrences = verifiedProactiveCohort([
    ...claims,
    ...savedScheduledCardClaims(publications),
  ]);
  const byOccurrence = new Map<string, Map<string, ProactivePublishingCostEvidence>>();
  const taskBindings = new Map<string, Set<string>>();
  const childParents = new Map<string, Set<string>>();
  for (const publication of publications) {
    const { publicationKey, messageId, taskId } = publication;
    const binding = JSON.stringify([
      taskId,
      messageId,
      publication.kind === 'generated-email-card' ? publication.cardId : null,
    ]);
    const candidates = byOccurrence.get(publicationKey) ?? new Map();
    candidates.set(binding, publication);
    byOccurrence.set(publicationKey, candidates);
    if (taskId) {
      const taskPublications = taskBindings.get(taskId) ?? new Set();
      taskPublications.add(JSON.stringify([publicationKey, messageId]));
      taskBindings.set(taskId, taskPublications);
    }
    for (const cardKey of publication.cardKeys) {
      const parents = childParents.get(cardKey) ?? new Set();
      parents.add(publicationKey);
      childParents.set(cardKey, parents);
    }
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
  const eveningWeather = empty();
  const reminders = empty();
  const pulseExecutions = empty();
  const renewals = empty();
  const weeklyReviews = empty();
  const weekdayRenewals = empty();
  const curiosity = empty();
  const applicationResults = empty();
  const emailCards = empty();
  const catchUp = empty();
  const watchdog = empty();
  const leaveBy = empty();
  const commitmentClosed = empty();
  const totalsByKind = {
    'morning-briefing': briefing,
    'evening-look-ahead': evening,
    'evening-weather': eveningWeather,
    'scheduled-reminder': reminders,
    'pulse-execution': pulseExecutions,
    renewal: renewals,
    'weekly-review': weeklyReviews,
    'weekly-renewal-lead': weekdayRenewals,
    curiosity,
    'application-confirmation-result': applicationResults,
    'generated-email-card': emailCards,
    'sweep-recovery': catchUp,
    'watchdog-outage': watchdog,
    'leave-by': leaveBy,
    'commitment-closed': commitmentClosed,
  };
  const sharedKeys = new Set<string>();
  for (const candidates of byOccurrence.values()) {
    const [publication] = candidates.values();
    if (!publication) continue;
    const totals = totalsByKind[publication.kind];
    totals.saved++;
    if (
      !publication.canonicalPublication ||
      candidates.size !== 1 ||
      (publication.taskId !== null && taskBindings.get(publication.taskId)?.size !== 1)
    ) {
      totals.unknown++;
      continue;
    }
    for (const cardKey of publication.cardKeys) {
      if (childParents.get(cardKey)?.size === 1) sharedKeys.add(cardKey);
    }
    if (publication.costEvidenceUnavailable) {
      totals.unknown++;
      continue;
    }
    let cost: ReturnType<typeof publicationModelCost>;
    try {
      cost = publicationModelCost(publication);
    } catch {
      totals.unknown++;
      continue;
    }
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
  const distinctPublicationKinds = new Set([
    'evening-weather',
    'application-confirmation-result',
    'renewal',
    'curiosity',
    'sweep-recovery',
    'watchdog-outage',
    'leave-by',
    'commitment-closed',
  ]);
  const distinctPublications = new Map<string, Set<string>>();
  for (const { kind, canonicalPublication, publicationKey } of publications) {
    if (!distinctPublicationKinds.has(kind)) continue;
    const keys = distinctPublications.get(kind) ?? new Set<string>();
    if (canonicalPublication) keys.add(publicationKey);
    distinctPublications.set(kind, keys);
  }
  for (const claim of occurrences.values()) {
    if (!claim.hasSavedNotice) continue;
    const directKeys = distinctPublications.get(claim.kind);
    if (directKeys?.has(claim.momentKey)) continue;
    const kindLabel = proactiveKindLabel(claim.kind);
    const label = directKeys ? `${kindLabel} without task evidence` : kindLabel;
    const count = byKind.get(label) ?? { saved: 0, shared: 0, unknown: 0 };
    count.saved++;
    if (sharedKeys.has(claim.momentKey)) count.shared++;
    else count.unknown++;
    byKind.set(label, count);
  }
  return {
    briefing,
    evening,
    eveningWeather,
    reminders,
    pulseExecutions,
    renewals,
    weeklyReviews,
    weekdayRenewals,
    curiosity,
    applicationResults,
    emailCards,
    catchUp,
    watchdog,
    leaveBy,
    commitmentClosed,
    byKind: [...byKind.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([label, count]) => ({ label, ...count })),
  };
}
