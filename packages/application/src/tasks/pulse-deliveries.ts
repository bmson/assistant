import {
  type EveningActivityEvidence,
  type EveningCandidateKind,
  type MorningStackActivityKind,
  type MorningStackCandidateCounts,
  type MorningSuggestionCandidateCount,
  type PulseActivityEvidence,
  type PulseCandidateHold,
  type PulseCandidateObservation,
  type PulseDeliveryClaim,
  pulseDeliveryReadLimit,
  type RankedMorningCandidateCount,
  type ReadSavedPulseDeliveryClaims,
  scheduledSuggestionKinds,
} from '@assistant/persistence';

const labels = {
  'application-confirmation-result': 'Application confirmation results',
  curiosity: 'Curiosity questions',
  'morning-briefing': 'Morning Briefing',
  'scheduled-reminder': 'Scheduled reminders',
  'evening-look-ahead': 'Evening look-ahead',
  'evening-weather': 'Evening weather briefing',
  'morning-calendar': 'Morning calendar cards',
  'news-digest': 'Personal news',
  'conflict-proposal': 'Calendar conflicts to review',
  'change-digest': 'Calendar changes in the Morning Briefing',
  'morning-calendar-birthday': 'Calendar birthdays',
  'morning-school-pickup': 'Morning school pickup changes',
  'morning-school-care': 'Morning school care plans',
  'morning-booking-suggestion': 'Booking suggestions',
  'morning-payment-suggestion': 'Payment reminder suggestions',
  'morning-cancellation-suggestion': 'Booking cancellation suggestions',
  ...scheduledSuggestionKinds,
  'break-coverage': 'School break coverage',
  'school-care-lead': 'School care briefings',
  'school-day-change': 'School closure leads',
  'evening-calendar': 'Evening calendar changes',
  'evening-calendar-conflict': 'Evening calendar conflicts',
  'evening-care': 'Evening care reminders',
  'evening-commitment': 'Evening commitments',
  'evening-delivery': 'Evening delivery changes',
  'evening-school-closure': 'School closures',
  'school-form-deadline': 'School form deadlines',
  'rsvp-pending': 'RSVP reminders',
  'weather-impact': 'Weather impact',
  'event-lead': 'Upcoming events',
  'leave-by': 'Leave-by alerts',
  'mail-action': 'Mail actions',
  'practice-change': 'Practice changes',
  'bill-due': 'Bills due',
  'commitment-due': 'Commitments due',
  'commitment-closed': 'Tracked email work closed',
  'occasion-lead': 'Occasion reminders',
  'gift-ship-by': 'Gift shipping reminders',
  'thank-you': 'Gift thank-you reminders',
  'situation-change': 'Plan needs review',
  'thanksgiving-pack': 'Thanksgiving plans',
  'trip-pack': 'Trip plans',
  'calendar-unverified': 'Unverified calendar changes',
  'calendar-cancelled': 'Calendar cancellations',
  'calendar-moved': 'Calendar moves',
  'calendar-declined': 'Declined calendar events',
  'calendar-reconnect': 'Calendar reconnect notices',
  'delivery-today': 'Delivery expected today',
  'sweep-recovery': 'Scheduled checks resumed',
  'watchdog-outage': 'Watchdog outage',
  renewal: 'Monthly renewals',
  'monthly-renewal': 'Monthly renewal cards',
  'weekly-review': 'Weekly reviews',
  'weekly-birthday-shipping': 'Birthday shipping leads',
  'weekly-holiday-shipping': 'Holiday shipping leads',
  'weekly-on-call': 'On-call duty',
  'weekly-calendar-conflict': 'Weekly calendar conflicts',
  'weekly-renewal-lead': 'Three-day renewal briefings',
  'weekly-renewal-reminder': 'Three-day renewal reminders',
  'vehicle-service': 'Vehicle maintenance',
  'conference-heads-up': 'Evening travel conflicts',
  other: 'Other proactive kinds',
} as const;

export function proactiveKindLabel(kind: string): string {
  return Object.hasOwn(labels, kind) ? labels[kind as keyof typeof labels] : labels.other;
}

export function morningStackCandidateActivityView(
  checks: readonly MorningStackCandidateCounts[],
): Array<
  | (Omit<RankedMorningCandidateCount, 'kind'> & { label: string; authorityHeld: number })
  | (Omit<MorningSuggestionCandidateCount, 'kind'> & { label: string })
