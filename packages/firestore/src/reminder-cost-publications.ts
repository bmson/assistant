import {
  briefingCostReadLimit,
  type OutOfBandPingInput,
  type ProactiveCostPublication,
  pulseDeliveryWindowStart,
  type Records,
  reminderDeliveryReceiptKey,
} from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { readFirestorePublicationCosts } from './proactive-publishing-costs.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf8') <= 1000;
}

export async function savedReminderPublication(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  receipt: DocumentSnapshot,
) {
  const { messageId, taskId, scheduleId, occurrenceId, createdAt } = decodeRecord<{
    messageId?: unknown;
    taskId?: unknown;
    scheduleId?: unknown;
    occurrenceId?: unknown;
    createdAt?: unknown;
  }>(receipt.data() ?? {});
  if (
    !validId(messageId) ||
    !validId(taskId) ||
    !validId(scheduleId) ||
    !validId(occurrenceId) ||
    !occurrenceId.startsWith(`schedule:${scheduleId}:`) ||
    !(createdAt instanceof Date)
  )
    return null;

  // The writer keys the durable receipt by the schedule and firing occurrence.
  const key = reminderDeliveryReceiptKey(scheduleId, occurrenceId);
  if (receipt.id !== documentKey(key)) return null;
  const [saved, task] = await tx.getAll(
    store.doc('messages', messageId),
    store.doc('tasks', taskId),
  );
  if (!saved?.exists || !task?.exists) return null;
  const message = decodeRecord<Records['messages']>(saved.data());
  const taskTrigger = task.get('trigger') as {
    source?: unknown;
    externalEventId?: unknown;
    payload?: { job?: unknown; scheduleId?: unknown; occurrenceId?: unknown };
  } | null;
  if (
    message.id !== messageId ||
    message.taskId !== taskId ||
    message.role !== 'assistant' ||
    message.origin !== 'assistant' ||
    message.hiddenAt != null ||
    !validId(message.conversationId) ||
    !(message.createdAt instanceof Date) ||
    +message.createdAt !== +createdAt ||
    !Array.isArray(message.parts) ||
    task.get('id') !== taskId ||
    task.get('agentId') !== agentId ||
    task.get('type') !== 'scheduled' ||
    task.get('externalEventId') !== occurrenceId ||
    taskTrigger?.source !== 'schedule' ||
    taskTrigger.externalEventId !== occurrenceId ||
    taskTrigger.payload?.job !== 'reminder.notify' ||
    taskTrigger.payload.scheduleId !== scheduleId ||
    taskTrigger.payload.occurrenceId !== occurrenceId
  )
    return null;
  const cards = message.parts.filter(
    (part) => part?.type === 'data-card' && part.data?.id === `reminder-fired:${taskId}`,
  );
  if (
    cards.length !== 1 ||
    cards[0].data.kind !== 'proactive-alert' ||
    cards[0].data.category !== 'commitment' ||
    typeof cards[0].data.title !== 'string' ||
    !cards[0].data.title.trim()
  )
    return null;
  const chat = await tx.get(store.doc('conversations', message.conversationId));
  if (
    chat.get('id') !== message.conversationId ||
    chat.get('agentId') !== agentId ||
    chat.get('channel') !== 'chat'
  )
    return null;

  const publication = {
    kind: 'scheduled-reminder',
    publicationKey: `scheduled-reminder:${key}`,
    messageId,
    taskId,
    cardKeys: [],
    canonicalPublication: true,
    taskDone: task.get('status') === 'done',
    noModelDispatch: false,
  } satisfies Omit<ProactiveCostPublication, 'events' | 'attempts'>;
  return { publication, conversationId: message.conversationId };
}

export async function readReminderPingReceipt(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  origin: NonNullable<OutOfBandPingInput['reminderOrigin']>,
): Promise<string | null> {
  if (origin.kind !== 'reminder' || origin.agentId !== agentId || !validId(origin.taskId))
    return null;
  const task = await tx.get(store.doc('tasks', origin.taskId));
  const payload = task.get('trigger')?.payload;
  if (
    task.get('agentId') !== agentId ||
    !validId(payload?.scheduleId) ||
    !validId(payload?.occurrenceId)
  )
    return null;
  const key = reminderDeliveryReceiptKey(payload.scheduleId, payload.occurrenceId);
  const receipt = await tx.get(store.doc('reminderDeliveries', key));
  const saved = await savedReminderPublication(tx, store, agentId, receipt);
  return saved?.publication.taskId === origin.taskId &&
    saved.publication.messageId === origin.messageId &&
    saved.conversationId === origin.conversationId
    ? key
    : null;
}

export async function firestoreReminderCostPublications(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
): Promise<ProactiveCostPublication[]> {
  return store.db.runTransaction(
    async (tx) => {
      const receipts = await tx.get(
        store
          .collection('reminderDeliveries')
          .where('createdAt', '>=', pulseDeliveryWindowStart(asOf))
          .where('createdAt', '<', asOf)
          .select('createdAt', 'messageId', 'taskId', 'scheduleId', 'occurrenceId')
          .limit(briefingCostReadLimit + 1),
      );
      if (receipts.size > briefingCostReadLimit)
        throw new Error('Reminder publication read exceeded its bound');
      const rows = await Promise.all(
        receipts.docs.map(async (receipt) => {
          const saved = await savedReminderPublication(tx, store, agentId, receipt);
          return saved ? readFirestorePublicationCosts(tx, store, saved.publication) : null;
        }),
      );
      return rows.filter((row) => row !== null);
    },
    { readOnly: true },
  );
}
