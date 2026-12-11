import { type DerivedHealthRepository, derivedHealthRecord } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { derivedHealth, notificationPrefs } from './schema.js';

export function postgresDerivedHealth(db: Db): DerivedHealthRepository {
  return {
    transact: (ownerId, observe, options) =>
      db.transaction(async (tx) => {
        const generation = await lockPostgresPrivacyObservationFence(tx, ownerId);
        const [row] = await tx
          .select()
          .from(derivedHealth)
          .where(eq(derivedHealth.agentId, ownerId));
        const [prefs] = options?.readShortNightPreference
          ? await tx
              .select({ enabled: notificationPrefs.shortNightEnabled })
              .from(notificationPrefs)
              .where(eq(notificationPrefs.agentId, ownerId))
              .for('share')
          : [];
        const { result, next } = observe(
          row ? derivedHealthRecord.parse(row.state) : null,
          generation,
          prefs?.enabled === true,
        );
        if (next) {
          await tx
            .insert(derivedHealth)
            .values({ agentId: ownerId, state: next })
            .onConflictDoUpdate({ target: derivedHealth.agentId, set: { state: next } });
        } else if (next === null && row) {
          await tx.delete(derivedHealth).where(eq(derivedHealth.agentId, ownerId));
        }
        return result;
      }),
  };
}