> {
  const proposals = new Map<
    MorningSuggestionCandidateCount['kind'],
    MorningSuggestionCandidateCount
  >();
  const totals = new Map<MorningStackActivityKind, RankedMorningCandidateCount>();
  const news = new Map<'feed' | 'query', { produced: number; authorityHeld: number }>();
  for (const counts of checks) {
    for (const row of counts) {
      if (row.kind === 'news-digest') {
        const total = news.get(row.source) ?? { produced: 0, authorityHeld: 0 };
        total.produced += row.produced;
        total.authorityHeld += row.authorityHeld;
        news.set(row.source, total);
        continue;
      }
      if (!('capacityHeld' in row)) {
        const total: MorningSuggestionCandidateCount = proposals.get(row.kind) ?? {
          kind: row.kind,
          produced: 0,
        };
        total.produced += row.produced;
        if (row.publicationHeld)
          total.publicationHeld = (total.publicationHeld ?? 0) + row.publicationHeld;
        proposals.set(row.kind, total);
        continue;
      }
      const total: RankedMorningCandidateCount = totals.get(row.kind) ?? {
        kind: row.kind,
        produced: 0,
        capacityHeld: 0,
        scoreHeld: 0,
      };
      total.produced += row.produced;
      total.capacityHeld += row.capacityHeld;
      total.scoreHeld += row.scoreHeld;
      if (row.priorReceiptHeld)
        total.priorReceiptHeld = (total.priorReceiptHeld ?? 0) + row.priorReceiptHeld;
      if (row.birthdayLimitHeld)
        total.birthdayLimitHeld = (total.birthdayLimitHeld ?? 0) + row.birthdayLimitHeld;
      if (row.publicationHeld)
        total.publicationHeld = (total.publicationHeld ?? 0) + row.publicationHeld;
      totals.set(row.kind, total);
    }
  }
  return [
    ...[...totals.values()].map(({ kind, ...counts }) => ({
      label: proactiveKindLabel(kind),
      ...counts,
      authorityHeld: 0,
    })),
    ...[...proposals.values()].map(({ kind, ...counts }) => ({
      label: proactiveKindLabel(kind),
      ...counts,
    })),
    ...[...news.entries()].map(([source, counts]) => ({
      label: source === 'feed' ? 'Personal news from feed' : 'Personal news from saved search',
      capacityHeld: 0,
      scoreHeld: 0,
      ...counts,
    })),
  ].sort((left, right) => left.label.localeCompare(right.label));
}

