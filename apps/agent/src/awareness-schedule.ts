import { createHash } from 'node:crypto';
import { careLeadWindow, nextRun, weeklyRenewalLeadWindow } from '@assistant/core';
import {
  assertPrivacyErasureInactiveInTransaction,
  type InstallationStore,
} from '@assistant/firestore';
import {
  CARE_LEAD_SCHEDULE,
  PROACTIVE_AWARENESS_SCHEDULE,
  RENEWAL_DIGEST_SCHEDULE,
  RENEWAL_DIGEST_TEMPLATE_KEY,
  type Records,
  WEATHER_IMPACT_EVENING_SCHEDULE,
  WEEKLY_RECONNECT_SCHEDULE,
  WEEKLY_RECONNECT_TEMPLATE_KEY,
  WEEKLY_RENEWAL_LEAD_SCHEDULE,
  WEEKLY_REVIEW_SCHEDULE,
  WEEKLY_REVIEW_TEMPLATE_KEY,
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

export function ensureCareLeadSchedule(store: InstallationStore, agentId: string, now: Date) {
  return ensureSeededSchedule(store, agentId, CARE_LEAD_SCHEDULE, {
    enabled: true,
    key: `assistant.schedule.${CARE_LEAD_SCHEDULE.name}`,
    now,
  });
}

export function ensureWeeklyReviewSchedule(store: InstallationStore, agentId: string, now: Date) {
  return ensureSeededSchedule(store, agentId, WEEKLY_REVIEW_SCHEDULE, {
    enabled: WEEKLY_REVIEW_SCHEDULE.enabled,
    key: WEEKLY_REVIEW_TEMPLATE_KEY,
    now,
  });
}

export function ensureWeeklyRenewalLeadSchedule(
  store: InstallationStore,
  agentId: string,
  now: Date,
) {
  return ensureSeededSchedule(store, agentId, WEEKLY_RENEWAL_LEAD_SCHEDULE, {
    enabled: true,
    key: `assistant.schedule.${WEEKLY_RENEWAL_LEAD_SCHEDULE.name}`,
    now,
  });
}

export function ensureWeeklyReconnectSchedule(
  store: InstallationStore,
  agentId: string,
  now: Date,
) {
  return ensureSeededSchedule(store, agentId, WEEKLY_RECONNECT_SCHEDULE, {
    enabled: true,
    key: WEEKLY_RECONNECT_TEMPLATE_KEY,
    now,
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
    const timeZone = owner.get('timezone');
    const due =
      enabled && definition.name === CARE_LEAD_SCHEDULE.name
        ? careLeadWindow(timeZone, now)?.dueAt
        : enabled && definition.name === WEEKLY_RENEWAL_LEAD_SCHEDULE.name
          ? weeklyRenewalLeadWindow(timeZone, now)?.dueAt
          : undefined;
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
      nextRunAt: enabled ? (due ?? nextRun(definition.cron, timeZone, now)) : null,
      lastRunAt: null,
      createdAt: now,
      updatedAt: now,
    };
    tx.create(store.doc('schedules', id), row);
    return 1;
  });
}
