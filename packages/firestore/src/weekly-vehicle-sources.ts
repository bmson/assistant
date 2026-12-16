import {
  parseSignal,
  type Records,
  type VehicleServiceSignal,
  vehicleCycleCards,
  vehicleSourceMatches,
  type WeeklyVehicleCandidate,
} from '@assistant/persistence';
import type { QueryDocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

export function parseFirestoreVehicleCycles(
  docs: readonly QueryDocumentSnapshot[],
): { candidates: WeeklyVehicleCandidate[]; incomplete: boolean } | null {
  const events: VehicleServiceSignal[] = [];
  const invalidCycles = new Set<string>();
  for (const doc of docs) {
    try {
      const event = parseSignal(decodeRecord(doc.data()));
      if (event.kind === 'vehicle-service' && documentKey(event.id) === doc.id) {
        events.push(event);
        continue;
      }
    } catch {
      // An invalid revision cannot expose an earlier reminder in the same cycle.
    }
    const cycle = doc.get('cycleIdentity');
    if (typeof cycle !== 'string' || !/^[a-f0-9]{64}$/u.test(cycle)) return null;
    invalidCycles.add(cycle);
  }
  const candidates = vehicleCycleCards(
    events.filter(({ cycleIdentity }) => !invalidCycles.has(cycleIdentity)),
  );
  return { candidates, incomplete: invalidCycles.size > 0 };
}

export async function readFirestoreVehicleSource(
  store: InstallationStore,
  tx: Transaction,
  signal: VehicleServiceSignal,
) {
  const sourceId = signal.sourceRefs[0].id;
  const rows = await tx.get(
    store
      .collection('emailIngest')
      .where('agentId', '==', signal.agentId)
      .where('admittedSourceId', '==', sourceId)
      .limit(2),
  );
  const row = rows.size === 1 ? rows.docs[0] : undefined;
  if (!row) return false;
  const ingest = decodeRecord<Records['emailIngest']>(row.data());
  const kind = ingest.admittedSourceKind;
  if (
    (kind !== 'message' && kind !== 'automated_source') ||
    !ingest.id ||
    row.id !== documentKey(ingest.id) ||
    !ingest.providerMessageId ||
    ingest.channelMessageId !== `gmail:${ingest.providerMessageId}`
  )
    return false;
  const source = await tx.get(
    store.doc(kind === 'message' ? 'messages' : 'emailObserverSources', sourceId),
  );
  if (
    source.get('id') !== sourceId ||
    source.get('channelMessageId') !== ingest.channelMessageId ||
    source.get('hiddenAt') != null
  )
    return false;
  if (kind === 'message') {
    const conversationId = source.get('conversationId');
    if (typeof conversationId !== 'string' || !conversationId) return false;
    const conversation = await tx.get(store.doc('conversations', conversationId));
    if (conversation.get('id') !== conversationId || conversation.get('agentId') !== signal.agentId)
      return false;
  } else if (source.get('agentId') !== signal.agentId) return false;
  const body = source.get(kind === 'message' ? 'text' : 'body');
  return typeof body === 'string' && vehicleSourceMatches(signal, ingest, body);
}
