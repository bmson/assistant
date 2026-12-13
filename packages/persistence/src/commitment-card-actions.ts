import { z } from 'zod';
import {
  type CommitmentResolutionReceipt,
  commitmentCardBinding,
  commitmentReminderOperationId,
  commitmentReminderResolution,
} from './commitment-resolution.js';
import {
  COMMITMENT_NOTIFICATION_SNOOZE_MS,
  type CommitmentSnoozeReceipt,
  commitmentCanSnoozeForOneHour,
  commitmentReminderSnooze,
  commitmentSnoozeOperationId,
  sameCommitmentSnooze,
} from './commitment-snooze.js';
import { commitmentDueMomentKey, matchesCommitmentDueOccurrence } from './pulse.js';
import type { Records } from './records.js';

export const MORNING_COMMITMENT_SECTION = 'Commitments to follow through';
export const morningCommitmentCardId = (binding: { id: string; dueAt: string }) =>
  `morning-commitment:${binding.id}:${Date.parse(binding.dueAt)}`;

export const morningCommitmentRowAction = commitmentCardBinding
  .extend({ cardId: z.string() })
  .refine((row) => row.cardId === morningCommitmentCardId(row));
export type MorningCommitmentRowAction = z.infer<typeof morningCommitmentRowAction>;
type Binding = z.infer<typeof commitmentCardBinding>;

export type SavedCommitmentCardTarget = {
  agentId: string;
  conversationId: string;
  messageId: string;
  cardId: string;
};
export type SavedCommitmentCardDecision = 'snooze' | 'done';
type State =
  | { status: 'active'; canSnooze: boolean }
  | { status: 'snoozed'; receipt: CommitmentSnoozeReceipt; canDone: true }
  | { status: 'done'; receipt: CommitmentResolutionReceipt }
  | { status: 'review' };
export type SavedCommitmentCardState = State & {
  operationReceipt?: CommitmentSnoozeReceipt;
};
type Row = Pick<
  Records['commitments'],
  'id' | 'agentId' | 'dueAt' | 'status' | 'resolvedAt' | 'updatedAt' | 'snoozedUntil'
> & { notificationResolveReceipt?: unknown };

function record(input: unknown): Record<string, unknown> | undefined {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : undefined;
}

/** Match exactly one authenticated saved presentation, across stacked and ordinary rows. */
export function savedCommitmentCardBinding(parts: unknown, cardId: string): Binding | null {
  if (!Array.isArray(parts)) return null;
  const candidates: Array<Binding | null> = [];
  for (const part of parts) {
    if (part?.type !== 'data-card') continue;
    const data = record(part.data);
    if (data?.kind === 'proactive-alert' && data.category === 'commitment' && data.id === cardId) {
      const binding = commitmentCardBinding.safeParse(data.commitmentAction);
      candidates.push(binding.success && data.dueAt === binding.data.dueAt ? binding.data : null);
    }
    if (data?.kind !== 'briefing' || !Array.isArray(data.sections)) continue;
    for (const section of data.sections) {
      if (
        section?.type !== 'attention' ||
        section.title !== MORNING_COMMITMENT_SECTION ||
        !Array.isArray(section.items)
      )
        continue;
      for (const item of section.items) {
        if (item?.commitmentAction?.cardId !== cardId) continue;
        const anchor = morningCommitmentRowAction.safeParse(item.commitmentAction);
        const binding = commitmentCardBinding.safeParse(anchor.success ? anchor.data : null);
        candidates.push(binding.success ? binding.data : null);
      }
    }
  }
  const [binding] = candidates;
  if (candidates.length !== 1 || !binding) return null;
  if (
    cardId === morningCommitmentCardId(binding) ||
    cardId === commitmentDueMomentKey(binding.id, new Date(binding.dueAt)) ||
    cardId.startsWith(`evening-commitment:${binding.id}:`)
  )
    return binding;
  return null;
}

