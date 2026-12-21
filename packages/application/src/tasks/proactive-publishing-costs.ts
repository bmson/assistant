import { isDeepStrictEqual } from 'node:util';
import {
  addMicros,
  briefingCostReadLimit,
  costBasis,
  isPulseRatingKind,
  type ProactivePublishingCostEvidence,
  type PublicationModelCostEvidence,
  type PulseDeliveryClaim,
  pulseDeliveryReadLimit,
  savedScheduledCardClaims,
  schoolCareRatingKind,
  storedLedgerUsdToMicros,
} from '@assistant/persistence';
import { proactiveKindLabel, verifiedProactiveCohort } from './pulse-deliveries.js';

export function publicationModelCost(publication: PublicationModelCostEvidence) {
  const { events, attempts } = publication;
  if (events.length > briefingCostReadLimit || attempts.length > briefingCostReadLimit)
    throw new Error('Briefing cost read exceeded its bound');

  const eventsById = new Map<string, (typeof events)[number]>();
  const settled = new Set<string>();
  let reportedMicros = 0;
  let estimatedMicros = 0;
  let hasPricedEvent = false;
  let incomplete = !publication.taskDone || publication.conflictingModelDispatch === true;
  const attemptsById = new Map(attempts.map((attempt) => [attempt.id, attempt]));
  if (attemptsById.size !== attempts.length) throw new Error('Duplicate Briefing cost reservation');
  for (const event of events) {
    const previous = eventsById.get(event.id);
    if (previous) {
      if (!isDeepStrictEqual(previous, event)) throw new Error('Conflicting cost event');
      continue;
    }
    eventsById.set(event.id, event);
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

function publishingChildKeys(publication: ProactivePublishingCostEvidence) {
  // Firestore supplies receipt-backed Morning occurrences separately. Never
  // join a raw alert ID to another message's delivery or count it as a delivery.
  if (publication.kind === 'morning-briefing' && publication.verifiedMorningKeys) {
    return new Set([
      ...savedScheduledCardClaims([publication]).map(({ momentKey }) => momentKey),
      ...publication.verifiedMorningKeys,
    ]);
  }
  if (publication.kind === 'morning-briefing' || publication.kind === 'evening-look-ahead')
    return publication.cardKeys.filter((key) => !key.startsWith('commitment-due:'));
  return publication.cardKeys;
}

export function proactivePublishingCostsView(
  claims: readonly PulseDeliveryClaim[],
  publications: readonly ProactivePublishingCostEvidence[],
) {
  if (publications.length > 5 * briefingCostReadLimit + pulseDeliveryReadLimit)
    throw new Error('Proactive publication read exceeded its bound');
  const occurrences = verifiedProactiveCohort(claims, savedScheduledCardClaims(publications));
  const byOccurrence = new Map<string, Map<string, ProactivePublishingCostEvidence>>();
  const conflicts = new Set<string>();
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
    const previous = candidates.get(binding);
    if (previous && !isDeepStrictEqual(previous, publication)) conflicts.add(publicationKey);
    else candidates.set(binding, publication);
    byOccurrence.set(publicationKey, candidates);
    if (taskId) {
      const taskPublications = taskBindings.get(taskId) ?? new Set();
      taskPublications.add(JSON.stringify([publicationKey, messageId]));
      taskBindings.set(taskId, taskPublications);
    }
    for (const cardKey of publishingChildKeys(publication)) {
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
  const schoolCareLeads = empty();
  const curiosity = empty();
  const applicationResults = empty();
  const emailCards = empty();
  const catchUp = empty();
  const watchdog = empty();
  const calendarReconnect = empty();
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
    'school-care-lead': schoolCareLeads,
    curiosity,
    'application-confirmation-result': applicationResults,
    'generated-email-card': emailCards,
    'sweep-recovery': catchUp,
    'watchdog-outage': watchdog,
    'calendar-reconnect': calendarReconnect,
    'leave-by': leaveBy,
    'commitment-closed': commitmentClosed,
  };
  const sharedKeys = new Set<string>();
  const withoutDispatch = new Set<string>();
  type Job = { publicationKey: string; reportedMicros: number; estimatedMicros: number };
  const jobByCard = new Map<string, Job>();
  for (const candidates of byOccurrence.values()) {
    const [publication] = candidates.values();
    if (!publication) continue;
    if (publication.kind === 'calendar-reconnect') {
      const claim = occurrences.get(publication.publicationKey);
      if (
        claim?.kind !== publication.kind ||
        !claim.hasSavedNotice ||
        !publication.canonicalPublication
      )
        continue;
    }
    const totals = totalsByKind[publication.kind];
    totals.saved++;
    if (
      !publication.canonicalPublication ||
      candidates.size !== 1 ||
      conflicts.has(publication.publicationKey) ||
      (publication.taskId !== null && taskBindings.get(publication.taskId)?.size !== 1)
    ) {
      totals.unknown++;
      continue;
    }
    for (const cardKey of publishingChildKeys(publication)) {
      if (childParents.get(cardKey)?.size === 1) sharedKeys.add(cardKey);
    }
    if (
      publication.costEvidenceUnavailable ||
      (publication.kind === 'calendar-reconnect' &&
        (!publication.noModelDispatch ||
          !publication.taskId ||
          !publication.taskDone ||
          publication.attempts.length > 0 ||
          publication.events.length > 0))
    ) {
      totals.unknown++;
      continue;
    }
    // A completed, model-free Pulse task can cover only the specific card
    // admitted by its saved decision. Never infer this from one visible row.
    if (
      publication.kind === 'pulse-execution' &&
      publication.noModelDispatch &&
      (publication.cardKeys.length !== 1 ||
        !isPulseRatingKind(publication.verifiedPulseKind) ||
        publication.attempts.length !== 0)
    ) {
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
      if (cost.provenZero) {
        totals.provenZero++;
        // Only the publisher's no-call evidence carries through to a verified saved
        // child. A priced call (even one billed at zero) cannot establish this.
        // These cohorts have independent delivery readers. Their cost keys
        // may qualify a saved claim but cannot create one.
        if (publication.kind === 'morning-briefing' || publication.kind === 'school-care-lead') {
          const verified =
            publication.kind === 'school-care-lead'
              ? publication.cardKeys
              : (publication.verifiedMorningKeys ?? []);
          for (const key of verified) {
            if (sharedKeys.has(key)) withoutDispatch.add(key);
          }
        }
        if (publication.kind === 'pulse-execution') {
          const [key] = publication.cardKeys;
          const claim = key && occurrences.get(key);
          if (
            key &&
            claim &&
            claim.hasSavedNotice &&
            claim.kind === publication.verifiedPulseKind &&
            sharedKeys.has(key)
          )
            withoutDispatch.add(key);
        }
        for (const card of savedScheduledCardClaims([publication])) {
          if (sharedKeys.has(card.momentKey)) withoutDispatch.add(card.momentKey);
        }
      }
      // A known job can describe the cost of publishing a group. It does
      // not establish a charge for an individual child in that group.
      const job: Job = {
        publicationKey: publication.publicationKey,
        reportedMicros: cost.reportedMicros,
        estimatedMicros: cost.estimatedMicros,
      };
      const link = (key: string, expectedKind?: string) => {
        const claim = occurrences.get(key);
        if (
          sharedKeys.has(key) &&
          claim?.hasSavedNotice &&
          (expectedKind === undefined || expectedKind === claim.kind) &&
          (!cost.provenZero || withoutDispatch.has(key))
        )
          jobByCard.set(key, job);
      };
      if (publication.kind === 'pulse-execution') {
        // Pulse execution keys come from matched Chat delivery records.
        for (const key of publication.cardKeys) link(key, publication.verifiedPulseKind);
      } else if (publication.kind === 'school-care-lead') {
        for (const key of publication.cardKeys) {
          const kind = schoolCareRatingKind(key);
          if (kind) link(key, kind);
        }
      } else {
        // Never promote a raw alert ID into publication evidence.
        for (const key of publication.verifiedMorningKeys ?? []) {
          if (publication.kind === 'morning-briefing') link(key);
        }
        for (const card of savedScheduledCardClaims([publication])) link(card.momentKey, card.kind);
      }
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
  const coveredByKind = new Map<string, number>();
  const jobsByKind = new Map<string, { covered: number; jobs: Map<string, Job> }>();
  const distinctPublicationKinds = new Set([
    'evening-weather',
    'application-confirmation-result',
    'renewal',
    'curiosity',
    'sweep-recovery',
    'watchdog-outage',
    'calendar-reconnect',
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
    if (withoutDispatch.has(claim.momentKey))
      coveredByKind.set(label, (coveredByKind.get(label) ?? 0) + 1);
    byKind.set(label, count);
    const job = jobByCard.get(claim.momentKey);
    if (job && kindLabel !== proactiveKindLabel('other') && !directKeys) {
      const group = jobsByKind.get(label) ?? { covered: 0, jobs: new Map<string, Job>() };
      group.covered++;
      group.jobs.set(job.publicationKey, job);
      jobsByKind.set(label, group);
    }
  }
  const sortedKinds = [...byKind].sort(([left], [right]) => left.localeCompare(right));
  return {
    briefing,
    evening,
    eveningWeather,
    reminders,
    pulseExecutions,
    renewals,
    weeklyReviews,
    weekdayRenewals,
    schoolCareLeads,
    curiosity,
    applicationResults,
    emailCards,
    catchUp,
    watchdog,
    calendarReconnect,
    leaveBy,
    commitmentClosed,
    byKind: sortedKinds.map(([label, count]) => ({ label, ...count })),
    // Count each job once per kind, and each covered card once. A job may
    // publish multiple kinds, so rows cannot be added to recover total spend.
    publishingJobsByKind: sortedKinds.flatMap(([label, { saved }]) => {
      const group = jobsByKind.get(label);
      if (!group) return [];
      const jobs = [...group.jobs.values()];
      return [
        {
          label,
          saved,
          covered: group.covered,
          jobs: jobs.length,
          reportedMicros: addMicros(...jobs.map((job) => job.reportedMicros)),
          estimatedMicros: addMicros(...jobs.map((job) => job.estimatedMicros)),
        },
      ];
    }),
    sharedWithoutDispatch: sortedKinds.flatMap(([label, { saved }]) => {
      const covered = coveredByKind.get(label);
      return covered ? [{ label, covered, saved }] : [];
    }),
  };
}
