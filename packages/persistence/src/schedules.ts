import { DAILY_BRIEFING } from './briefing.js';
import type { PrivateEarlyBriefing } from './derived-health.js';
import type { GoalSessionState } from './goals.js';
import type { Records } from './records.js';
import { reminderScheduleTemplate } from './reminders.js';
import type { TaskCreateInput, TaskCreateResult } from './task-creation.js';
import {
  isCareLeadSchedule,
  isWeeklyRenewalLeadSchedule,
  isWeeklyReviewSchedule,
} from './weekly-review.js';

export type ScheduleRecord = Records['schedules'];
export interface ScheduleCreateInput {
  agentId: string;
  name: string;
  cron: string;
  taskTemplate: unknown;
  enabled?: boolean;
  nextRunAt: Date | null;
}
export interface GoalOccurrenceGuard {
  goal: NonNullable<GoalSessionState['goal']>;
  openTasks: GoalSessionState['openTasks'];
  supersedeTaskIds: string[];
}
export interface ScheduleOccurrence {
  expected: ScheduleRecord;
  /** Read-only preparation; supersession is committed with this occurrence. */
  goalGuard?: GoalOccurrenceGuard;
  /** Installation-local authority committed alongside the ordinary occurrence, outside its task. */
  privateEarlyBriefing?: PrivateEarlyBriefing;
  now: Date;
  /** Early wake briefs must supply an unchanged snapshot just like ordinary firings. */
  mode:
    | 'due'
    | 'early'
    | 'rebase-missed-briefing'
    | 'rebase-missed-weekly-review'
    | 'rebase-missed-care-lead'
    | 'rebase-missed-weekly-renewal-lead';
  nextRunAt: Date | null;
  enabled: boolean;
  /** Null advances a skipped/disabled job without creating work. */
  task: TaskCreateInput | null;
}
export interface ScheduleCommitResult {
  schedule: ScheduleRecord;
  task: TaskCreateResult | null;
}
export interface ScheduleRepository {
  readonly kind: 'schedule-repository';
  /** Owner-scoped ID keyset page. Cursor is the last scanned ID; null means exhausted. */
  listPage(
    agentId: string,
    options?: { afterId?: string; limit?: number },
  ): Promise<{ items: ScheduleRecord[]; nextCursor: string | null }>;
  /** Create once per agent/name; an existing schedule is returned unchanged. */
  ensure(input: ScheduleCreateInput): Promise<ScheduleRecord>;
  getByName(agentId: string, name: string): Promise<ScheduleRecord | null>;
  /** Owner settings mutation. Reminder schedules are excluded by every adapter. */
  setOwnerEnabled(agentId: string, scheduleId: string, enabled: boolean): Promise<boolean>;
  listUninitialized(limit?: number): Promise<ScheduleRecord[]>;
  listDue(now: Date, limit?: number): Promise<ScheduleRecord[]>;
  initialize(expected: ScheduleRecord, nextRunAt: Date, now: Date): Promise<boolean>;
  /** Rechecks the entire snapshot, cancellation and due time under the adapter's lock.
   * Task creation and schedule advancement commit together. Firestore includes the
   * first outbox intent in that same transaction. No external side effects here. */
  commitOccurrence(input: ScheduleOccurrence): Promise<ScheduleCommitResult | null>;
}

export type DigestChange = {
  agentId: string;
  scheduleId: string;
  now: Date;
} & ({ action: 'move'; fromChat: string; toChat: string } | { action: 'cancel' | 'delete' });

export interface DigestScheduleRepository extends ScheduleRepository {
  changeDigest(input: DigestChange): Promise<ScheduleRecord | null>;
}

export function digestLifecycle(row: ScheduleRecord): 'cancelled' | 'deleted' | null {
  if (!row.name.startsWith('digest:')) return null;
  const status = (row.taskTemplate as { digestLifecycle?: unknown } | null)?.digestLifecycle;
  return status === 'cancelled' || status === 'deleted' ? status : null;
}

