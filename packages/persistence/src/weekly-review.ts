import type { Records } from './records.js';

export const WEEKLY_REVIEW_SCHEDULE = {
  name: 'weekly-review',
  cron: '0 18 * * 0',
  enabled: true,
  taskTemplate: { type: 'scheduled', budgetUsdLimit: '0.00', job: 'weekly-review.compose' },
} as const;

export const WEEKLY_REVIEW_TEMPLATE_KEY = `assistant.schedule.${WEEKLY_REVIEW_SCHEDULE.name}`;

export function isWeeklyReviewSchedule(row: Records['schedules']): boolean {
  const template = row.taskTemplate as { job?: string; conversationId?: string } | null;
  return (
    row.name === WEEKLY_REVIEW_SCHEDULE.name &&
    row.cron === WEEKLY_REVIEW_SCHEDULE.cron &&
    row.seedTemplateKey === WEEKLY_REVIEW_TEMPLATE_KEY &&
    !row.seedReviewRequired &&
    template?.job === WEEKLY_REVIEW_SCHEDULE.taskTemplate.job &&
    !template.conversationId
  );
}
