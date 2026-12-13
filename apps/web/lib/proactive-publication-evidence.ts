import { firestoreBriefingCostPublications, type InstallationStore } from '@assistant/firestore';
import { firestoreApplicationNoticeCostPublications } from '@assistant/firestore/application-notice-cost-publications';
import { firestoreCuriosityCostPublications } from '@assistant/firestore/curiosity-cost-publications';
import { firestorePulseCostPublications } from '@assistant/firestore/pulse-cost-publications';
import { firestoreReminderCostPublications } from '@assistant/firestore/reminder-cost-publications';

export async function readFirestoreProactivePublicationEvidence(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
) {
  const [briefings, reminders, pulse, curiosity, applicationResults] = await Promise.allSettled([
    firestoreBriefingCostPublications(store)(agentId, asOf),
    firestoreReminderCostPublications(store, agentId, asOf),
    firestorePulseCostPublications(store, agentId, asOf),
    firestoreCuriosityCostPublications(store, agentId, asOf),
    firestoreApplicationNoticeCostPublications(store, agentId, asOf),
  ]);
  const missingKinds: string[] = [];
  if (briefings.status === 'rejected') missingKinds.push('Briefings');
  if (reminders.status === 'rejected') missingKinds.push('Scheduled reminders');
  if (pulse.status === 'rejected') missingKinds.push('Pulse, recovery and monthly renewals');
  if (curiosity.status === 'rejected') missingKinds.push('Curiosity questions');
  if (applicationResults.status === 'rejected')
    missingKinds.push('Application confirmation results');
  return {
    missingKinds,
    publications:
      missingKinds.length === 5
        ? null
        : [
            ...(briefings.status === 'fulfilled' ? briefings.value : []),
            ...(reminders.status === 'fulfilled' ? reminders.value : []),
            ...(pulse.status === 'fulfilled' ? pulse.value.publications : []),
            ...(curiosity.status === 'fulfilled' ? curiosity.value : []),
            ...(applicationResults.status === 'fulfilled' ? applicationResults.value : []),
          ],
    pulseClaims: pulse.status === 'fulfilled' ? pulse.value.claims : [],
  };
}
