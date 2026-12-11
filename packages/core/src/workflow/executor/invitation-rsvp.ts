import type { ExecutionPersistence, TaskLease } from '@assistant/persistence';
import { currentInvitationRsvpDraft, invitationRsvpTaskRequest } from '../invitation-rsvp.js';
import {
  completeTask,
  markTaskNeedsAttention,
  parkForApproval,
  parkForBudget,
  renewTaskLease,
  taskState,
} from '../machine.js';
import { postConversationNotice } from './notices.js';
import type { ExecuteResult, ExecutorDeps, ToolContextLike } from './types.js';

const toolName = 'gmail.send';
const lost: ExecuteResult = { outcome: 'not_claimable' };

export async function executeInvitationRsvp(
  deps: ExecutorDeps,
  persistence: ExecutionPersistence,
  task: TaskLease,
): Promise<ExecuteResult> {
  const request = invitationRsvpTaskRequest(task);
  const attention = async (detail: string): Promise<ExecuteResult> =>
    (await markTaskNeedsAttention(persistence.tasks, task, detail))
      ? { outcome: 'needs_attention', detail }
      : lost;
  const done = async (detail: string): Promise<ExecuteResult> =>
    (await completeTask(persistence.tasks, task, { status: 'done', progress: detail }))
      ? { outcome: 'done', detail }
      : lost;
  if (!request) return attention('The saved invitation request could not be verified.');

  const now = () => new Date();
  const state = taskState(task);
  const pending = state.pendingApprovals[0];
  if (pending) {
    const [approval] = await persistence.executionJobs.listPendingApprovals(task.agentId, task.id, [
      pending.approvalId,
    ]);
    if (
      state.pendingApprovals.length !== 1 ||
      pending.toolName !== toolName ||
      approval?.toolCallId !== pending.dbToolCallId
    )
      return attention('The linked RSVP approval could not be verified.');
    if (approval.status === 'pending') {
      return (await parkForApproval(persistence.tasks, task, state, [pending]))
        ? { outcome: 'parked', detail: 'RSVP awaiting approval.' }
        : lost;
    }
    if (approval.status !== 'approved') return done('The invitation reply was not approved.');
  }

  const getDraft = () => currentInvitationRsvpDraft(persistence, task.agentId, request, now());
  const draft = await getDraft();
  if (!draft) return attention('The invitation or sending mailbox changed.');
  if (!(await renewTaskLease(persistence.tasks, task))) return lost;
  const ctx: ToolContextLike = {
    agentId: task.agentId,
    taskId: task.id,
    taskLeaseToken: task.leaseToken,
    conversationId: request.scope.conversationId,
    trust: 'owner',
    tainted: true,
    ownerIntent: {
      sourceActor: 'owner',
      requestKind: 'new_request',
      ownerAuthoredText: 'The owner requested review of a reply to a saved invitation.',
      externalText: '',
      authorizedScopes: ['external_send'],
      separation: 'clear',
    },
    db: deps.db,
    now,
    signal: new AbortController().signal,
    log: async () => {},
    invitationRsvp: {
      ...draft.source,
      current: async () => {
        const running = await persistence.tasks.getTask(task.id);
        if (running?.status !== 'running' || running.leaseToken !== task.leaseToken) return null;
        return (await getDraft())?.args ?? null;
      },
    },
  };
  if (pending) {
    const result = await deps.dispatcher.executeApproved(pending.dbToolCallId, ctx, toolName);
    if (result.kind === 'budget_blocked')
      return (await parkForBudget(
        persistence.tasks,
        task,
        state,
        result.resumeAt,
        result.budgetRetry,
      ))
        ? { outcome: 'parked', detail: result.reason }
        : lost;
    if (
      result.kind === 'executed' ||
      (result.kind === 'recorded' && result.effectOutcome === 'completed')
    )
      return done('The approved invitation reply was submitted.');
    return attention(
      'The invitation reply could not be confirmed. Check the existing approval and source thread.',
    );
  }

  const toolCallId = `invitation-rsvp:${task.id}`;
  const result = await deps.dispatcher.dispatch({
    task,
    step: state.step,
    modelToolCallId: toolCallId,
    toolName,
    args: draft.args,
    ctx,
    provenance: { plannerVersion: 0, promptVersion: 0, model: 'invitation-rsvp' },
  });
  if (result.kind !== 'awaiting_approval')
    return attention('The invitation reply could not be prepared for one-time review.');
  const next = {
    approvalId: result.approvalId,
    dbToolCallId: result.toolCallId,
    toolCallId,
    toolName,
  };
  if (!(await parkForApproval(persistence.tasks, task, state, [next]))) return lost;
  await postConversationNotice(
    persistence.messages,
    task,
    'Review the invitation reply before sending.',
    [
      {
        type: 'approval',
        approvalId: result.approvalId,
        shortCode: result.shortCode,
        summary: result.summary,
      },
    ],
  );
  return { outcome: 'parked', detail: 'RSVP awaiting approval.' };
}
