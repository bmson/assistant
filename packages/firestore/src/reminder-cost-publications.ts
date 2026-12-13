import {
  briefingCostReadLimit,
  notificationDeliveryKey,
  notificationOutboxDeliveryKey,
  notificationOutboxLegId,
  type OutOfBandPingInput,
  type ProactiveCostPublication,
  pulseDeliveryWindowStart,
  type Records,
  reminderDeliveryReceiptKey,
} from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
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
  return { publication, conversationId: message.conversationId, text: message.text, createdAt };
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
      const saved = await savedReminderPublications(tx, store, agentId, asOf);
      return Promise.all(
        saved.map(({ publication }) => readFirestorePublicationCosts(tx, store, publication)),
      );
    },
    { readOnly: true },
  );
}

async function savedReminderPublications(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  asOf: Date,
) {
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
    receipts.docs.map((receipt) => savedReminderPublication(tx, store, agentId, receipt)),
  );
  return rows.filter((row) => row !== null);
}

type VerifiedReminder = NonNullable<Awaited<ReturnType<typeof savedReminderPublication>>>;
type ReminderPhoneOutcome = 'acknowledged' | 'sleepWindowSkipped' | 'failedOrSkipped' | 'unknown';

function reminderPushLeg(
  leg: DocumentSnapshot,
  reminder: VerifiedReminder,
  agentId: string,
  deliveryKey: string,
  asOf: Date,
): ReminderPhoneOutcome {
  const { publication, conversationId, createdAt } = reminder;
  const id: unknown = leg.get('id');
  const legKey: unknown = leg.get('legKey');
  const data = leg.get('payload.data');
  const startedAt = decodeRecord<Date | undefined>(leg.get('createdAt'));
  const finishedAt = decodeRecord<Date | null | undefined>(leg.get('finishedAt'));
  const attempts: unknown = leg.get('attempts');
  if (
    !validId(id) ||
    typeof legKey !== 'string' ||
    !/^push:[a-f0-9]{64}$/.test(legKey) ||
    id !== notificationOutboxLegId(agentId, deliveryKey, legKey) ||
    documentKey(id) !== leg.id ||
    leg.get('agentId') !== agentId ||
    leg.get('deliveryKey') !== deliveryKey ||
    leg.get('payload.urgency') !== 'ambient' ||
    data?.route !== 'chat' ||
    data.agentId !== agentId ||
    data.conversationId !== conversationId ||
    data.messageKind !== 'reminder' ||
    data.messageId !== publication.messageId ||
    data.taskId !== publication.taskId ||
    !(startedAt instanceof Date) ||
    !(finishedAt instanceof Date) ||
    !(createdAt <= startedAt && startedAt <= finishedAt && finishedAt < asOf) ||
    typeof attempts !== 'number' ||
    !Number.isSafeInteger(attempts) ||
    attempts < 1 ||
    leg.get('retryable') !== false ||
    leg.get('leaseToken') !== null ||
    leg.get('leaseUntil') !== null
  )
    return 'unknown';

  const status = leg.get('status');
  if (status === 'delivered')
    return validId(leg.get('providerMessageId')) ? 'acknowledged' : 'unknown';
  if (status === 'skipped')
    return leg.get('result.reason') === 'sleep-window' ? 'sleepWindowSkipped' : 'failedOrSkipped';
  return status === 'failed' ? 'failedOrSkipped' : 'unknown';
}

async function reminderPhoneOutcome(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  reminder: VerifiedReminder,
  asOf: Date,
): Promise<ReminderPhoneOutcome> {
  const { publication, conversationId, text } = reminder;
  if (typeof text !== 'string' || !text.trim()) return 'unknown';
  const deliveryKey = notificationOutboxDeliveryKey(
    agentId,
    notificationDeliveryKey('owner-notice', publication.taskId, conversationId, text),
  );
  const legs = await tx.get(
    store
      .collection('notificationOutbox')
      .where('deliveryKey', '==', deliveryKey)
      .select(
        'id',
        'agentId',
        'deliveryKey',
        'adapter',
        'legKey',
        'payload.urgency',
        'payload.data.route',
        'payload.data.agentId',
        'payload.data.conversationId',
        'payload.data.messageKind',
        'payload.data.messageId',
        'payload.data.taskId',
        'createdAt',
        'finishedAt',
        'attempts',
        'status',
        'retryable',
        'leaseToken',
        'leaseUntil',
        'providerMessageId',
        'result.reason',
      )
      .limit(briefingCostReadLimit + 1),
  );
  if (legs.size > briefingCostReadLimit) return 'unknown';
  const outcomes = legs.docs
    .filter((leg) => leg.get('adapter') === 'push')
    .map((leg) => reminderPushLeg(leg, reminder, agentId, deliveryKey, asOf));
  if (outcomes.includes('acknowledged')) return 'acknowledged';
  if (outcomes.length === 0 || outcomes.includes('unknown')) return 'unknown';
  return outcomes.every((outcome) => outcome === 'sleepWindowSkipped')
    ? 'sleepWindowSkipped'
    : 'failedOrSkipped';
}

/** Outbox settlements cover provider acknowledgment, never phone display or an initial policy decision. */
export async function firestoreReminderPhoneOutcomes(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
) {
  return store.db.runTransaction(
    async (tx) => {
      await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
      const saved = await savedReminderPublications(tx, store, agentId, asOf);
      const counts = {
        saved: saved.length,
        acknowledged: 0,
        sleepWindowSkipped: 0,
        failedOrSkipped: 0,
        unknown: 0,
      };
      const outcomes = await Promise.all(
        saved.map((reminder) => reminderPhoneOutcome(tx, store, agentId, reminder, asOf)),
      );
      for (const outcome of outcomes) counts[outcome]++;
      return counts;
    },
    { readOnly: true },
  );
}
