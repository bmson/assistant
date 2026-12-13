import { firestoreBriefingCostPublications, type InstallationStore } from '@assistant/firestore';
import { firestoreCuriosityCostPublications } from '@assistant/firestore/curiosity-cost-publications';
import { firestorePulseCostPublications } from '@assistant/firestore/pulse-cost-publications';
import { firestoreReminderCostPublications } from '@assistant/firestore/reminder-cost-publications';

export async function readFirestoreProactivePublicationEvidence(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
) {
  const [briefings, reminders, pulse, curiosity] = await Promise.allSettled([
    firestoreBriefingCostPublications(store)(agentId, asOf),
    firestoreReminderCostPublications(store, agentId, asOf),
    firestorePulseCostPublications(store, agentId, asOf),
    firestoreCuriosityCostPublications(store, agentId, asOf),
  ]);
  const missingKinds: string[] = [];
  if (briefings.status === 'rejected') missingKinds.push('Briefings');
  if (reminders.status === 'rejected') missingKinds.push('Scheduled reminders');
  if (pulse.status === 'rejected') missingKinds.push('Pulse, recovery and monthly renewals');
  if (curiosity.status === 'rejected') missingKinds.push('Curiosity questions');
  return {
    missingKinds,
    publications:
      missingKinds.length === 4
        ? null
        : [
            ...(briefings.status === 'fulfilled' ? briefings.value : []),
            ...(reminders.status === 'fulfilled' ? reminders.value : []),
            ...(pulse.status === 'fulfilled' ? pulse.value.publications : []),
            ...(curiosity.status === 'fulfilled' ? curiosity.value : []),
          ],
    pulseClaims: pulse.status === 'fulfilled' ? pulse.value.claims : [],
  };
}
