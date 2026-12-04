import {
  createGoogleCalendarConnectionRepository,
  emptyGoogleCalendarConnection,
  type GoogleCalendarConnectionRepository,
  googleCalendarConnectionAfterMigration,
  householdAttributionAfterRestore,
  parseGoogleCalendarConnection,
  readHouseholdCalendarSettings,
  splitHouseholdAttribution,
  withHouseholdAttribution,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';

export function createFirestoreGoogleCalendarConnectionRepository(
  store: InstallationStore,
): GoogleCalendarConnectionRepository {
  return createGoogleCalendarConnectionRepository({
    async read(ownerId) {
      const [doc, settings] = await store.db.getAll(
        store.doc('googleCalendarConnections', ownerId),
        store.doc('googleHouseholdCalendarChoices', ownerId),
      );
      return doc?.exists ? readState(doc.data(), settings?.data(), ownerId) : null;
    },
    async readHousehold(ownerId) {
      const [doc, settings, extension] = await store.db.getAll(
        store.doc('googleCalendarConnections', ownerId),
        store.doc('googleHouseholdCalendarChoices', ownerId),
        store.doc('googleHouseholdAttribution', ownerId),
      );
      if (!doc?.exists) return null;
      return withHouseholdAttribution(
        readState(doc.data(), settings?.data(), ownerId),
        extensionSettings(extension?.data(), ownerId),
      );
    },
    updateHousehold: (ownerId, change) =>
      store.db.runTransaction(async (tx) => {
        const ref = store.doc('googleCalendarConnections', ownerId);
        const householdRef = store.doc('googleHouseholdCalendarChoices', ownerId);
        const extensionRef = store.doc('googleHouseholdAttribution', ownerId);
        const [doc, settingsDoc, extensionDoc] = await tx.getAll(ref, householdRef, extensionRef);
        const base = doc?.exists
          ? readState(doc.data(), settingsDoc?.data(), ownerId)
          : emptyGoogleCalendarConnection(ownerId);
        const prior = withHouseholdAttribution(
          base,
          extensionSettings(extensionDoc?.data(), ownerId),
        );
        const { state, result } = change(prior);
        if (state.household && state.household !== prior.household) {
          const { selection, attribution } = splitHouseholdAttribution(base, state.household);
          if (selection)
            tx.set(householdRef, encodeRecord({ agentId: ownerId, settings: selection }));
          tx.set(extensionRef, encodeRecord({ agentId: ownerId, settings: attribution }));
        }
        return result;
      }),
    update: (ownerId, change) =>
      store.db.runTransaction(async (tx) => {
        const ref = store.doc('googleCalendarConnections', ownerId);
        const householdRef = store.doc('googleHouseholdCalendarChoices', ownerId);
        const [doc, settingsDoc] = await tx.getAll(ref, householdRef);
        const prior = doc?.exists ? readState(doc.data(), settingsDoc?.data(), ownerId) : null;
        const {
          state: { household, ...state },
          result,
        } = change(prior ?? emptyGoogleCalendarConnection(ownerId));
        tx.set(
          ref,
          encodeRecord({
            agentId: ownerId,
            state: parseGoogleCalendarConnection(state, ownerId),
            updatedAt: store.now(),
          }),
        );
        if (
          household &&
          state.connection &&
          (prior?.household !== household || prior.connection?.id !== state.connection.id)
        ) {
          tx.set(
            householdRef,
            encodeRecord({
              agentId: ownerId,
              settings: { ...household, connectionId: state.connection.id },
            }),
          );
        } else if (!state.connection && settingsDoc?.exists) {
          tx.delete(householdRef);
        }
        return result;
      }),
  });
}

function readState(value: unknown, settingsValue: unknown, ownerId: string) {
  const row = decodeRecord<{ agentId?: unknown; state?: unknown }>(value);
  if (row?.agentId !== ownerId) throw new Error('Google Calendar owner mismatch');
  const state = parseGoogleCalendarConnection(row.state, ownerId);
  const settings = decodeRecord<{ agentId?: unknown; settings?: unknown }>(settingsValue);
  if (settings && settings.agentId !== ownerId)
    throw new Error('Household Calendar owner mismatch');
  const household = readHouseholdCalendarSettings(settings?.settings, state.connection?.id);
  return { ...state, ...(household ? { household } : {}) };
}

function extensionSettings(value: unknown, ownerId: string) {
  const row = decodeRecord<{ agentId?: unknown; settings?: unknown }>(value);
  return row?.agentId === ownerId ? row.settings : undefined;
}

/** Run on a quiescent raw snapshot restore before admitting Calendar traffic. */
export async function prepareRestoredFirestoreHouseholdAttribution(
  store: InstallationStore,
  ownerId: string,
) {
  await store.db.runTransaction(async (tx) => {
    const connection = store.doc('googleCalendarConnections', ownerId);
    const attribution = store.doc('googleHouseholdAttribution', ownerId);
    const [owner, extension] = await tx.getAll(connection, attribution);
    if (!owner?.exists) return;
    if (owner.get('agentId') !== ownerId) throw new Error('Google Calendar owner mismatch');
    if (extension?.exists) {
      const settings = extensionSettings(extension.data(), ownerId);
      tx.update(
        attribution,
        encodeRecord({
          settings: householdAttributionAfterRestore(settings, ownerId),
        }),
      );
    }
    tx.update(
      connection,
      encodeRecord({
        state: googleCalendarConnectionAfterMigration(owner.get('state'), ownerId),
      }),
    );
  });
}

export async function readFirestoreHouseholdCalendarInTransaction(
  tx: Transaction,
  store: InstallationStore,
  ownerId: string,
) {
  const [doc, settings, extension] = await tx.getAll(
    store.doc('googleCalendarConnections', ownerId),
    store.doc('googleHouseholdCalendarChoices', ownerId),
    store.doc('googleHouseholdAttribution', ownerId),
  );
  const base = doc?.exists ? readState(doc.data(), settings?.data(), ownerId) : null;
  const household =
    base && withHouseholdAttribution(base, extensionSettings(extension?.data(), ownerId));
  return { base, household };
}
