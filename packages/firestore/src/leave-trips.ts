import {
  isPulseKindDisabled,
  type LeaveTripPlan,
  type LeaveTripRepository,
  leaveTripCalendarCurrent,
  leaveTripPlaces,
  leaveTripRecord,
  matchesLeaveTripPush,
  parseGoogleCalendarConnection,
  readHouseholdCalendarSettings,
  savedPlaceRecord,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { privacyErasureGeneration, privacyErasureIsActive } from './privacy-erasure.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

export async function readFirestoreLeaveTrip(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
) {
  const row = await tx.get(store.doc('leaveTrips', agentId));
  if (!row.exists) return null;
  const record = leaveTripRecord.parse(row.data());
  if (record.agentId !== agentId) throw new Error('Leave trip identity mismatch');
  return record;
}

export async function firestoreLeaveTripAuthority(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  plan: LeaveTripPlan,
) {
  const [connection, choices] = await tx.getAll(
    store.doc('googleCalendarConnections', agentId),
    store.doc('googleHouseholdCalendarChoices', agentId),
  );
  if (connection?.get('agentId') !== agentId || choices?.get('agentId') !== agentId) return false;
  const state = parseGoogleCalendarConnection(decodeRecord(connection.get('state')), agentId);
  const household = readHouseholdCalendarSettings(
    decodeRecord(choices.get('settings')),
    state.connection?.id,
  );
  if (!leaveTripCalendarCurrent(plan, { ...state, household }, agentId)) return false;

  const rows = await tx.get(store.collection('savedPlaces').where('agentId', '==', agentId));
  return !!leaveTripPlaces(
    plan,
    rows.docs.flatMap((doc) => {
      const { agentId: owner, id, revision, details } = savedPlaceRecord.parse(doc.data());
      if (owner !== agentId || doc.id !== documentKey(id))
        throw new Error('Saved place identity mismatch');
      return details ? [{ id, revision, details }] : [];
    }),
  );
}

export async function firestoreEveningTravelRatingCurrent(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  grantId: string,
) {
  const erasure = await tx.get(store.doc('privacyErasureJobs', agentId));
  if (
    erasure.exists &&
    (erasure.get('agentId') !== agentId || privacyErasureIsActive(erasure.get('status')))
  )
    return false;
  const current = await readFirestoreLeaveTrip(store, tx, agentId);
  return Boolean(
    current &&
      current.plan.grantId === grantId &&
      ['checking', 'scheduled', 'held', 'missed', 'published'].includes(current.status) &&
      (await firestoreLeaveTripAuthority(store, tx, agentId, current.plan)),
  );
}

export async function firestoreLeaveAlertsEnabled(
  store: InstallationStore,
  agentId: string,
  tx?: Transaction,
) {
  const ref = store.doc('notificationPrefs', agentId);
  const row = await (tx ? tx.get(ref) : ref.get());
  return (
    !row.exists ||
    (row.get('agentId') === agentId &&
      !isPulseKindDisabled('event-lead', false, row.get('disabledPulseKinds')))
  );
}

export function createFirestoreLeaveTripRepository(store: InstallationStore): LeaveTripRepository {
  return {
    alertsEnabled: (agentId) => firestoreLeaveAlertsEnabled(store, agentId),
    deliveryRecord: (agentId, deliveryKey) =>
      store.db.runTransaction(
        async (tx) => {
          const [owner, erasure] = await tx.getAll(
            store.doc('agents', agentId),
            store.doc('privacyErasureJobs', agentId),
          );
          if (owner?.get('id') !== agentId || !erasure) return null;
          privacyErasureGeneration(erasure, agentId);
          const record = await readFirestoreLeaveTrip(store, tx, agentId);
          return matchesLeaveTripPush(record, deliveryKey) &&
            (await firestoreLeaveAlertsEnabled(store, agentId, tx)) &&
            (await firestoreLeaveTripAuthority(store, tx, agentId, record.plan))
            ? record
            : null;
        },
        { readOnly: true },
      ),
    read: (agentId) =>
      store.db.runTransaction(
        async (tx) => {
          const [owner, erasure] = await tx.getAll(
            store.doc('agents', agentId),
            store.doc('privacyErasureJobs', agentId),
          );
          if (owner?.get('id') !== agentId || !erasure)
            throw new Error('Leave trip owner unavailable');
          return {
            generation: privacyErasureGeneration(erasure, agentId),
            record: await readFirestoreLeaveTrip(store, tx, agentId),
          };
        },
        { readOnly: true },
      ),
    change(input) {
      const { generation, requireAuthority } = input;
      const record = leaveTripRecord.parse(input.record);
      const { agentId } = record;
      return store.db.runTransaction(async (tx) => {
        const [owner, erasure] = await tx.getAll(
          store.doc('agents', agentId),
          store.doc('privacyErasureJobs', agentId),
        );
        if (
          owner?.get('id') !== agentId ||
          !erasure ||
          privacyErasureGeneration(erasure, agentId) !== generation
        )
          return false;
        const current = await readFirestoreLeaveTrip(store, tx, agentId);
        if (
          'expectedRevision' in input
            ? (current?.revision ?? null) !== input.expectedRevision
            : (current?.plan.grantId ?? null) !== input.expectedGrantId
        )
          return false;
        if (
          requireAuthority &&
          !(await firestoreLeaveTripAuthority(store, tx, agentId, record.plan))
        )
          return false;
        tx.set(store.doc('leaveTrips', agentId), record);
        return true;
      });
    },
  };
}
