import { createHash, randomUUID } from 'node:crypto';
import { type Config, estimatedCostApprovalEnabled } from '@assistant/config';
import {
  assistantMessageParts,
  BACKGROUND_NOTICE_MARKER,
  buildSystemPrompt,
  createChatTask,
  encodeMessageCursor,
  type TurnFailureReason,
} from '@assistant/core/chat';
import {
  type Cue,
  createCueScanner,
  spokenReplyLines,
  stripCueTags,
} from '@assistant/core/chat-cues';
import { conversationMessageTexts } from '@assistant/core/conversation-context';
import { getAmbientBlock } from '@assistant/core/memory/ambient';
import { listOpenCommitments, renderOpenCommitments } from '@assistant/core/memory/commitments';
import { getOwnerCard } from '@assistant/core/memory/consolidation';
import type { RecallSource } from '@assistant/core/memory/recall';
import { retrieveOwnerContext } from '@assistant/core/memory/recall-context';
import { recordRecallMetric } from '@assistant/core/memory/recall-metrics';
import {
  explicitlyAsksAboutPriorSituationDecision,
  renderSituationDecisionContext,
} from '@assistant/core/memory/situation-context';
import {
  type CallOptions,
  EstimatedCostParkedError,
  estimatedCostGrantContextForTask,
  type ModelRouter,
  type StreamOutcome,
} from '@assistant/core/model-router';
import { isWeeklyCareRequest } from '@assistant/core/proactive/care-coverage';
import { getQueueNotifier } from '@assistant/core/queue';
import { isSituationRequest } from '@assistant/core/situations-schema';
import { buildAutonomyGrant } from '@assistant/core/workflow/autonomy';
import { bookingDisclosureForRead } from '@assistant/core/workflow/booking-disclosure';
import {
  CONVERSATION_REASONING_DIRECTIVE,
  explicitlyOptsOutOfRecall,
  extractOwnerIntent,
  isConversationLocalContext,
  isSelfContainedCalculationRequest,
  isSelfContainedTextTransformation,
  needsConversationReasoning,
  ownerAuthoredReadWindow,
  quotedOwnerCalendarScope,
  resolveActiveReadIntent,
  resolveRecallMode,
} from '@assistant/core/workflow/owner-intent';
import { detectPersonalReadRequest } from '@assistant/core/workflow/read-intent';
import { RequestChecklistSchema } from '@assistant/core/workflow/request-checklist-schema';
import { requestsDurableMutation } from '@assistant/core/workflow/response-contract';
import {
  clearGoalBlockedOnOwnerReply,
  goalIdForConversation,
} from '@assistant/core/workflow/schedules';
import { isRepairFeedback, reportRepair } from '@assistant/core/workflow/self-repair';
import {
  createPostgresApplicationChatPersistence,
  createPostgresSelfRepairRepository,
  createPostgresTaskRepository,
  type Db,
} from '@assistant/db';
import type {
  ApplicationChatMessage,
  ApplicationChatPersistence,
  ChatTurnAdmissionResult,
  EstimatedCostTurnParking,
  ExecutionPersistence,
  TaskLease,
} from '@assistant/persistence';
import {
  chatAdmissionPayload,
  chatReplyOrigin,
  composerChecklistCancellationRequestHash,
  confirmedEmailInstruction,
  EMAIL_REVIEW_CHAT_BUDGET_PROFILE,
  EmailRecipientNeedsConfirmation,
  parseConfirmedEmail,
  parseEmailBodyRequest,
  projectSensitiveFields,
  sensitiveDisclosure,
  sensitiveReadResult,
} from '@assistant/persistence';
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  type UIMessage,
} from 'ai';
import { z } from 'zod';
import { requestSavedCardRefresh, savedCardRefreshId } from './cards.js';
import { budgetReplyTarget, isApprovalReply } from './chat-budget-reply.js';
import { pumpWithCues, type StreamChunk } from './chat-cue-stream.js';
import { guardDraft } from './chat-guard.js';
import { healthSourceGapReply } from './chat-health-source-gap.js';
import {
  isLastTwoRequestsContinuation,
  isTaskProgressQuestion,
  looksLikeActionRequest,
} from './chat-triage.js';
import {
  requestedReplySentenceLimit,
  requestedReplyWordLimit,
  reviewConversationReply,
} from './conversation-reply-review.js';
import { readBoundedJson } from './http-body.js';
import { taskActivityComposerChecklistCancellationPolicy } from './tasks/commands.js';

const MAX_REQUEST_BYTES = 32 * 1024;
const MAX_USER_MESSAGE_BYTES = 16 * 1024;
const MAX_MODEL_HISTORY_BYTES = 64 * 1024;
const MODEL_HISTORY_LIMIT = 40;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ChatTurnDependencies {
  config: Config;
  /** PostgreSQL compatibility during cutover; Firestore composition omits it. */
  db?: Db;
  router: ModelRouter;
  chat?: ApplicationChatPersistence;
  persistence?: ExecutionPersistence;
  /** A worker-owned lease used to resume an admitted turn after a crashed request. */
  resumeTask?: TaskLease;
  /** Optional durable request-specific parking; omitted until the rollout is wired. */
  estimatedCostTurnParking?: EstimatedCostTurnParking;
}

function hasBackgroundPart(parts: unknown): boolean {
  if (!Array.isArray(parts)) return false;
  return parts.some((part) => {
    if (!part || typeof part !== 'object') return false;
    const { type, data } = part as { type?: unknown; data?: unknown };
    if (type === 'notice' || type === 'suggestion' || type === 'approval-summary') return true;
    return (
      type === 'data-card' &&
      Boolean(data) &&
      typeof data === 'object' &&
      (data as { kind?: unknown }).kind === 'proactive-alert'
    );
  });
}

async function applicationBackgroundNoticeIds(
  chat: ApplicationChatPersistence,
  agentId: string,
  rows: ApplicationChatMessage[],
): Promise<Set<string>> {
  const notices = new Set<string>();
  const pending = new Map<string, string[]>();
  for (const row of rows) {
    if (row.role !== 'assistant') continue;
    if (hasBackgroundPart(row.parts)) {
      notices.add(row.id);
      continue;
    }
    if (!row.taskId) continue;
    pending.set(row.taskId, [...(pending.get(row.taskId) ?? []), row.id]);
  }
  const kinds = await chat.getTaskKinds(agentId, [...pending.keys()]);
  for (const [taskId, ids] of pending) {
    if (kinds.get(taskId) === 'chat_turn') continue;
    for (const id of ids) notices.add(id);
  }
  return notices;
}

function goalIdFromConversation(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const goalId = (metadata as Record<string, unknown>).goalId;
  return typeof goalId === 'string' && UUID_RE.test(goalId) ? goalId : undefined;
}

