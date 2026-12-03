import type { ExecutionPersistence, TaskLease } from '@assistant/persistence';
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

const toolName = 'sms.send';
const lost: ExecuteResult = { outcome: 'not_claimable' };

export async function executeHouseholdHandoff(
  deps: ExecutorDeps,
  persistence: ExecutionPersistence,
  task: TaskLease,
  payload: Record<string, unknown>,
): Promise<ExecuteResult> {
  const state = taskState(task);
  const ref = payload.householdHandoffRef;
  const suggestionId = payload.suggestionId;
  const finish = async (
    status: 'done' | 'needs_attention',
    detail: string,
  ): Promise<ExecuteResult> =>
    (
      status === 'done'
        ? await completeTask(persistence.tasks, task, { status, progress: detail })
        : await markTaskNeedsAttention(persistence.tasks, task, detail)
    )
      ? { outcome: status, detail }
      : lost;
  if (
    task.trust !== 'owner' ||
    task.type !== 'adhoc' ||
    typeof ref !== 'string' ||
    !/^household-handoff:[a-f0-9]{64}$/.test(ref) ||
    typeof suggestionId !== 'string'
  )
    return finish('needs_attention', 'The household handoff could not be verified.');
  const accepted = persistence.suggestions
    ? await persistence.suggestions.acceptedForTask({
        agentId: task.agentId,
        suggestionId,
        taskId: task.id,
      })
    : await persistence.readAcceptedHouseholdSuggestion?.({
        agentId: task.agentId,
        suggestionId,
        taskId: task.id,
      });
  if (accepted?.sourceRef !== ref || accepted.origin !== 'household_handoff')
    return finish('needs_attention', 'The accepted household suggestion could not be verified.');
  const revision = ref.slice('household-handoff:'.length);
  const owner = await persistence.executionContext.getAgent(task.agentId);
  if (!owner) return finish('needs_attention', 'The household owner could not be verified.');
  const current = async () => {
    const result = await deps
      .householdHandoffReader?.(task.agentId, owner.timezone, new Date())
      .catch(() => null);
    const running = await persistence.tasks.getTask(task.id);
    return result?.revision === revision &&
      running?.status === 'running' &&
      running.leaseToken === task.leaseToken
      ? result.draft
      : null;
  };
  const ctx: ToolContextLike = {
    agentId: task.agentId,
    taskId: task.id,
    taskLeaseToken: task.leaseToken,
    conversationId: task.conversationId ?? undefined,
    trust: 'owner',
    tainted: true,
    ownerIntent: {
      sourceActor: 'owner',
      requestKind: 'new_request',
      ownerAuthoredText: 'The owner chose to review the saved household text.',
      externalText: '',
      authorizedScopes: ['external_send'],
      separation: 'clear',
    },
    db: deps.db,
    now: () => new Date(),
    signal: new AbortController().signal,
    log: async () => {},
    householdHandoff: { revision, current },
  };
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
      return finish('needs_attention', 'The linked text approval could not be verified.');
    if (approval.status === 'pending') {
      return (await parkForApproval(persistence.tasks, task, state, [pending]))
        ? { outcome: 'parked', detail: 'Text awaiting approval.' }
        : lost;
    }
    if (approval.status !== 'approved')
      return finish('done', 'The household text was not approved.');
    if (!(await renewTaskLease(persistence.tasks, task))) return lost;
    const outcome = await deps.dispatcher.executeApproved(pending.dbToolCallId, ctx, toolName);
    if (outcome.kind === 'budget_blocked') {
      return (await parkForBudget(
        persistence.tasks,
        task,
        state,
        outcome.resumeAt,
        outcome.budgetRetry,
      ))
        ? { outcome: 'parked', detail: outcome.reason }
        : lost;
    }
    if (
      outcome.kind === 'executed' ||
      (outcome.kind === 'recorded' && outcome.effectOutcome === 'completed')
    )
      return finish('done', 'The approved household text was submitted.');
    return finish(
      'needs_attention',
      'The household text could not be confirmed. Review the current plan.',
    );
  }
  const draft = await current();
  if (!draft)
    return finish('needs_attention', 'The household plan changed. Review a fresh suggestion.');
  if (!(await renewTaskLease(persistence.tasks, task))) return lost;
  const modelToolCallId = `household-handoff:${suggestionId}`;
  const outcome = await deps.dispatcher.dispatch({
    task,
    step: state.step,
    modelToolCallId,
    toolName,
    args: draft,
    ctx,
    provenance: { plannerVersion: 0, promptVersion: 0, model: 'household-handoff' },
  });
  if (outcome.kind !== 'awaiting_approval')
    return finish('needs_attention', 'The text could not be prepared for review.');
  if (
    !(await parkForApproval(persistence.tasks, task, state, [
      {
        approvalId: outcome.approvalId,
        dbToolCallId: outcome.toolCallId,
        toolCallId: modelToolCallId,
        toolName,
      },
    ]))
  )
    return lost;
  await postConversationNotice(
    persistence.messages,
    task,
    'Review this household text before sending.',
    [
      {
        type: 'approval',
        approvalId: outcome.approvalId,
        shortCode: outcome.shortCode,
        summary: outcome.summary,
      },
    ],
  );
  return { outcome: 'parked', detail: 'Text awaiting approval.' };
}
