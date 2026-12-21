import { isDeepStrictEqual } from 'node:util';
import {
  type AppendMessageInput,
  ASSISTANT_HEALTH_MONITOR_SCHEDULE,
  GOOGLE_CALENDAR_RECONNECT_NOTICE,
  momentReceiptId,
  type PulseCardDismissal,
  type PulseCardRatingState,
  type PulseDeliveryClaim,
  parseGoogleCalendarConnection,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  type Records,
} from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { privacyErasureGeneration } from './privacy-erasure.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';

export function isHealthOccurrence(task: Records['tasks'], agentId: string, taskId: string) {
  const trigger = task.trigger as {
    source?: unknown;
    externalEventId?: unknown;
    agentId?: unknown;
    payload?: Record<string, unknown>;
  } | null;
  const payload = trigger?.payload;
  const occurrence = task.externalEventId;
  const { name, taskTemplate } = ASSISTANT_HEALTH_MONITOR_SCHEDULE;
  if (
    task.id !== taskId ||
    task.agentId !== agentId ||
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    task.parentTaskId ||
    task.conversationId ||
    trigger?.source !== 'schedule' ||
    trigger.agentId !== agentId ||
    payload?.schedule !== name ||
    payload.job !== taskTemplate.job ||
    typeof payload.scheduleId !== 'string' ||
    !payload.scheduleId ||
    payload.scheduleId.length > 128 ||
    typeof occurrence !== 'string' ||
    trigger.externalEventId !== occurrence ||
    payload.occurrenceId !== occurrence
  )
    return false;
  const prefix = `schedule:${payload.scheduleId}:`;
  const due = new Date(occurrence.slice(prefix.length));
  return Number.isFinite(+due) && occurrence === prefix + due.toISOString();
}

export type CalendarReconnectRating = PulseCardRatingState & {
  source: 'calendar-reconnect';
  agentId: string;
  conversationId: string;
  messageId: string;
  taskId: string;
  publicationKey: string;
  cardId: string;
  deliveredAt: Date;
  dismissal?: PulseCardDismissal;
};

export type CalendarReconnectDecision = {
  publication?: { messageId: string; occurrenceId: string; modelDispatch: 'none-v1' };
  taskId: string;
  key: string;
  recordedAt: Date;
  generation: string | null;
  outcome: 'saved' | 'duplicate' | 'changed';
};

// Only the real append can witness a duplicate key or a grant changing after the
// health check. Keep this evidence private to the task, outside user-visible state.
export async function recordCalendarReconnectDecision(
  tx: Transaction,
  store: InstallationStore,
  input: AppendMessageInput,
  chat: DocumentSnapshot,
  duplicate: boolean,
  now: Date,
  messageId?: string,
) {
  const { taskId, channelMessageId, calendarReconnectFence: fence } = input;
  if (!fence || !taskId || !channelMessageId) throw new Error('Missing Calendar notice fence');
  const { agentId, leaseToken } = fence;
  const prefix = `calendar-reconnect:${agentId}:`;
  if (
    !channelMessageId.startsWith(prefix) ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(
      channelMessageId.slice(prefix.length),
    ) ||
    input.role !== 'assistant' ||
    input.origin !== 'assistant' ||
    input.text !== GOOGLE_CALENDAR_RECONNECT_NOTICE ||
    !isDeepStrictEqual(input.parts, [{ type: 'text', text: GOOGLE_CALENDAR_RECONNECT_NOTICE }]) ||
    chat.get('id') !== input.conversationId ||
    chat.get('agentId') !== agentId ||
    chat.get('channel') !== 'chat' ||
    chat.get('title') !== 'Notifications' ||
    chat.get('isPrimary') !== false
  )
    throw new Error('Invalid Calendar notice destination or content');
  const taskRef = store.doc('tasks', taskId);
  const [taskDoc, marker, grant, erasure] = await tx.getAll(
    taskRef,
    store.doc('notificationConversations', agentId),
    store.doc('googleCalendarConnections', agentId),
    store.doc('privacyErasureJobs', agentId),
  );
  if (
    !taskDoc?.exists ||
    !grant ||
    !erasure ||
    marker?.get('agentId') !== agentId ||
    marker.get('conversationId') !== input.conversationId
  )
    throw new Error('Missing Calendar notice context');
  const task = decodeRecord<
    Records['tasks'] & { calendarReconnectActivity?: CalendarReconnectDecision }
  >(taskDoc.data());
  if (
    !leaseToken ||
    task.status !== 'running' ||
    task.leaseToken !== leaseToken ||
    !(task.lockedUntil instanceof Date) ||
    !(task.lockedUntil > store.now()) ||
    task.id !== taskId ||
    task.agentId !== agentId ||
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    (task.trigger as { payload?: { job?: unknown } } | null)?.payload?.job !==
      ASSISTANT_HEALTH_MONITOR_SCHEDULE.taskTemplate.job
  )
    throw new Error('Invalid scheduled Calendar check');
  const generation = privacyErasureGeneration(erasure, agentId);
  if (grant.exists && grant.get('agentId') !== agentId)
    throw new Error('Calendar grant owner mismatch');
  const source = grant.exists
    ? parseGoogleCalendarConnection(decodeRecord(grant.get('state')), agentId).connection
    : null;
  const key = momentReceiptId(agentId, channelMessageId);
  const current =
    source?.status === 'reconnect_required' && channelMessageId === prefix + source.id;
  const outcome = duplicate ? 'duplicate' : current ? 'saved' : 'changed';
  // Legacy health runs have no occurrence identity. Enforce the grant check
  // and keep their notice behavior, but never invent a scheduled decision.
  if (!isHealthOccurrence(task, agentId, taskId)) return outcome === 'saved';
  // A retry that sees its own channel pointer cannot turn a saved decision into a hold.
  const prior = task.calendarReconnectActivity;
  if (prior?.generation === generation && prior.key === key && duplicate) return false;
  const decision: CalendarReconnectDecision = { taskId, key, generation, recordedAt: now, outcome };
  // Bind the producer's explicit no-call statement to this append, not
  // another health check or an older saved notice on the same connection.
  if (
    outcome === 'saved' &&
    messageId &&
    task.externalEventId &&
    fence.modelDispatch === 'none-v1'
  ) {
    decision.publication = {
      messageId,
      occurrenceId: task.externalEventId,
      modelDispatch: fence.modelDispatch,
    };
    // No Pulse moment exists for a health job. Bind optional feedback to
    // the new notice without copying the connection ID or the owner's text.
    const rating: CalendarReconnectRating = {
      source: 'calendar-reconnect',
      agentId,
      conversationId: input.conversationId,
      messageId,
      taskId,
      publicationKey: key,
      cardId: `calendar-reconnect:${messageId}`,
      deliveredAt: now,
      verdict: null,
      revision: 0,
      operationId: null,
      ratedAt: null,
    };
    tx.create(store.doc('pulseCardRatings', messageId), encodeRecord(rating));
  }
  tx.update(taskRef, { calendarReconnectActivity: decision });
  return outcome === 'saved';
}

