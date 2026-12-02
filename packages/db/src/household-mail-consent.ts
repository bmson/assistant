import {
  emptyHouseholdMailConsent,
  type HouseholdMailConsentRepository,
  householdMailConsent,
} from '@assistant/persistence';
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockOutsideErasure } from './household-calendar-consent.js';
import { householdMailConsents as records } from './schema.js';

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