async function finishApplicationChatTask(
  chat: ApplicationChatPersistence,
  agentId: string,
  task: TaskLease,
  outcome: {
    status: 'done' | 'failed';
    progress?: string;
    responseText?: string;
    recall?: RecallSource[];
    privacyObservationGeneration?: string | null;
    cues?: Cue[];
    offCourse?: boolean;
    failureNotice?: { text: string; reason: TurnFailureReason };
  },
): Promise<boolean> {
  const messages = [];
  const replyOrigin = chatReplyOrigin(task);
  if (outcome.responseText !== undefined && task.conversationId) {
    messages.push({
      conversationId: task.conversationId,
      taskId: task.id,
      role: 'assistant' as const,
      origin: 'assistant' as const,
      channelMessageId: `chat-reply:${task.id}`,
      parts: assistantMessageParts(outcome.responseText, outcome.recall, {
        cues: outcome.cues,
        offCourse: outcome.offCourse,
        replyOrigin,
      }),
      text: outcome.responseText,
    });
  }
  if (outcome.status === 'failed' && outcome.failureNotice && task.conversationId) {
    messages.push({
      conversationId: task.conversationId,
      taskId: task.id,
      role: 'assistant' as const,
      origin: 'assistant' as const,
      parts: assistantMessageParts(outcome.failureNotice.text, undefined, {
        turnFailed: outcome.failureNotice.reason,
        replyOrigin,
      }),
      text: outcome.failureNotice.text,
    });
  }
  return chat.completeDirectChatTask({
    agentId,
    task,
    status: outcome.status,
    progress: outcome.progress,
    privacyObservationGeneration: outcome.privacyObservationGeneration,
    messages,
  });
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** Compact, ASCII-safe recall provenance for the x-recall response header. */
function encodeRecallHeader(sources: RecallSource[]): string {
  const trimmed = sources.slice(0, 3).map((s) => ({
    date: s.date,
    label: s.label.slice(0, 60),
    ...(s.kind ? { kind: s.kind } : {}),
    ...(s.hops ? { hops: s.hops } : {}),
    ...(s.ownerCorrected === true ? { ownerCorrected: true } : {}),
  }));
  return encodeURIComponent(JSON.stringify(trimmed));
}

function textOf(message: UIMessage): string {
  return message.parts
    .filter((part): part is Extract<UIMessage['parts'][number], { type: 'text' }> => {
      return part?.type === 'text' && typeof part.text === 'string';
    })
    .map((part) => part.text)
    .join('\n');
}

function ageText(since: Date, now: Date): string | undefined {
  if (!Number.isFinite(since.getTime())) return undefined;
  const seconds = Math.max(0, Math.floor((now.getTime() - since.getTime()) / 1000));
  if (seconds < 60) return 'less than a minute';
  const units: Array<[number, string]> = [
    [86_400, 'day'],
    [3_600, 'hour'],
    [60, 'minute'],
  ];
  for (const [size, name] of units) {
    const count = Math.floor(seconds / size);
    if (count > 0) return `${count} ${name}${count === 1 ? '' : 's'}`;
  }
  return 'less than a minute';
}

function taskStatusLabel(status: string): string {
  switch (status) {
    case 'pending':
      return 'queued';
    case 'running':
      return 'running';
    case 'needs_attention':
      return 'needs your attention';
    case 'done':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'waiting_approval':
      return 'waiting for approval';
    case 'waiting_budget':
      return 'waiting for a budget decision';
    case 'waiting_estimated_cost':
      return 'waiting for spending permission for this request';
    case 'sleeping':
      return 'waiting until its next run';
    case 'waiting_event':
      return 'waiting for an event';
    case 'cancelled':
      return 'cancelled';
    default:
      return `marked ${status}`;
  }
}

function taskRequestChecklist(
  state: unknown,
): ReturnType<typeof RequestChecklistSchema.parse> | undefined {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return undefined;
  const value = (state as Record<string, unknown>).requestChecklist;
  const parsed = RequestChecklistSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

async function taskProgressReply(
  dependencies: ChatTurnDependencies,
  agentId: string,
  conversationId: string,
  currentTask: TaskLease,
): Promise<string> {
  const repository =
    dependencies.persistence?.tasks ??
    (dependencies.db ? createPostgresTaskRepository(dependencies.db) : undefined);
  if (!repository?.getTask || !repository.precedingOwnerTasks)
    return 'I cannot verify task status from this chat right now. Please check Activity for the saved status.';

  let task: Awaited<ReturnType<typeof repository.getTask>> | null = null;
  try {
    const priorTasks = await repository.precedingOwnerTasks({
      agentId,
      conversationId,
      taskType: currentTask.type,
      createdBefore: currentTask.createdAt,
      limit: 10,
    });
    for (const prior of priorTasks) {
      const payload =
        prior.trigger && typeof prior.trigger === 'object'
          ? (prior.trigger as Record<string, unknown>).payload
          : undefined;
      const request =
        payload && typeof payload === 'object'
          ? (payload as Record<string, unknown>).text
          : undefined;
      if (
        typeof request !== 'string' ||
        isTaskProgressQuestion(request) ||
        isLastTwoRequestsContinuation(request) ||
        !looksLikeActionRequest(request)
      )
        continue;
      const candidate = await repository.getTask(prior.id);
      if (
        !candidate ||
        candidate.id !== prior.id ||
        candidate.agentId !== agentId ||
        candidate.conversationId !== conversationId ||
        candidate.trust !== 'owner' ||
        candidate.type !== currentTask.type
      )
        continue;
      task = candidate;
      break;
    }
  } catch {
    return 'I could not read the saved task status just now. Please check Activity for the current status.';
  }

  if (!task)
    return 'I could not match that question to an earlier task in this chat, so I cannot verify its status. Which request do you mean?';

  const now = new Date();
  const createdAt = task.createdAt instanceof Date ? task.createdAt : new Date(task.createdAt);
  const updatedAt = task.updatedAt instanceof Date ? task.updatedAt : new Date(task.updatedAt);
  const title = task.title?.trim();
  const subject = title ? `“${title.slice(0, 120)}”` : 'Your latest matching request';
  const lines = [`${subject} is marked ${taskStatusLabel(task.status)}.`];
  const createdAge = ageText(createdAt, now);
  const updatedAge = ageText(updatedAt, now);
  if (createdAge && updatedAge)
    lines.push(`It was created ${createdAge} ago; its last recorded update was ${updatedAge} ago.`);
  else if (createdAge)
    lines.push(`It was created ${createdAge} ago; the last update time is unavailable.`);
  else if (updatedAge)
    lines.push(`Its last recorded update was ${updatedAge} ago; the creation time is unavailable.`);
  else lines.push('The task age and last update time are unavailable.');
  const checklist = taskRequestChecklist(task.state);
  if (checklist?.items.length) {
    const unfinished = checklist.items.filter(
      (item) => item.status !== 'completed' && item.status !== 'cancelled',
    );
    const completed = checklist.items.filter((item) => item.status === 'completed').length;
    lines.push(`Checklist: ${completed} of ${checklist.items.length} outcomes completed.`);
    for (const item of unfinished.slice(0, 3)) {
      const status =
        item.status === 'awaiting_approval'
          ? 'awaiting approval'
          : item.status === 'blocked'
            ? 'blocked'
            : 'not complete';
      lines.push(`- ${status}: ${item.label.slice(0, 160)}`);
    }
    if (unfinished.length > 3)
      lines.push(`${unfinished.length - 3} more unfinished items remain in Activity.`);
    const cancelled = checklist.items.filter((item) => item.status === 'cancelled').length;
    if (cancelled > 0) lines.push(`${cancelled} item${cancelled === 1 ? '' : 's'} cancelled.`);
  }
  return lines.join('\n');
}

/**
 * Resolve an explicit "last two" follow-up only to prior owner messages that
 * already have their own task IDs. Existing tasks keep their checkpoint and
 * safety gates; this path never creates replacement work.
 */
async function taskContinuationReply(
  dependencies: ChatTurnDependencies,
  agentId: string,
  conversationId: string,
  currentTask: TaskLease,
  historyRows: ApplicationChatMessage[],
): Promise<string> {
  const repository =
    dependencies.persistence?.tasks ??
    (dependencies.db ? createPostgresTaskRepository(dependencies.db) : undefined);
  if (!repository?.getTask)
    return 'I cannot verify the saved requests from this chat right now. Please check Activity.';

  const targets: Array<{
    task: NonNullable<Awaited<ReturnType<typeof repository.getTask>>>;
    request: string;
  }> = [];
  const candidates: ApplicationChatMessage[] = [];
  const seen = new Set<string>();
  try {
    // First bind the phrase to the two nearest owner action messages, before
    // validating their records. If a recent request has no safe task link, do
    // not silently substitute an older request and call it "last two".
    for (let index = historyRows.length - 2; index >= 0 && candidates.length < 2; index -= 1) {
      const message = historyRows[index];
      if (message?.role !== 'user' || message.origin !== 'owner' || message.hiddenAt != null)
        continue;
      const request = typeof message.text === 'string' ? message.text.trim() : '';
      if (
        !request ||
        isTaskProgressQuestion(request) ||
        isLastTwoRequestsContinuation(request) ||
        !looksLikeActionRequest(request)
      )
        continue;

      if (typeof message.taskId === 'string' && message.taskId) {
        if (seen.has(message.taskId)) continue;
        seen.add(message.taskId);
      }
      candidates.push(message);
    }

    for (const message of candidates) {
      if (typeof message.taskId !== 'string' || !message.taskId) continue;
      const request = typeof message.text === 'string' ? message.text.trim() : '';
      const task = await repository.getTask(message.taskId);
      if (
        !task ||
        task.id !== message.taskId ||
        task.agentId !== agentId ||
        task.conversationId !== conversationId ||
        task.trust !== 'owner' ||
        task.type !== currentTask.type ||
        !['chat_turn', 'sms_turn'].includes(task.type)
      )
        continue;
      const trigger = task.trigger as { payload?: { text?: unknown } } | null;
      if (trigger?.payload?.text !== message.text) continue;
      const createdAt = task.createdAt instanceof Date ? task.createdAt : new Date(task.createdAt);
      if (!Number.isFinite(createdAt.getTime()) || createdAt >= currentTask.createdAt) continue;
      targets.push({ task, request });
    }
  } catch {
    return 'I could not read the saved requests just now. No earlier task was changed; please check Activity.';
  }

  if (targets.length !== 2) {
    const found = targets.length;
    return `I could only match ${found} of the last two requests to saved owner tasks in this chat. I left earlier tasks unchanged. Which requests should I continue?`;
  }

  // Only re-notify an already-pending task when its stored generation is
  // currently runnable. The deterministic task/generation queue identity makes
  // this safe to repeat; terminal and owner-waiting states are never woken here.
  const now = Date.now();
  const nudged = new Set<string>();
  for (const { task } of targets) {
    if (
      dependencies.config.QUEUE_DRIVER !== 'cloudtasks' ||
      task.status !== 'pending' ||
      !Number.isSafeInteger(task.queueGeneration) ||
      task.queueGeneration < 0
    )
      continue;
    const runAfter = task.runAfter == null ? null : new Date(task.runAfter).getTime();
    const lockedUntil = task.lockedUntil == null ? null : new Date(task.lockedUntil).getTime();
    if (
      (runAfter !== null && (!Number.isFinite(runAfter) || runAfter > now)) ||
      (lockedUntil !== null && (!Number.isFinite(lockedUntil) || lockedUntil > now))
    )
      continue;
    try {
      getQueueNotifier().notify(task.id, task.queueGeneration);
      nudged.add(task.id);
    } catch (err) {
      console.error('prior chat task notification failed', { taskId: task.id }, err);
    }
  }

  const rows = targets.map(({ task, request }) => {
    const subject = request.length > 160 ? `${request.slice(0, 157)}…` : request;
    let state: string;
    switch (task.status) {
      case 'pending':
        state = nudged.has(task.id)
          ? 'still queued; I requested a wake-up, but delivery is not confirmed'
          : 'still queued';
        break;
      case 'running':
        state = 'already running';
        break;
      case 'waiting_approval':
        state = 'waiting for your approval; review the existing request in Approvals';
        break;
      case 'waiting_budget':
        state = 'waiting for a budget decision';
        break;
      case 'waiting_estimated_cost':
        state = 'waiting for spending permission for this request';
        break;
      case 'needs_attention':
        state = 'needs your attention in Activity';
        break;
      case 'sleeping':
        state = 'waiting until its next run';
        break;
      case 'waiting_event':
        state = 'waiting for an event';
        break;
      case 'done':
        state = 'recorded as completed';
        break;
      case 'failed':
        state = 'recorded as failed';
        break;
      case 'cancelled':
        state = 'cancelled';
        break;
      default:
        state = `marked ${task.status}`;
    }
    return `- **${subject}** — ${state}.`;
  });
  return `Here’s where your last two requests stand:\n\n${rows.join('\n')}`;
}

/**
 * The durable record a failed turn leaves in the thread, rendered by the chat
 * as a failure card with a retry — never as assistant prose, and never as
 * nothing (a reload used to erase every trace that the turn died).
 */
const TURN_FAILURE_COPY: Record<TurnFailureReason, string> = {
  model: "This reply didn't make it — the model service failed. Trying again usually works.",
  budget:
    'This reply was stopped by your spending cap. Raise it on the Costs page, then try again.',
  empty: 'The model returned an empty reply. Trying again usually works.',
};

/**
 * Does this turn ask the assistant to DO something (tools/actions), or just
 * converse? Action turns run through the real executor — planner, tools, risk
 * gate, approvals — because this streaming route has NO tools, and a tool-less
 * model asked to act will role-play acting (that is exactly the hallucinated
 * "email sent" bug this triage exists to prevent).
 */
const NeedsActionSchema = z.object({
  needsAction: z
    .boolean()
    .describe(
      'true if the user asks the assistant to DO or CHECK something (send email/SMS, schedule, book, buy, browse the web, look at inbox/calendar — e.g. "look at my calendar", "what\'s on my schedule", "tell me my flights" — remember something, set a reminder, run a task) — false for plain conversation, questions answerable from general knowledge, or feedback.',
    ),
});

/**
 * Action turns are accepted by the workflow queue rather than answered in this
 * request. The client learns about the hand-off from the x-async-task header
 * and polls for the durable reply, so the stream itself carries only a
 * transient marker: a transient data part is delivered to the client without
 * entering the message, so no placeholder text ever lands in the log to be
 * recognised and dropped later.
 */
function acceptedStreamResponse(taskId: string, headers: Record<string, string>): Response {
  const stream = createUIMessageStream({
    execute: ({ writer }) => {
      writer.write({
        type: 'data-task-accepted',
        data: { taskId },
        transient: true,
      });
      writer.write({ type: 'finish', finishReason: 'stop' });
    },
  });
  return createUIMessageStreamResponse({ stream, headers });
}

function boundedModelHistory(
  rows: ApplicationChatMessage[],
  notices: ReadonlySet<string>,
): UIMessage[] {
  const contextTexts = conversationMessageTexts(rows, notices);
  const newestFirst = [...rows]
    .reverse()
    .filter((row) => row.role === 'user' || row.role === 'assistant');
  const selected: UIMessage[] = [];
  let bytes = 0;
  for (const row of newestFirst) {
    // A delivered reminder or pulse alert sits in this thread like any reply.
    // Name it, or the model answers the owner's question and then reads the
    // notice back to them as part of the answer.
    const text = notices.has(row.id)
      ? `${BACKGROUND_NOTICE_MARKER}\n${row.text}`
      : (contextTexts.get(row.id) ?? row.text);
    const nextBytes = byteLength(text);
    // Keep a contiguous recent suffix; silently reaching far around one huge
    // message produces misleading context.
    if (bytes + nextBytes > MAX_MODEL_HISTORY_BYTES) break;
    bytes += nextBytes;
    selected.push({
      id: row.id,
      role: row.role as 'user' | 'assistant',
      parts: [{ type: 'text', text }],
    });
  }
  return selected.reverse();
}

/**
 * The owner's unfinished business, rendered for the prompt.
 *
 * Best-effort by contract: this is background colour for a reply, so a failure
 * to read it degrades the answer but must never fail the turn. It is gathered
 * alongside the turn's other context reads, which is the only reason it is a
 * named function — an inline closure inside that gather could not be tested.
 */
export async function openLoopContext(
  db: Parameters<typeof listOpenCommitments>[0],
  agentId: string,
  query: string,
): Promise<string | undefined> {
  try {
    return (
      renderOpenCommitments(await listOpenCommitments(db, { agentId, query, limit: 6 })) ||
      undefined
    );
  } catch (err) {
    console.error('open-loop context failed — continuing without it', err);
    return undefined;
  }
}

/**
 * This turn's task row, and the goal bookkeeping that has to precede it.
 *
 * Same goal link as the action-routed path: an owner reply in a goal's work
 * chat answers whatever question had that goal blocked, so the waiting marker
 * comes down before the task exists. Unlike the context reads around it this
 * is not best-effort — a turn with no task row has nowhere to bill its model
 * call — so failures propagate.
 */
export async function chatTurnTask(
  db: Db | ApplicationChatPersistence,
  input: { agentId: string; conversationId: string; title: string; metadata?: unknown },
) {
  if ('kind' in db) {
    const goalId = goalIdFromConversation(input.metadata);
    if (goalId) await db.clearGoalBlockedOnOwnerReply(input.agentId, goalId);
    return db.createDirectChatTask({
      agentId: input.agentId,
      conversationId: input.conversationId,
      goalId,
      title: input.title,
    });
  }
  const goalId = await goalIdForConversation(db, input.conversationId);
  if (goalId) await clearGoalBlockedOnOwnerReply(db, goalId);
  return createChatTask(db, {
    agentId: input.agentId,
    conversationId: input.conversationId,
    goalId,
    title: input.title,
  });
}

export async function handleChatTurn(
  req: Request,
  dependencies: ChatTurnDependencies,
): Promise<Response> {
  const { config, router } = dependencies;
  const requireDb = (): Db => {
    if (!dependencies.db) throw new Error('Chat persistence is not configured');
    return dependencies.db;
  };
  const requestBody = await readBoundedJson(req, MAX_REQUEST_BYTES);
  if (!requestBody.ok) {
    return Response.json(
      { error: requestBody.error, code: requestBody.status === 413 ? 'too_large' : 'bad_request' },
      { status: requestBody.status },
    );
  }
  const parsedBody = requestBody.value;
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    return Response.json(
      { error: 'The request was malformed — try sending again.', code: 'bad_request' },
      { status: 400 },
    );
  }
  const body = parsedBody as {
    messages?: UIMessage[];
    conversationId?: string;
    clientOperationId?: string;
    clientId?: string;
    autonomous?: boolean;
    force?: boolean;
    spoken?: boolean;
    confirmedEmail?: unknown;
  };
  if (body.conversationId && !UUID_RE.test(body.conversationId)) {
    return Response.json(
      { error: 'The request was malformed — try sending again.', code: 'bad_request' },
      { status: 400 },
    );
  }
  // The composer's "Autonomous" toggle. This POST is an authenticated owner
  // action (isAuthed above), so it is a valid grant-arming surface: the toggle
  // IS the approval, and the task runs free-range (subject to the dispatcher's
  // hard floor). A forced action request always runs through the executor.
  const autonomousRequested = body.autonomous === true;
  // "Run it for real" on an off-course reply: route around the classifier
  // without arming the autonomy grant — approvals still ask as usual.
  const forceRequested = body.force === true;
  // The phone's talk mode: this reply will be read out loud, so it is written
  // for the ear. Nothing else about the turn changes.
  const spokenRequested = body.spoken === true;
  const uiMessages = body.messages ?? [];
  if (!Array.isArray(uiMessages)) {
    return Response.json(
      { error: 'The request was malformed — try sending again.', code: 'bad_request' },
      { status: 400 },
    );
  }
  const userMessage = [...uiMessages]
    .reverse()
    .find(
      (message): message is UIMessage =>
        Boolean(message) && typeof message === 'object' && message.role === 'user',
    );
  if (!userMessage || !Array.isArray(userMessage.parts)) {
    return Response.json(
      { error: 'The request was malformed — try sending again.', code: 'bad_request' },
      { status: 400 },
    );
  }
  const clientOperationId =
    body.clientOperationId ??
    (userMessage.id && UUID_RE.test(userMessage.id) ? userMessage.id : randomUUID());
  if (!UUID_RE.test(clientOperationId)) {
    return Response.json(
      {
        error: 'The request is missing a valid send ID — refresh and try again.',
        code: 'bad_request',
      },
      { status: 400 },
    );
  }
  const nativeClientId =
    new URL(req.url).pathname === '/api/mobile/v1/chat' ? body.clientId : undefined;
  if (
    nativeClientId !== undefined &&
    (typeof nativeClientId !== 'string' || !UUID_RE.test(nativeClientId))
  ) {
    return Response.json(
      { error: 'The native client identity is malformed.', code: 'bad_request' },
      { status: 400 },
    );
  }

  const rawUserText = textOf(userMessage);
  const confirmedEmail = parseConfirmedEmail(body.confirmedEmail);
  if (body.confirmedEmail !== undefined && !confirmedEmail)
    return Response.json(
      { error: 'Check the recipient and email message.', code: 'invalid_email_body' },
      { status: 400 },
    );
  const userText = confirmedEmail ? confirmedEmailInstruction(confirmedEmail) : rawUserText.trim();
  if (!userText) {
    return Response.json(
      { error: 'Type a message first, then send.', code: 'bad_request' },
      { status: 400 },
    );
  }
  if (
    byteLength(userText) + (confirmedEmail ? byteLength(confirmedEmail.body) : 0) >
    MAX_USER_MESSAGE_BYTES
  ) {
    return Response.json(
      { error: 'That message is too large to send — trim it and try again.', code: 'too_large' },
      { status: 413 },
    );
  }

  const emailBody = confirmedEmail ? { instruction: userText } : parseEmailBodyRequest(userText);
  if (emailBody === 'ambiguous') {
    return Response.json(
      {
        error:
          'Start with Send email or Draft email. Put the exact body between “Email body (verbatim):” and “End email body.” on their own lines.',
        code: 'bad_request',
      },
      { status: 400 },
    );
  }

  const chat = dependencies.chat ?? createPostgresApplicationChatPersistence(requireDb());
  const agent = await chat.resolveAgent();
  const existingConversation = body.conversationId
    ? await chat.getConversation(agent.id, body.conversationId)
    : null;
  if (body.conversationId && !existingConversation) {
    return Response.json(
      {
        error:
          'This chat is no longer available. Open an existing chat or start a new one before sending.',
        code: 'conversation_unavailable',
      },
      { status: 404 },
    );
  }
  // A direct internal cancellation uses the already-owned task's deterministic
  // resume path and must not depend on a new model route being configured.
  // Business cancellations are classified as not_applicable and continue
  // through ordinary route validation and admission below.
  if (
    existingConversation &&
    !dependencies.resumeTask &&
    /^\s*(?:please\s+)?(?:cancel|stop|skip|drop)\b/i.test(userText)
  ) {
    const composerCancellation = await chat.admitComposerChecklistCancellation({
      agentId: agent.id,
      conversationId: existingConversation.id,
      clientOperationId,
      requestHash: composerChecklistCancellationRequestHash(rawUserText),
      rawText: rawUserText,
      policy: taskActivityComposerChecklistCancellationPolicy,
      ...(nativeClientId ? { clientId: nativeClientId } : {}),
    });
    if (composerCancellation.kind === 'applied' || composerCancellation.kind === 'replayed') {
      if (composerCancellation.kind === 'applied')
        getQueueNotifier().notify(
          composerCancellation.task.id,
          composerCancellation.queueGeneration,
        );
      return acceptedStreamResponse(composerCancellation.task.id, {
        'x-conversation-id': existingConversation.id,
        'x-async-task': composerCancellation.task.id,
        'x-message-cursor': encodeMessageCursor(composerCancellation.message),
        'x-owner-message-id': composerCancellation.message.id,
      });
    }
    if (composerCancellation.kind === 'ambiguous') {
      return Response.json(
        {
          error: 'More than one pending request could match. Open task activity and choose one.',
          code: 'owner_action_ambiguous',
          conversationId: existingConversation.id,
        },
        { status: 409, headers: { 'cache-control': 'no-store' } },
      );
    }
    if (composerCancellation.kind === 'no_match') {
      return Response.json(
        {
          error: 'I could not find one open request that matches. Check Activity and try again.',
          code: 'owner_action_not_found',
          conversationId: existingConversation.id,
        },
        { status: 409, headers: { 'cache-control': 'no-store' } },
      );
    }
    if (composerCancellation.kind === 'unsafe') {
      return Response.json(
        {
          error: 'I could not safely stop that request yet. Refresh its task status and try again.',
          code: 'owner_action_unavailable',
          conversationId: existingConversation.id,
        },
        { status: 409, headers: { 'cache-control': 'no-store' } },
      );
    }
    if (composerCancellation.kind === 'conflict') {
      return Response.json(
        {
          error: 'This send ID belongs to a different message. Send it again as a new message.',
          code: 'operation_conflict',
          conversationId: existingConversation.id,
        },
        { status: 409, headers: { 'cache-control': 'no-store' } },
      );
    }
  }
  // Resolve the effective draft route before creating a conversation or admitting
  // this owner request. `route()` applies saved connections, role policy, model
  // overrides, and budget selection without making a provider request. A budget
  // park/block is still a normal route outcome; executor admission keeps its
  // existing budget semantics.
  if (!isWeeklyCareRequest(userText)) {
    try {
      await router.route('draft', {
        taskId: dependencies.resumeTask?.id,
        modelOverride: existingConversation?.modelOverride ?? undefined,
        modelOverrideResolved: true,
      });
    } catch {
      return Response.json(
        {
          error:
            'The selected model route could not be verified. Check AI providers in Settings, then retry.',
          code: 'not_configured',
        },
        { status: 503 },
      );
    }
  }

  const conversation = existingConversation ?? (await chat.createConversation(agent.id));

  const requestHash = createHash('sha256')
    .update(
      JSON.stringify([
        userText,
        autonomousRequested,
        forceRequested,
        spokenRequested,
        ...(confirmedEmail ? [confirmedEmail] : []),
      ]),
    )
    .digest('hex');
  // Derived from the exact owner turn on the server; the request schema does
  // not accept a client-selected step-budget profile.
  const expectedBudgetProfile = detectPersonalReadRequest([{ role: 'user', content: userText }])
    ?.emailReview
    ? EMAIL_REVIEW_CHAT_BUDGET_PROFILE
    : undefined;
  const resumeAdmission = dependencies.resumeTask
    ? chatAdmissionPayload(dependencies.resumeTask)
    : null;
  let admission: ChatTurnAdmissionResult;
  if (dependencies.resumeTask) {
    const task = dependencies.resumeTask;
    if (
      !resumeAdmission ||
      task.agentId !== agent.id ||
      task.conversationId !== conversation.id ||
      resumeAdmission.clientOperationId !== clientOperationId ||
      resumeAdmission.requestHash !== requestHash ||
      (resumeAdmission.budgetProfile !== undefined &&
        resumeAdmission.budgetProfile !== expectedBudgetProfile) ||
      task.maxSteps !== (resumeAdmission.budgetProfile ? 14 : 12)
    )
      throw new Error('Worker admission lease does not match its triggering owner request');
    const rows = await chat.listMessagesByIds(agent.id, conversation.id, [
      resumeAdmission.triggerMessageId,
    ]);
    const message = rows?.find((row) => row.role === 'user' && row.taskId === task.id);
    if (!message) throw new Error('Worker admission is missing its triggering owner message');
    admission = { kind: 'admitted', created: true, task, message, lease: task };
  } else {
    try {
      admission = await chat.admitChatTurn({
        agentId: agent.id,
        conversationId: conversation.id,
        clientOperationId,
        ...(nativeClientId ? { clientId: nativeClientId } : {}),
        requestHash,
        text: userText,
        ...(confirmedEmail ? { confirmedEmail } : {}),
        ...(expectedBudgetProfile ? { budgetProfile: expectedBudgetProfile } : {}),
        autonomous: autonomousRequested,
        force: forceRequested,
        spoken: spokenRequested,
        goalId: goalIdFromConversation(conversation.metadata),
        ...(autonomousRequested
          ? { autonomyGrant: buildAutonomyGrant({ grantedVia: 'composer', nowMs: Date.now() }) }
          : {}),
      });
    } catch (error) {
      if (error instanceof EmailRecipientNeedsConfirmation)
        return Response.json(
          {
            error: 'Enter the email address for this recipient.',
            code: 'email_recipient_needs_confirmation',
          },
          { status: 422 },
        );
      if (
        error instanceof Error &&
        error.message.includes('already used for a different request')
      ) {
        return Response.json(
          {
            error: 'This send ID belongs to a different message. Send it again as a new message.',
            code: 'operation_conflict',
          },
          { status: 409 },
        );
      }
      throw error;
    }
  }
  if (admission.kind === 'cancelled_before_admission') {
    return Response.json(
      {
        ok: false,
        outcome: 'cancelled_before_admission',
        reason: 'cancelled_before_admission',
        code: 'chat_turn_cancelled_before_admission',
        effectStatus: 'not_started',
        conversationId: conversation.id,
        clientOperationId,
        taskId: null,
      },
      { status: 409, headers: { 'cache-control': 'no-store' } },
    );
  }

  // A persisted admission is the point at which the owner message exists. Only
  // then may a send restore an archived conversation or assign its first title.
  if (conversation.archivedAt) {
    await chat.restoreConversation(agent.id, conversation.id);
    conversation.archivedAt = null;
  }
  if (!conversation.title) {
    await chat.setConversationTitleIfEmpty(agent.id, conversation.id, userText.slice(0, 60));
    conversation.title = userText.slice(0, 60);
  }

  const persistedUser = admission.message;
  const admittedTask = admission.lease;
  const messageCursor = encodeMessageCursor(persistedUser);
  if (!admission.created) {
    return acceptedStreamResponse(admission.task.id, {
      'x-conversation-id': conversation.id,
      'x-async-task': admission.task.id,
      'x-message-cursor': messageCursor,
      'x-owner-message-id': persistedUser.id,
    });
  }
  if (!admittedTask) throw new Error('New chat admission did not return its lease');
  // The router invokes this only for an exact call denied before provider work.
  // A resumed grant is not a fresh initial park; renewal requires its own
  // durable checkpoint and must not overwrite the earlier request.
  const parkEstimatedCost: CallOptions['parkEstimatedCost'] =
    dependencies.estimatedCostTurnParking &&
    !dependencies.resumeTask &&
    admittedTask.leaseToken &&
    req.headers.get('x-assistant-estimated-cost-approval') === 'v1'
      ? async ({ candidate, providerAttempts }) => {
          if (providerAttempts !== 0) throw new Error('Unsafe parking attempt');
          const result = await dependencies.estimatedCostTurnParking!.park({
            actor: { installationId: config.ASSISTANT_WORKSPACE_ID, ownerId: agent.id },
            operationId: clientOperationId,
            conversationId: conversation.id,
            taskId: admittedTask.id,
            leaseToken: admittedTask.leaseToken!,
            requestFingerprint: requestHash,
            quoteRequestId: clientOperationId,
            candidate,
          });
          if (!result.ok && result.outcome === 'unavailable') return 'not_parked';
          if (
            result.ok &&
            result.status === 'pending' &&
            result.operationId === clientOperationId &&
            result.taskId === admittedTask.id &&
            result.quoteId &&
            result.quoteVersion
          )
            return 'parked';
          throw new Error('Parking result could not be confirmed');
        }
      : undefined;
  const parkingResponse = (error: unknown): Response | null => {
    if (!(error instanceof EstimatedCostParkedError)) return null;
    if (error.outcome === 'parked')
      return acceptedStreamResponse(admittedTask.id, {
        'x-conversation-id': conversation.id,
        'x-async-task': admittedTask.id,
        'x-message-cursor': messageCursor,
        'x-owner-message-id': persistedUser.id,
        'x-estimated-cost-operation-id': clientOperationId,
      });
    return Response.json(
      {
        error: 'The request status could not be confirmed.',
        code: 'estimated_cost_unconfirmed',
        conversationId: conversation.id,
        taskId: admittedTask.id,
        clientOperationId,
      },
      { status: 503 },
    );
  };
  const refreshCardId = savedCardRefreshId(userText);
  const cardRefresh = dependencies.db ?? dependencies.persistence?.cardRefresh;
  if (refreshCardId && cardRefresh) {
    const result = await requestSavedCardRefresh(
      cardRefresh,
      agent.id,
      refreshCardId,
      conversation.id,
      clientOperationId,
    );
    if (!result.ok) {
      await finishApplicationChatTask(chat, agent.id, admittedTask, {
        status: 'failed',
        progress: result.error,
        failureNotice: { text: result.error, reason: 'model' },
      });
      return Response.json({ error: result.error }, { status: result.status });
    }
    await finishApplicationChatTask(chat, agent.id, admittedTask, {
      status: 'done',
      responseText:
        'I started refreshing that saved card. I’ll update it after checking its sources.',
    });
    return acceptedStreamResponse(admittedTask.id, {
      'x-conversation-id': conversation.id,
      'x-async-task': admittedTask.id,
      'x-message-cursor': messageCursor,
      'x-owner-message-id': persistedUser.id,
    });
  }
  // Capture the durable erase generation before reading history or any other
  // private context. The completion transaction rechecks it before publishing
  // text or recall provenance, so a stream delayed across erasure cannot
  // reintroduce the pre-erasure observation.
  const privacyObservationGeneration = await chat.privacyObservationGeneration(agent.id);
  const historyPage = await chat.listMessages(agent.id, conversation.id, {
    limit: MODEL_HISTORY_LIMIT,
  });
  if (!historyPage) throw new Error('chat not found');
  const pageRows = historyPage.messages;
  const triggerIndex = pageRows.findIndex((row) => row.id === persistedUser.id);
  // A later request may be admitted after this request commits its trigger but
  // before it loads context. Keep this turn's context anchored at its own
  // durable user message so a retry/concurrent send cannot absorb newer input.
  const historyRows = triggerIndex >= 0 ? pageRows.slice(0, triggerIndex + 1) : [persistedUser];
  const noticeRows = await applicationBackgroundNoticeIds(chat, agent.id, historyRows);
  const modelHistory = boundedModelHistory(historyRows, noticeRows).map((message) => {
    const email = message.role === 'user' ? parseEmailBodyRequest(textOf(message)) : null;
    return email && email !== 'ambiguous'
      ? { ...message, parts: [{ type: 'text' as const, text: email.instruction }] }
      : message;
  });
  // These are persisted, owner-scoped rows anchored at this admission, not
  // model history labels or recalled private content.
  const admittedIntentText = emailBody?.instruction ?? persistedUser.text;
  const admittedOwnerIntent = extractOwnerIntent({ text: admittedIntentText, trust: 'owner' });
  const activeReadIntent = resolveActiveReadIntent({
    text: admittedOwnerIntent.ownerAuthoredText,
    quotedCalendarScope: quotedOwnerCalendarScope(admittedIntentText, admittedOwnerIntent),
    now: admittedTask.createdAt,
    timeZone: agent.timezone,
    locale: agent.locale,
    holidayCalendarId: config.ASSISTANT_HOLIDAY_CALENDAR_ID,
    schoolCalendarIds: config.ASSISTANT_SCHOOL_CALENDAR_IDS,
    schoolSenders: config.ASSISTANT_SCHOOL_SENDERS,
    provenance: {
      agentId: agent.id,
      conversationId: conversation.id,
      taskId: admittedTask.id,
      triggerMessageId: persistedUser.id,
      requestHash: createHash('sha256').update(persistedUser.text).digest('hex'),
    },
    ownerTurns: historyRows.flatMap((row) =>
      row.role === 'user' && row.origin === 'owner'
        ? [
            {
              id: row.id,
              agentId: agent.id,
              conversationId: conversation.id,
              ...(row.taskId ? { taskId: row.taskId } : {}),
              role: 'user' as const,
              origin: 'owner' as const,
              ...(row.id === persistedUser.id ? { requestAt: admittedTask.createdAt } : {}),
              text: row.text,
              ownerAuthoredText: extractOwnerIntent({ text: row.text, trust: 'owner' })
                .ownerAuthoredText,
            },
          ]
        : [],
    ),
    personalHistory: ownerAuthoredReadWindow(
      modelHistory.map((message) => ({ role: message.role, content: textOf(message) })),
      admittedOwnerIntent,
    ),
  });
  // Only actually rendered messages are covered by the prompt. Earlier rows
  // omitted by its byte cap remain eligible for historical retrieval.
  const firstRenderedAt =
    historyRows.find((row) => row.id === modelHistory[0]?.id)?.createdAt ?? persistedUser.createdAt;
  const repairFeedbackText = extractOwnerIntent({
    text: userText,
    trust: 'owner',
  }).ownerAuthoredText;
  if (
    config.SELF_REPAIR_ENABLED &&
    !isConversationLocalContext(repairFeedbackText) &&
    isRepairFeedback(repairFeedbackText)
  ) {
    const original = [...historyRows]
      .reverse()
      .find((row) => row.role === 'assistant' && row.taskId && !noticeRows.has(row.id));
    const repairs =
      dependencies.persistence?.selfRepair ??
      (dependencies.db ? createPostgresSelfRepairRepository(dependencies.db) : null);
    if (repairs) {
      const reported = await reportRepair(repairs, agent.id, {
        source: 'feedback',
        key: original?.taskId ?? persistedUser.id,
        sourceTaskId: original?.taskId ?? undefined,
        conversationId: conversation.id,
        title: 'Owner reported incorrect assistant behavior',
        summary: userText,
      }).catch((err) => console.error('Could not capture improvement feedback', err));
      // Explicit repository repairs belong to the dedicated investigation
      // queue. Sending the same complaint to the ordinary planner can make it
      // search the owner's file workspace and duplicate paid work.
      if (
        reported &&
        /\b(?:fix|repair|investigate|debug|propose|request)\b[^.!?\n]{0,160}\b(?:code|codebase|repository|github|pull request|PR)\b|\b(?:create|open|make)\b[^.!?\n]{0,100}\b(?:pull request|PR)\b/i.test(
          repairFeedbackText,
        ) &&
        !/\b(?:also|then|and)\s+(?:please\s+)?(?:send|schedule|book|remind|email|text|call|check|find|summarize|show)\b|[.!?]\s*(?:what|when|where|who|how|can you|could you|please (?:send|schedule|book|remind|email|text|call|check|find|summarize|show))\b/i.test(
          repairFeedbackText,
        )
      ) {
        const responseText =
          reported.status === 'reported'
            ? 'I recorded this in Improvements under Code fixes. The investigation is queued; you can follow its progress there. No code has changed yet.'
            : `This already has a report in Improvements under Code fixes (status: ${reported.status.replaceAll('_', ' ')}). Review its progress there; no new coding attempt was started.`;
        await finishApplicationChatTask(chat, agent.id, admittedTask, {
          status: 'done',
          responseText,
        });
        return acceptedStreamResponse(admittedTask.id, {
          'x-conversation-id': conversation.id,
          'x-async-task': admittedTask.id,
          'x-message-cursor': messageCursor,
          'x-owner-message-id': persistedUser.id,
        });
      }
    }
  }
  if (isApprovalReply(userText)) {
    const replyTask = admittedTask;

    const previous = historyRows.slice(0, -1).at(-1);
    const target =
      previous?.role === 'assistant' ? budgetReplyTarget(userText, previous) : undefined;
    let responseText =
      'I could not match this approval to one pending budget request. Open the specific approval card to apply the decision; no change has been made by this reply.';
    if (target) {
      try {
        await chat.raiseTaskBudget(agent.id, target.taskId, target.amount);
        responseText = `Approved the spending limit of $${target.amount.toFixed(2)} and queued that task to resume.`;
      } catch {
        responseText =
          'That budget request could not be applied. It may already be resolved or the task may no longer be waiting. Check its current state in Activity.';
      }
    }
    await finishApplicationChatTask(chat, agent.id, replyTask, { status: 'done', responseText });
    return acceptedStreamResponse(replyTask.id, {
      'x-conversation-id': conversation.id,
      'x-async-task': replyTask.id,
      'x-message-cursor': messageCursor,
      'x-owner-message-id': persistedUser.id,
    });
  }

  // A status question is answered from the linked owner task record. The
  // classifier and tool-less stream have no authoritative task state, and a
  // status read must never be interpreted as permission to resume the task.
  if (isLastTwoRequestsContinuation(userText)) {
    const responseText = await taskContinuationReply(
      dependencies,
      agent.id,
      conversation.id,
      admittedTask,
      historyRows,
    );
    const completed = await finishApplicationChatTask(chat, agent.id, admittedTask, {
      status: 'done',
      progress: responseText.slice(0, 200),
      responseText,
      privacyObservationGeneration,
    });
    if (!completed)
      return Response.json(
        {
          error:
            'This chat turn changed before its continuation reply could be saved. Reload the chat to check its current state.',
          code: 'chat_turn_fenced',
        },
        { status: 409 },
      );
    return acceptedStreamResponse(admittedTask.id, {
      'x-conversation-id': conversation.id,
      'x-async-task': admittedTask.id,
      'x-message-cursor': messageCursor,
      'x-owner-message-id': persistedUser.id,
    });
  }

  if (isTaskProgressQuestion(userText)) {
    const responseText = await taskProgressReply(
      dependencies,
      agent.id,
      conversation.id,
      admittedTask,
    );
    const completed = await finishApplicationChatTask(chat, agent.id, admittedTask, {
      status: 'done',
      progress: responseText.slice(0, 200),
      responseText,
      privacyObservationGeneration,
    });
    if (!completed)
      return Response.json(
        {
          error:
            'This chat turn changed before its status reply could be saved. Reload the chat to check its current state.',
          code: 'chat_turn_fenced',
        },
        { status: 409 },
      );
    return acceptedStreamResponse(admittedTask.id, {
      'x-conversation-id': conversation.id,
      'x-async-task': admittedTask.id,
      'x-message-cursor': messageCursor,
      'x-owner-message-id': persistedUser.id,
    });
  }

  if (!autonomousRequested && !forceRequested) {
    const responseText = healthSourceGapReply(persistedUser, historyRows);
    // There is no built-in HealthKit reader. An enabled custom source might
    // answer, so use the ordinary routing path when one may be available.
    const hasExternalSource = responseText
      ? await chat.hasEnabledMcpConnection(agent.id).catch(() => undefined)
      : undefined;
    if (responseText && hasExternalSource === false) {
      const completed = await finishApplicationChatTask(chat, agent.id, admittedTask, {
        status: 'done',
        progress: responseText,
        responseText,
        privacyObservationGeneration,
      });
      if (!completed)
        return Response.json(
          {
            error:
              'This chat turn changed before its reply could be saved. Reload the chat to check its current state.',
            code: 'chat_turn_fenced',
          },
          { status: 409 },
        );
      return acceptedStreamResponse(admittedTask.id, {
        'x-conversation-id': conversation.id,
        'x-async-task': admittedTask.id,
        'x-message-cursor': messageCursor,
        'x-owner-message-id': persistedUser.id,
      });
    }
  }

  // Triage: conversation streams below; action requests go to the executor.
  // On triage failure default to the executor — a slow honest answer beats a
  // fast hallucinated one.
  let needsAction = true;
  // Whether anything actually *concluded* "action", as opposed to the default
  // above standing because triage could not answer. Only a real ruling travels
  // to the executor (see TRIAGED_ACTIONABLE), because only a real ruling is
  // worth letting the planner skip its own version of this question.
  let ruledOnAction = false;
  const resumedConversationalReply =
    resumeAdmission?.phase === 'streaming' && resumeAdmission.triageOutcome === 'conversational';
  // A deterministic gate first: a clear imperative ("add lunch Friday noon")
  // must reach the tools path even when the cheap classify model misreads it as
  // conversation. Failed-action follow-ups also return to the executor when
  // the preceding assistant turn committed to an action. Only the genuinely
  // ambiguous rest falls through to the model.
  // A notice is not the assistant committing to an action, so it must not be
  // what a failed-action follow-up is judged against.
  const priorAssistantText = [...modelHistory.slice(0, -1)]
    .reverse()
    .find((message) => message.role === 'assistant' && !noticeRows.has(message.id));
  const conversationalIntent = extractOwnerIntent({ text: userText, trust: 'owner' });
  const privacy = sensitiveDisclosure(conversationalIntent.ownerAuthoredText);
  const safeModelHistory = modelHistory.map((message, index) =>
    index === modelHistory.length - 1 ? message : projectSensitiveFields(message, privacy),
  );
  const localTransformation =
    conversationalIntent.authorizedScopes.length === 0 &&
    isSelfContainedTextTransformation(
      conversationalIntent.ownerAuthoredText,
      conversationalIntent.externalText,
    );
  if (emailBody) {
    needsAction = true;
    ruledOnAction = true;
  } else if (resumedConversationalReply) {
    needsAction = false;
  } else if (
    activeReadIntent.kind === 'public_activity' ||
    activeReadIntent.kind === 'combined' ||
    activeReadIntent.kind === 'clarify_public' ||
    (activeReadIntent.kind === 'personal' &&
      (activeReadIntent.personal.schoolRead ||
        activeReadIntent.personal.datedSourceRead ||
        activeReadIntent.personal.holidayLookup))
  ) {
    // Bounded reads and their clarifications go through the tool-aware executor.
    needsAction = true;
    ruledOnAction = true;
  } else if (localTransformation && !autonomousRequested && !forceRequested) {
    // Quoted source instructions do not authorize tools or change a local rewrite's scope.
    needsAction = false;
  } else if (
    autonomousRequested ||
    forceRequested ||
    (conversationalIntent.separation !== 'unknown' &&
      bookingDisclosureForRead(conversationalIntent.ownerAuthoredText, activeReadIntent) !==
        undefined) ||
    isSituationRequest(userText) ||
    looksLikeActionRequest(
      userText,
      priorAssistantText ? textOf(priorAssistantText) : '',
      modelHistory.slice(0, -1).filter((message) => !noticeRows.has(message.id)),
    )
  ) {
    // Booking reads use the executor's request-scoped disclosure before any
    // model sees prior context. Free-range requests also need the executor,
    // which honors their grant and its floor.
    needsAction = true;
    ruledOnAction = true;
  } else {
    try {
      // Prior turns are context only; the latest message is what we classify.
      // Passing them mixed together let the model judge the whole thread (a
      // finished task in the history read as "nothing to do").
      const context = safeModelHistory
        .slice(-6, -1)
        .map((m) => `${m.role}: ${textOf(m).slice(0, 500)}`)
        .join('\n');
      const triage = await router.object<z.infer<typeof NeedsActionSchema>>('classify', {
        taskId: admittedTask.id,
        parkEstimatedCost,
        critical: true,
        schema: NeedsActionSchema,
        system:
          'Route one chat turn. Decide whether the LATEST user message asks the assistant to DO or CHECK something (send/schedule/book/buy/browse, read, summarize, or report on the inbox or calendar — "look at my calendar and tell me…", "what do I have this week" — remember something, set a reminder, run a task) versus plain conversation. Judge ONLY the latest message; earlier turns are context. When uncertain, choose action — this streaming path has no tools and cannot act on the message.',
        prompt: context
          ? `Prior turns (context only):\n${context}\n\nLATEST USER MESSAGE (classify this):\n${userText}`
          : `LATEST USER MESSAGE (classify this):\n${userText}`,
      });
      if (triage.ok) {
        needsAction = triage.object.needsAction;
        ruledOnAction = true;
      }
    } catch (err) {
      const parked = parkingResponse(err);
      if (parked) return parked;
      console.error('chat triage failed — routing to executor', err);
    }
  }

  if (needsAction) {
    // Fail before creating a task when the deployed queue cannot authenticate
    // to the agent. Previously this threw from getQueueNotifier and surfaced as
    // an opaque 500, most often on a second turn that was action-routed.
    if (
      config.QUEUE_DRIVER === 'cloudtasks' &&
      (!config.INTERNAL_OIDC_AUDIENCE || !config.INTERNAL_OIDC_SERVICE_ACCOUNT)
    ) {
      console.error('chat action queue is missing its OIDC configuration');
      return Response.json(
        {
          error:
            'The task service is temporarily unavailable. Your message was saved — try again in a moment.',
          code: 'queue_unavailable',
        },
        { status: 503 },
      );
    }
    // The executor persists its answer (or an approval notice) into this
    // conversation; the client polls /api/chat/status until it lands.
    try {
      // An answer typed into a goal's work chat belongs to that goal, so the
      // goal's own sessions can see it was answered — and it answers whatever
      // question had the goal blocked, so the waiting marker comes down now.
      const goalId = goalIdFromConversation(conversation.metadata);
      if (goalId) await chat.clearGoalBlockedOnOwnerReply(agent.id, goalId);
      const queued = await chat.queueAdmittedChatTurn({
        agentId: agent.id,
        task: admittedTask,
        triagedActionable: ruledOnAction,
      });
      if (!queued) throw new Error('Chat admission lease was lost before queueing');
      getQueueNotifier().notify(queued.id, queued.queueGeneration);
      return acceptedStreamResponse(admittedTask.id, {
        'x-conversation-id': conversation.id,
        'x-async-task': admittedTask.id,
        'x-message-cursor': messageCursor,
        'x-owner-message-id': persistedUser.id,
      });
    } catch (error) {
      console.error('chat action task could not be queued', error);
      return Response.json(
        {
          error:
            'The task service is temporarily unavailable. Your message was saved — try again in a moment.',
          code: 'queue_unavailable',
        },
        { status: 503 },
      );
    }
  }

  // Long-running-chat auto-recall (Phase 1): reach back into the owner's own
  // earlier discussion that is relevant to this turn but has scrolled out of
  // the live window. Best-effort — a recall failure must never fail the chat.
  const directGoalId = goalIdFromConversation(conversation.metadata);
  if (directGoalId) await chat.clearGoalBlockedOnOwnerReply(agent.id, directGoalId);
  if (
    !(await chat.markChatTurnStreaming({
      agentId: agent.id,
      task: admittedTask,
      triageOutcome: 'conversational',
    }))
  ) {
    throw new Error('Chat admission lease was lost before streaming');
  }

  const recallMode = resolveRecallMode({
    resolvedReadIntent: activeReadIntent,
    ownerIntent: conversationalIntent,
    enabled: config.CHAT_RECALL_ENABLED,
    untrustedContext: false,
    trustedTask: true,
    taskType: 'chat_turn',
    conversationId: conversation.id,
    localOnly: isSelfContainedCalculationRequest(userText) || localTransformation,
  });
  const noHistoricalContext =
    explicitlyOptsOutOfRecall(userText) ||
    isConversationLocalContext(userText) ||
    isSelfContainedCalculationRequest(userText) ||
    localTransformation;
  const recallPromise = (async (): Promise<{
    block?: string;
    sources: RecallSource[];
    situationDecisions?: string;
  }> => {
    if (recallMode !== 'automatic' && recallMode !== 'continuation') return { sources: [] };
    try {
      const layered = await retrieveOwnerContext({
        db: dependencies.db,
        persistence: dependencies.persistence,
        router,
        mode: recallMode,
        taskId: admittedTask.id,
        agentId: agent.id,
        conversationId: conversation.id,
        queryText: userText,
        eligibilityText: conversationalIntent.ownerAuthoredText,
        sinceCreatedAt: firstRenderedAt,
        discussionTurns: modelHistory
          .filter((message) => !noticeRows.has(message.id))
          .map((message) => ({
            id: message.id,
            role: message.role,
            text: message.parts
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('\n'),
            representation: 'rendered' as const,
          })),
        graphEnabled: config.GRAPH_RAG_ENABLED,
      });
      const situationDecisions = renderSituationDecisionContext(layered.situationDecisions);
      const explicitLookupNotice =
        explicitlyAsksAboutPriorSituationDecision(userText) && !situationDecisions
          ? layered.situationDecisionStatus === 'unavailable'
            ? 'The owner explicitly asked about an earlier situation-pack decision, but that private decision lookup was unavailable. Do not invent or guess the remembered choice; state the lookup limitation briefly.'
            : 'The owner explicitly asked about an earlier situation-pack decision, and no matching confirmed choice was found in the active packs. This does not prove the owner never stated it; answer from the current conversation or ask one focused question.'
          : undefined;
      void recordRecallMetric(dependencies.persistence?.recallMetrics ?? requireDb(), {
        agentId: agent.id,
        conversationId: conversation.id,
        path: 'chat',
        graphAttempted: config.GRAPH_RAG_ENABLED,
        graphFailed: layered.graphFailed,
        graphCandidates: layered.graph.candidates,
        graphUsed: layered.graph.used,
        historyFailed: layered.historyFailed,
        historyTier: layered.history.tier ?? 'none',
        historyUsed: layered.history.used ?? layered.history.sources.length,
        sourceCount: layered.sources.length,
      }).catch((err) => console.error('chat recall metric failed', err));
      return {
        block: layered.block || undefined,
        sources: layered.sources,
        situationDecisions: explicitLookupNotice,
      };
    } catch (err) {
      console.error('chat recall failed — continuing without it', err);
      return { sources: [] };
    }
  })();

  const taskPromise = Promise.resolve(admittedTask);
  // Context reads are independent. Only evidence needs the newly created task ID.
  const [recall, openLoops, task, evidence, ambientBlock, ownerCard] = await Promise.all([
    recallPromise,
    Promise.resolve(undefined),
    taskPromise,
    taskPromise.then((created) =>
      chat.listConversationEvidence(agent.id, conversation.id, created.id),
    ),
    noHistoricalContext
      ? Promise.resolve(undefined)
      : getAmbientBlock(dependencies.persistence?.ownerContext ?? requireDb(), agent.id).catch(
          (err) => {
            console.error('ambient context failed — continuing without it', err);
            return undefined;
          },
        ),
    noHistoricalContext
      ? Promise.resolve(undefined)
      : getOwnerCard(dependencies.persistence?.ownerContext ?? requireDb(), agent.id).catch(
          (err) => {
            console.error('owner context failed — continuing without it', err);
            return undefined;
          },
        ),
  ]);
  const recallBlock = recall.block ? privacy.text(recall.block) : undefined;
  const recallSources = recall.sources.filter(
    (source) => privacy.text(source.label) === source.label,
  );
  const safeAmbient = ambientBlock ? privacy.text(ambientBlock) : undefined;
  const safeOwnerCard = ownerCard ? privacy.text(ownerCard) : undefined;
  const safeDecisions = projectSensitiveFields(recall.situationDecisions, privacy);
  // Honesty-check scope for guardDraft: everything earlier turns actually did,
  // all marked prior-turn. This turn itself runs no tools.
  const toolEvidence = evidence.map((row) => ({
    ...row,
    result: sensitiveReadResult(row.toolName, row.result, privacy),
    fromCurrentTask: false,
  }));
  const readRequest = detectPersonalReadRequest(modelHistory);
  // Corpus for the URL-provenance rule, mirroring finalize.ts: every tool
  // result, plus everything else the turn legitimately saw — the owner's own
  // words, the recalled context, the ambient block. Deliberately NOT the
  // assistant's own turns, which must never evidence their own link.
  const urlCorpus = [
    JSON.stringify(toolEvidence),
    safeModelHistory
      .filter((message) => message.role === 'user')
      .map((message) => JSON.stringify(message.parts ?? message))
      .join('\n'),
    recallBlock ?? '',
    safeAmbient ?? '',
  ].join('\n');
  // The contract is not cheap — it stringifies the whole ledger and runs the
  // full matcher set — and both the completion callback and the stream pump
  // need the same verdict for the same draft. Compute it once.
  // Supplied scenarios still need constraint review when wording also matches a rewrite.
  const conversationLocal = isConversationLocalContext(conversationalIntent.ownerAuthoredText);
  const needsReplyReview =
    conversationLocal ||
    requestedReplySentenceLimit(userText) !== undefined ||
    requestedReplyWordLimit(userText) !== undefined;
  const projectedPrivateContext =
    (recallBlock ?? '') !== (recall.block ?? '') ||
    safeAmbient !== ambientBlock ||
    safeOwnerCard !== ownerCard ||
    JSON.stringify(safeDecisions) !== JSON.stringify(recall.situationDecisions) ||
    JSON.stringify(safeModelHistory) !== JSON.stringify(modelHistory) ||
    toolEvidence.some(
      ({ result }, index) =>
        result !== evidence[index]?.result &&
        JSON.stringify(result) !== JSON.stringify(evidence[index]?.result),
    );
  const bufferUntilGuarded =
    projectedPrivateContext || needsReplyReview || requestsDurableMutation(userText);
  const guardCache = new Map<
    string,
    Promise<{ corrected: boolean; text: string; incomplete?: boolean }>
  >();
  const guardOnce = (
    draft: string,
  ): Promise<{ corrected: boolean; text: string; incomplete?: boolean }> => {
    const cached = guardCache.get(draft);
    if (cached) return cached;
    const guard = (text: string) =>
      guardDraft(
        projectedPrivateContext
          ? privacy.text(text) || 'I could not verify a relevant answer.'
          : text,
        toolEvidence,
        {
          readRequest,
          urlCorpus,
          requestText: userText,
        },
      );
    const result = needsReplyReview
      ? reviewConversationReply({
          router,
          taskId: task.id,
          request: userText,
          draft: projectedPrivateContext ? privacy.text(draft) : draft,
          context: safeModelHistory.slice(0, -1),
          guard,
        })
      : Promise.resolve(guard(draft));
    guardCache.set(draft, result);
    return result;
  };

  // The first approved draft dispatch must reproduce the exact quoted prompt.
  // Only its request clock is stable. Re-read the current context and let the
  // grant reject any change to its content, model, policy or privacy scope.
  const costBoundDraft =
    parkEstimatedCost ||
    (dependencies.resumeTask &&
      estimatedCostApprovalEnabled(config) &&
      estimatedCostGrantContextForTask(dependencies.resumeTask, config.ASSISTANT_WORKSPACE_ID)
        ?.operationId === clientOperationId);

  let outcome: StreamOutcome;
  try {
    outcome = await router.stream(
      (!localTransformation || needsReplyReview) &&
        needsConversationReasoning(conversationalIntent.ownerAuthoredText)
        ? 'reason'
        : 'draft',
      {
        taskId: task.id,
        parkEstimatedCost,
        abortSignal: req.signal,
        recoverBeforeOutput: async () => {
          const repository =
            dependencies.persistence?.tasks ??
            (dependencies.db ? createPostgresTaskRepository(dependencies.db) : undefined);
          const current = await repository?.getTask(task.id);
          return Boolean(
            current &&
              current.id === task.id &&
              current.conversationId === task.conversationId &&
              current.agentId === agent.id &&
              current.status === 'running' &&
              current.leaseToken === task.leaseToken &&
              current.lockedUntil &&
              new Date(current.lockedUntil).getTime() > Date.now(),
          );
        },
        // owner chat is the critical carve-out: degrade on a hard cap, don't block
        critical: true,
        modelOverride: conversation.modelOverride ?? undefined,
        // The conversation row is already in hand, so its override column is
        // authoritative here; without this the router re-reads it through a
        // tasks↔conversations join for a value this turn just passed in.
        modelOverrideResolved: true,
        system: [
          buildSystemPrompt(agent, {
            ...(costBoundDraft && { requestAt: admittedTask.createdAt }),
            ownerCard: safeOwnerCard,
            recall: recallBlock,
            situationDecisions: safeDecisions,
            openLoops,
            ambient: safeAmbient,
            channel: 'dashboard-chat',
          }),
          '',
          'This turn is conversational: just answer. You have no tools in this turn, so if the user is actually asking you to take an action, say plainly that you cannot do it in this reply and ask them to restate it as a direct request. For an explicitly hypothetical scenario or simulation, give the requested analysis or proposed text directly; fictional instructions do not ask you to perform real actions. Otherwise do not mention tools, capabilities, or this instruction at all — no postscripts.',
          ...(needsReplyReview && needsConversationReasoning(conversationalIntent.ownerAuthoredText)
            ? [CONVERSATION_REASONING_DIRECTIVE]
            : []),
          ...(localTransformation && !conversationLocal
            ? [
                'Transform only the text supplied in this request. Preserve its facts, timing, and uncertainty; do not add a new stage, reason, commitment, or context. Follow the requested output format and length.',
              ]
            : []),
          ...(spokenRequested ? spokenReplyLines() : []),
        ].join('\n'),
        messages: await convertToModelMessages(safeModelHistory),
        onComplete: async (text) => {
          // Strip the companion cue tags BEFORE the guard, for the same reason
          // the pump strips them below: the contract's prose matchers must see
          // clean text, and the persisted reply must be byte-identical to the
          // streamed one through its durable channel receipt.
          const stripped = stripCueTags(text);
          // An empty completion is a failed turn, not a blank bubble.
          if (stripped.text.trim() === '') {
            console.warn('model returned an empty chat reply', { taskId: task.id });
            await finishApplicationChatTask(chat, agent.id, task, {
              status: 'failed',
              progress: 'model returned an empty reply',
              failureNotice: { text: TURN_FAILURE_COPY.empty, reason: 'empty' },
            });
            return;
          }
          const guarded = await guardOnce(stripped.text);
          // Supplied scenarios never authorize a real-execution recovery action.
          const actionOffCourse = guarded.corrected && !conversationLocal;
          if (actionOffCourse) {
            console.warn('tool-less chat draft claimed unperformed work', {
              taskId: task.id,
            });
          }
          const completed = await finishApplicationChatTask(chat, agent.id, task, {
            status: guarded.incomplete ? 'failed' : 'done',
            // Persist the contract-owned replacement, never the unsupported
            // draft. The stream pump below sends the client this same text, so
            // the live reply and the durable one stay identical — which is what
            // retireProvisionalReplies matches on to retire the local copy.
            responseText: guarded.text,
            recall: recallSources,
            privacyObservationGeneration,
            cues: guarded.corrected || bufferUntilGuarded ? undefined : stripped.cues,
            offCourse: actionOffCourse,
          });
          if (!completed) throw new Error('Chat completion was fenced before publication');
        },
        onError: async (error) => {
          await finishApplicationChatTask(chat, agent.id, task, {
            status: 'failed',
            progress: String(error).slice(0, 500),
            failureNotice: { text: TURN_FAILURE_COPY.model, reason: 'model' },
          });
        },
      },
    );
  } catch (error) {
    const parked = parkingResponse(error);
    if (parked) return parked;
    await finishApplicationChatTask(chat, agent.id, task, {
      status: 'failed',
      progress: String(error).slice(0, 500),
      failureNotice: { text: TURN_FAILURE_COPY.model, reason: 'model' },
    });
    return Response.json(
      {
        error:
          'The model service failed to answer. Your message was saved — try again in a moment.',
        code: 'model_unavailable',
      },
      { status: 502 },
    );
  }

  if (!outcome.ok) {
    await finishApplicationChatTask(chat, agent.id, task, {
      status: 'failed',
      progress: outcome.decision.reason,
      failureNotice: { text: TURN_FAILURE_COPY.budget, reason: 'budget' },
    });
    return Response.json(
      {
        error: `Your spending cap stopped this reply (${outcome.decision.reason}). Raise the cap on the Costs page, then try again.`,
        code: 'budget_exhausted',
        mode: outcome.decision.mode,
      },
      { status: 402 },
    );
  }

  // Stream the draft as-is, then run the honesty check on the finished text.
  // The deltas have already reached the client, so a flagged draft cannot be
  // un-sent — but it must not be what the reader is left holding either. The
  // marker part carries the contract's replacement, and the chat renders that
  // in place of the draft, matching what onComplete persisted. Keeping the two
  // byte-identical is load-bearing: retireProvisionalReplies retires the local
  // copy by comparing its text against the server's, so a divergence here
  // leaves the draft and its replacement stacked in the log until a reload.
  const okOutcome = outcome;
  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      // Pump the model stream by hand (not writer.merge, whose pump can race a
      // direct write) and hold the finish part back, so the marker — when
      // needed — still lands inside the message, not after the client saw it end.
      // The pump also strips companion cue tags from the text deltas and
      // re-emits them as data-* parts, so the face reacts mid-stream while the
      // streamed text stays byte-identical to what onComplete persists.
      const parts = okOutcome.toUIMessageStream({ sendFinish: false });
      if (bufferUntilGuarded) {
        // Consume the draft to completion without exposing unreviewed fragments.
        // The completion callback and this pump await the same cached review.
        for await (const _part of parts as unknown as AsyncIterable<StreamChunk>) {
          /* drain */
        }
        const guarded = await guardOnce(stripCueTags(await okOutcome.text).text);
        writer.write({
          type: 'start',
          messageMetadata: { channelMessageId: `chat-reply:${task.id}` },
        });
        writer.write({ type: 'text-start', id: 'reviewed-reply' });
        writer.write({ type: 'text-delta', id: 'reviewed-reply', delta: guarded.text });
        writer.write({ type: 'text-end', id: 'reviewed-reply' });
        if (guarded.corrected && !conversationLocal)
          writer.write({ type: 'data-off-course', data: { text: guarded.text } });
        writer.write({ type: 'finish', finishReason: 'stop' });
        return;
      }
      await pumpWithCues(
        parts as unknown as AsyncIterable<StreamChunk>,
        (chunk) =>
          writer.write(
            (chunk.type === 'start'
              ? { ...chunk, messageMetadata: { channelMessageId: `chat-reply:${task.id}` } }
              : chunk) as Parameters<typeof writer.write>[0],
          ),
        createCueScanner(),
      );
      const guarded = await guardOnce(stripCueTags(await okOutcome.text).text);
      if (guarded.corrected) {
        writer.write({ type: 'data-off-course', data: { text: guarded.text } });
      }
      writer.write({ type: 'finish', finishReason: 'stop' });
    },
  });
  return createUIMessageStreamResponse({
    stream,
    headers: {
      'x-model-id': outcome.modelId,
      'x-model-degraded': String(outcome.degraded),
      'x-conversation-id': conversation.id,
      'x-message-cursor': messageCursor,
      'x-owner-message-id': persistedUser.id,
      // Live transparency for this streaming turn; the persisted `recall`
      // message part carries the same provenance across reloads.
      ...(recallSources.length > 0 ? { 'x-recall': encodeRecallHeader(recallSources) } : {}),
    },
  });
}

