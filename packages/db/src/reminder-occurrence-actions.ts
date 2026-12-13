import {
  firedReminderFollowUpSource,
  type ReminderOccurrenceActions,
  type ReminderOccurrenceChoice,
  type ReminderOccurrenceTarget,
  reminderFollowUpScheduleId,
  reminderOccurrenceSource,
  reminderScheduleTemplate,
  retainedReminderOccurrenceReceipt,
  SNOOZED_REMINDER_SCHEDULE_PREFIX,
  snoozedReminderSchedule,
  stageReminderOccurrenceDecision,
} from '@assistant/persistence';
import { and, eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { conversations, messages, schedules, tasks } from './schema.js';

export function postgresReminderOccurrenceActions(
  db: Db,
  clock = () => new Date(),
): ReminderOccurrenceActions {
  const access = (
    target: ReminderOccurrenceTarget,
    operationId: string,
    choice?: ReminderOccurrenceChoice,
  ) =>
    db.transaction(async (tx) => {
      await lockPostgresPrivacyObservationFence(tx, target.agentId);
      const [row] = await tx
        .select({ message: messages, task: tasks })
        .from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .leftJoin(tasks, eq(tasks.id, messages.taskId))
        .where(
          and(
            eq(messages.id, target.messageId),
            eq(conversations.id, target.conversationId),
            eq(conversations.agentId, target.agentId),
            eq(conversations.channel, 'chat'),
          ),
        )
        .for('update', { of: messages });
      if (!row) return null;
      const retained = retainedReminderOccurrenceReceipt(target, row.message, operationId);
      if (retained || !choice) return retained;
      if (!row.task || row.message.channelMessageId !== `scheduled-reminder:${row.task.id}`)
        return null;
      const trigger = row.task.trigger as { payload?: { scheduleId?: string } } | null;
      const scheduleId = trigger?.payload?.scheduleId;
      if (!scheduleId) return null;
      const [schedule] = await tx
        .select()
        .from(schedules)
        .where(and(eq(schedules.id, scheduleId), eq(schedules.agentId, target.agentId)))
        .for('share');
      if (!schedule) return null;
      const now = clock();
      if (schedule.name.startsWith(SNOOZED_REMINDER_SCHEDULE_PREFIX)) {
        if (choice.decision !== 'done') return null;
        const template = reminderScheduleTemplate(schedule.taskTemplate);
        const parentId = template.snoozedReminderMessageId;
        const originalId = template.snoozedReminderSourceScheduleId;
        if (typeof parentId !== 'string' || typeof originalId !== 'string') return null;
        const [parent] = await tx
          .select({ message: messages, task: tasks, schedule: schedules })
          .from(messages)
          .innerJoin(tasks, eq(tasks.id, messages.taskId))
          .innerJoin(schedules, eq(schedules.id, originalId))
          .where(and(eq(messages.id, parentId), eq(messages.conversationId, target.conversationId)))
          .for('share', { of: [messages, schedules] });
        if (!parent || parent.message.channelMessageId !== `scheduled-reminder:${parent.task.id}`)
          return null;
        const source = firedReminderFollowUpSource(
          target,
          row.message,
          row.task,
          schedule,
          parent.message,
          parent.task,
          parent.schedule,
        );
        if (!source) return null;
        const result = stageReminderOccurrenceDecision(source, target, choice, now, schedule.id);
        if (!result?.parts) return result?.receipt ?? null;
        await tx
          .update(messages)
          .set({ parts: result.parts })
          .where(eq(messages.id, target.messageId));
        return result.receipt;
      }
      const source = reminderOccurrenceSource(target, row.message, row.task, schedule);
      if (!source) return null;
      const childId = reminderFollowUpScheduleId(target);
      const result = stageReminderOccurrenceDecision(source, target, choice, now, childId);
      if (!result?.parts) return result?.receipt ?? null;
      const child = snoozedReminderSchedule(
        target,
        childId,
        schedule.id,
        result.wakeAt ?? now,
        now,
      );
      if (result.wakeAt) {
        await tx.insert(schedules).values(child);
      } else if (source.receipts.snooze) {
        // The scheduled executor takes the same schedule lock before committing a delivery.
        const [pending] = await tx
          .select()
          .from(schedules)
          .where(and(eq(schedules.id, child.id), eq(schedules.agentId, target.agentId)))
          .for('update');
        if (!pending || pending.name !== child.name) return null;
        const template = reminderScheduleTemplate(pending.taskTemplate);
        if (template.snoozedReminderMessageId !== target.messageId || template.reminderDeliveredAt)
          return null;
        await tx
          .update(schedules)
          .set({
            enabled: false,
            nextRunAt: null,
            updatedAt: now,
            taskTemplate: { ...template, reminderCancelledAt: now.toISOString() },
          })
          .where(eq(schedules.id, child.id));
      }
      await tx
        .update(messages)
        .set({ parts: result.parts })
        .where(eq(messages.id, target.messageId));
      return result.receipt;
    });
  return {
    kind: 'reminder-occurrence-actions',
    read: (target, operationId) => access(target, operationId),
    decide: (target, choice) => access(target, choice.operationId, choice),
  };
}
