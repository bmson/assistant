import {
  type ConfirmedCareFence,
  confirmedCareIsCurrent,
  erasedHouseholdCalendarConsent,
  type HouseholdCalendarConsentRepository,
  householdCalendarConsent,
} from '@assistant/persistence';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { agents, maintenanceCursors, householdCalendarConsents as records } from './schema.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export async function lockOutsideErasure(tx: Tx, ownerId: string) {
  const [owner] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.id, ownerId))
    .for('share');
  if (!owner) throw new Error('The Calendar owner is unavailable.');
  const [erasure] = await tx
    .select({ name: maintenanceCursors.name })
    .from(maintenanceCursors)
    .where(eq(maintenanceCursors.name, `privacy-erasure-active:${ownerId}`));
  if (erasure) throw new Error('Privacy erasure is in progress.');
}

/** Runs under the owner's exclusive erasure lock. Older schemas have no G4 table. */
export async function resetPostgresHouseholdCalendarConsent(
  tx: Tx,
  ownerId: string,
  recoveryEpoch?: string,
) {
  const [catalog] = await tx.execute<{ present: boolean; preview: boolean }>(
    sql`select to_regclass('public.household_calendar_consents') is not null as present,
      to_regclass('assistant_preview.household_calendar_consents') is not null as preview`,
  );
  if (recoveryEpoch && !catalog?.present) throw new Error('G4 requires PostgreSQL schema 149.');
  const prior = catalog?.present ? await readState(tx, ownerId) : null;
  if (recoveryEpoch && prior?.recoveryEpoch === recoveryEpoch)
    throw new Error('Recovery requires a fresh Calendar epoch.');
  const state = householdCalendarConsent.parse(
    erasedHouseholdCalendarConsent(recoveryEpoch ?? prior?.recoveryEpoch),
  );
  if (catalog?.present)
    await tx
      .insert(records)
      .values({ agentId: ownerId, state })
      .onConflictDoUpdate({ target: records.agentId, set: { state } });
  if (catalog?.preview)
    await tx.execute(sql`update assistant_preview.household_calendar_consents
      set state = ${JSON.stringify(state)}::jsonb where agent_id = ${ownerId}`);
}

export async function prepareRestoredHouseholdCalendarConsent(
  db: Db,
  ownerId: string,
  recoveryEpoch: string,
) {
  await db.transaction(async (tx) => {
    const owners = await tx.select({ id: agents.id }).from(agents).limit(2).for('update');
    if (owners.length !== 1 || owners[0]?.id !== ownerId)
      throw new Error('The Calendar owner is unavailable.');
    await lockOutsideErasure(tx, ownerId);
    await resetPostgresHouseholdCalendarConsent(tx, ownerId, recoveryEpoch);
  });
}

async function readState(tx: Tx, ownerId: string) {
  const [row] = await tx.select().from(records).where(eq(records.agentId, ownerId));
  return row ? householdCalendarConsent.parse(row.state) : null;
}

export async function postgresConfirmedCareCurrent(
  tx: Tx,
  ownerId: string,
  fence: ConfirmedCareFence,
  now = () => new Date(),
): Promise<boolean> {
  await lockOutsideErasure(tx, ownerId);
  const [row] = await tx
    .select({ state: records.state })
    .from(records)
    .where(eq(records.agentId, ownerId))
    .for('share');
  return confirmedCareIsCurrent(row?.state, ownerId, fence, now());
}

export function createPostgresHouseholdCalendarConsentRepository(
  db: Db,
  recoveryEpoch?: string,
): HouseholdCalendarConsentRepository {
  return {
    read(ownerId) {
      return db.transaction(async (tx) => {
        await lockOutsideErasure(tx, ownerId);
        const state = await readState(tx, ownerId);
        if ((state?.recoveryEpoch ?? undefined) !== recoveryEpoch)
          throw new Error('Calendar recovery is not confirmed.');
        return state;
      });
    },
    replace(ownerId, expected, next) {
      const state = householdCalendarConsent.parse({ ...next, recoveryEpoch });
      return db.transaction(async (tx) => {
        await lockOutsideErasure(tx, ownerId);
        if (recoveryEpoch && expected === null) return false;
        const rows =
          expected === null
            ? await tx
                .insert(records)
                .values({ agentId: ownerId, state })
                .onConflictDoNothing()
                .returning({ id: records.agentId })
            : await tx
                .update(records)
                .set({ state })
                .where(
                  and(
                    eq(records.agentId, ownerId),
                    sql`${records.state}->>'revision' = ${expected}`,
                    recoveryEpoch
                      ? sql`${records.state}->>'recoveryEpoch' = ${recoveryEpoch}`
                      : sql`${records.state}->>'recoveryEpoch' IS NULL`,
                  ),
                )
                .returning({ id: records.agentId });
        return rows.length === 1;
      });
    },
  };
}
