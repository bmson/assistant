import { z } from 'zod';
import { notificationDeliveryKey } from './notification-delivery.js';
import type { Records } from './records.js';
import { REMINDER_SCHEDULE_PREFIX, reminderScheduleTemplate } from './reminders.js';

export const SNOOZED_REMINDER_SCHEDULE_PREFIX = 'reminder:occurrence-snooze:';
const SNOOZE_MS = 60 * 60 * 1000;
const decisionSchema = z.enum(['snooze', 'done']);
export const reminderOccurrenceChoice = z.strictObject({
  decision: decisionSchema,
  operationId: z.string().regex(/^reminder-occurrence:[0-9a-f]{64}$/),
});
export type ReminderOccurrenceChoice = z.infer<typeof reminderOccurrenceChoice>;

const receipt = reminderOccurrenceChoice.extend({
  recordedAt: z.iso.datetime(),
  wakeAt: z.iso.datetime().nullable(),
  followUpScheduleId: z.uuid().nullable(),
});
const receiptsSchema = z.strictObject({ snooze: receipt.optional(), done: receipt.optional() });

export type ReminderOccurrenceReceipt = z.infer<typeof receipt>;
export type ReminderOccurrenceTarget = {
  agentId: string;
  conversationId: string;
  messageId: string;
  cardId?: string;
};
export type ReminderOccurrenceState =
  | { status: 'open' | 'done-only' | 'done' | 'follow-up-sent' | 'unavailable' }
  | { status: 'snoozed'; wakeAt: string };
export interface ReminderOccurrenceActions {
  readonly kind: 'reminder-occurrence-actions';
  state?(target: ReminderOccurrenceTarget): Promise<ReminderOccurrenceState | null>;
  read(
    target: ReminderOccurrenceTarget,
    operationId: string,
  ): Promise<ReminderOccurrenceReceipt | null>;
  decide(
    target: ReminderOccurrenceTarget,
    choice: ReminderOccurrenceChoice,
  ): Promise<ReminderOccurrenceReceipt | null>;
}

export function reminderOccurrenceOperation(
  target: ReminderOccurrenceTarget,
  decision: ReminderOccurrenceChoice['decision'],
) {
  return notificationDeliveryKey(
    'reminder-occurrence',
    target.agentId,
    target.conversationId,
    target.messageId,
    decision,
  );
}