/** Apply an owner-scoped digest change to the snapshot read under the adapter's schedule lock. */
export function digestSchedulePatch(
  row: ScheduleRecord,
  input: DigestChange,
): Partial<Pick<ScheduleRecord, 'taskTemplate' | 'enabled' | 'nextRunAt' | 'updatedAt'>> | null {
  if (
    row.agentId !== input.agentId ||
    row.id !== input.scheduleId ||
    !row.name.startsWith('digest:') ||
    !row.taskTemplate ||
    typeof row.taskTemplate !== 'object'
  )
    return null;
  const template = row.taskTemplate as Record<string, unknown>;
  if (!template.digest || typeof template.conversationId !== 'string') return null;
  const lifecycle = digestLifecycle(row);
  if (input.action === 'move') {
    if (lifecycle || !row.enabled) return null;
    if (template.conversationId === input.toChat) return {};
    if (template.conversationId !== input.fromChat) return null;
    return { taskTemplate: { ...template, conversationId: input.toChat }, updatedAt: input.now };
  }
  if (lifecycle === 'deleted') return input.action === 'delete' ? {} : null;
  if (lifecycle === 'cancelled' && input.action === 'cancel') return {};
  return {
    enabled: false,
    nextRunAt: null,
    taskTemplate: {
      ...template,
      digestLifecycle: input.action === 'cancel' ? 'cancelled' : 'deleted',
    },
    updatedAt: input.now,
  };
}

export function scheduleBatch(limit = 100): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200)
    throw new Error('Invalid schedule batch');
  return limit;
}
export function scheduleTime(value: Date): void {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
    throw new Error('Invalid schedule time');
}
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, field) =>
    field && typeof field === 'object' && !Array.isArray(field)
      ? Object.fromEntries(Object.entries(field).sort(([a], [b]) => a.localeCompare(b)))
      : field,
  );
}
/** Compare decoded rows while locked, avoiding PostgreSQL sub-millisecond SQL timestamp equality. */
export function scheduleMatches(current: ScheduleRecord, expected: ScheduleRecord): boolean {
  return canonical(current) === canonical(expected);
}
export function scheduleCanRun(row: ScheduleRecord): boolean {
  const template = reminderScheduleTemplate(row.taskTemplate);
  return (
    row.enabled &&
    !digestLifecycle(row) &&
    !template.reminderCancelledAt &&
    !template.reminderDeliveredAt
  );
}
export function validateScheduleCreate(input: ScheduleCreateInput): void {
  if (!input.agentId || !input.name || !input.cron) throw new Error('Invalid schedule creation');
  if (input.nextRunAt !== null) scheduleTime(input.nextRunAt);
}
export function occurrenceIsCurrent(current: ScheduleRecord, input: ScheduleOccurrence): boolean {
  scheduleTime(input.now);
  if (input.nextRunAt !== null) scheduleTime(input.nextRunAt);
  if (
    input.mode === 'rebase-missed-briefing' ||
    input.mode === 'rebase-missed-weekly-review' ||
    input.mode === 'rebase-missed-care-lead' ||
    input.mode === 'rebase-missed-weekly-renewal-lead'
  ) {
    const job = (current.taskTemplate as { job?: unknown } | null)?.job;
    const reviewScheduleChecks = {
      'rebase-missed-weekly-review': isWeeklyReviewSchedule,
      'rebase-missed-care-lead': isCareLeadSchedule,
      'rebase-missed-weekly-renewal-lead': isWeeklyRenewalLeadSchedule,
    };
    const eligible =
      input.mode === 'rebase-missed-briefing'
        ? current.name === DAILY_BRIEFING && job === 'briefing.compose'
        : reviewScheduleChecks[input.mode](current) &&
          input.nextRunAt !== null &&
          input.nextRunAt <= input.now;
    if (!eligible || input.task || input.goalGuard || !input.enabled || !input.nextRunAt)
      throw new Error('Schedule does not support this missed-slot rebase');
    return (
      scheduleMatches(current, input.expected) &&
      scheduleCanRun(current) &&
      current.nextRunAt !== null &&
      current.nextRunAt <= input.now &&
      input.nextRunAt > current.nextRunAt
    );
  }
  if (input.enabled && (!input.nextRunAt || input.nextRunAt <= input.now))
    throw new Error('Schedule must advance past this firing');
  if (!input.enabled && input.nextRunAt !== null)
    throw new Error('Disabled schedule cannot have a next firing');
  if (!['due', 'early'].includes(input.mode)) throw new Error('Invalid schedule firing mode');
  if (!scheduleMatches(current, input.expected) || !scheduleCanRun(current)) return false;
  if (input.mode === 'due' && (!current.nextRunAt || current.nextRunAt > input.now)) return false;
  if (input.task) {
    const trigger = input.task.trigger as {
      source?: string;
      payload?: { scheduleId?: string; occurrenceId?: string };
    } | null;
    const eventId = input.task.externalEventId;
    const expectedEventId = current.nextRunAt
      ? `schedule:${current.id}:${current.nextRunAt.toISOString()}`
      : null;
    const validEvent =
      input.mode === 'due'
        ? eventId === expectedEventId
        : typeof eventId === 'string' &&
          eventId.startsWith(`schedule:${current.id}:wake:`) &&
          /^\d{4}-\d{2}-\d{2}$/.test(eventId.slice(`schedule:${current.id}:wake:`.length));
    if (
      input.task.agentId !== current.agentId ||
      input.task.trust !== 'assistant' ||
      input.task.parentTaskId ||
      trigger?.source !== 'schedule' ||
      trigger.payload?.scheduleId !== current.id ||
      !validEvent ||
      trigger.payload?.occurrenceId !== eventId
    )
      throw new Error('Task does not belong to this schedule occurrence');
  }
  return true;
}