export function savedCommitmentSnoozeDecision(agentId: string, binding: Binding) {
  return { ...binding, operationId: commitmentSnoozeOperationId(agentId, binding) };
}

/**
 * A receipt proves an operation, while the current row proves what the card can
 * still do. Replaying a Snooze can recover its original wake even after Done.
 */
export function decideSavedCommitmentCard(
  row: Row,
  binding: Binding,
  rawSnooze: unknown,
  now: Date,
  decision?: SavedCommitmentCardDecision,
): {
  state: SavedCommitmentCardState;
  snooze?: NonNullable<ReturnType<typeof commitmentReminderSnooze>>;
  done?: NonNullable<ReturnType<typeof commitmentReminderResolution>>;
} | null {
  const { agentId } = row;
  if (
    row.id !== binding.id ||
    !(row.dueAt instanceof Date) ||
    !Number.isFinite(+row.dueAt) ||
    row.dueAt.toISOString() !== binding.dueAt ||
    !(row.updatedAt instanceof Date) ||
    !Number.isFinite(+row.updatedAt)
  )
    return null;
  const input = savedCommitmentSnoozeDecision(agentId, binding);
  const snooze = sameCommitmentSnooze(rawSnooze, input);
  if (rawSnooze != null && !snooze) return null;

  const wake = snooze ? Date.parse(snooze.snoozedUntil) : undefined;
  const snoozeRevision =
    wake === undefined
      ? undefined
      : new Date(
          Math.max(
            wake - COMMITMENT_NOTIFICATION_SNOOZE_MS,
            Date.parse(binding.expectedUpdatedAt) + 1,
          ),
        );
  const doneBinding = (revision: string) => {
    const expected = { ...binding, expectedUpdatedAt: revision };
    return { ...expected, operationId: commitmentReminderOperationId(agentId, expected) };
  };
  const originalDone = doneBinding(binding.expectedUpdatedAt);
  const afterSnoozeDone = snoozeRevision && doneBinding(snoozeRevision.toISOString());
  const recoverDone =
    commitmentReminderResolution(row, agentId, originalDone, now, false) ??
    (afterSnoozeDone && commitmentReminderResolution(row, agentId, afterSnoozeDone, now, false));

  let state: State | null = recoverDone ? { status: 'done', receipt: recoverDone.receipt } : null;
  const originalIsCurrent =
    row.updatedAt.toISOString() === binding.expectedUpdatedAt &&
    matchesCommitmentDueOccurrence(row, { ...binding, agentId });
  const snoozeIsCurrent = Boolean(
    snooze &&
      row.status === 'snoozed' &&
      row.resolvedAt == null &&
      snoozeRevision &&
      +row.updatedAt === +snoozeRevision &&
      row.snoozedUntil?.toISOString() === snooze.snoozedUntil,
  );
  if (!state && snoozeIsCurrent && snooze && wake !== undefined && wake > +now)
    state = { status: 'snoozed', receipt: snooze, canDone: true };
  if (!state && (originalIsCurrent || snoozeIsCurrent))
    state = {
      status: 'active',
      canSnooze: !snooze && commitmentCanSnoozeForOneHour(binding.dueAt, now),
    };
  if (!state && snooze) state = { status: 'review' };
  if (!decision) return state ? { state } : null;

  if (decision === 'snooze') {
    if (snooze && state) return { state: { ...state, operationReceipt: snooze } };
    if (state?.status !== 'active' || !state.canSnooze) return null;
    const result = commitmentReminderSnooze(row, agentId, input, null, now, true);
    return result
      ? { state: { status: 'snoozed', receipt: result.receipt, canDone: true }, snooze: result }
      : null;
  }
  if (state?.status === 'done') return { state };
  const expected = snoozeIsCurrent && afterSnoozeDone ? afterSnoozeDone : originalDone;
  if (!originalIsCurrent && !snoozeIsCurrent) return null;
  const done = commitmentReminderResolution(row, agentId, expected, now, true);
  return done ? { state: { status: 'done', receipt: done.receipt }, done } : null;
}
