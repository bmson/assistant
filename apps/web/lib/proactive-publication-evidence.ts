import { firestoreBriefingCostPublications, type InstallationStore } from '@assistant/firestore';
import { firestorePulseCostPublications } from '@assistant/firestore/pulse-cost-publications';
import { firestoreReminderCostPublications } from '@assistant/firestore/reminder-cost-publications';

export async function readFirestoreProactivePublicationEvidence(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
) {
  const [briefings, reminders, pulse] = await Promise.allSettled([
    firestoreBriefingCostPublications(store)(agentId, asOf),
    firestoreReminderCostPublications(store, agentId, asOf),
    firestorePulseCostPublications(store, agentId, asOf),
  ]);
  const missingKinds: string[] = [];
  if (briefings.status === 'rejected') missingKinds.push('Briefings');
  if (reminders.status === 'rejected') missingKinds.push('Scheduled reminders');
  if (pulse.status === 'rejected') missingKinds.push('Pulse and monthly renewals');
  return {
    missingKinds,
    publications:
      missingKinds.length === 3
        ? null
        : [
            ...(briefings.status === 'fulfilled' ? briefings.value : []),
            ...(reminders.status === 'fulfilled' ? reminders.value : []),
            ...(pulse.status === 'fulfilled' ? pulse.value.publications : []),
          ],
    pulseClaims: pulse.status === 'fulfilled' ? pulse.value.claims : [],
  };
}