export const GOAL_TASK_TERMINAL = ['done', 'failed', 'cancelled'];
export const GOAL_SUPERSEDED_PROGRESS = 'superseded by the next automatic session';
/** Unknown future assignment records must never enter generic goal automation. */
export function goalAutomationEligible(goal: object): boolean {
  return !('researchAssignment' in goal) || goal.researchAssignment == null;
}
/** Compare the complete goal and the exact open task versions while locked. */
export function goalOccurrenceIsCurrent(
  input: ScheduleOccurrence,
  goal: Records['goals'] | null,
  openTasks: GoalSessionState['openTasks'],
): boolean {
  const guard = input.goalGuard;
  if (!guard) {
    if (input.task?.goalId) throw new Error('Goal occurrence requires its preparation guard');
    return true;
  }
  if (
    !input.task ||
    input.task.goalId !== guard.goal.id ||
    input.task.agentId !== guard.goal.agentId
  )
    throw new Error('Goal occurrence is outside its preparation guard');
  if (
    !goal ||
    goal.status !== 'active' ||
    goal.archivedAt ||
    canonical(goal) !== canonical(guard.goal)
  )
    return false;
  if (!goalAutomationEligible(goal)) return false;
  const ordered = (rows: GoalSessionState['openTasks']) =>
    [...rows].sort((a, b) => a.id.localeCompare(b.id));
  if (canonical(ordered(openTasks)) !== canonical(ordered(guard.openTasks))) return false;
  if (
    new Set(guard.supersedeTaskIds).size !== guard.supersedeTaskIds.length ||
    guard.supersedeTaskIds.some(
      (id) => !openTasks.some((task) => task.id === id && task.status === 'needs_attention'),
    )
  )
    throw new Error('Invalid stalled task supersession');
  return true;
}

export const TOMORROW_CHECK_SCHEDULE = {
  name: 'tomorrow-check',
  cron: '30 19 * * *',
  taskTemplate: {
    type: 'scheduled',
    budgetUsdLimit: '0.10',
    instruction:
      "Do a short look-ahead at TOMORROW for the owner while there is still time to react tonight. Check: (1) tomorrow's events across every calendar you can read (calendar.list_events) — flag anything unexpected for the day of week: a school day with no school, a holiday or closure, a cancelled recurring event, an unusual gap or a conflict; (2) recent email (gmail.search newer_than:2d) for anything that names tomorrow or the next few days — a deadline, a form due, a pickup, a booking — that is NOT already on the calendar; (3) the ambient weather block when tomorrow involves outdoor plans. If something is genuinely worth knowing tonight, send ONE concise heads-up via owner.notify with ping=true: what it is, which day it concerns, and the sensible next step. Most evenings tomorrow is routine — then send nothing and finish with an empty reply; no message is the right answer when there is nothing to say.",
  },
} as const;

export const WEATHER_IMPACT_EVENING_SCHEDULE = {
  name: 'weather-impact-evening',
  cron: '30 19 * * *',
  taskTemplate: { type: 'scheduled', budgetUsdLimit: '0.00', job: 'weather-impact.evening' },
} as const;
