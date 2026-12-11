import {
  googleCalendarConnectionAfterMigration,
  householdAttributionAfterRestore,
  householdCalendarChoicesAfterRestore,
} from '@assistant/persistence';
import { eq, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import {
  googleCalendarConnections,
  googleHouseholdAttribution,
  googleHouseholdCalendarChoices,
} from './schema.js';

/** Run on a quiescent restored database before admitting Calendar traffic. */
export async function prepareRestoredHouseholdAttribution(db: Db, ownerId: string) {
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`assistant:google-calendar:${ownerId}`}, 0))`,
    );
    const [owner] = await tx
      .select({ state: googleCalendarConnections.state })
      .from(googleCalendarConnections)
      .where(eq(googleCalendarConnections.agentId, ownerId));
    if (!owner) return;
    const [choices] = await tx
      .select({ settings: googleHouseholdCalendarChoices.settings })
      .from(googleHouseholdCalendarChoices)
      .where(eq(googleHouseholdCalendarChoices.agentId, ownerId));
    const restoredChoices = choices && householdCalendarChoicesAfterRestore(choices.settings);
    if (restoredChoices) {
      await tx
        .update(googleHouseholdCalendarChoices)
        .set({ settings: restoredChoices })
        .where(eq(googleHouseholdCalendarChoices.agentId, ownerId));
    }
    const [extension] = await tx
      .select({ settings: googleHouseholdAttribution.settings })
      .from(googleHouseholdAttribution)
      .where(eq(googleHouseholdAttribution.agentId, ownerId));
    if (extension) {
      await tx
        .update(googleHouseholdAttribution)
        .set({ settings: householdAttributionAfterRestore(extension.settings, ownerId) })
        .where(eq(googleHouseholdAttribution.agentId, ownerId));
    }
    await tx
      .update(googleCalendarConnections)
      .set({ state: googleCalendarConnectionAfterMigration(owner.state, ownerId) })
      .where(eq(googleCalendarConnections.agentId, ownerId));
  });
}
