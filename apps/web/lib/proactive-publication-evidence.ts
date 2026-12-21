import { proactiveCohortWithinLimit } from '@assistant/application/tasks';
import {
  firestoreBriefingPublicationEvidence,
  firestoreCommitmentClosurePublicationEvidence,
  firestoreGeneratedMailCardCostPublications,
  firestoreSavedCostCardClaims,
  type InstallationStore,
} from '@assistant/firestore';
import { firestoreApplicationNoticeCostPublications } from '@assistant/firestore/application-notice-cost-publications';
import { firestoreCuriosityCostPublications } from '@assistant/firestore/curiosity-cost-publications';
import { firestorePulseCostPublications } from '@assistant/firestore/pulse-cost-publications';
import { firestoreReminderCostPublications } from '@assistant/firestore/reminder-cost-publications';

import { pulseDeliveryReadLimit, savedScheduledCardClaims } from '@assistant/persistence';

export async function readFirestoreProactivePublicationEvidence(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
  surface: 'activity' | 'costs',
) {
  const includeEmailCardCosts = surface === 'costs';
  const [briefings, reminders, pulse, curiosity, applicationResults, emailCards, closure, cards] =
    await Promise.allSettled([
      firestoreBriefingPublicationEvidence(store, surface === 'activity')(agentId, asOf),
      firestoreReminderCostPublications(store, agentId, asOf),
      firestorePulseCostPublications(store, agentId, asOf, surface === 'activity'),
      firestoreCuriosityCostPublications(store, agentId, asOf),
      firestoreApplicationNoticeCostPublications(store, agentId, asOf),
      includeEmailCardCosts ? firestoreGeneratedMailCardCostPublications(store, agentId, asOf) : [],
      firestoreCommitmentClosurePublicationEvidence(store, surface === 'activity')(agentId, asOf),
      surface === 'costs' ? firestoreSavedCostCardClaims(store)(agentId, asOf) : null,
    ]);
  const missingKinds: string[] = [];
  if (briefings.status === 'rejected') missingKinds.push('Briefings');
  if (reminders.status === 'rejected') missingKinds.push('Scheduled reminders');
  if (pulse.status === 'rejected')
    missingKinds.push('Pulse, leave-by alerts, recovery and monthly renewals');
  if (curiosity.status === 'rejected') missingKinds.push('Curiosity questions');
  if (applicationResults.status === 'rejected')
    missingKinds.push('Application confirmation results');
  if (closure.status === 'rejected') missingKinds.push('Completed email follow-ups');
  if (emailCards.status === 'rejected') missingKinds.push('Generated email cards');
  const publications =
    missingKinds.length === (includeEmailCardCosts ? 7 : 6)
      ? null
      : [
          ...(briefings.status === 'fulfilled' ? briefings.value.publications : []),
          ...(briefings.status === 'fulfilled' ? (briefings.value.reconnectCosts ?? []) : []),
          ...(reminders.status === 'fulfilled' ? reminders.value : []),
          ...(pulse.status === 'fulfilled' ? pulse.value.publications : []),
          ...(curiosity.status === 'fulfilled' ? curiosity.value : []),
          ...(applicationResults.status === 'fulfilled' ? applicationResults.value : []),
          ...(closure.status === 'fulfilled' ? closure.value.publications : []),
          ...(emailCards.status === 'fulfilled' ? emailCards.value : []),
        ];
  const pulseClaims = pulse.status === 'fulfilled' ? [...pulse.value.claims] : [];
  if (surface === 'costs') {
    const supplement = cards.status === 'fulfilled' ? cards.value : null;
    const scheduled = savedScheduledCardClaims(publications ?? []);
    // Preserve Morning and school priority and omit a failed or oversized group in full.
    // Keep rows intact so the Costs view can reject conflicting evidence.
    for (const [label, claims] of [
      ['Morning cards', supplement?.morning],
      ['School care cards', supplement?.school],
      ['Calendar reconnect notices', supplement?.calendarReconnect],
    ] as const) {
      if (
        !claims ||
        (claims.length &&
          (pulseClaims.length + claims.length > pulseDeliveryReadLimit ||
            !proactiveCohortWithinLimit([...pulseClaims, ...claims], scheduled)))
      ) {
        missingKinds.push(label);
      } else {
        pulseClaims.push(...claims);
      }
    }
  }
  return {
    missingKinds,
    publications,
    pulseClaims,
    commitmentClosureCandidates: closure.status === 'fulfilled' ? closure.value.candidates : null,
    weeklyRenewalCandidates:
      briefings.status === 'fulfilled' ? briefings.value.weeklyRenewalCandidates : null,
    weekdayRenewalCandidates:
      briefings.status === 'fulfilled' ? briefings.value.weekdayRenewalCandidates : null,
    weeklyHolidayShippingCandidates:
      briefings.status === 'fulfilled' ? briefings.value.weeklyHolidayShippingCandidates : null,
    weeklyOnCallCandidates:
      briefings.status === 'fulfilled' ? briefings.value.weeklyOnCallCandidates : null,
    weeklyConflictCandidates:
      briefings.status === 'fulfilled' ? briefings.value.weeklyConflictCandidates : null,
    weeklyVehicleCandidates:
      briefings.status === 'fulfilled' ? briefings.value.weeklyVehicleCandidates : null,
    weeklySchoolCandidates:
      briefings.status === 'fulfilled' ? briefings.value.weeklySchoolCandidates : null,
    weeklyBirthdayShippingCandidates:
      briefings.status === 'fulfilled' ? briefings.value.weeklyBirthdayShippingCandidates : null,
    morningSuggestionFeedback:
      briefings.status === 'fulfilled' ? briefings.value.morningSuggestionFeedback : null,
    morningPhoneOutcomes:
      briefings.status === 'fulfilled' ? briefings.value.morningPhoneOutcomes : null,
    pulsePhoneOutcomes: pulse.status === 'fulfilled' ? pulse.value.phoneOutcomes : null,
  };
}
