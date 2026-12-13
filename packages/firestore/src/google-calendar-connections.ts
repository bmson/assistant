import {
  applyCalendarDigestObservation,
  type CalendarDigestRead,
  calendarDigestAuthority,
  createGoogleCalendarConnectionRepository,
  emptyGoogleCalendarConnection,
  type GoogleCalendarConnectionRepository,
  googleCalendarConnectionAfterMigration,
  householdAttributionAfterRestore,
  householdCalendarChoicesAfterRestore,
  parseGoogleCalendarConnection,
  type Records,
  readHouseholdCalendarSettings,
  sameCalendarDigestAuthority,
  splitHouseholdAttribution,
  withHouseholdAttribution,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { privacyErasureGeneration } from './privacy-erasure.js';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';

export function createFirestoreGoogleCalendarConnectionRepository(
  store: InstallationStore,
  digestEnabled = false,
): GoogleCalendarConnectionRepository {
  const digestRef = (ownerId: string) => store.doc('calendarChangeDigests', ownerId);
  const connectionRepository = createGoogleCalendarConnectionRepository({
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
          if (selection) {
            if (digestEnabled) tx.delete(digestRef(ownerId));
            tx.set(householdRef, encodeRecord({ agentId: ownerId, settings: selection }));
          }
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
        const previousAuthority = calendarDigestAuthority(prior);
        const authority = calendarDigestAuthority({ ...state, household });
        if (
          digestEnabled &&
          previousAuthority &&
          (!authority || !sameCalendarDigestAuthority(previousAuthority, authority))
        )
          tx.delete(digestRef(ownerId));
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

  if (!digestEnabled) return connectionRepository;

  return {
    ...connectionRepository,
    readCalendarDigest: (ownerId) =>
      store.db.runTransaction((tx) => readFirestoreCalendarDigest(tx, store, ownerId)),
    commitCalendarDigest: (ownerId, input) =>
      store.db.runTransaction(async (tx) => {
        const { authority, erasureFence, row } = await readDigestContext(tx, store, ownerId);
        if (
          erasureFence !== input.erasureFence ||
          !sameCalendarDigestAuthority(authority, input.authority)
        )
          return false;
        if (row && row.observedAt.getTime() > input.observedAt) return false;
        const previous =
          row && sameCalendarDigestAuthority(row.authority, input.authority)
            ? row.state
            : { baseline: [], changes: [] };
        const state = applyCalendarDigestObservation(previous, input);
        tx.set(
          digestRef(ownerId),
          encodeRecord({
            agentId: ownerId,
            state,
            authority: input.authority,
            observedAt: new Date(input.observedAt),
          }),
        );
        return true;
      }),
  };
}

async function readDigestContext(tx: Transaction, store: InstallationStore, ownerId: string) {
  const [connection, settings, digest, erasure] = await tx.getAll(
    store.doc('googleCalendarConnections', ownerId),
    store.doc('googleHouseholdCalendarChoices', ownerId),
    store.doc('calendarChangeDigests', ownerId),
    store.doc('privacyErasureJobs', ownerId),
  );
  if (!erasure) throw new Error('Missing privacy erasure snapshot');
  const erasureFence = privacyErasureGeneration(erasure, ownerId);
  const authority = calendarDigestAuthority(
    connection?.exists ? readState(connection.data(), settings?.data(), ownerId) : null,
  );
  const row = decodeRecord<Records['calendarChangeDigests'] | undefined>(digest?.data());
  if (row && row.agentId !== ownerId) throw new Error('Calendar digest owner mismatch');
  return { authority, erasureFence, row };
}

export async function readFirestoreCalendarDigest(
  tx: Transaction,
  store: InstallationStore,
  ownerId: string,
): Promise<CalendarDigestRead | null> {
  const { authority, erasureFence, row } = await readDigestContext(tx, store, ownerId);
  if (!authority) return null;
  if (!row || !sameCalendarDigestAuthority(row.authority, authority)) {
    return { authority, erasureFence, state: { baseline: [], changes: [] } };
  }
  return { authority, erasureFence, state: row.state, observedAt: row.observedAt.getTime() };
}

export async function readFirestoreEncounterCalendar(
  tx: Transaction,
  store: InstallationStore,
  ownerId: string,
) {
  const [connection, settings] = await tx.getAll(
    store.doc('googleCalendarConnections', ownerId),
    store.doc('googleHouseholdCalendarChoices', ownerId),
  );
  return connection?.exists ? readState(connection.data(), settings?.data(), ownerId) : null;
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
    const settingsRef = store.doc('googleHouseholdCalendarChoices', ownerId);
    const [owner, extension, choices] = await tx.getAll(connection, attribution, settingsRef);
    if (!owner?.exists) return;
    if (owner.get('agentId') !== ownerId) throw new Error('Google Calendar owner mismatch');
    if (choices?.exists) {
      if (choices.get('agentId') !== ownerId) throw new Error('Household Calendar owner mismatch');
      const settings = householdCalendarChoicesAfterRestore(choices.get('settings'));
      if (settings) tx.update(settingsRef, encodeRecord({ settings }));
    }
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
