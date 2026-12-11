import {
  type ConfirmedCareFence,
  canConfirmHouseholdRole,
  confirmedCareIsCurrent,
  type ProfileContact,
  plannedCaregiverSelection,
  profileContactIdentityRevision,
  type SchoolPickupAuthority,
  type SchoolRhythmFence,
  schoolRhythmKey,
  selectedCaregiverSourceCurrent,
  type WeeklyCarePlanFence,
  type WeeklyCarePlanRepository,
  weeklyCarePlanKey,
  weeklyCarePlanRecord,
  weeklyCareSchoolPermissionCurrent,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { readFirestoreHouseholdCalendarInTransaction } from './google-calendar-connections.js';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';

const key = ({ ownerId, childId, weekStart }: WeeklyCarePlanFence) =>
  weeklyCarePlanKey(ownerId, childId, weekStart);

export async function firestoreSchoolCareCurrent(
  tx: Transaction,
  store: InstallationStore,
  input: SchoolRhythmFence,
) {
  const school = await tx.get(
    store.doc('schoolRhythms', schoolRhythmKey(input.ownerId, input.childId)),
  );
  const { base, household } = await readFirestoreHouseholdCalendarInTransaction(
    tx,
    store,
    input.ownerId,
  );
  return (
    school.get('agentId') === input.ownerId &&
    school.get('revision') === input.schoolRevision &&
    weeklyCareSchoolPermissionCurrent(input, decodeRecord(school.get('record')), base, household)
  );
}

export async function firestoreSchoolPickupCurrent(
  tx: Transaction,
  store: InstallationStore,
  ownerId: string,
  input: SchoolPickupAuthority,
) {
  if (input.ownerId !== ownerId || !(await firestoreSchoolCareCurrent(tx, store, input)))
    return false;
  const row = await tx.get(store.doc('contacts', input.childId));
  const contact = decodeRecord<ProfileContact | undefined>(row.data());
  return Boolean(
    contact &&
      contact.id === input.childId &&
      row.updateTime &&
      (row.get('agentId') === undefined || row.get('agentId') === ownerId) &&
      canConfirmHouseholdRole(contact) &&
      contact.name === input.childLabel &&
      profileContactIdentityRevision({
        driver: 'firestore',
        ownerId,
        id: row.id,
        updateTime: { seconds: row.updateTime.seconds, nanoseconds: row.updateTime.nanoseconds },
      }) === input.childRevision,
  );
}

/** Called in the transaction that publishes the answer. */
export async function firestoreWeeklyCareCurrent(
  tx: Transaction,
  store: InstallationStore,
  input: WeeklyCarePlanFence,
  now: Date,
) {
  if (+now >= Date.parse(input.expiresAt) || !(await firestoreSchoolCareCurrent(tx, store, input)))
    return false;
  const row = await tx.get(store.doc('weeklyCarePlans', key(input)));
  const current = weeklyCarePlanRecord.safeParse(decodeRecord(row.get('record')));
  return (
    row.get('agentId') === input.ownerId &&
    row.get('revision') === input.revision &&
    current.success &&
    current.data.days !== null &&
    current.data.revision === input.revision &&
    current.data.ownerId === input.ownerId &&
    current.data.childId === input.childId &&
    current.data.weekStart === input.weekStart &&
    current.data.schoolRevision === input.schoolRevision &&
    current.data.expiresAt === input.expiresAt
  );
}

async function readCaregiverConsent(tx: Transaction, store: InstallationStore, ownerId: string) {
  const row = await tx.get(store.doc('householdCalendarConsentRecords', ownerId));
  return row.get('agentId') === ownerId ? decodeRecord(row.get('state')) : undefined;
}

export async function firestoreCaregiverCoverageCurrent(
  tx: Transaction,
  store: InstallationStore,
  ownerId: string,
  expected: ConfirmedCareFence,
  at: Date,
) {
  return confirmedCareIsCurrent(
    await readCaregiverConsent(tx, store, ownerId),
    ownerId,
    expected,
    at,
  );
}

export function createFirestoreWeeklyCarePlanRepository(
  store: InstallationStore,
): WeeklyCarePlanRepository {
  return {
    async read(ownerId, childId, weekStart) {
      const row = await store
        .doc('weeklyCarePlans', weeklyCarePlanKey(ownerId, childId, weekStart))
        .get();
      if (!row.exists) return null;
      const record = weeklyCarePlanRecord.parse(decodeRecord(row.get('record')));
      if (
        row.get('agentId') !== ownerId ||
        row.get('revision') !== record.revision ||
        record.ownerId !== ownerId ||
        record.childId !== childId ||
        record.weekStart !== weekStart
      )
        throw new Error('Invalid weekly care plan identity');
      return record;
    },
    change(expected, input) {
      const record = weeklyCarePlanRecord.parse(input);
      const id = key(record);
      const ref = store.doc('weeklyCarePlans', id);
      return store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, record.ownerId);
        const owner = await tx.get(store.doc('agents', record.ownerId));
        const prior = await tx.get(ref);
        if (
          owner.get('id') !== record.ownerId ||
          (prior.get('revision') ?? null) !== expected ||
          (prior.exists && prior.get('agentId') !== record.ownerId) ||
          (record.days !== null && !(await firestoreSchoolCareCurrent(tx, store, record)))
        )
          return false;
        const caregiver = plannedCaregiverSelection(record.days);
        if (
          caregiver &&
          !selectedCaregiverSourceCurrent(
            await readCaregiverConsent(tx, store, record.ownerId),
            caregiver,
            store.now(),
          )
        )
          return false;
        tx.set(
          ref,
          encodeRecord({ id, agentId: record.ownerId, revision: record.revision, record }),
        );
        return true;
      });
    },
  };
}