export function reminderFollowUpScheduleId(target: ReminderOccurrenceTarget) {
  const hex = reminderOccurrenceOperation(target, 'snooze').slice('reminder-occurrence:'.length);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function savedReminderOccurrenceCard(
  target: ReminderOccurrenceTarget,
  message: Records['messages'],
) {
  if (
    message.id !== target.messageId ||
    message.conversationId !== target.conversationId ||
    message.role !== 'assistant' ||
    message.origin !== 'assistant' ||
    message.hiddenAt ||
    !message.taskId ||
    (target.cardId !== undefined && target.cardId !== `reminder-fired:${message.taskId}`) ||
    !message.text.trim() ||
    !Array.isArray(message.parts)
  )
    return null;
  const parts = message.parts as Array<{ type?: string; data?: Record<string, unknown> }>;
  const indexes = parts.flatMap((part, index) =>
    part?.type === 'data-card' &&
    part.data?.kind === 'proactive-alert' &&
    part.data?.id === `reminder-fired:${message.taskId}` &&
    part.data?.category === 'commitment' &&
    part.data?.title === message.text
      ? [index]
      : [],
  );
  const index = indexes[0];
  const part = index === undefined ? undefined : parts[index];
  if (indexes.length !== 1 || index === undefined || !part?.data) return null;
  const parsed = receiptsSchema.safeParse(part.data.reminderOccurrenceReceipts ?? {});
  if (!parsed.success) return null;
  for (const decision of ['snooze', 'done'] as const) {
    const saved = parsed.data[decision];
    if (
      saved &&
      (saved.decision !== decision ||
        saved.operationId !== reminderOccurrenceOperation(target, decision) ||
        (decision === 'snooze'
          ? !saved.wakeAt || saved.followUpScheduleId !== reminderFollowUpScheduleId(target)
          : saved.wakeAt !== null || saved.followUpScheduleId !== null))
    )
      return null;
  }
  return { parts, part, index, receipts: parsed.data };
}

export function retainedReminderOccurrenceReceipt(
  target: ReminderOccurrenceTarget,
  message: Records['messages'],
  operationId: string,
) {
  const card = savedReminderOccurrenceCard(target, message);
  return card
    ? (Object.values(card.receipts).find((saved) => saved?.operationId === operationId) ?? null)
    : null;
}

function reminderOccurrenceMatchesTask(
  target: ReminderOccurrenceTarget,
  message: Records['messages'],
  task: Records['tasks'],
  schedule: Records['schedules'],
) {
  const payload = (
    task.trigger as { payload?: { scheduleId?: string; occurrenceId?: string } } | null
  )?.payload;
  return (
    schedule.agentId === target.agentId &&
    task.agentId === target.agentId &&
    message.taskId === task.id &&
    Boolean(payload?.occurrenceId) &&
    task.externalEventId === payload?.occurrenceId &&
    payload?.scheduleId === schedule.id
  );
}

export function reminderOccurrenceSource(
  target: ReminderOccurrenceTarget,
  message: Records['messages'],
  task: Records['tasks'],
  schedule: Records['schedules'],
) {
  const template = reminderScheduleTemplate(schedule.taskTemplate);
  if (
    !reminderOccurrenceMatchesTask(target, message, task, schedule) ||
    !schedule.name.startsWith(REMINDER_SCHEDULE_PREFIX) ||
    schedule.name.startsWith(SNOOZED_REMINDER_SCHEDULE_PREFIX) ||
    !['once', 'recurring'].includes(template.reminderKind ?? '') ||
    template.reminderText?.trim() !== message.text
  )
    return null;
  const card = savedReminderOccurrenceCard(target, message);
  return card
    ? { ...card, cancelled: Boolean(template.reminderCancelledAt), doneOnly: false }
    : null;
}

export function firedReminderFollowUpSource(
  target: ReminderOccurrenceTarget,
  message: Records['messages'],
  task: Records['tasks'],
  schedule: Records['schedules'],
  parent: Records['messages'],
  parentTask: Records['tasks'],
  original: Records['schedules'],
) {
  if (
    !reminderOccurrenceMatchesTask(target, message, task, schedule) ||
    message.text !== parent.text
  )
    return null;
  const parentTarget = {
    agentId: target.agentId,
    conversationId: target.conversationId,
    messageId: parent.id,
  };
  const template = reminderScheduleTemplate(schedule.taskTemplate);
  const source = reminderOccurrenceSource(parentTarget, parent, parentTask, original);
  const snooze = source?.receipts.snooze;
  if (
    !source ||
    source.cancelled ||
    source.receipts.done ||
    !snooze?.wakeAt ||
    template.reminderKind !== 'once' ||
    !template.reminderDeliveredAt ||
    template.reminderCancelledAt ||
    template.conversationId !== target.conversationId ||
    template.snoozedReminderMessageId !== parent.id ||
    template.snoozedReminderSourceScheduleId !== original.id ||
    template.reminderFirstFiresAt !== snooze.wakeAt ||
    schedule.name !== `${SNOOZED_REMINDER_SCHEDULE_PREFIX}${parent.id}` ||
    schedule.id !== snooze.followUpScheduleId ||
    task.externalEventId !== `schedule:${schedule.id}:${snooze.wakeAt}`
  )
    return null;
  const card = savedReminderOccurrenceCard(target, message);
  return card && !card.receipts.snooze ? { ...card, cancelled: false, doneOnly: true } : null;
}

export function stageReminderOccurrenceDecision(
  source: NonNullable<ReturnType<typeof reminderOccurrenceSource>>,
  target: ReminderOccurrenceTarget,
  choice: ReminderOccurrenceChoice,
  now: Date,
  followUpScheduleId: string,
) {
  if (
    choice.operationId !== reminderOccurrenceOperation(target, choice.decision) ||
    (source.doneOnly && choice.decision !== 'done')
  )
    return null;
  const prior = source.receipts[choice.decision];
  if (prior) return { receipt: prior };
  if (
    source.cancelled ||
    source.receipts.done ||
    (choice.decision === 'snooze' && source.receipts.snooze)
  )
    return null;
  const wakeAt = choice.decision === 'snooze' ? new Date(now.getTime() + SNOOZE_MS) : null;
  const receipt: ReminderOccurrenceReceipt = {
    ...choice,
    recordedAt: now.toISOString(),
    wakeAt: wakeAt?.toISOString() ?? null,
    followUpScheduleId: wakeAt ? followUpScheduleId : null,
  };
  const parts = [...source.parts];
  parts[source.index] = {
    ...source.part,
    data: {
      ...source.part.data,
      reminderOccurrenceReceipts: { ...source.receipts, [choice.decision]: receipt },
    },
  };
  return { receipt, parts, wakeAt };
}

export function snoozedReminderSchedule(
  target: ReminderOccurrenceTarget,
  id: string,
  sourceScheduleId: string,
  wakeAt: Date,
  now: Date,
): Records['schedules'] {
  return {
    id,
    agentId: target.agentId,
    name: `${SNOOZED_REMINDER_SCHEDULE_PREFIX}${target.messageId}`,
    cron: '* * * * *',
    enabled: true,
    nextRunAt: wakeAt,
    lastRunAt: null,
    createdAt: now,
    updatedAt: now,
    seedTemplateKey: null,
    seedTemplateRevision: null,
    seedDefinition: null,
    seedReviewRequired: false,
    taskTemplate: {
      job: 'reminder.notify',
      type: 'scheduled',
      reminderKind: 'once',
      reminderText: 'Snoozed reminder',
      reminderFirstFiresAt: wakeAt.toISOString(),
      conversationId: target.conversationId,
      snoozedReminderMessageId: target.messageId,
      snoozedReminderSourceScheduleId: sourceScheduleId,
      instruction: 'Deliver the saved snoozed reminder.',
    },
  };
}

export function savedReminderMessageParts(taskId: string, text: string): unknown[] {
  return [
    { type: 'text', text },
    {
      type: 'data-card',
      data: {
        kind: 'proactive-alert',
        id: `reminder-fired:${taskId}`,
        category: 'commitment',
        urgencyLabel: 'Reminder',
        title: text,
      },
    },
  ];
}

export function currentSnoozedReminderText(
  child: Records['schedules'],
  parent: Records['messages'] | undefined,
  original: Records['schedules'] | undefined,
) {
  const template = reminderScheduleTemplate(child.taskTemplate);
  if (
    !original ||
    original.id !== template.snoozedReminderSourceScheduleId ||
    original.agentId !== child.agentId ||
    reminderScheduleTemplate(original.taskTemplate).reminderCancelledAt ||
    !parent ||
    reminderScheduleTemplate(original.taskTemplate).reminderText?.trim() !== parent.text ||
    parent.hiddenAt ||
    parent.role !== 'assistant' ||
    parent.origin !== 'assistant' ||
    parent.id !== template.snoozedReminderMessageId ||
    parent.conversationId !== template.conversationId ||
    child.name !== `${SNOOZED_REMINDER_SCHEDULE_PREFIX}${parent.id}` ||
    !parent.taskId ||
    !Array.isArray(parent.parts)
  )
    return null;
  const parts = parent.parts as Array<{ type?: string; data?: Record<string, unknown> }>;
  const matches = parts.filter(
    (part) =>
      part?.type === 'data-card' &&
      part.data?.id === `reminder-fired:${parent.taskId}` &&
      part.data?.title === parent.text,
  );
  if (matches.length !== 1) return null;
  const parsed = receiptsSchema.safeParse(matches[0]?.data?.reminderOccurrenceReceipts);
  if (
    !parsed.success ||
    parsed.data.done ||
    parsed.data.snooze?.followUpScheduleId !== child.id ||
    parsed.data.snooze.wakeAt !== template.reminderFirstFiresAt
  )
    return null;
  return parent.text.trim() ? parent.text : null;
}
