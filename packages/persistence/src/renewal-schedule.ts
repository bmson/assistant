import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ownerLocalDay } from './nudge-policy.js';
import type { Records } from './records.js';

export const RENEWAL_DIGEST_SCHEDULE = {
  name: 'Monthly renewal digest (in-app)',
  cron: '0 9 1 * *',
  enabled: false,
  taskTemplate: { type: 'scheduled', budgetUsdLimit: '0.00', job: 'renewal.digest' },
} as const;

export const RENEWAL_DIGEST_MESSAGE_PART = 'data-renewal-digest';
export const monthlyRenewalRatingKind = 'monthly-renewal';

export function isMonthlyRenewalRatingCardId(id: unknown): id is string {
  return typeof id === 'string' && /^renewal:monthly-rating:[a-f0-9]{64}$/u.test(id);
}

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

export const renewalFact = z.object({
  kind: z.literal('renewal'),
  id: z.string().min(1).max(256),
  agentId: z.string(),
  issuer: z.string().trim().min(1).max(320),
  subscriptionReference: z.string().trim().min(1).max(256),
  renewalDate: z.iso.date().nullable(),
  sourceRefs: z.tuple([z.object({ kind: z.literal('email'), id: z.string().min(1).max(256) })]),
  at: z.iso.datetime({ precision: 3 }),
  validFrom: z.iso.datetime({ precision: 3 }),
  validTo: z.iso.datetime({ precision: 3 }).nullable(),
  supersededBy: z.string().nullable(),
  statementDate: z.iso.date().nullish(),
  effectiveDate: z.iso.date().nullish(),
  previousAmountMinor: z.number().int().nonnegative().nullish(),
  newAmountMinor: z.number().int().nonnegative().nullish(),
  amountChangeMinor: z.number().int().nullish(),
  cadence: z.enum(['month', 'year']).nullish(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullish(),
});
export type RenewalFact = z.infer<typeof renewalFact>;

export function renewalFactRevision(fact: RenewalFact): string {
  // Zod projected the compared fields in schema order. Database JSON field order is irrelevant.
  return createHash('sha256').update(JSON.stringify(fact)).digest('hex');
}
