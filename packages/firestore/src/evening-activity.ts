import {
  briefingMessageKey,
  EVENING_OPTIONAL_FINDINGS_LIMIT,
  type EveningActivityEvidence,
  eveningActivityEvidence,
  hasEveningCommitmentCheck,
  nextCivilDay,
  ownerLocalDay,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  type Records,
  sameEveningWeatherTask,
  WEATHER_IMPACT_EVENING_SCHEDULE,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { savedEveningWeatherRatingRows } from './evening-weather-card-ratings.js';
import { privacyErasureGeneration } from './privacy-erasure.js';
import { savedEveningWeatherKeys, standaloneWeatherDay } from './saved-scheduled-card-receipts.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

function verifiedQuietWeather(
  task: Records['tasks'],
  activity: EveningActivityEvidence,
  timeZone: unknown,
) {
  const [count] = activity.counts;
  const prior = activity.priorWeatherHolds ?? 0;
  const scheduleId = (task.trigger as { payload?: { scheduleId?: unknown } } | null)?.payload
    ?.scheduleId;
  if (
    typeof timeZone !== 'string' ||
    typeof scheduleId !== 'string' ||
    !scheduleId ||
    activity.counts.length !== 1 ||
    count?.kind !== 'weather-impact' ||
    prior >= count.produced ||
    count.sourceChangedHeld - prior !==
      Math.min(count.produced - prior, EVENING_OPTIONAL_FINDINGS_LIMIT) ||
    count.sourceChangedHeld + count.sectionLimitHeld !== count.produced
  )
    return false;
  try {
    return (
      nextCivilDay(ownerLocalDay(timeZone, activity.recordedAt)) === activity.targetDay &&
      sameEveningWeatherTask(
        task,
        task.agentId,
        {
          weatherScheduleId: scheduleId,
          timeZone,
          tomorrow: activity.targetDay,
        },
        activity.recordedAt,
      )
    );
  } catch {
    return false;
  }
}

async function verifiedStandaloneWeather(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  task: Records['tasks'],
  message: Records['messages'],
  activity: EveningActivityEvidence,
) {
  const [count] = activity.counts;
  if (
    activity.counts.length !== 1 ||
    count?.kind !== 'weather-impact' ||
    count.sourceChangedHeld !== (activity.priorWeatherHolds ?? 0) ||
    count.sourceChangedHeld >= count.produced ||
    activity.targetDay !== standaloneWeatherDay(message, task, agentId) ||
    +activity.recordedAt !== +message.createdAt
  )
    return false;

  const remaining = count.produced - count.sourceChangedHeld;
  const saved = Math.min(EVENING_OPTIONAL_FINDINGS_LIMIT, remaining);
  if (remaining - count.sectionLimitHeld !== saved) return false;
  const rows = savedEveningWeatherRatingRows(message, agentId, task, true);
  if (rows.length !== saved) return false;

  const keys = await savedEveningWeatherKeys(
    tx,
    store,
    agentId,
    message,
    task.id,
    activity.targetDay,
    'exact',
  );
  return keys.length === saved && rows.every(({ cardId }) => keys.includes(cardId));
}

export async function readFirestoreEveningActivity(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
) {
  const start = pulseDeliveryWindowStart(asOf);
  return store.db.runTransaction(
    async (tx) => {
      const privacyGeneration = privacyErasureGeneration(
        await tx.get(store.doc('privacyErasureJobs', agentId)),
        agentId,
      );
      const snapshot = await tx.get(
        store
          .collection('tasks')
          .where('agentId', '==', agentId)
          .where('status', '==', 'done')
          .where('updatedAt', '>=', start)
          .where('updatedAt', '<', asOf)
          .select(
            'id',
            'agentId',
            'type',
            'trust',
            'trigger',
            'parentTaskId',
            'conversationId',
            'archivedAt',
            'externalEventId',
            'eveningActivity',
          )
          .limit(pulseDeliveryReadLimit + 1),
      );
      if (snapshot.size > pulseDeliveryReadLimit)
        throw new Error('Evening activity read exceeded its bound');

      const byMessage = new Map<
        string,
        Array<{ task: Records['tasks']; activity: EveningActivityEvidence; combined: boolean }>
      >();
      let ownerZone: unknown;
      for (const doc of snapshot.docs) {
        const task = decodeRecord<Records['tasks'] & { eveningActivity?: unknown }>(doc.data());
        if (
          !task.id ||
          doc.id !== documentKey(task.id) ||
          task.agentId !== agentId ||
          task.eveningActivity === undefined
        )
          continue;
        const combined = hasEveningCommitmentCheck(task);
        if (!combined) {
          const trigger = task.trigger as { payload?: { job?: unknown } } | null;
          if (
            task.parentTaskId ||
            task.conversationId ||
            task.archivedAt ||
            trigger?.payload?.job !== WEATHER_IMPACT_EVENING_SCHEDULE.taskTemplate.job
          )
            continue;
        }
        const parsed = eveningActivityEvidence.safeParse(task.eveningActivity);
        if (!parsed.success) {
          if (combined) throw parsed.error;
          continue;
        }
        const activity = parsed.data;
        if (combined && activity.priorWeatherHolds !== undefined) continue;

        if (
          activity.privacyGeneration !== privacyGeneration ||
          activity.recordedAt < start ||
          activity.recordedAt >= asOf
        )
          continue;
        if (!combined && activity.outcome === 'held-only') {
          if (ownerZone === undefined) {
            const owner = await tx.get(store.doc('agents', agentId));
            ownerZone = owner.get('id') === agentId ? (owner.get('timezone') ?? null) : null;
          }
          if (!verifiedQuietWeather(task, activity, ownerZone)) continue;
        }
        const key = combined
          ? `evening-look-ahead:combined:${agentId}:${activity.targetDay}`
          : briefingMessageKey(task.id);
        const evaluations = byMessage.get(key) ?? [];
        evaluations.push({ task, activity, combined });
        byMessage.set(key, evaluations);
      }
      if (!byMessage.size) return [];
      const notices = await tx.getAll(
        ...[...byMessage.keys()].map((key) => store.doc('messages', key)),
      );
      const results = await Promise.all(
        [...byMessage.entries()].map(async ([key, evaluations], index) => {
          const notice = notices[index];
          if (!notice?.exists) {
            // An older hold must not replace an evaluation whose saved Chat message was removed.
            if (evaluations.some(({ activity }) => activity.outcome === 'saved')) return null;
            return (
              evaluations.sort(
                (a, b) =>
                  +b.activity.recordedAt - +a.activity.recordedAt ||
                  a.task.id.localeCompare(b.task.id),
              )[0]?.activity ?? null
            );
          }
          const message = decodeRecord<Records['messages']>(notice.data());
          if (
            message.id !== key ||
            message.hiddenAt != null ||
            message.role !== 'assistant' ||
            message.origin !== 'assistant' ||
            !message.conversationId
          )
            return null;
          const exact = evaluations.find(
            ({ task, activity }) => task.id === message.taskId && activity.outcome === 'saved',
          );
          if (!exact) return null;
          const conversation = await tx.get(store.doc('conversations', message.conversationId));
          if (
            conversation.get('id') !== message.conversationId ||
            conversation.get('agentId') !== agentId ||
            conversation.get('channel') !== 'chat'
          )
            return null;
          if (
            !exact.combined &&
            !(await verifiedStandaloneWeather(
              tx,
              store,
              agentId,
              exact.task,
              message,
              exact.activity,
            ))
          )
            return null;
          return exact.activity;
        }),
      );
      return results.filter((entry) => entry !== null);
    },
    { readOnly: true },
  );
}
