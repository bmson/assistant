import {
  type Records,
  type ReminderOccurrenceActions,
  type ReminderOccurrenceChoice,
  type ReminderOccurrenceTarget,
  reminderFollowUpScheduleId,
  reminderOccurrenceSource,
  reminderScheduleTemplate,
  retainedReminderOccurrenceReceipt,
  snoozedReminderSchedule,
  stageReminderOccurrenceDecision,
} from '@assistant/persistence';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { reminderDeliveryReceiptKey } from './reminders.js';
import { scheduleNameKey } from './schedules.js';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';

export function firestoreReminderOccurrenceActions(
  store: InstallationStore,
): ReminderOccurrenceActions {
  const access = (
    target: ReminderOccurrenceTarget,
    operationId: string,
    choice?: ReminderOccurrenceChoice,
  ) =>
    store.db.runTransaction(async (tx) => {
      await assertPrivacyErasureInactiveInTransaction(tx, store, target.agentId);
      const messageRef = store.doc('messages', target.messageId);
      const [chat, saved] = await tx.getAll(
        store.doc('conversations', target.conversationId),
        messageRef,
      );
      if (
        chat?.get('id') !== target.conversationId ||
        chat.get('agentId') !== target.agentId ||
        chat.get('channel') !== 'chat' ||
        !saved?.exists
      )
        return null;
      const message = decodeRecord<Records['messages']>(saved.data());
      const retained = retainedReminderOccurrenceReceipt(target, message, operationId);
      if (retained || !choice) return retained;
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
      if (!source) return null;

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
        const snapshot = await tx.get(ref);
        if (
          snapshot.get('id') !== child.id ||
          snapshot.get('agentId') !== target.agentId ||
          snapshot.get('name') !== child.name
        )
          return null;
        const pending = decodeRecord<Records['schedules']>(snapshot.data());
        const template = reminderScheduleTemplate(pending.taskTemplate);
        if (template.snoozedReminderMessageId !== target.messageId || template.reminderDeliveredAt)
          return null;
        tx.update(
          ref,
          encodeRecord({
            enabled: false,
            nextRunAt: null,
            updatedAt: now,
            taskTemplate: { ...template, reminderCancelledAt: now.toISOString() },
          }),
        );
      }
      tx.update(messageRef, encodeRecord({ parts: result.parts }));
      return result.receipt;
    });
  return {
    kind: 'reminder-occurrence-actions',
    read: (target, operationId) => access(target, operationId),
    decide: (target, choice) => access(target, choice.operationId, choice),
  };
}
