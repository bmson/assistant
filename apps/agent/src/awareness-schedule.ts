import { createHash } from 'node:crypto';
import { nextRun } from '@assistant/core';
import {
  assertPrivacyErasureInactiveInTransaction,
  type InstallationStore,
} from '@assistant/firestore';
import {
  PROACTIVE_AWARENESS_SCHEDULE,
  RENEWAL_DIGEST_SCHEDULE,
  RENEWAL_DIGEST_TEMPLATE_KEY,
  type Records,
  WEATHER_IMPACT_EVENING_SCHEDULE,
} from '@assistant/persistence';

/** Create once on upgraded Firestore installations; owner edits and pauses always win. */
export async function ensureAwarenessSchedule(
  store: InstallationStore,
  agentId: string,
  now: Date = store.now(),
): Promise<number> {
  return ensureSeededSchedule(store, agentId, PROACTIVE_AWARENESS_SCHEDULE, {
    enabled: true,
    key: `assistant.schedule.${PROACTIVE_AWARENESS_SCHEDULE.name}`,
    now,
  });
}

export function ensureWeatherImpactSchedule(store: InstallationStore, agentId: string, now: Date) {
  return ensureSeededSchedule(store, agentId, WEATHER_IMPACT_EVENING_SCHEDULE, {
    enabled: true,
    key: `assistant.schedule.${WEATHER_IMPACT_EVENING_SCHEDULE.name}`,
    now,
  });
}

export function ensureRenewalDigestSchedule(store: InstallationStore, agentId: string) {
  return ensureSeededSchedule(store, agentId, RENEWAL_DIGEST_SCHEDULE, {
    enabled: false,
    key: RENEWAL_DIGEST_TEMPLATE_KEY,
    now: store.now(),
  });
}

async function ensureSeededSchedule(
  store: InstallationStore,
  agentId: string,
  definition: { name: string; cron: string; taskTemplate: Record<string, unknown> },
  { enabled, key, now }: { enabled: boolean; key: string; now: Date },
): Promise<number> {
  const hash = createHash('sha256').update(`${definition.name}:${agentId}`).digest('hex');
  const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  return store.db.runTransaction(async (tx) => {
    await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
    const owner = await tx.get(store.doc('agents', agentId));
    if (!owner.exists || owner.get('id') !== agentId)
      throw new Error('Seeded schedule owner is missing');
    const previous = await tx.get(
      store
        .collection('schedules')
        .where('agentId', '==', agentId)
        .where('name', '==', definition.name)
        .limit(1),
    );
    if (!previous.empty) return 0;
    const row: Records['schedules'] = {
      id,
      agentId,
      ...definition,
      taskTemplate: { ...definition.taskTemplate },
      enabled,
      seedTemplateKey: key,
      seedTemplateRevision: 1,
      seedDefinition: { cron: definition.cron, taskTemplate: { ...definition.taskTemplate } },
      seedReviewRequired: false,
      nextRunAt: enabled ? nextRun(definition.cron, owner.get('timezone'), now) : null,
      lastRunAt: null,
      createdAt: now,
      updatedAt: now,
    };
    tx.create(store.doc('schedules', id), row);
    return 1;
  });
}
