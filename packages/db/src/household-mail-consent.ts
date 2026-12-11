import {
  emptyHouseholdMailConsent,
  type HouseholdMailConsentRepository,
  householdMailConsent,
} from '@assistant/persistence';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockOutsideErasure } from './household-calendar-consent.js';
import { agents, householdMailConsents as records } from './schema.js';

export function createPostgresHouseholdMailConsentRepository(
  db: Db,
): HouseholdMailConsentRepository {
  return {
    read(ownerId) {
      return db.transaction(async (tx) => {
        await lockOutsideErasure(tx, ownerId);
        const [row] = await tx.select().from(records).where(eq(records.agentId, ownerId));
        return row ? householdMailConsent.parse(row.state) : null;
      });
    },
    replace(ownerId, expected, next) {
      const state = householdMailConsent.parse(next);
      return db.transaction(async (tx) => {
        await lockOutsideErasure(tx, ownerId);
        const written =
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
                    sql`${records.state}->>'epoch' = ${state.epoch}`,
                  ),
                )
                .returning({ id: records.agentId });
        return written.length === 1;
      });
    },
  };
}

/** Called with the owner's exclusive erasure lock held. */
export async function scrubPostgresHouseholdMailConsent(
  tx: Parameters<Parameters<Db['transaction']>[0]>[0],
  ownerId: string,
) {
  const [catalog] = await tx.execute<{ present: boolean }>(
    sql`SELECT to_regclass('public.household_mail_consents') IS NOT NULL AS present`,
  );
  if (!catalog?.present) return;
  const [row] = await tx.select().from(records).where(eq(records.agentId, ownerId));
  if (!row) return;
  const { epoch } = householdMailConsent.parse(row.state);
  await tx
    .update(records)
    .set({ state: emptyHouseholdMailConsent(epoch) })
    .where(eq(records.agentId, ownerId));
}

/** Scrub a quiescent restored installation before admitting the new epoch. */
export async function prepareRestoredHouseholdMailConsent(db: Db, ownerId: string, epoch: string) {
  const state = householdMailConsent.parse(emptyHouseholdMailConsent(epoch));
  await db.transaction(async (tx) => {
    const owners = await tx.select({ id: agents.id }).from(agents).limit(2).for('update');
    if (owners.length !== 1 || owners[0]?.id !== ownerId)
      throw new Error('Mail recovery requires the restored installation owner.');
    await lockOutsideErasure(tx, ownerId);
    const [prior] = await tx
      .select({ epoch: sql<string | null>`${records.state}->>'epoch'` })
      .from(records)
      .where(eq(records.agentId, ownerId));
    if (prior?.epoch === epoch) throw new Error('Recovery requires a fresh mail epoch.');
    await tx
      .insert(records)
      .values({ agentId: ownerId, state })
      .onConflictDoUpdate({ target: records.agentId, set: { state } });
  });
}
