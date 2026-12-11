import {
  type ConfirmedCareFence,
  canConfirmHouseholdRole,
  confirmedCareIsCurrent,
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
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { readLockedPostgresHouseholdCalendar } from './google-calendar-connection-repository.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { contacts, householdCalendarConsents, schoolRhythms, weeklyCarePlans } from './schema.js';

const key = ({ ownerId, childId, weekStart }: WeeklyCarePlanFence) =>
  weeklyCarePlanKey(ownerId, childId, weekStart);

export async function postgresSchoolCareCurrent(db: Db, input: SchoolRhythmFence) {
  const { base, household } = await readLockedPostgresHouseholdCalendar(db, input.ownerId);
  const [school] = await db
    .select({ revision: schoolRhythms.revision, record: schoolRhythms.record })
    .from(schoolRhythms)
    .where(
      and(
        eq(schoolRhythms.id, schoolRhythmKey(input.ownerId, input.childId)),
        eq(schoolRhythms.agentId, input.ownerId),
      ),
    )
    .for('share');
  return (
    school?.revision === input.schoolRevision &&
    weeklyCareSchoolPermissionCurrent(input, school.record, base, household)
  );
}

export async function postgresSchoolPickupCurrent(
  db: Db,
  ownerId: string,
  input: SchoolPickupAuthority,
) {
  if (input.ownerId !== ownerId || !(await postgresSchoolCareCurrent(db, input))) return false;
  const [row] = await db
    .select({
      contact: contacts,
      native: sql<Record<string, unknown>>`to_jsonb(${contacts})`,
    })
    .from(contacts)
    .where(eq(contacts.id, input.childId))
    .for('share');
  return Boolean(
    row &&
      canConfirmHouseholdRole(row.contact) &&
      row.contact.name === input.childLabel &&
      profileContactIdentityRevision({ driver: 'postgres', ownerId, native: row.native }) ===
        input.childRevision,
  );
}

/** Called in the transaction that publishes the answer. */
export async function postgresWeeklyCareCurrent(db: Db, input: WeeklyCarePlanFence, now: Date) {
  if (+now >= Date.parse(input.expiresAt) || !(await postgresSchoolCareCurrent(db, input)))
    return false;
  const [row] = await db
    .select()
    .from(weeklyCarePlans)
    .where(and(eq(weeklyCarePlans.id, key(input)), eq(weeklyCarePlans.agentId, input.ownerId)))
    .for('share');
  const current = weeklyCarePlanRecord.safeParse(row?.record);
  return (
    row?.revision === input.revision &&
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

async function readLockedCaregiverConsent(db: Db, ownerId: string) {
  const [row] = await db
    .select({ state: householdCalendarConsents.state })
    .from(householdCalendarConsents)
    .where(eq(householdCalendarConsents.agentId, ownerId))
    .for('share');
  return row?.state;
}

export async function postgresCaregiverCoverageCurrent(
  db: Db,
  ownerId: string,
  expected: ConfirmedCareFence,
  at: Date,
) {
  return confirmedCareIsCurrent(
    await readLockedCaregiverConsent(db, ownerId),
    ownerId,
    expected,
    at,
  );
}

export function createPostgresWeeklyCarePlanRepository(db: Db): WeeklyCarePlanRepository {
  return {
    async read(ownerId, childId, weekStart) {
      const [row] = await db
        .select()
        .from(weeklyCarePlans)
        .where(
          and(
            eq(weeklyCarePlans.id, weeklyCarePlanKey(ownerId, childId, weekStart)),
            eq(weeklyCarePlans.agentId, ownerId),
          ),
        );
      if (!row) return null;
      const record = weeklyCarePlanRecord.parse(row.record);
      if (
        record.revision !== row.revision ||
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
      return db.transaction(async (tx) => {
        await lockPostgresPrivacyObservationFence(tx, record.ownerId);
        if (record.days !== null && !(await postgresSchoolCareCurrent(tx as unknown as Db, record)))
          return false;
        const caregiver = plannedCaregiverSelection(record.days);
        if (
          caregiver &&
          !selectedCaregiverSourceCurrent(
            await readLockedCaregiverConsent(tx as unknown as Db, record.ownerId),
            caregiver,
            new Date(),
          )
        )
          return false;
        const rows =
          expected === null
            ? await tx
                .insert(weeklyCarePlans)
                .values({ id, agentId: record.ownerId, revision: record.revision, record })
                .onConflictDoNothing()
                .returning({ id: weeklyCarePlans.id })
            : await tx
                .update(weeklyCarePlans)
                .set({ record, revision: record.revision })
                .where(
                  and(
                    eq(weeklyCarePlans.id, id),
                    eq(weeklyCarePlans.agentId, record.ownerId),
                    eq(weeklyCarePlans.revision, expected),
                  ),
                )
                .returning({ id: weeklyCarePlans.id });
        return rows.length === 1;
      });
    },
  };
}
