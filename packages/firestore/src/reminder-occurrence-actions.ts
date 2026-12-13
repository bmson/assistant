import {
  type Records,
  type ReminderOccurrenceActions,
  type ReminderOccurrenceChoice,
  type ReminderOccurrenceState,
  type ReminderOccurrenceTarget,
  reminderFollowUpScheduleId,
  reminderOccurrenceOperation,
  reminderOccurrenceSource,
  reminderScheduleTemplate,
  retainedReminderOccurrenceReceipt,
  SNOOZED_REMINDER_SCHEDULE_PREFIX,
  snoozedReminderSchedule,
  stageReminderOccurrenceDecision,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { reminderDeliveryReceiptKey } from './reminders.js';
import { scheduleNameKey } from './schedules.js';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';

export function firestoreReminderOccurrenceActions(
  store: InstallationStore,
): ReminderOccurrenceActions {
  async function readMessage(tx: Transaction, target: ReminderOccurrenceTarget) {
    await assertPrivacyErasureInactiveInTransaction(tx, store, target.agentId);
    const ref = store.doc('messages', target.messageId);
    const [chat, saved] = await tx.getAll(store.doc('conversations', target.conversationId), ref);
    if (
      chat?.get('id') !== target.conversationId ||
      chat.get('agentId') !== target.agentId ||
      chat.get('channel') !== 'chat' ||
      saved?.get('id') !== target.messageId ||
      saved.get('conversationId') !== target.conversationId
    )
      return null;
    return { ref, message: decodeRecord<Records['messages']>(saved.data()) };
  }

  async function readSource(
    tx: Transaction,
    target: ReminderOccurrenceTarget,
    message: Records['messages'],
  ) {
    if (!message.taskId) return null;
    const taskDoc = await tx.get(store.doc('tasks', message.taskId));
    if (!taskDoc.exists) return null;
    const task = decodeRecord<Records['tasks']>(taskDoc.data());
    const payload = (
      task.trigger as { payload?: { scheduleId?: string; occurrenceId?: string } } | null
    )?.payload;
    if (!payload?.scheduleId || !payload.occurrenceId) return null;
    const [scheduleDoc, delivery] = await tx.getAll(
      store.doc('schedules', payload.scheduleId),
      store.doc(
        'reminderDeliveries',
        reminderDeliveryReceiptKey(payload.scheduleId, payload.occurrenceId),
      ),
    );
    if (
      !scheduleDoc?.exists ||
      delivery?.get('taskId') !== task.id ||
      delivery.get('messageId') !== target.messageId ||
      delivery.get('scheduleId') !== payload.scheduleId ||
      delivery.get('occurrenceId') !== payload.occurrenceId
    )
      return null;
    const schedule = decodeRecord<Records['schedules']>(scheduleDoc.data());
    const source = reminderOccurrenceSource(target, message, task, schedule);
    return source ? { schedule, source } : null;
  }

  async function readFollowUp(
    tx: Transaction,
    target: ReminderOccurrenceTarget,
    scheduleId: string,
    wakeAt: string | null,
  ) {
    const id = reminderFollowUpScheduleId(target);
    const ref = store.doc('schedules', id);
    const snapshot = await tx.get(ref);
    if (
      snapshot.get('id') !== id ||
      snapshot.get('agentId') !== target.agentId ||
      snapshot.get('name') !== `${SNOOZED_REMINDER_SCHEDULE_PREFIX}${target.messageId}`
    )
      return null;
    const template = reminderScheduleTemplate(snapshot.get('taskTemplate'));
    return template.snoozedReminderMessageId === target.messageId &&
      template.snoozedReminderSourceScheduleId === scheduleId &&
      template.reminderFirstFiresAt === wakeAt
      ? { ref, template }
      : null;
  }

  const access = (
    target: ReminderOccurrenceTarget,
    operationId: string,
    choice?: ReminderOccurrenceChoice,
  ) =>
    store.db.runTransaction(async (tx) => {
      const saved = await readMessage(tx, target);
      if (!saved) return null;
      const { message, ref: messageRef } = saved;
      const retained = retainedReminderOccurrenceReceipt(target, message, operationId);
      if (retained || !choice) return retained;
      const current = await readSource(tx, target, message);
      if (!current) return null;
      const { schedule, source } = current;

      const now = store.now();
      const childId = reminderFollowUpScheduleId(target);
      const result = stageReminderOccurrenceDecision(source, target, choice, now, childId);
      if (!result?.parts) return result?.receipt ?? null;
      const ref = store.doc('schedules', childId);
      const child = snoozedReminderSchedule(
        target,
        childId,
        schedule.id,
        result.wakeAt ?? now,
        now,
      );
      if (result.wakeAt) {
        tx.create(ref, encodeRecord(child));
        tx.create(store.doc('scheduleNames', scheduleNameKey(target.agentId, child.name)), {
          agentId: target.agentId,
          name: child.name,
          scheduleId: child.id,
          createdAt: now,
        });
      } else if (source.receipts.snooze) {
        const pending = await readFollowUp(tx, target, schedule.id, source.receipts.snooze.wakeAt);
        if (!pending || pending.template.reminderDeliveredAt) return null;
        tx.update(
          pending.ref,
          encodeRecord({
            enabled: false,
            nextRunAt: null,
            updatedAt: now,
            taskTemplate: { ...pending.template, reminderCancelledAt: now.toISOString() },
          }),
        );
      }
      tx.update(messageRef, encodeRecord({ parts: result.parts }));
      return result.receipt;
    });
  return {
    kind: 'reminder-occurrence-actions',
    state: (target) =>
      store.db.runTransaction<ReminderOccurrenceState | null>(async (tx) => {
        const saved = await readMessage(tx, target);
        if (!saved) return null;
        if (
          retainedReminderOccurrenceReceipt(
            target,
            saved.message,
            reminderOccurrenceOperation(target, 'done'),
          )
        )
          return { status: 'done' };
        const current = await readSource(tx, target, saved.message);
        if (!current) return null;
        const { cancelled, receipts } = current.source;
        if (cancelled) return { status: 'unavailable' };
        if (!receipts.snooze) return { status: 'open' };
        const child = await readFollowUp(tx, target, current.schedule.id, receipts.snooze.wakeAt);
        if (child?.template.reminderDeliveredAt) return { status: 'follow-up-sent' };
        if (!child || child.template.reminderCancelledAt || !receipts.snooze.wakeAt)
          return { status: 'unavailable' };
        return { status: 'snoozed', wakeAt: receipts.snooze.wakeAt };
      }),
    read: (target, operationId) => access(target, operationId),
    decide: (target, choice) => access(target, choice.operationId, choice),
  };
}
