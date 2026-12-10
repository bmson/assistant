import { z } from 'zod';
import { notificationDeliveryKey } from './notification-delivery.js';
import type { Records } from './records.js';

const canonicalTimestamp = z.iso.datetime({ precision: 3 }).refine((value) => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
});

export const commitmentReminderDecision = z.object({
  id: z.uuid(),
  dueAt: canonicalTimestamp,
  expectedUpdatedAt: canonicalTimestamp,
  operationId: z.uuid(),
});

export const commitmentCardBinding = commitmentReminderDecision.omit({ operationId: true });

export type CommitmentReminderDecision = z.infer<typeof commitmentReminderDecision>;

export function commitmentReminderOperationId(
  agentId: string,
  input: Omit<CommitmentReminderDecision, 'operationId'>,
): string {
  const digest = notificationDeliveryKey(
    'commitment-resolve',
    agentId,
    input.id,
    input.dueAt,
    input.expectedUpdatedAt,
  ).slice('commitment-resolve:'.length);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export const commitmentResolutionReceipt = commitmentReminderDecision.extend({
  status: z.literal('resolved'),
  resolvedAt: canonicalTimestamp,
});

export type CommitmentResolutionReceipt = z.infer<typeof commitmentResolutionReceipt>;

type Commitment = Pick<
  Records['commitments'],
  'id' | 'agentId' | 'status' | 'dueAt' | 'resolvedAt' | 'updatedAt'
> & { notificationResolveReceipt?: unknown };

export const OWNER_COMMITMENT_RESOLUTION = 'Owner confirmed this loop is resolved.';

export function resolveCommitmentPatch(now: Date, resolution: string) {
  return {
    status: 'resolved' as const,
    resolvedAt: now,
    snoozedUntil: null,
    resolution,
    updatedAt: now,
  };
}

export function sameCommitmentResolution(receipt: unknown, input: CommitmentReminderDecision) {
  const saved = commitmentResolutionReceipt.safeParse(receipt);
  if (!saved.success) return null;
  const result = saved.data;
  return result.id === input.id &&
    result.dueAt === input.dueAt &&
    result.expectedUpdatedAt === input.expectedUpdatedAt &&
    result.operationId === input.operationId
    ? result
    : null;
}

/** Shared transition evaluated inside each store's owner-scoped transaction. */
export function commitmentReminderResolution(
  row: Commitment | undefined,
  agentId: string,
  input: CommitmentReminderDecision,
  now: Date,
  apply: boolean,
): {
  receipt: CommitmentResolutionReceipt;
  patch?: ReturnType<typeof resolveCommitmentPatch>;
} | null {
  if (
    !row ||
    row.agentId !== agentId ||
    row.id !== input.id ||
    commitmentReminderOperationId(agentId, input) !== input.operationId
  )
    return null;
  if (row.status === 'resolved') {
    const receipt = sameCommitmentResolution(row.notificationResolveReceipt, input);
    return receipt &&
      row.resolvedAt instanceof Date &&
      Number.isFinite(row.resolvedAt.getTime()) &&
      row.resolvedAt.toISOString() === receipt.resolvedAt
      ? { receipt }
      : null;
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
    row.updatedAt.toISOString() !== input.expectedUpdatedAt
  )
    return null;

  const resolvedAt = new Date(Math.max(now.getTime(), row.updatedAt.getTime() + 1));
  return {
    receipt: { ...input, status: 'resolved', resolvedAt: resolvedAt.toISOString() },
    patch: resolveCommitmentPatch(resolvedAt, OWNER_COMMITMENT_RESOLUTION),
  };
}
