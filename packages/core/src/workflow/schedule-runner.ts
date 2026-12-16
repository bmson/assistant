import {
  DAILY_BRIEFING,
  type GoalOccurrenceGuard,
  isBuiltInTomorrowCheck,
  isCareLeadSchedule,
  isWeeklyRenewalLeadSchedule,
  isWeeklyReviewSchedule,
  newsSearchFromTemplate,
  ownerLocalDay,
  REPAIR_POLL_INTERVAL_MS,
  SAVED_NEWS_SEARCH,
  type ScheduleRecord,
  type ScheduleRepository,
  scheduleBatch,
  scheduleCanRun,
  TOMORROW_CHECK_SCHEDULE,
} from '@assistant/persistence';
import { InboundEventSchema } from '../events.js';
import { isCodeJobEnabled } from '../memory/jobs.js';
import type { AutonomyGrant } from './autonomy.js';
import { deriveTaskTitle, type TaskType } from './machine.js';
import { nextRun, startOfZonedDay, zonedDaySpanMs, zonedParts } from './schedule-time.js';
import {
  careLeadWindow,
  weeklyRenewalLeadWindow,
  weeklyReviewWindow,
} from './weekly-review-time.js';

export interface ScheduledTaskTemplate {
  type?: TaskType;
  instruction?: string;
  job?: string;
  weeklyAuditGrantRevision?: string;
  reminderText?: string;
  reminderKind?: 'once' | 'recurring' | 'event_completion';
  reminderEventDependency?: unknown;
  budgetUsdLimit?: string;
  maxSteps?: number;
  goalId?: string;
  conversationId?: string;
  taintedOrigin?: boolean;
}
export interface SchedulePreparation {
  action: 'fire' | 'skip' | 'disable';
  goalGuard?: GoalOccurrenceGuard;
  autonomyGrant?: AutonomyGrant;
  /** Replaces the template's standing instruction for this firing, e.g. with a goal's latest progress. */
  instruction?: string;
}
export interface ScheduleRunnerOptions {
  batch?: number;
  now?: Date;
  isJobEnabled?: (job: string) => boolean;
  /** Goal state remains a separate domain dependency; absent adapters reject the sweep before firing that goal. */
  prepareGoal?: (
    row: ScheduleRecord,
    template: ScheduledTaskTemplate,
  ) => Promise<SchedulePreparation>;
  onCreated?: (taskId: string, generation: number) => void;
}

let cachedRepairDay: { timezone: string; day: string; interval: number } | undefined;

// Spread at most 96 poll opportunities over the owner's day, including
// half-hour and full-hour clock changes. Short days keep the 15-minute floor.
function repairPollInterval(timezone: string, now: Date): number {
  const day = ownerLocalDay(timezone, now);
  if (cachedRepairDay?.timezone === timezone && cachedRepairDay.day === day)
    return cachedRepairDay.interval;

  const span = zonedDaySpanMs(timezone, day);
  const interval = Math.max(REPAIR_POLL_INTERVAL_MS, Math.ceil(span / 96));
  cachedRepairDay = { timezone, day, interval };
  return interval;
}

