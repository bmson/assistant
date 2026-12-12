import type { Records } from './records.js';

export const WEEKLY_REVIEW_SCHEDULE = {
  name: 'weekly-review',
  cron: '0 18 * * 0',
  enabled: true,
  taskTemplate: { type: 'scheduled', budgetUsdLimit: '0.00', job: 'weekly-review.compose' },
} as const;

export const WEEKLY_REVIEW_TEMPLATE_KEY = `assistant.schedule.${WEEKLY_REVIEW_SCHEDULE.name}`;

export const CARE_LEAD_SCHEDULE = {
  ...WEEKLY_REVIEW_SCHEDULE,
  name: 'school-care-lead',
  cron: '0 8 * * *',
} as const;

export const WEEKLY_RENEWAL_LEAD_SCHEDULE = {
  ...WEEKLY_REVIEW_SCHEDULE,
  name: 'weekly-renewal-lead',
  cron: '0 18 * * 1-6',
} as const;

export function isCareLeadSchedule(row: Records['schedules']): boolean {
  return matchesReviewSchedule(row, CARE_LEAD_SCHEDULE);
}

export function isWeeklyReviewSchedule(row: Records['schedules']): boolean {
  return matchesReviewSchedule(row, WEEKLY_REVIEW_SCHEDULE);
}

export function isWeeklyRenewalLeadSchedule(row: Records['schedules']): boolean {
  return matchesReviewSchedule(row, WEEKLY_RENEWAL_LEAD_SCHEDULE);
}

function matchesReviewSchedule(
  row: Records['schedules'],
  definition: { name: string; cron: string },
): boolean {
  const template = row.taskTemplate as { job?: string; conversationId?: string } | null;
  return (
    row.name === definition.name &&
    row.cron === definition.cron &&
    row.seedTemplateKey === `assistant.schedule.${definition.name}` &&
    !row.seedReviewRequired &&
    template?.job === WEEKLY_REVIEW_SCHEDULE.taskTemplate.job &&
    !template.conversationId
  );
}

/** This grant applies to one owner and the exact managed weekly schedule. */
export function weeklyRenewalGrantKey(agentId: string, scheduleId: string) {
  return `weekly-renewals:grant:${agentId}:${scheduleId}`;
}

export function weeklyRenewalGrantRevision(value: unknown): string | null {
  return typeof value === 'string' && /^weekly-renewals:v1:[a-f0-9-]{36}$/u.test(value)
    ? value
    : null;
}
