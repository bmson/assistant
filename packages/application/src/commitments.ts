import { getAgent } from '@assistant/core/chat';
import {
  correctCommitment,
  dismissCommitment,
  listOpenCommitments,
  listRecentlyClosedCommitments,
  reopenCommitment,
  resolveCommitment,
  resolveCommitmentReminder,
  snoozeCommitment,
  snoozeCommitmentReminder,
} from '@assistant/core/memory/commitments';
import type { Db } from '@assistant/db';
import type {
  CommitmentReminderDecision,
  CommitmentResolutionReceipt,
  CommitmentSnoozeReceipt,
} from '@assistant/persistence';
import { commitmentIsLinkedAppointment, commitmentWasRescheduled } from '@assistant/persistence';

export { commitmentReminderDecision } from '@assistant/persistence';

interface CommitmentReminderActions {
  resolveReminder(
    input: CommitmentReminderDecision,
    apply: boolean,
  ): Promise<CommitmentResolutionReceipt | null>;
  snoozeReminder(
    input: CommitmentReminderDecision,
    apply: boolean,
  ): Promise<CommitmentSnoozeReceipt | null>;
}

export function createCommitmentReminderService(actions: CommitmentReminderActions) {
  return {
    decide(
      action: 'resolve-reminder' | 'snooze-reminder',
      input: CommitmentReminderDecision,
      apply: boolean,
    ) {
      return action === 'snooze-reminder'
        ? actions.snoozeReminder(input, apply)
        : actions.resolveReminder(input, apply);
    },
  };
}

export function createPostgresCommitmentReminderService(db: Db, ownerId: string) {
  return createCommitmentReminderService({
    resolveReminder: (input, apply) => resolveCommitmentReminder(db, ownerId, input, apply),
    snoozeReminder: (input, apply) => snoozeCommitmentReminder(db, ownerId, input, apply),
  });
}

export {
  resolveCommitmentReminder,
  snoozeCommitmentReminder,
} from '@assistant/core/memory/commitments';

export type CommitmentView = Pick<
  import('@assistant/db').CommitmentRow,
  'id' | 'kind' | 'title' | 'details' | 'nextAction' | 'dueAt' | 'status'
> & { appointment?: true; personContactId?: string };

export async function listCommitmentOverview(db: Db): Promise<CommitmentView[]> {
  const agent = await getAgent(db);
  const rows = await listOpenCommitments(db, { agentId: agent.id, limit: 30 });
  return rows.map(
    ({
      id,
      kind,
      title,
      details,
      nextAction,
      dueAt,
      status,
      sourceOccurrenceKey,
      personContactId,
    }) => ({
      id,
      kind,
      title,
      details,
      nextAction,
      dueAt,
      status,
      ...(typeof personContactId === 'string' ? { personContactId } : {}),
      ...(commitmentIsLinkedAppointment(sourceOccurrenceKey) ? { appointment: true as const } : {}),
    }),
  );
}

export type ClosedCommitmentView = Pick<
  import('@assistant/db').CommitmentRow,
  'id' | 'kind' | 'title' | 'details' | 'nextAction' | 'dueAt' | 'status' | 'updatedAt'
> & { rescheduled?: true };

export async function listClosedCommitmentOverview(db: Db): Promise<ClosedCommitmentView[]> {
  const agent = await getAgent(db);
  const rows = await listRecentlyClosedCommitments(db, { agentId: agent.id, limit: 12 });
  return rows.map(
    ({ id, kind, title, details, nextAction, dueAt, status, updatedAt, resolution }) => ({
      id,
      kind,
      title,
      details,
      nextAction,
      dueAt,
      status,
      updatedAt,
      ...(commitmentWasRescheduled(resolution) ? { rescheduled: true as const } : {}),
    }),
  );
}

export async function resolveOwnerCommitment(db: Db, id: string, resolution: string) {
  const agent = await getAgent(db);
  return resolveCommitment(db, agent.id, id, resolution);
}

export async function snoozeOwnerCommitment(db: Db, id: string, until: Date) {
  const agent = await getAgent(db);
  return snoozeCommitment(db, agent.id, id, until);
}

export async function dismissOwnerCommitment(db: Db, id: string) {
  const agent = await getAgent(db);
  return dismissCommitment(db, agent.id, id);
}

export async function correctOwnerCommitment(
  db: Db,
  id: string,
  patch: { title: string; details?: string; nextAction?: string },
) {
  const agent = await getAgent(db);
  return correctCommitment(db, agent.id, id, patch);
}

export async function reopenOwnerCommitment(
  db: Db,
  id: string,
  expectedUpdatedAt: Date,
  operationId: string,
) {
  const agent = await getAgent(db);
  return reopenCommitment(db, agent.id, id, expectedUpdatedAt, operationId);
}