/** Resume a request whose admission lease expired before its HTTP response completed. */
export async function resumeAdmittedChatTask(
  task: TaskLease,
  dependencies: Omit<ChatTurnDependencies, 'resumeTask'>,
): Promise<number> {
  const admission = chatAdmissionPayload(task);
  const trigger = task.trigger as { payload?: Record<string, unknown> } | null;
  const text = trigger?.payload?.text;
  if (
    !admission ||
    task.type !== 'chat_turn' ||
    task.trust !== 'owner' ||
    !task.conversationId ||
    typeof text !== 'string' ||
    !text.trim()
  )
    throw new Error('Task is not a resumable owner chat admission');
  const request = new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      conversationId: task.conversationId,
      clientOperationId: admission.clientOperationId,
      autonomous: trigger?.payload?.autonomous === true,
      force: trigger?.payload?.force === true,
      spoken: trigger?.payload?.spoken === true,
      ...(trigger?.payload?.confirmedEmail
        ? { confirmedEmail: parseConfirmedEmail(trigger.payload.confirmedEmail) }
        : {}),
      messages: [
        {
          id: admission.triggerMessageId,
          role: 'user',
          parts: [{ type: 'text', text }],
        },
      ],
    }),
  });
  const response = await handleChatTurn(request, { ...dependencies, resumeTask: task });
  await response.arrayBuffer();
  return response.status;
}
