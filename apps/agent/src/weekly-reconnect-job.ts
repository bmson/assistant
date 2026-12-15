import { googleCalendarOAuthConfig } from '@assistant/config/google-calendar';
import { createPostgresRelationshipCadenceRepository, type TaskRow } from '@assistant/db';
import { createFirestoreRelationshipCadenceRepository } from '@assistant/firestore';
import { syntheticTextReceiptSource, WEEKLY_RECONNECT_SCHEDULE } from '@assistant/persistence';
import type { AgentDeps } from './deps.js';

export async function weeklyReconnectJob(
  { config, db, firestoreStore }: Pick<AgentDeps, 'config' | 'db' | 'firestoreStore'>,
  task: TaskRow,
  now: Date,
) {
  const trigger = task.trigger as {
    source?: string;
    payload?: { schedule?: string; scheduleId?: string; occurrenceId?: string };
  };
  const { schedule, scheduleId, occurrenceId } = trigger.payload ?? {};
  const skipped = { done: true, summary: 'Weekly reconnect skipped' };
  if (
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    task.conversationId ||
    trigger.source !== 'schedule' ||
    schedule !== WEEKLY_RECONNECT_SCHEDULE.name ||
    !scheduleId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scheduleId) ||
    !occurrenceId ||
    occurrenceId !== task.externalEventId ||
    !occurrenceId.startsWith(`schedule:${scheduleId}:`)
  )
    return skipped;
  const dueAt = new Date(occurrenceId.slice(`schedule:${scheduleId}:`.length));
  if (!Number.isFinite(+dueAt)) return skipped;
  const directMail =
    config.EMAIL_INGEST_MODE === 'direct' && config.ASSISTANT_MODULES.includes('google');
  if (!directMail) return skipped;

  const owner = task.agentId;
  if (
    config.PERSISTENCE_DRIVER === 'firestore' &&
    (!firestoreStore || owner !== config.FIRESTORE_AGENT_ID)
  )
    return skipped;
  const calendarEnabled = Boolean(googleCalendarOAuthConfig(config));
  const textSource = syntheticTextReceiptSource({
    environment: process.env.NODE_ENV,
    previewEnabled: config.WEB_APP_PREVIEW_ENABLED,
    authUrl: config.AUTH_URL,
    secret: config.AUTH_SECRET,
  });
  const repository =
    firestoreStore && config.PERSISTENCE_DRIVER === 'firestore'
      ? createFirestoreRelationshipCadenceRepository(
          firestoreStore,
          owner,
          directMail,
          calendarEnabled,
          textSource,
        )
      : createPostgresRelationshipCadenceRepository(
          db,
          owner,
          directMail,
          calendarEnabled,
          textSource,
        );
  const result = await repository.produce(
    { scheduleId, occurrenceId, dueAt, taskId: task.id },
    now,
  );
  return { done: true, summary: `Weekly reconnect ${result}` };
}
