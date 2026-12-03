import { ownerLocalDay } from './nudge-policy.js';
import type { Records } from './records.js';

export const RENEWAL_DIGEST_SCHEDULE = {
  name: 'Monthly renewal digest (in-app)',
  cron: '0 9 1 * *',
  enabled: false,
  taskTemplate: { type: 'scheduled', budgetUsdLimit: '0.00', job: 'renewal.digest' },
} as const;

export const RENEWAL_DIGEST_MESSAGE_PART = 'data-renewal-digest';

export const RENEWAL_DIGEST_TEMPLATE_KEY = 'assistant.schedule.renewal-digest';

/** A queued task has authority only while its original owner opt-in is current. */
export function renewalScheduleGrant(
  schedule: Pick<
    Records['schedules'],
    | 'id'
    | 'agentId'
    | 'enabled'
    | 'cron'
    | 'nextRunAt'
    | 'lastRunAt'
    | 'seedTemplateKey'
    | 'seedReviewRequired'
    | 'taskTemplate'
  >,
  input: { agentId: string; scheduleId: string; dueAt: Date; timeZone: string; now: Date },
): boolean {
  const { agentId, scheduleId, dueAt, timeZone, now } = input;
  const { job, conversationId } = (schedule.taskTemplate ?? {}) as {
    job?: string;
    conversationId?: string;
  };
  const month = (at: Date) => ownerLocalDay(timeZone, at).slice(0, 7);
  return (
    schedule.id === scheduleId &&
    schedule.agentId === agentId &&
    schedule.enabled &&
    !schedule.seedReviewRequired &&
    schedule.seedTemplateKey === RENEWAL_DIGEST_TEMPLATE_KEY &&
    schedule.cron === RENEWAL_DIGEST_SCHEDULE.cron &&
    job === RENEWAL_DIGEST_SCHEDULE.taskTemplate.job &&
    !conversationId &&
    schedule.lastRunAt !== null &&
    schedule.lastRunAt >= dueAt &&
    schedule.nextRunAt !== null &&
    schedule.nextRunAt > dueAt &&
    dueAt <= now &&
    month(dueAt) === month(now)
  );
}
