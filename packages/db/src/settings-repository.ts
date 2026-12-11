import {
  mergePulseKindChanges,
  type NotificationPreferenceSettings,
  readDisabledPulseKinds,
  type SettingsRepository,
} from '@assistant/persistence';
import { and, asc, eq, gte, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { agents, notificationPrefs, proactivePings } from './schema.js';

export function createPostgresSettingsRepository(db: Db): SettingsRepository {
  const patchNotificationPrefs = async (
    agentId: string,
    input: Partial<NotificationPreferenceSettings>,
  ) => {
    const [owner] = await db.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId));
    if (!owner) return false;
    await db
      .insert(notificationPrefs)
      .values({ agentId, ...input })
      .onConflictDoUpdate({
        target: notificationPrefs.agentId,
        set: { ...input, updatedAt: sql`now()` },
      });
    return true;
  };
  return {
    kind: 'settings-repository',
    async getOwner() {
      const [row] = await db
        .select()
        .from(agents)
        .orderBy(asc(agents.createdAt), asc(agents.id))
        .limit(1);
      return row ?? null;
    },
    async getNotificationPrefs(agentId) {
      const [row] = await db
        .select({
          quietStartMin: notificationPrefs.quietStartMin,
          quietEndMin: notificationPrefs.quietEndMin,
          sleepStartMin: notificationPrefs.sleepStartMin,
          sleepEndMin: notificationPrefs.sleepEndMin,
          windDownEnabled: notificationPrefs.windDownEnabled,
          shortNightEnabled: notificationPrefs.shortNightEnabled,
          ambientDailyCap: notificationPrefs.ambientDailyCap,
        })
        .from(notificationPrefs)
        .where(eq(notificationPrefs.agentId, agentId))
        .limit(1);
      return row ?? null;
    },
    async getDisabledPulseKinds(agentId) {
      const [row] = await db
        .select({ disabled: notificationPrefs.disabledPulseKinds })
        .from(notificationPrefs)
        .where(eq(notificationPrefs.agentId, agentId));
      return readDisabledPulseKinds(row?.disabled);
    },
    async patchPulseKindPreferences(agentId, changes) {
      return db.transaction(async (tx) => {
        // Use the same owner lock as Pulse admission. Concurrent kind edits
        // merge in commit order, and admission reads the resulting preference.
        const [owner] = await tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, agentId))
          .for('no key update');
        if (!owner) throw new Error('Pulse kind preference owner unavailable');
        const [row] = await tx
          .select({ disabled: notificationPrefs.disabledPulseKinds })
          .from(notificationPrefs)
          .where(eq(notificationPrefs.agentId, agentId));
        const disabledPulseKinds = mergePulseKindChanges(
          readDisabledPulseKinds(row?.disabled),
          changes,
        );
        const [saved] = await tx
          .insert(notificationPrefs)
          .values({ agentId, disabledPulseKinds })
          .onConflictDoUpdate({
            target: notificationPrefs.agentId,
            set: { disabledPulseKinds, updatedAt: sql`now()` },
          })
          .returning({ disabled: notificationPrefs.disabledPulseKinds });
        if (!saved) throw new Error('Pulse kind preference save unavailable');
        return readDisabledPulseKinds(saved.disabled);
      });
    },
    async countHeldPings(agentId, since) {
      const rows = await db
        .select({ reason: proactivePings.reason })
        .from(proactivePings)
        .where(
          and(
            eq(proactivePings.agentId, agentId),
            eq(proactivePings.delivered, false),
            gte(proactivePings.createdAt, since),
          ),
        );
      return {
        quietHours: rows.filter((row) => row.reason === 'quiet-hours').length,
        dailyCap: rows.filter((row) => row.reason === 'daily-cap').length,
      };
    },
    updateNotificationPrefs: patchNotificationPrefs,
    updateQuietHours: patchNotificationPrefs,
    updateDailyAlertCap: (agentId, ambientDailyCap) =>
      patchNotificationPrefs(agentId, { ambientDailyCap }),
    updateSleepWindow: patchNotificationPrefs,
    async updateOwner(agentId, input) {
      const [updated] = await db
        .update(agents)
        .set({ ...input, updatedAt: sql`now()` })
        .where(eq(agents.id, agentId))
        .returning({ id: agents.id });
      return Boolean(updated);
    },
  };
}