/** Bounded provider-neutral tick. Persistence rechecks snapshots at every mutation. */
export async function runScheduleBatch(
  repository: ScheduleRepository,
  timezone: string,
  options: ScheduleRunnerOptions = {},
): Promise<Array<{ schedule: string; taskId: string }>> {
  const now = options.now ?? new Date();
  const batch = scheduleBatch(options.batch);
  for (const row of await repository.listUninitialized(batch)) {
    if (scheduleCanRun(row)) {
      const lead = isCareLeadSchedule(row)
        ? careLeadWindow(timezone, now)
        : isWeeklyRenewalLeadSchedule(row)
          ? weeklyRenewalLeadWindow(timezone, now)
          : null;
      await repository.initialize(row, lead?.dueAt ?? nextRun(row.cron, timezone, now), now);
    }
  }
  const fired: Array<{ schedule: string; taskId: string }> = [];
  for (const candidate of await repository.listDue(now, batch)) {
    if (!scheduleCanRun(candidate) || !candidate.nextRunAt) continue;
    const template = (candidate.taskTemplate ?? {}) as ScheduledTaskTemplate;
    let row = candidate;
    if (
      row.name === DAILY_BRIEFING &&
      template.job === 'briefing.compose' &&
      zonedParts(timezone, candidate.nextRunAt).date < zonedParts(timezone, now).date
    ) {
      // A stopped scheduler must not spend today's firing on an earlier date.
      // Rebase without stamping lastRunAt, so a pre-cron foreground open can
      // still claim today's occurrence. Both writes use the schedule fence.
      const start = startOfZonedDay(timezone, now);
      const rebased = await repository.commitOccurrence({
        expected: row,
        now,
        mode: 'rebase-missed-briefing',
        nextRunAt: nextRun(row.cron, timezone, new Date(start.getTime() - 1)),
        enabled: true,
        task: null,
      });
      if (!rebased) continue;
      row = rebased.schedule;
    }
    const weekly = template.job === 'weekly-review.compose';
    const careLead = weekly && isCareLeadSchedule(row);
    const renewalLead = weekly && isWeeklyRenewalLeadSchedule(row);
    const reviewWindow = careLead
      ? careLeadWindow(timezone, now)
      : renewalLead
        ? weeklyRenewalLeadWindow(timezone, now)
        : weekly && isWeeklyReviewSchedule(row)
          ? weeklyReviewWindow(timezone, now)
          : null;
    if (reviewWindow && row.nextRunAt && row.nextRunAt < reviewWindow.dueAt) {
      // Commit the eligible slot without granting it the old occurrence's identity.
      // A crash here leaves the new occurrence due for the next sweep.
      const rebased = await repository.commitOccurrence({
        expected: row,
        now,
        mode: careLead
          ? 'rebase-missed-care-lead'
          : renewalLead
            ? 'rebase-missed-weekly-renewal-lead'
            : 'rebase-missed-weekly-review',
        nextRunAt: reviewWindow.dueAt,
        enabled: true,
        task: null,
      });
      if (!rebased) continue;
      row = rebased.schedule;
    }
    if (!row.nextRunAt || row.nextRunAt > now) continue;
    // A second report or restored checkpoint may have armed this occurrence early.
    // The stored last firing survives retries and is fenced by commitOccurrence.
    if (
      row.name === 'self-repair' &&
      template.job === 'self.repair' &&
      row.lastRunAt &&
      now.getTime() < row.lastRunAt.getTime() + repairPollInterval(timezone, now)
    )
      continue;
    let preparation: SchedulePreparation = { action: 'fire' };
    if (template.job && !(options.isJobEnabled ?? isCodeJobEnabled)(template.job)) {
      preparation = { action: 'skip' };
    } else if (template.goalId) {
      if (!options.prepareGoal)
        throw new Error('Goal schedule requires a goal preparation adapter');
      preparation = await options.prepareGoal(row, template);
    }
    const create =
      preparation.action === 'fire' &&
      (!weekly || reviewWindow?.dueAt.getTime() === row.nextRunAt.getTime());
    const enabled =
      preparation.action !== 'disable' && !(create && template.reminderKind === 'once');
    const savedQuery =
      row.name === SAVED_NEWS_SEARCH ? newsSearchFromTemplate(row.taskTemplate) : null;
    const event = create
      ? InboundEventSchema.parse({
          source: 'schedule',
          externalEventId: `schedule:${row.id}:${row.nextRunAt.toISOString()}`,
          agentId: row.agentId,
          conversationId: template.conversationId,
          trust: 'assistant',
          payload: {
            schedule: row.name,
            instruction: preparation.instruction ?? template.instruction ?? row.name,
            ...(template.goalId ? { goalId: template.goalId } : {}),
            ...(template.job ? { job: template.job } : {}),
            ...(template.weeklyAuditGrantRevision
              ? { weeklyAuditGrantRevision: template.weeklyAuditGrantRevision }
              : {}),
            ...(template.reminderText ? { reminderText: template.reminderText } : {}),
            ...(template.reminderKind ? { reminderKind: template.reminderKind } : {}),
            ...(template.reminderEventDependency
              ? { reminderEventDependency: template.reminderEventDependency }
              : {}),
            ...(row.name === TOMORROW_CHECK_SCHEDULE.name
              ? {
                  eveningCommitmentCheck: isBuiltInTomorrowCheck(row.name, row.taskTemplate),
                  eveningCron: row.cron,
                }
              : {}),
            ...(savedQuery ? { newsSearchRevision: savedQuery.revision } : {}),
            ...(savedQuery?.briefingConsent?.enabled
              ? { newsBriefingConsentRevision: savedQuery.briefingConsent.revision }
              : {}),
            scheduleId: row.id,
            occurrenceId: `schedule:${row.id}:${row.nextRunAt.toISOString()}`,
            ...(template.taintedOrigin ? { taintedOrigin: true } : {}),
          },
        })
      : null;
    const committed = await repository.commitOccurrence({
      expected: row,
      ...(create && preparation.goalGuard ? { goalGuard: preparation.goalGuard } : {}),
      now,
      mode: 'due',
      enabled,
      nextRunAt: enabled ? nextRun(row.cron, timezone, now) : null,
      task: event
        ? {
            agentId: row.agentId,
            conversationId: template.conversationId,
            type: template.type ?? 'scheduled',
            trust: 'assistant',
            trigger: event,
            externalEventId: event.externalEventId,
            title: deriveTaskTitle(event),
            goalId: template.goalId,
            budgetUsdLimit: template.budgetUsdLimit,
            maxSteps: template.maxSteps,
            ...(preparation.autonomyGrant ? { autonomyGrant: preparation.autonomyGrant } : {}),
          }
        : null,
    });
    if (committed?.task?.created) {
      const task = committed.task.task;
      fired.push({ schedule: row.name, taskId: task.id });
      options.onCreated?.(task.id, task.queueGeneration);
    }
  }
  return fired;
}