export function readFirestoreCalendarReconnectCandidates(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
  claims: readonly PulseDeliveryClaim[],
) {
  return store.db.runTransaction(
    async (tx) => {
      const generation = privacyErasureGeneration(
        await tx.get(store.doc('privacyErasureJobs', agentId)),
        agentId,
      );
      const rows = await tx.get(
        store
          .collection('tasks')
          .where('calendarReconnectActivity.recordedAt', '>=', pulseDeliveryWindowStart(asOf))
          .where('calendarReconnectActivity.recordedAt', '<', asOf)
          .select(
            'id',
            'agentId',
            'status',
            'trust',
            'type',
            'parentTaskId',
            'conversationId',
            'externalEventId',
            'trigger.source',
            'trigger.agentId',
            'trigger.externalEventId',
            'trigger.payload.job',
            'trigger.payload.schedule',
            'trigger.payload.scheduleId',
            'trigger.payload.occurrenceId',
            'calendarReconnectActivity',
          )
          .limit(pulseDeliveryReadLimit + 1),
      );
      if (rows.size > pulseDeliveryReadLimit) return null;
      const decisions = new Map<string, CalendarReconnectDecision['outcome']>();
      for (const row of rows.docs) {
        const task = decodeRecord<
          Records['tasks'] & { calendarReconnectActivity: CalendarReconnectDecision }
        >(row.data());
        if (task.agentId !== agentId) continue;
        const decision = task.calendarReconnectActivity;
        if (
          !task.id ||
          row.id !== documentKey(task.id) ||
          task.status !== 'done' ||
          !isHealthOccurrence(task, agentId, task.id) ||
          decision.taskId !== task.id ||
          typeof decision.key !== 'string' ||
          !/^[a-f0-9]{64}$/u.test(decision.key) ||
          !['saved', 'duplicate', 'changed'].includes(decision.outcome) ||
          !(decision.recordedAt instanceof Date) ||
          decision.generation !== generation
        )
          return null;
        // One decision per connection. A publication takes priority over later dedupe checks.
        const earlier = decisions.get(decision.key);
        if (earlier === 'saved' || (earlier === 'duplicate' && decision.outcome !== 'saved'))
          continue;
        decisions.set(decision.key, decision.outcome);
      }
      if (!decisions.size) return null;
      // Do not infer a save from the task alone or turn a hidden message into a hold.
      const saved = new Set(
        claims
          .filter((c) => c.kind === 'calendar-reconnect' && c.hasSavedNotice)
          .map((c) => c.momentKey),
      );
      for (const key of saved) if (decisions.get(key) !== 'saved') return null;
      for (const [key, outcome] of decisions)
        if (outcome === 'saved' && !saved.has(key)) return null;
      const outcomes = [...decisions.values()];
      return {
        produced: decisions.size,
        saved: saved.size,
        duplicate: outcomes.filter((o) => o === 'duplicate').length,
        changed: outcomes.filter((o) => o === 'changed').length,
      };
    },
    { readOnly: true },
  );
}