export function eveningCandidateActivityView(checks: readonly EveningActivityEvidence[]) {
  const totals = new Map<EveningCandidateKind, EveningActivityEvidence['counts'][number]>();
  for (const { counts } of checks) {
    for (const row of counts) {
      const total = totals.get(row.kind) ?? {
        kind: row.kind,
        produced: 0,
        sectionLimitHeld: 0,
        sourceChangedHeld: 0,
      };
      total.produced += row.produced;
      total.sectionLimitHeld += row.sectionLimitHeld;
      total.sourceChangedHeld += row.sourceChangedHeld;
      totals.set(row.kind, total);
    }
  }
  return [...totals.values()]
    .map(({ kind, ...counts }) => ({
      label: kind === 'conference-heads-up' ? 'Evening travel conflicts' : proactiveKindLabel(kind),
      ...counts,
    }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

// Capacity only. Keep every raw row for the view's validation, including
// contradictions that share a key. Neither reader can exceed its own bound.
export function proactiveCohortWithinLimit(
  rows: readonly PulseDeliveryClaim[],
  scheduled: readonly PulseDeliveryClaim[],
) {
  if (rows.length > pulseDeliveryReadLimit || scheduled.length > pulseDeliveryReadLimit)
    return false;
  if (rows.length + scheduled.length <= pulseDeliveryReadLimit) return true;
  return (
    new Set([...rows, ...scheduled].map((row) => row?.momentKey)).size <= pulseDeliveryReadLimit
  );
}

export function verifiedProactiveCohort(
  rows: readonly PulseDeliveryClaim[],
  scheduled: readonly PulseDeliveryClaim[] = [],
) {
  if (rows.length > pulseDeliveryReadLimit || scheduled.length > pulseDeliveryReadLimit)
    throw new Error('Pulse delivery read exceeded its bound');

  const occurrences = new Map<string, PulseDeliveryClaim>();
  function record(row: PulseDeliveryClaim, fromPublication: boolean) {
    if (
      typeof row?.momentKey !== 'string' ||
      !row.momentKey.trim() ||
      typeof row.kind !== 'string' ||
      !row.kind.trim() ||
      typeof row.hasSavedNotice !== 'boolean' ||
      (fromPublication && !row.hasSavedNotice)
    ) {
      throw new Error('Invalid Pulse delivery record');
    }
    const previous = occurrences.get(row.momentKey);
    if (previous && previous.kind !== row.kind)
      throw new Error('Conflicting Pulse kinds for one occurrence');
    if (!previous || row.hasSavedNotice) occurrences.set(row.momentKey, row);
  }
  for (const row of rows) record(row, false);
  for (const row of scheduled) record(row, true);
  // Validate every receipt before reporting capacity. A malformed key is not an occurrence.
  if (occurrences.size > pulseDeliveryReadLimit)
    throw new Error('Pulse delivery read exceeded its bound');
  return occurrences;
}

export async function savedPulseDeliveriesView(
  read: ReadSavedPulseDeliveryClaims,
  agentId: string,
  asOf: Date,
  scheduled: readonly PulseDeliveryClaim[] = [],
) {
  const occurrences = verifiedProactiveCohort(await read(agentId, asOf), scheduled);
  const counts = new Map<string, { delivered: number; recordOnly: number }>();
  let delivered = 0;
  for (const row of occurrences.values()) {
    const key = Object.hasOwn(labels, row.kind) ? row.kind : 'other';
    const count = counts.get(key) ?? { delivered: 0, recordOnly: 0 };
    if (row.hasSavedNotice) {
      delivered++;
      count.delivered++;
    } else count.recordOnly++;
    counts.set(key, count);
  }
  return {
    delivered,
    recordOnly: occurrences.size - delivered,
    byKind: Object.entries(labels).flatMap(([kind, label]) => {
      const count = counts.get(kind);
      return count ? [{ label, ...count }] : [];
    }),
  };
}

const candidateHoldLabels = {
  'kind-disabled': 'Kind turned off',
  'ranking-score': 'Ranking score',
  'daily-cap': 'Daily Pulse limit',
  'min-gap': 'Minimum time between Pulse cards',
  'stale-source': 'Source changed',
  'permission-revoked': 'Permission ended',
} satisfies Record<Exclude<PulseCandidateHold, 'another-pulse-card'>, string>;

// Independent route decisions are read from their own verified trip history.
type ActivityCandidate =
  | PulseCandidateObservation
  | {
      key: string;
      kind: 'leave-by';
      hold: 'daily-cap' | 'kind-disabled' | 'min-gap' | null;
      outcome?: 'saved';
    };
type ActivityRun = Omit<PulseActivityEvidence, 'candidates'> & { candidates: ActivityCandidate[] };

export function pulseCandidateActivityView(runs: readonly ActivityRun[]) {
  const occurrences = new Map<string, ActivityCandidate>();
  for (const run of [...runs].sort((left, right) => +left.recordedAt - +right.recordedAt)) {
    for (const candidate of run.candidates) {
      const previous = occurrences.get(candidate.key)?.outcome;
      if (previous === 'saved' || (previous === 'already-said' && candidate.outcome !== 'saved'))
        continue;
      occurrences.set(candidate.key, candidate);
    }
  }
  const byKind = new Map<string, ActivityCandidate[]>();
  for (const candidate of occurrences.values()) {
    if (candidate.outcome === 'already-said') continue;
    const observed = byKind.get(candidate.kind) ?? [];
    observed.push(candidate);
    byKind.set(candidate.kind, observed);
  }
  return [...byKind.entries()]
    .map(([kind, observed]) => {
      const counts = new Map<keyof typeof candidateHoldLabels, number>();
      let invalid = 0;
      let unresolved = 0;
      for (const { hold, outcome } of observed) {
        if (hold && hold !== 'another-pulse-card') counts.set(hold, (counts.get(hold) ?? 0) + 1);
        else if (outcome === 'invalid') invalid++;
        // Older undifferentiated nulls and deferred ranks have no admission witness.
        else if (outcome !== 'saved') unresolved++;
      }
      return {
        label: proactiveKindLabel(kind),
        produced: observed.length,
        invalid,
        unresolved,
        held: [...counts.entries()].map(([hold, count]) => ({
          label: candidateHoldLabels[hold],
          count,
        })),
      };
    })
    .sort((left, right) => left.label.localeCompare(right.label));
}
