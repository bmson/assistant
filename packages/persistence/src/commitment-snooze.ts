import { z } from 'zod';
import {
  type CommitmentReminderDecision,
  commitmentReminderDecision,
} from './commitment-resolution.js';
import { notificationDeliveryKey } from './notification-delivery.js';
import type { Records } from './records.js';

export const COMMITMENT_NOTIFICATION_SNOOZE_MS = 60 * 60_000;

export function commitmentCanSnoozeForOneHour(dueAt: string, now: Date): boolean {
  return now.getTime() + COMMITMENT_NOTIFICATION_SNOOZE_MS < Date.parse(dueAt);
}

export function commitmentSnoozeOperationId(
  agentId: string,
  input: Omit<CommitmentReminderDecision, 'operationId'>,
): string {
  const digest = notificationDeliveryKey(
    'commitment-snooze-one-hour',
    'snooze-reminder',
    agentId,
    input.id,
    input.dueAt,
    input.expectedUpdatedAt,
  ).slice('commitment-snooze-one-hour:'.length);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export function commitmentSnoozeReceiptId(commitmentId: string, operationId: string): string {
  return `${commitmentId}:${operationId}`;
}

export const commitmentSnoozeReceipt = commitmentReminderDecision.extend({
  status: z.literal('snoozed'),
  snoozedUntil: z.iso.datetime({ precision: 3 }),
});

export type CommitmentSnoozeReceipt = z.infer<typeof commitmentSnoozeReceipt>;

export function sameCommitmentSnooze(receipt: unknown, input: CommitmentReminderDecision) {
  const saved = commitmentSnoozeReceipt.safeParse(receipt);
  if (!saved.success) return null;
  const result = saved.data;
  return result.id === input.id &&
    result.dueAt === input.dueAt &&
    result.expectedUpdatedAt === input.expectedUpdatedAt &&
    result.operationId === input.operationId
    ? result
    : null;
}

type Commitment = Pick<
  Records['commitments'],
  'id' | 'agentId' | 'status' | 'dueAt' | 'resolvedAt' | 'updatedAt'
>;
type SnoozePatch = { status: 'snoozed'; snoozedUntil: Date; updatedAt: Date };

export function commitmentReminderSnooze(
  row: Commitment,
  agentId: string,
  input: CommitmentReminderDecision,
  previous: unknown,
  now: Date,
  apply: boolean,
): { receipt: CommitmentSnoozeReceipt; patch?: SnoozePatch } | null {
  if (
    row.agentId !== agentId ||
    row.id !== input.id ||
    commitmentSnoozeOperationId(agentId, input) !== input.operationId
  )
    return null;

  if (previous != null) {
    const receipt = sameCommitmentSnooze(previous, input);
    return receipt ? { receipt } : null;
  }

  if (
    !apply ||
    row.resolvedAt != null ||
    !['open', 'stale', 'snoozed'].includes(row.status) ||
    !(row.dueAt instanceof Date) ||
    !Number.isFinite(row.dueAt.getTime()) ||
    row.dueAt.toISOString() !== input.dueAt ||
    !(row.updatedAt instanceof Date) ||
    !Number.isFinite(row.updatedAt.getTime()) ||
    row.updatedAt.toISOString() !== input.expectedUpdatedAt ||
    !commitmentCanSnoozeForOneHour(input.dueAt, now)
  )
    return null;

  const snoozedUntil = new Date(now.getTime() + COMMITMENT_NOTIFICATION_SNOOZE_MS);
  return {
    receipt: { ...input, status: 'snoozed', snoozedUntil: snoozedUntil.toISOString() },
    patch: {
      status: 'snoozed',
      snoozedUntil,
      updatedAt: new Date(Math.max(now.getTime(), row.updatedAt.getTime() + 1)),
    },
  };
}
