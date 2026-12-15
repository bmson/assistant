import { loadConfig } from '@assistant/config';
import { calendarChangeDigestEnabled } from '@assistant/config/google-calendar';
import { suggestionExpiresAt } from '@assistant/core';
import { approvalRule } from '@assistant/core/approval-rule';
import { hasPrivateCalendarTopic } from '@assistant/core/calendar-disclosure';
import { decodeMessageCursor, encodeMessageCursor } from '@assistant/core/chat';
import { compactChatMessageParts, stripBackgroundNoticeEcho } from '@assistant/core/chat-card';
import {
  approvalHeadline,
  collapseWhitespace,
  ownerDateTime,
  truncateAtBoundary,
} from '@assistant/core/owner-text';
import {
  createPostgresApplicationChatPersistence,
  createPostgresGeneratedCardRepository,
  type Db,
  type PostgresAgentResolutionStage,
  type PostgresAgentResolutionStageObserver,
} from '@assistant/db';
import type {
  ApplicationChatMessage,
  ApplicationChatPersistence,
  CalendarDigestChange,
  ChatTurnCancellationResult,
  EmailObligationDecision,
  EmailSyncRepository,
  GeneratedCardRepository,
  PulseCardRatingChoice,
  PulseCardRatingRepository,
  PulseCardRatingTarget,
  PulseMailFeedbackChoice,
  PulseMailFeedbackRepository,
  SavedMessageNotificationTarget,
} from '@assistant/persistence';
import {
  birthdayGiftPartType,
  giftThankYouPartType,
  hasEmailBodyBinding,
  isCombinedEveningRatingMessageId,
  isEmailApprovalTool,
  isMorningCalendarChangeKey,
  isPulseCardVerdict,
  isPulseMailFeedbackReason,
  isPulseReviewNotificationCard,
  isSavedNotificationMessageId,
  isSavedNotificationMessageKind,
  LEAVE_TRIP_PHONE_PUBLICATION_PART,
  matchesSavedNoticeText,
  morningGiftIdeaKey,
  morningGiftThanksKey,
  PULSE_MAIL_RESOLUTION_PART,
  parseBirthdayGiftReference,
  parseGiftThankYouReference,
  projectEmailApproval,
  pulseMailSource,
  savedPulseMailResolution,
  validDismissalOperation,
  watchDashboardMessageText,
} from '@assistant/persistence';
import type { UIMessage } from 'ai';
import { listSavedCards } from './cards.js';
import { decideOwnerEmailObligation } from './email-obligations.js';
import { taskActivityComposerChecklistCancellationPolicy } from './tasks/commands.js';

export type { PostgresAgentResolutionStage };

const TERMINAL_TASK_STATUSES = ['done', 'failed', 'cancelled'];
/** A task in one of these is not going to produce more output on its own. */
export const SETTLED_TASK_STATUSES = new Set([
  ...TERMINAL_TASK_STATUSES,
  'needs_attention',
  'waiting_approval',
  'waiting_estimated_cost',
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Cap on how many on-screen decision cards one poll may re-read. */
const MAX_REFRESH_IDS = 10;

/** How stale the read stamp must be before opening a thread rewrites it. */
const READ_STAMP_SETTLE_SECONDS = 30;

export type InlineApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'missing';
export interface InlineApprovalDetail {
  label: string;
  value: string;
}

interface ApprovalPart {
  type: 'approval';
  approvalId: string;
  status?: InlineApprovalStatus;
}

interface BudgetRequestPart {
  type: 'budget-request';
  taskId: string;
  proposedBudgetUsd: number;
  status?: 'pending' | 'approved' | 'denied' | 'missing';
}

function isApprovalPart(part: unknown): part is ApprovalPart {
  return (
    Boolean(part) &&
    typeof part === 'object' &&
    (part as { type?: unknown }).type === 'approval' &&
    typeof (part as { approvalId?: unknown }).approvalId === 'string'
  );
}

function isBudgetRequestPart(part: unknown): part is BudgetRequestPart {
  return (
    Boolean(part) &&
    typeof part === 'object' &&
    (part as { type?: unknown }).type === 'budget-request' &&
    typeof (part as { taskId?: unknown }).taskId === 'string' &&
    typeof (part as { proposedBudgetUsd?: unknown }).proposedBudgetUsd === 'number'
  );
}

function isSuggestionPart(part: unknown): part is { type: 'suggestion'; suggestionId: string } {
  return (
    Boolean(part) &&
    typeof part === 'object' &&
    (part as { type?: unknown }).type === 'suggestion' &&
    typeof (part as { suggestionId?: unknown }).suggestionId === 'string'
  );
}

/**
 * The dashboard mirror of a parked task's approvals. Unlike an `approval` part
 * it names no single approval, so it used to be the one decision card with no
 * live state at all: it kept saying "1 action is waiting for review" long after
 * the owner had answered on the Approvals page. `approvalIds` is what makes it
 * hydratable; rows written before it fall back to the message's own task.
 */
interface ApprovalSummaryPart {
  type: 'approval-summary';
  purpose: string;
  approvalCount: number;
  approvalIds?: string[];
}

function isApprovalSummaryPart(part: unknown): part is ApprovalSummaryPart {
  return (
    Boolean(part) &&
    typeof part === 'object' &&
    (part as { type?: unknown }).type === 'approval-summary' &&
    typeof (part as { purpose?: unknown }).purpose === 'string'
  );
}

function summaryApprovalIds(part: ApprovalSummaryPart): string[] {
  return Array.isArray(part.approvalIds)
    ? part.approvalIds.filter((id): id is string => typeof id === 'string')
    : [];
}

function messageTaskId(message: UIMessage): string | undefined {
  const taskId = (message.metadata as { taskId?: unknown } | undefined)?.taskId;
  return typeof taskId === 'string' ? taskId : undefined;
}

function detailLabel(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
    .trim();
  return words ? `${words[0]?.toUpperCase() ?? ''}${words.slice(1)}` : 'Value';
}

function detailValue(value: unknown): string {
  if (typeof value === 'string') return value || '(empty)';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return '(not set)';
  if (Array.isArray(value) && value.every((item) => typeof item !== 'object')) {
    return value.map(String).join(', ') || '(none)';
  }
  return JSON.stringify(value, null, 2) ?? String(value);
}

/**
 * Persisted rows as the chat client reads them. `createdAt` travels on metadata
 * because it is what orders the rendered log — see orderChatLog in the web app.
 * Accepts the base row shape: listMessages rows carry an extra microsecond
 * cursor column that UI mapping has no use for.
 */
type PersistedMessage = ApplicationChatMessage;

export type ChatStore =
  | Db
  | ApplicationChatPersistence
  | { chat: ApplicationChatPersistence; generatedCards: GeneratedCardRepository };

function chatPersistence(
  store: ChatStore,
  observePostgresAgentResolutionStage?: PostgresAgentResolutionStageObserver,
): ApplicationChatPersistence {
  if ('chat' in store) return store.chat;
  return 'kind' in store && store.kind === 'application-chat-persistence'
    ? store
    : createPostgresApplicationChatPersistence(store as Db, observePostgresAgentResolutionStage);
}

function cardPersistence(store: ChatStore): GeneratedCardRepository | undefined {
  if ('chat' in store) return store.generatedCards;
  if ('kind' in store && store.kind === 'application-chat-persistence') return undefined;
  return createPostgresGeneratedCardRepository(store as Db);
}

function persistedParts(row: PersistedMessage): unknown[] {
  return Array.isArray(row.parts) ? row.parts : [];
}

export type PulseMailDecision = Exclude<EmailObligationDecision, 'confirm_open'>;

export async function pulseMailCard(
  store: ChatStore,
  obligations: Pick<
    EmailSyncRepository,
    'getEmailObligation' | 'decideEmailObligation' | 'resolvePulseMailObligation'
  >,
  conversationId: string,
  messageId: string,
  choice?: { decision: PulseMailDecision; expectedVersion: number },
  now = new Date(),
) {
  if (!UUID_RE.test(conversationId) || !UUID_RE.test(messageId)) return null;
  const chat = chatPersistence(store);
  const { id: agentId } = await chat.resolveAgent();
  const readMessage = async () =>
    (await chat.listMessagesByIds(agentId, conversationId, [messageId]))?.[0];
  const message = await readMessage();
  const channelMessageId = message && pulseMailSource(message);
  if (!channelMessageId) return null;
  const read = () => obligations.getEmailObligation(agentId, channelMessageId);
  let row = await read();
  if (!row) return { state: null, confirmed: false };
  const operation =
    choice && choice.decision !== 'reopen'
      ? {
          target: { agentId, conversationId, messageId, expectedVersion: choice.expectedVersion },
          decision: choice.decision,
        }
      : null;
  const boundCard =
    operation && message
      ? savedPulseMailResolution(message, operation.target, operation.decision)
      : null;
  let operationReceipt = boundCard?.receipt;
  if (
    choice &&
    row.obligationVersion === choice.expectedVersion &&
    (row.obligationStatus === 'resolved'
      ? choice.decision === 'reopen'
      : choice.decision !== 'reopen' &&
        !(
          row.obligationStatus === 'snoozed' &&
          row.obligationSnoozedUntil &&
          row.obligationSnoozedUntil > now
        ))
  ) {
    try {
      if (boundCard && operation) {
        operationReceipt =
          (await obligations.resolvePulseMailObligation(
            operation.target,
            now,
            operation.decision,
          )) ?? undefined;
      } else {
        await decideOwnerEmailObligation(obligations, {
          agentId,
          channelMessageId,
          ...choice,
          now,
          ...(choice.decision === 'snooze'
            ? { snoozedUntil: new Date(now.getTime() + 86_400_000) }
            : {}),
        });
      }
    } catch {
      // A lost write response is ambiguous. Re-read the same source below.
    }
    row = await read();
  }
  if (!row) return { state: null, confirmed: false };
  if (boundCard && !operationReceipt && operation) {
    const saved = await readMessage();
    operationReceipt =
      saved && savedPulseMailResolution(saved, operation.target, operation.decision)?.receipt;
  }
  const state = {
    version: row.obligationVersion,
    status:
      row.obligationStatus === 'resolved'
        ? ('done' as const)
        : row.obligationStatus === 'snoozed' &&
            row.obligationSnoozedUntil &&
            row.obligationSnoozedUntil > now
          ? ('snoozed' as const)
          : ('open' as const),
    lastDecision: row.obligationDecision,
    snoozedUntil: row.obligationSnoozedUntil?.toISOString() ?? null,
  };
  const confirmed = Boolean(
    choice &&
      state.version === choice.expectedVersion + 1 &&
      state.lastDecision === choice.decision &&
      (!boundCard || operationReceipt),
  );
  return { state, confirmed, ...(operationReceipt ? { operationReceipt } : {}) };
}

function validPulseTarget(
  repository: PulseCardRatingRepository,
  target: Omit<PulseCardRatingTarget, 'agentId'>,
) {
  const messageId = target?.messageId;
  return !(
    !target ||
    typeof target.conversationId !== 'string' ||
    !UUID_RE.test(target.conversationId) ||
    typeof messageId !== 'string' ||
    (!UUID_RE.test(
      repository.supportsRankedBriefings ? messageId.replace(/^briefing:/, '') : messageId,
    ) &&
      !(repository.supportsRankedBriefings && isCombinedEveningRatingMessageId(messageId))) ||
    typeof target.cardId !== 'string' ||
    !target.cardId ||
    target.cardId.length > 4096
  );
}

export async function dismissPulseCard(
  store: ChatStore,
  repository: PulseCardRatingRepository,
  target: Omit<PulseCardRatingTarget, 'agentId'>,
  operationId: string,
) {
  if (
    !repository.dismiss ||
    !validPulseTarget(repository, target) ||
    !validDismissalOperation(operationId)
  )
    return null;
  const { id: agentId } = await chatPersistence(store).resolveAgent();
  const { conversationId, messageId, cardId } = target;
  return repository.dismiss(
    { agentId, conversationId, messageId, cardId },
    operationId.toLowerCase(),
  );
}

export async function pulseCardRating(
  store: ChatStore,
  repository: PulseCardRatingRepository,
  target: Omit<PulseCardRatingTarget, 'agentId'>,
  choice?: PulseCardRatingChoice,
) {
  if (
    !validPulseTarget(repository, target) ||
    (choice !== undefined &&
      (!choice ||
        !isPulseCardVerdict(choice.verdict) ||
        (choice.reason !== undefined &&
          (choice.verdict !== 'not_useful' || !isPulseMailFeedbackReason(choice.reason))) ||
        !Number.isInteger(choice.expectedRevision) ||
        choice.expectedRevision < 0 ||
        choice.expectedRevision >= 2_147_483_647 ||
        typeof choice.operationId !== 'string' ||
        !UUID_RE.test(choice.operationId)))
  )
    return null;
  const { id: agentId } = await chatPersistence(store).resolveAgent();
  return repository.rating(
    {
      agentId,
      conversationId: target.conversationId,
      messageId: target.messageId,
      cardId: target.cardId,
    },
    choice && {
      verdict: choice.verdict,
      expectedRevision: choice.expectedRevision,
      operationId: choice.operationId.toLowerCase(),
      ...(choice.reason ? { reason: choice.reason } : {}),
    },
  );
}

export async function pulseMailFeedback(
  store: ChatStore,
  repository: PulseMailFeedbackRepository,
  conversationId: string,
  messageId: string,
  choice?: PulseMailFeedbackChoice,
) {
  if (!UUID_RE.test(conversationId) || !UUID_RE.test(messageId)) return null;
  const { id: agentId } = await chatPersistence(store).resolveAgent();
  return repository.feedback({ agentId, conversationId, messageId }, choice);
}

function hasPart(row: PersistedMessage, type: string): boolean {
  return persistedParts(row).some(
    (part) =>
      Boolean(part) && typeof part === 'object' && (part as { type?: unknown }).type === type,
  );
}

function noticeMarker(row: PersistedMessage): string | undefined {
  for (const part of persistedParts(row)) {
    if (!part || typeof part !== 'object') continue;
    const value = part as { type?: unknown; notice?: unknown };
    if (value.type === 'notice' && typeof value.notice === 'string') return value.notice;
  }
  return undefined;
}

function approvalIds(row: PersistedMessage): string[] {
  return persistedParts(row)
    .filter(isApprovalPart)
    .map((part) => part.approvalId)
    .sort();
}

/** The dashboard approval nudge, recognisable by its prose shape alone. */
function isApprovalNudgeText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith('Something needs your approval:') ||
    /^\d+ things need your approval:/u.test(trimmed) ||
    trimmed.startsWith('Approval needed to continue:')
  );
}

const NEEDS_ATTENTION_PREFIXES = [
  "I couldn't complete this after repeated attempts and stopped.",
  'A task stopped and needs you',
];

/**
 * The runtime state family one row belongs to, keyed by its task, or
 * undefined for ordinary conversation. Rows in a family are projections of
 * the SAME task state, so only the richest, newest one may stay visible.
 */
function runtimeStateFamily(row: PersistedMessage): string | undefined {
  if (!row.taskId || row.role !== 'assistant') return undefined;
  const approvalsInRow = approvalIds(row);
  const marker = noticeMarker(row);
  const text = row.text.trim();
  let family: string | undefined;
  if (hasPart(row, 'approval-summary')) family = 'approval-summary';
  else if (approvalsInRow.length > 0) family = `approval:${approvalsInRow.join(',')}`;
  else if (hasPart(row, 'budget-request')) family = 'budget-request';
  else if (marker === 'parked' || marker === 'needs-attention') family = marker;
  else if (NEEDS_ATTENTION_PREFIXES.some((prefix) => text.startsWith(prefix))) {
    family = 'needs-attention';
  }
  return family ? `${row.taskId}:${family}` : undefined;
}

/**
 * Runtime notices are state projections, not separate conversational turns.
 * Older workers could write one into the task's thread and then mirror a
 * second prose copy into that same primary thread. A crash between write and
 * stamp could also re-emit the same task state. Keep the richest, newest row
 * for each runtime state family while leaving ordinary repeated conversation
 * untouched.
 */
export function collapseRuntimeMessageDuplicates<T extends PersistedMessage>(rows: T[]): T[] {
  const structuredApprovalTasks = new Set(
    rows
      .filter((row) => row.taskId && (hasPart(row, 'approval') || hasPart(row, 'approval-summary')))
      .map((row) => row.taskId as string),
  );
  const dropped = new Set<string>();
  const families = new Map<string, T[]>();

  for (const row of rows) {
    if (!row.taskId || row.role !== 'assistant') continue;
    if (
      structuredApprovalTasks.has(row.taskId) &&
      !hasPart(row, 'approval-summary') &&
      isApprovalNudgeText(row.text)
    ) {
      dropped.add(row.id);
      continue;
    }

    const key = runtimeStateFamily(row);
    if (!key) continue;
    const group = families.get(key) ?? [];
    group.push(row);
    families.set(key, group);
  }

  const kept = new Set<string>();
  for (const group of families.values()) {
    // Prefer a structured state row over its dashboard prose mirror, then the
    // newest structured row when a later retry changed the details.
    const structured = group.filter(
      (row) =>
        noticeMarker(row) !== undefined ||
        hasPart(row, 'approval') ||
        hasPart(row, 'approval-summary') ||
        hasPart(row, 'budget-request'),
    );
    const candidates = structured.length > 0 ? structured : group;
    const winner = candidates.reduce((latest, row) =>
      row.createdAt > latest.createdAt ? row : latest,
    );
    kept.add(winner.id);
    for (const row of group) {
      if (row.id !== winner.id) dropped.add(row.id);
    }
  }

  return rows.filter((row) => !dropped.has(row.id) || kept.has(row.id));
}

/** Cap on how much task history one poll re-reads to catch stale on-screen rows. */
const MAX_RUNTIME_SIBLINGS = 200;

/**
 * Collapse one delivered page against the FULL runtime-state history of the
 * tasks it touches.
 *
 * Collapsing the page alone is not enough: the older twin of a state row was
 * delivered by an earlier tick and now sits behind the cursor, so a merge-by-id
 * client keeps showing it next to the newer row that replaced it — the
 * duplicate only disappears on the next full load. Re-reading the tasks'
 * assistant rows (indexed, and only when the page actually carries a state
 * row) lets one response both hide a just-arrived row whose card the client
 * already has AND name the already-delivered rows it supersedes.
 *
 * `visible` is the page after collapse; `superseded` names rows OUTSIDE the
 * page the client may be showing that should now come down. A superseded id
 * can also appear in this response's `refreshed` — the retraction wins.
 */
async function collapsePageWithTaskHistory(
  persistence: ApplicationChatPersistence,
  agentId: string,
  conversationId: string,
  page: PersistedMessage[],
): Promise<{ visible: PersistedMessage[]; superseded: string[] }> {
  const taskIds = new Set<string>();
  for (const row of page) {
    if (!row.taskId || row.role !== 'assistant') continue;
    if (runtimeStateFamily(row) !== undefined || isApprovalNudgeText(row.text)) {
      taskIds.add(row.taskId);
    }
  }
  if (taskIds.size === 0) return { visible: page, superseded: [] };

  const siblings =
    (await persistence.listRuntimeMessages(
      agentId,
      conversationId,
      [...taskIds],
      MAX_RUNTIME_SIBLINGS,
    )) ?? [];

  const siblingIds = new Set(siblings.map((row) => row.id));
  const union = [...siblings, ...page.filter((row) => !siblingIds.has(row.id))];
  const keptIds = new Set(collapseRuntimeMessageDuplicates(union).map((row) => row.id));
  const pageIds = new Set(page.map((row) => row.id));
  return {
    visible: page.filter((row) => keptIds.has(row.id)),
    superseded: union
      .filter((row) => !keptIds.has(row.id) && !pageIds.has(row.id))
      .map((row) => row.id),
  };
}

function toUiMessages(rows: PersistedMessage[]): UIMessage[] {
  return rows
    .filter((row) => row.role === 'user' || row.role === 'assistant')
    .map((row) => {
      const parts = Array.isArray(row.parts) ? row.parts : [];
      const lineage =
        row.role === 'assistant' && row.origin === 'assistant' && row.taskId
          ? parts.find((part) => part?.type === 'data-turn-origin')?.data
          : undefined;
      const replyOrigin =
        lineage && typeof lineage === 'object' && !Array.isArray(lineage)
          ? (lineage as Record<string, unknown>)
          : undefined;
      const triggerMessageId = replyOrigin?.triggerMessageId;
      const clientOperationId = replyOrigin?.clientOperationId;
      return {
        id: row.id,
        role: row.role as 'user' | 'assistant',
        parts: compactChatMessageParts(
          row.role === 'assistant' ? stripBackgroundNoticeEcho(row.text) : row.text,
          parts
            .filter(
              (part) =>
                part?.type !== 'data-turn-origin' &&
                part?.type !== PULSE_MAIL_RESOLUTION_PART &&
                part?.type !== LEAVE_TRIP_PHONE_PUBLICATION_PART,
            )
            .map((part) =>
              row.role === 'assistant' && part?.type === 'text' && typeof part.text === 'string'
                ? { ...part, text: stripBackgroundNoticeEcho(part.text) }
                : part,
            ),
          row.taskId ?? undefined,
        ) as UIMessage['parts'],
        metadata: {
          createdAt: row.createdAt.toISOString(),
          taskId: row.taskId ?? undefined,
          channelMessageId: row.channelMessageId ?? undefined,
          ...(typeof triggerMessageId === 'string' && UUID_RE.test(triggerMessageId)
            ? {
                triggerMessageId,
                ...(typeof clientOperationId === 'string' && UUID_RE.test(clientOperationId)
                  ? { clientOperationId }
                  : {}),
              }
            : {}),
        },
      };
    });
}

function calendarChangeCopy(change: CalendarDigestChange, timeZone: string, now: Date) {
  const { previous, current } = change;
  const privateSource = [previous.title, previous.location, current?.title, current?.location].some(
    (text) => text && hasPrivateCalendarTopic(text),
  );
  const name = privateSource
    ? 'Busy'
    : truncateAtBoundary(collapseWhitespace(current?.title ?? previous.title), 120);
  const time = (iso: string) => ownerDateTime(iso, timeZone, now);
  if (!current)
    return {
      title: `Cancelled · ${name}`,
      summary: `Previously scheduled for ${time(previous.start)}.`,
    };
  const timeChanged =
    Date.parse(previous.start) !== Date.parse(current.start) ||
    Date.parse(previous.end) !== Date.parse(current.end);
  const location = (value: string | null) =>
    value ? truncateAtBoundary(collapseWhitespace(value), 120) : 'unspecified';
  return {
    title: `Calendar changed · ${name}`,
    summary:
      [
        timeChanged
          ? `Was ${time(previous.start)} to ${time(previous.end)}. Now ${time(current.start)} to ${time(current.end)}.`
          : '',
        !privateSource && previous.location !== current.location
          ? `Location changed from ${location(previous.location)} to ${location(current.location)}.`
          : '',
      ]
        .filter(Boolean)
        .join(' ') || 'Review the updated event in Calendar.',
  };
}

/** Resolve private ranked cards only while their owner-controlled sources remain current. */
async function projectPrivateBriefingCards(
  persistence: ApplicationChatPersistence,
  agentId: string,
  rows: PersistedMessage[],
  now: Date,
  refreshing = false,
): Promise<PersistedMessage[]> {
  const projected = await Promise.all(
    rows.map(async (row) => {
      const existing = persistedParts(row) as Array<{
        type?: unknown;
        data?: Record<string, unknown>;
        birthdayGiftPlan?: boolean;
      } | null>;
      const ideas = existing.filter((part) => part?.type === birthdayGiftPartType);
      const arrivals = existing.filter((part) => part?.type === giftThankYouPartType);
      const rankedGiftId = (part: (typeof existing)[number]) => {
        const id = part?.data?.id;
        return part?.type === 'data-card' &&
          part.data?.kind === 'proactive-alert' &&
          part.data.category === 'occasion' &&
          typeof id === 'string' &&
          /^morning-gift-(?:idea|thanks):[a-f0-9]{64}$/.test(id)
          ? id
          : null;
      };
      const rankedChangeId = (part: (typeof existing)[number]) => {
        const id = part?.data?.id;
        return part?.type === 'data-card' &&
          part.data?.kind === 'proactive-alert' &&
          part.data.category === 'event' &&
          isMorningCalendarChangeKey(id)
          ? id
          : null;
      };
      const changeKeys = existing.flatMap((part) => {
        const key = rankedChangeId(part);
        return key ? [key] : [];
      });
      if (!ideas.length && !arrivals.length && !existing.some(rankedGiftId) && !changeKeys.length)
        return row;
      const trusted = row.role === 'assistant' && row.origin === 'assistant';
      const ideaRef = trusted && ideas.length === 1 && parseBirthdayGiftReference(ideas[0]?.data);
      const arrivalRef =
        trusted && arrivals.length === 1 && parseGiftThankYouReference(arrivals[0]?.data);
      const [idea, arrival, changes] = await Promise.all([
        ideaRef
          ? persistence.resolveBirthdayGift?.(agentId, row.id, ideaRef, now).catch(() => null)
          : null,
        arrivalRef
          ? persistence.resolveGiftThankYou?.(agentId, row.id, arrivalRef, now).catch(() => null)
          : null,
        trusted && changeKeys.length && calendarChangeDigestEnabled(loadConfig())
          ? persistence
              .resolveMorningCalendarChanges?.(agentId, row.id, changeKeys, now)
              .catch(() => [])
          : [],
      ]);
      const calendarChanges = new Map((changes ?? []).map(({ key, change }) => [key, change]));
      const zone = existing.find(
        (part) => part?.type === 'data-card' && part.data?.kind === 'briefing',
      )?.data?.timeZone;
      const personName = (name: string) => truncateAtBoundary(name.replace(/\s+/gu, ' '), 100);
      const ideaKey = ideaRef ? morningGiftIdeaKey(ideaRef) : null;
      const thanksKey = arrivalRef ? morningGiftThanksKey(arrivalRef) : null;
      const ideaItem = idea
        ? {
            title: `${idea.idea} for ${personName(idea.name)}`,
            detail: 'Based on a preference you saved in People.',
          }
        : null;
      const thanksItem = arrival
        ? {
            title: `Thank ${personName(arrival.name)} for the gift`,
            detail:
              arrivalRef && 'emailSignalId' in arrivalRef
                ? 'Based on the arrival you confirmed by email.'
                : 'Based on the arrival you saved in People.',
          }
        : null;
      const placed = new Set<string>();
      let parts = existing.flatMap((part) => {
        if (!part || part.type === birthdayGiftPartType || part.type === giftThankYouPartType)
          return [];
        const calendarKey = rankedChangeId(part);
        if (calendarKey) {
          const change = calendarChanges.get(calendarKey);
          if (!change || placed.has(calendarKey) || typeof zone !== 'string') return [];
          placed.add(calendarKey);
          return [{ ...part, data: { ...part.data, ...calendarChangeCopy(change, zone, now) } }];
        }
        const key = rankedGiftId(part);
        if (!key) return [part];
        const copy = key === ideaKey ? ideaItem : key === thanksKey ? thanksItem : null;
        if (!copy || placed.has(key)) return [];
        placed.add(key);
        return [{ ...part, data: { ...part.data, title: copy.title, summary: copy.detail } }];
      });
      const sections = [
        ...(ideaItem && !(ideaKey && placed.has(ideaKey))
          ? [{ type: 'upcoming', title: 'Birthday gift idea', items: [ideaItem] }]
          : []),
        ...(thanksItem && !(thanksKey && placed.has(thanksKey))
          ? [{ type: 'upcoming', title: 'Gift thank-you', items: [thanksItem] }]
          : []),
      ];
      if (sections.length) {
        parts = parts.map((part) =>
          part?.type === 'data-card' &&
          part.data?.kind === 'briefing' &&
          Array.isArray(part.data.sections)
            ? { ...part, data: { ...part.data, sections: [...part.data.sections, ...sections] } }
            : part,
        );
      }
      if (!idea) parts = parts.filter((part) => part?.birthdayGiftPlan !== true);
      if (!idea && !row.text.trim()) {
        parts = parts.filter(
          (part) =>
            part?.type !== 'text' &&
            !(
              part?.type === 'data-card' &&
              part.data?.kind === 'briefing' &&
              Array.isArray(part.data.sections) &&
              !part.data.sections.length
            ),
        );
        if (!parts.length && !refreshing) return null;
      }
      return { ...row, parts };
    }),
  );
  return projected.filter((row) => row !== null);
}

/** Attach live approval and budget state to persisted custom message parts. */
export async function hydrateChatApprovals(
  store: ChatStore,
  messages: UIMessage[],
  now: Date = new Date(),
): Promise<UIMessage[]> {
  const generatedIds = [
    ...new Set(
      messages.flatMap((message) =>
        (message.parts as unknown[]).flatMap((part) => {
          const data = part as { type?: string; data?: { kind?: string; id?: string } } | null;
          return data?.type === 'data-card' &&
            data.data?.kind === 'generated-card' &&
            typeof data.data.id === 'string' &&
            UUID_RE.test(data.data.id)
            ? [data.data.id]
            : [];
        }),
      ),
    ),
  ];
  const generatedCardRepository = cardPersistence(store);
  if (generatedIds.length && generatedCardRepository) {
    const persistence = chatPersistence(store);
    const agent = await persistence.resolveAgent();
    const current = new Map(
      (await listSavedCards(generatedCardRepository, agent.id, generatedIds)).map((card) => [
        card.id,
        card,
      ]),
    );
    messages = messages.map((message) => ({
      ...message,
      parts: message.parts.map((part) => {
        const candidate = part as unknown as { type: string; data?: Record<string, unknown> };
        const { data } = candidate;
        if (
          candidate.type !== 'data-card' ||
          data?.kind !== 'generated-card' ||
          typeof data.id !== 'string' ||
          !UUID_RE.test(data.id)
        ) {
          return part;
        }
        const card = current.get(data.id);
        if (!card) {
          // The chat snapshot remains readable after dismissal, but it cannot start a refresh.
          if (!data.spec || typeof data.spec !== 'object' || Array.isArray(data.spec)) return part;
          const spec = data.spec as { actions?: Array<{ type?: unknown } | null> };
          return {
            ...part,
            data: {
              ...data,
              refreshState: 'idle',
              refreshTaskId: undefined,
              refreshError: undefined,
              spec: {
                ...spec,
                refreshable: false,
                actions: Array.isArray(spec.actions)
                  ? spec.actions.filter((action) => action?.type !== 'refresh')
                  : [],
              },
            },
          } as unknown as typeof part;
        }
        return {
          ...candidate,
          data: {
            ...data,
            revisionId: card.revisionId,
            spec: card.spec,
            updatedAt: card.updatedAt.toISOString(),
            stale: card.stale,
            refreshState: card.refreshState,
            refreshTaskId: card.refreshTaskId,
            refreshError: card.refreshError,
          },
        } as unknown as typeof part;
      }),
    }));
  }
  const persistence = chatPersistence(store);
  const approvalIds = [
    ...new Set(
      messages.flatMap((message) =>
        (message.parts as unknown[]).filter(isApprovalPart).map((part) => part.approvalId),
      ),
    ),
  ];
  const budgetTaskIds = [
    ...new Set(
      messages.flatMap((message) =>
        (message.parts as unknown[]).filter(isBudgetRequestPart).map((part) => part.taskId),
      ),
    ),
  ];
  const suggestionIds = [
    ...new Set(
      messages.flatMap((message) =>
        (message.parts as unknown[]).filter(isSuggestionPart).map((part) => part.suggestionId),
      ),
    ),
  ];
  // A summary either names its approvals or, on a row written before it did,
  // stands for whatever its task is currently waiting on.
  const summaryIds = new Set<string>();
  const summaryTaskIds = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts as unknown[]) {
      if (!isApprovalSummaryPart(part)) continue;
      const ids = summaryApprovalIds(part);
      if (ids.length > 0) for (const id of ids) summaryIds.add(id);
      else {
        const taskId = messageTaskId(message);
        if (taskId) summaryTaskIds.add(taskId);
      }
    }
  }
  const lookupApprovalIds = [...new Set([...approvalIds, ...summaryIds])];
  if (
    !lookupApprovalIds.length &&
    !summaryTaskIds.size &&
    !budgetTaskIds.length &&
    !suggestionIds.length
  ) {
    return messages;
  }

  const agent = await persistence.resolveAgent();
  const hydration = await persistence.getHydrationState(agent.id, {
    approvalIds: lookupApprovalIds,
    approvalTaskIds: [...summaryTaskIds],
    budgetTaskIds,
    suggestionIds,
  });
  const approvalRows = hydration.approvals;
  const summaryTaskRows = hydration.taskApprovals;
  const budgetTasks = hydration.budgetTasks;
  const suggestionRows = hydration.suggestions;
  const suggestionById = new Map(suggestionRows.map((row) => [row.id, row]));
  const approvalById = new Map(approvalRows.map((row) => [row.id, row]));
  const taskById = new Map(budgetTasks.map((task) => [task.id, task]));
  const summaryByTask = new Map<string, typeof summaryTaskRows>();
  for (const row of summaryTaskRows) {
    summaryByTask.set(row.taskId, [...(summaryByTask.get(row.taskId) ?? []), row]);
  }
  /** An approval's state as the log should read it — pending lapses on time. */
  const settled = (row: { status: string; expiresAt: Date }): InlineApprovalStatus =>
    row.status === 'pending' && row.expiresAt <= now
      ? 'expired'
      : (row.status as InlineApprovalStatus);

  return messages.map((message) => ({
    ...message,
    parts: (message.parts as unknown[]).map((part) => {
      if (isApprovalSummaryPart(part)) {
        const ids = summaryApprovalIds(part);
        const taskId = messageTaskId(message);
        const rows = ids.length
          ? ids.flatMap((id) => {
              const row = approvalById.get(id);
              return row ? [row] : [];
            })
          : taskId
            ? (summaryByTask.get(taskId) ?? [])
            : [];
        // Nothing to resolve it against (a legacy row whose task is gone):
        // leave the persisted wording alone rather than claim it settled.
        if (rows.length === 0) return part;
        const outcomes = rows.map((row) => ({
          id: row.id,
          // The chat shows what is being asked in a few words; the full text is
          // on the Approvals page.
          summary: approvalHeadline(row.summary),
          status: settled(row),
        }));
        return {
          ...part,
          pendingCount: outcomes.filter((outcome) => outcome.status === 'pending').length,
          outcomes,
        };
      }
      if (isBudgetRequestPart(part)) {
        const task = taskById.get(part.taskId);
        const status = !task
          ? 'missing'
          : Number(task.budgetUsdLimit) >= part.proposedBudgetUsd
            ? 'approved'
            : task.status === 'cancelled'
              ? 'denied'
              : task.status === 'needs_attention'
                ? 'pending'
                : 'missing';
        return { ...part, status };
      }
      if (isSuggestionPart(part)) {
        const suggestion = suggestionById.get(part.suggestionId);
        if (!suggestion) return { ...part, status: 'missing' };
        // A suggestion nobody answered goes quiet on its own, so an elapsed
        // deadline reads as expired rather than as a live question.
        // A snooze is folded the same way: still sleeping reads as snoozed
        // (a settled receipt, not a live question), and a snooze whose time
        // has come reads as pending again so the card re-opens.
        const status =
          (suggestion.status === 'pending' || suggestion.status === 'snoozed') &&
          suggestionExpiresAt(suggestion) <= now
            ? 'expired'
            : suggestion.status === 'snoozed'
              ? suggestion.snoozedUntil && suggestion.snoozedUntil > now
                ? 'snoozed'
                : 'pending'
              : suggestion.status;
        return {
          ...part,
          status,
          acceptedTaskId: suggestion.acceptedTaskId ?? undefined,
          acceptedTaskStatus: suggestion.acceptedTaskStatus ?? undefined,
          // Legacy accepted tasks had no chat destination. Make their saved
          // completion update visible without rerunning the action.
          acceptedTaskSummary:
            suggestion.acceptedTaskStatus === 'done' && !suggestion.acceptedTaskConversationId
              ? truncateAtBoundary(suggestion.acceptedTaskProgress ?? '', 180) || undefined
              : undefined,
          snoozedUntil: suggestion.snoozedUntil?.toISOString(),
        };
      }
      if (!isApprovalPart(part)) return part;
      const approval = approvalById.get(part.approvalId);
      const emailReview =
        approval &&
        (isEmailApprovalTool(approval.toolName) || hasEmailBodyBinding(approval.payload))
          ? projectEmailApproval(approval.id, approval.payload, approval.resolutionPayload)
          : null;
      return approval
        ? {
            ...part,
            status:
              approval.status === 'pending' && approval.expiresAt <= now
                ? 'expired'
                : approval.status,
            rememberLabel:
              !emailReview?.requiresChoice && settled(approval) === 'pending'
                ? (approvalRule(approval.toolName ?? '', approval.payload)?.label ?? null)
                : null,
            ...(emailReview ? { emailReview: { ...emailReview, revision: null } } : {}),
            details: emailReview
              ? []
              : approval.payload &&
                  typeof approval.payload === 'object' &&
                  !Array.isArray(approval.payload)
                ? Object.entries(approval.payload).map(([key, value]) => ({
                    label: detailLabel(key),
                    value: detailValue(value),
                  }))
                : [{ label: 'Value', value: detailValue(approval.payload) }],
          }
        : { ...part, status: 'missing', rememberLabel: null };
    }) as UIMessage['parts'],
  }));
}

export async function cancelChatTurn(
  store: ChatStore,
  input: { conversationId: string; clientOperationId: string },
): Promise<ChatTurnCancellationResult> {
  const persistence = chatPersistence(store);
  const agent = await persistence.resolveAgent();
  return persistence.cancelChatTurn({
    agentId: agent.id,
    conversationId: input.conversationId,
    clientOperationId: input.clientOperationId,
    composerCancellationPolicy: taskActivityComposerChecklistCancellationPolicy,
  });
}

export async function createChatConversation(store: ChatStore): Promise<string> {
  const persistence = chatPersistence(store);
  const agent = await persistence.resolveAgent();
  return (await persistence.createConversation(agent.id)).id;
}

export async function changeChatModel(
  store: ChatStore,
  conversationId: string,
  modelId: string | null,
): Promise<void> {
  const persistence = chatPersistence(store);
  const agent = await persistence.resolveAgent();
  if (!(await persistence.setConversationModel(agent.id, conversationId, modelId))) {
    throw new Error('chat not found');
  }
}

export async function archiveChatConversation(
  store: ChatStore,
  conversationId: string,
): Promise<'archived' | 'active' | 'primary'> {
  const persistence = chatPersistence(store);
  const agent = await persistence.resolveAgent();
  return persistence.archiveConversation(agent.id, conversationId);
}

export async function restoreChatConversation(
  store: ChatStore,
  conversationId: string,
): Promise<void> {
  const persistence = chatPersistence(store);
  const agent = await persistence.resolveAgent();
  const conversation = await persistence.getConversation(agent.id, conversationId);
  if (!conversation) throw new Error('chat not found');
  await persistence.restoreConversation(agent.id, conversationId);
}

export async function hideChatMessage(
  store: ChatStore,
  conversationId: string,
  messageId: string,
): Promise<boolean> {
  const persistence = chatPersistence(store);
  const agent = await persistence.resolveAgent();
  if (!(await persistence.getConversation(agent.id, conversationId))) {
    throw new Error('chat not found');
  }
  return persistence.setMessageHidden(agent.id, conversationId, messageId, true);
}

export async function unhideChatMessage(
  store: ChatStore,
  conversationId: string,
  messageId: string,
): Promise<boolean> {
  const persistence = chatPersistence(store);
  const agent = await persistence.resolveAgent();
  if (!(await persistence.getConversation(agent.id, conversationId))) {
    throw new Error('chat not found');
  }
  return persistence.setMessageHidden(agent.id, conversationId, messageId, false);
}

export async function acknowledgeChatMessageDelivery(
  store: ChatStore,
  conversationId: string,
  messageId: string,
  clientId: string,
): Promise<boolean> {
  if (!UUID_RE.test(clientId)) return false;
  const persistence = chatPersistence(store);
  const agent = await persistence.resolveAgent();
  if (!(await persistence.getConversation(agent.id, conversationId))) return false;
  return persistence.acknowledgeMessageDelivery(agent.id, conversationId, messageId, clientId);
}

export async function archiveInactiveChats(store: ChatStore, olderThanDays = 30): Promise<number> {
  const persistence = chatPersistence(store);
  const agent = await persistence.resolveAgent();
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
  return persistence.archiveInactiveConversations(agent.id, cutoff, 100);
}

export type ChatHistoryStage =
  | PostgresAgentResolutionStage
  | 'agent_started'
  | 'agent_completed'
  | 'agent_failed'
  | 'conversations_started'
  | 'conversations_completed'
  | 'conversations_failed'
  | 'archived_count_started'
  | 'archived_count_completed'
  | 'archived_count_failed'
  | 'scope_count_started'
  | 'scope_count_completed'
  | 'scope_count_failed'
  | 'active_ids_started'
  | 'active_ids_completed'
  | 'active_ids_failed';

export type ChatHistoryStageObserver = (stage: ChatHistoryStage) => void;

const chatHistoryOperationStages = {
  agent: {
    started: 'agent_started',
    completed: 'agent_completed',
    failed: 'agent_failed',
  },
  conversations: {
    started: 'conversations_started',
    completed: 'conversations_completed',
    failed: 'conversations_failed',
  },
  archived_count: {
    started: 'archived_count_started',
    completed: 'archived_count_completed',
    failed: 'archived_count_failed',
  },
  scope_count: {
    started: 'scope_count_started',
    completed: 'scope_count_completed',
    failed: 'scope_count_failed',
  },
  active_ids: {
    started: 'active_ids_started',
    completed: 'active_ids_completed',
    failed: 'active_ids_failed',
  },
} as const;

function notifyChatHistoryStage(
  observer: ChatHistoryStageObserver | undefined,
  stage: ChatHistoryStage,
) {
  try {
    observer?.(stage);
  } catch {
    // Optional diagnostics must not change the history read result.
  }
}

function observeChatHistoryOperation<T>(
  observer: ChatHistoryStageObserver | undefined,
  name: keyof typeof chatHistoryOperationStages,
  operation: () => Promise<T>,
): Promise<T> {
  if (!observer) return operation();

  const stages = chatHistoryOperationStages[name];
  notifyChatHistoryStage(observer, stages.started);
  return (async () => {
    try {
      const value = await operation();
      notifyChatHistoryStage(observer, stages.completed);
      return value;
    } catch (error) {
      notifyChatHistoryStage(observer, stages.failed);
      throw error;
    }
  })();
}

export async function listChatHistory(
  store: ChatStore,
  archived: boolean,
  observeStage?: ChatHistoryStageObserver,
  observePostgresAgentResolutionStage?: PostgresAgentResolutionStageObserver,
) {
  const persistence = chatPersistence(store, observePostgresAgentResolutionStage);
  const agent = await observeChatHistoryOperation(observeStage, 'agent', () =>
    persistence.resolveAgent(),
  );
  const [page, archivedCount, totalInScope, activeConversationIds] = await Promise.all([
    observeChatHistoryOperation(observeStage, 'conversations', () =>
      persistence.listConversations(agent.id, { archived }),
    ),
    observeChatHistoryOperation(observeStage, 'archived_count', () =>
      persistence.countConversations(agent.id, true),
    ),
    observeChatHistoryOperation(observeStage, 'scope_count', () =>
      persistence.countConversations(agent.id, archived),
    ),
    observeChatHistoryOperation(observeStage, 'active_ids', () =>
      persistence.listActiveConversationIds(agent.id),
    ),
  ]);
  return {
    conversations: page.conversations,
    archivedCount,
    totalInScope,
    activeConversationIds,
  };
}

function goalIdFromMetadata(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const goalId = (metadata as Record<string, unknown>).goalId;
  return typeof goalId === 'string' && UUID_RE.test(goalId) ? goalId : undefined;
}

/** Validate the opaque chat polling cursor without exposing core encoding to transports. */
export function isValidChatCursor(value: string): boolean {
  return decodeMessageCursor(value) !== undefined;
}

export interface ChatConversationViewInput {
  taskId?: string;
  cursor?: string;
  now?: Date;
  messageId?: string;
  savedMessageTarget?: SavedMessageNotificationTarget;
  commitmentKey?: string;
  shipmentCardId?: string;
}

async function readSavedNotificationMessage(
  persistence: ApplicationChatPersistence,
  agentId: string,
  conversationId: string,
  target: SavedMessageNotificationTarget,
): Promise<PersistedMessage | undefined> {
  if (
    target.agentId !== agentId ||
    target.conversationId !== conversationId ||
    !isSavedNotificationMessageKind(target.kind) ||
    !isSavedNotificationMessageId(target.kind, target.messageId)
  )
    return;
  const [row] =
    (await persistence.listMessagesByIds(agentId, conversationId, [target.messageId])) ?? [];
  if (row?.id !== target.messageId || row.conversationId !== conversationId) return;
  if (target.kind === 'forwarded-mail') {
    return row.role === 'user' && row.channelMessageId?.startsWith('gmail:') && row.text.trim()
      ? row
      : undefined;
  }
  if (row.role !== 'assistant' || row.origin !== 'assistant') return;
  if (target.kind === 'graph-curiosity') {
    return persistedParts(row).some((part) => {
      const marker = part as { type?: unknown; data?: { id?: unknown } } | null;
      return marker?.type === 'data-curiosity-notice' && marker.data?.id === row.id;
    })
      ? row
      : undefined;
  }
  if (target.kind === 'topic-watch') {
    const text = watchDashboardMessageText(row.channelMessageId, row.parts);
    return text !== null && text === row.text ? row : undefined;
  }
  if (target.kind === 'web-watch-stopped') {
    const prefix = 'web-watch-stopped:';
    const key = row.channelMessageId;
    return key?.startsWith(prefix) &&
      isSavedNotificationMessageId(target.kind, key.slice(prefix.length)) &&
      matchesSavedNoticeText(row.parts, row.text)
      ? row
      : undefined;
  }
  if (target.kind === 'answer-ready') {
    return row.taskId && row.channelMessageId === `task-final:${row.taskId}` && row.text.trim()
      ? row
      : undefined;
  }
  if (target.kind === 'mission-report' || target.kind === 'application-notice') {
    const key = row.channelMessageId;
    if (typeof key !== 'string' || !matchesSavedNoticeText(row.parts, row.text)) return;
    const matches =
      target.kind === 'mission-report'
        ? Boolean(row.taskId && key.startsWith(`mission:${row.taskId}:`))
        : key.startsWith('application-watch-expired:') ||
          Boolean(row.taskId && key.startsWith(`application-confirmation-notice:${row.taskId}:`));
    return matches ? row : undefined;
  }
  return hasSavedNotificationCard(row, target.kind) ? row : undefined;
}

function hasSavedNotificationCard(
  row: PersistedMessage,
  kind: SavedMessageNotificationTarget['kind'],
) {
  return persistedParts(row).some((part) => {
    if (!part || typeof part !== 'object') return false;
    const { type, data } = part as {
      type?: unknown;
      data?: { kind?: unknown; id?: unknown; category?: unknown };
    };
    if (type !== 'data-card' || typeof data?.id !== 'string') return false;
    if (kind === 'briefing') return data.kind === 'briefing';
    if (kind === 'pulse-review') return isPulseReviewNotificationCard(data);
    return (
      data.kind === 'proactive-alert' &&
      data.category === 'commitment' &&
      typeof row.taskId === 'string' &&
      data.id === `reminder-fired:${row.taskId}`
    );
  });
}

export async function getChatConversationView(
  store: ChatStore,
  conversationId: string,
  input: ChatConversationViewInput,
) {
  const persistence = chatPersistence(store);
  const agent = await persistence.resolveAgent();
  const conversation = await persistence.getConversation(agent.id, conversationId);
  if (!conversation) return null;
  const savedNotificationMessage = input.savedMessageTarget
    ? await readSavedNotificationMessage(
        persistence,
        agent.id,
        conversation.id,
        input.savedMessageTarget,
      )
    : undefined;
  if (input.savedMessageTarget && !savedNotificationMessage) return null;
  // Every load of this view is the owner opening the thread — the dashboard
  // page and both mobile reads funnel here — so it doubles as the read
  // cursor. The chat list marks a thread unread when activity lands after
  // this stamp. Best-effort: a failed stamp costs a dot, not the page.
  //
  // Only written when it would actually move. This is a read path that the
  // native app re-enters on every foreground and the web page on every load,
  // and an unconditional UPDATE put all of them in line behind each other for
  // the same row the executor is writing `updated_at` to. The unread dot is
  // about whether you have looked recently, not about the exact second.
  try {
    await persistence.markConversationRead(
      agent.id,
      conversation.id,
      input.now ?? new Date(),
      READ_STAMP_SETTLE_SECONDS,
    );
  } catch (err) {
    console.error('conversation read stamp failed', err);
  }
  const goalId = goalIdFromMetadata(conversation.metadata);
  const requestedTaskId = input.taskId && UUID_RE.test(input.taskId) ? input.taskId : undefined;
  const requestedCursor = decodeMessageCursor(input.cursor);
  const [messagePage, goalTitle, requestedTaskStatus, activeTaskCount, enabledModels] =
    await Promise.all([
      persistence.listMessages(agent.id, conversationId),
      goalId ? persistence.getGoalTitle(agent.id, goalId) : null,
      requestedTaskId ? persistence.getTaskStatus(agent.id, conversationId, requestedTaskId) : null,
      persistence.countActiveTasks(agent.id, conversationId),
      persistence.listEnabledModels(),
    ]);
  const messageRows = messagePage?.messages ?? [];
  const visibleRows = collapseRuntimeMessageDuplicates(messageRows);
  const matchesNotificationCard = (row: PersistedMessage) =>
    row.role === 'assistant' &&
    row.origin === 'assistant' &&
    persistedParts(row).some((part) => {
      if (!part || typeof part !== 'object') return false;
      const { type, data } = part as {
        type?: unknown;
        data?: { kind?: unknown; category?: unknown; id?: unknown; title?: unknown };
      };
      if (
        type !== 'data-card' ||
        data?.kind !== 'proactive-alert' ||
        typeof data.id !== 'string' ||
        typeof data.title !== 'string' ||
        !data.title.trim()
      )
        return false;
      return input.commitmentKey
        ? data.category === 'commitment' && data.id === input.commitmentKey
        : data.category === 'email' &&
            (input.shipmentCardId
              ? data.id === input.shipmentCardId
              : data.id.startsWith('mail-action:') || data.id.startsWith('security-incident:'));
    });
  let notificationMessage =
    savedNotificationMessage && !visibleRows.some((row) => row.id === savedNotificationMessage.id)
      ? savedNotificationMessage
      : undefined;
  if (
    !input.savedMessageTarget &&
    input.messageId &&
    UUID_RE.test(input.shipmentCardId ? input.messageId.replace(/^briefing:/, '') : input.messageId)
  ) {
    const latest = visibleRows.find((row) => row.id === input.messageId);
    if (!latest) {
      const [saved] =
        (await persistence.listMessagesByIds(agent.id, conversation.id, [input.messageId])) ?? [];
      // The extra notification row stays outside the polling cursor.
      if (saved?.id === input.messageId && matchesNotificationCard(saved))
        notificationMessage = saved;
    }
    if (
      (input.commitmentKey || input.shipmentCardId) &&
      !(notificationMessage || (latest && matchesNotificationCard(latest)))
    )
      return null;
  } else if (input.commitmentKey || input.shipmentCardId) {
    return null;
  }
  const projectedRows = await projectPrivateBriefingCards(
    persistence,
    agent.id,
    notificationMessage ? [notificationMessage, ...visibleRows] : visibleRows,
    input.now ?? new Date(),
  );
  if (input.savedMessageTarget?.kind === 'briefing') {
    const saved = projectedRows.find(({ id }) => id === input.savedMessageTarget?.messageId);
    if (!saved || !hasSavedNotificationCard(saved, 'briefing')) return null;
  }
  const messages = await hydrateChatApprovals(store, toUiMessages(projectedRows));
  return {
    conversation,
    agentName: agent.name || 'Assistant',
    // Chat formats day dividers and times in this zone on BOTH sides, so the
    // server-rendered log and the hydrated one agree and nothing shifts once
    // the client takes over.
    agentTimezone: agent.timezone,
    messages,
    models: enabledModels,
    goalTitle: goalTitle ?? undefined,
    canArchive: !conversation.isPrimary && activeTaskCount === 0,
    // Where the open page resumes polling from. Without it the client has no
    // cursor until it sends a turn, so anything the assistant posted on its own
    // — a schedule, a watch, an approval resuming — stayed invisible until the
    // page was loaded again.
    //
    // Seeded under the same settle rule the poll advances by, because a render
    // is a poll like any other: a cursor planted on a row written moments ago
    // sits in front of whatever is still committing behind it, and the open
    // page never sees those at all. A chat whose every message is that fresh
    // starts with no cursor and picks one up on its first tick.
    cursor: advanceCursor(messageRows, undefined),
    ...(notificationMessage ? { notificationMessageOutsideWindow: true } : {}),
    ...(input.commitmentKey ? { notificationCommitmentKey: input.commitmentKey } : {}),
    ...(savedNotificationMessage ? { notificationMessageId: savedNotificationMessage.id } : {}),
    asyncTurn:
      requestedTaskStatus && requestedTaskId && requestedCursor && input.cursor
        ? { taskId: requestedTaskId, cursor: input.cursor }
        : undefined,
  };
}

/**
 * Everything the open chat has not seen yet, from one cursor forward.
 *
 * `taskId` is optional because the chat log is not only fed by the turn you
 * just sent: schedules, missions, watches, attention notices and inbound
 * email/SMS all persist into the conversation with no task the page knows
 * about, and the executor keeps writing after a parked task resumes. Polling
 * only for a known task is what made those land invisibly until a reload.
 * With a task, the caller also gets its status and live tool activity.
 *
 * `refreshIds` names rows the caller is already showing and wants re-read —
 * decision cards whose live status may have changed elsewhere. They come back
 * in `refreshed`, deliberately NOT in `messages`: `messages` is what the client
 * uses to decide a turn has produced its answer, and a re-read of an old row is
 * not new output.
 *
 * `superseded` is the reverse direction: rows an earlier tick already
 * delivered that a row in THIS page replaces (a crash-retry re-emitting a task
 * state, a prose mirror superseded by its structured card). Collapsing one
 * page can never see those — the older twin sits behind the cursor — so the
 * page is collapsed against its tasks' full state history and the losers an
 * open client may be showing come back here for removal.
 */
export async function getChatUpdates(
  store: ChatStore,
  input: {
    conversationId: string;
    taskId?: string;
    cursor?: string;
    pageSize?: number;
    refreshIds?: string[];
    now?: Date;
  },
) {
  const persistence = chatPersistence(store);
  const agent = await persistence.resolveAgent();
  let taskStatus: string | null = null;
  if (input.taskId) {
    taskStatus = await persistence.getTaskStatus(agent.id, input.conversationId, input.taskId);
    if (taskStatus === null) return null;
  } else {
    // The task lookup above is what proved the caller may read this thread.
    // Without one, check the conversation itself rather than trusting an id
    // from the query string.
    if (!(await persistence.getConversation(agent.id, input.conversationId))) return null;
  }
  const cursor = decodeMessageCursor(input.cursor);
  const pageSize = input.pageSize ?? 50;
  const messagePage = await persistence.listMessages(agent.id, input.conversationId, {
    ...(cursor ? { after: cursor } : {}),
    ...(!cursor ? { fromStart: true } : {}),
    limit: pageSize,
  });
  if (!messagePage) return null;
  const hasMore = messagePage.hasMore;
  const page = messagePage.messages;
  const { visible, superseded } = await collapsePageWithTaskHistory(
    persistence,
    agent.id,
    input.conversationId,
    page,
  );
  const messages = await hydrateChatApprovals(
    store,
    toUiMessages(
      await projectPrivateBriefingCards(persistence, agent.id, visible, input.now ?? new Date()),
    ),
  );
  const refreshIds = (input.refreshIds ?? [])
    .filter((id) => UUID_RE.test(id))
    .slice(0, MAX_REFRESH_IDS);
  const refreshed = refreshIds.length
    ? await hydrateChatApprovals(
        store,
        toUiMessages(
          await projectPrivateBriefingCards(
            persistence,
            agent.id,
            (await persistence.listMessagesByIds(agent.id, input.conversationId, refreshIds)) ?? [],
            input.now ?? new Date(),
            true,
          ),
        ),
      )
    : [];
  const nextCursor = advanceCursor(page, cursor);
  const taskId = input.taskId;
  const activity =
    taskId && taskStatus && !SETTLED_TASK_STATUSES.has(taskStatus)
      ? await persistence.listTaskActivity(agent.id, input.conversationId, taskId, 3)
      : [];
  return { taskStatus, messages, refreshed, superseded, nextCursor, hasMore, activity };
}

/**
 * Open an optional read-change hint after the caller's canonical poll has
 * authorized this exact task scope.
 * Hints are never chat data: callers must read this canonical view again after
 * subscribing and after every wake. Resolve the agent from the same chat store
 * passed to getChatUpdates so the hook cannot inherit a different identity.
 */
export async function watchAuthorizedChatChanges(
  store: ChatStore,
  input: {
    conversationId: string;
    taskId: string;
    signal: AbortSignal;
    onChange: () => void;
    onError: (error: unknown) => void;
  },
) {
  const persistence = chatPersistence(store);
  if (!persistence.watchChatChanges) return null;
  const agent = await persistence.resolveAgent();
  return persistence.watchChatChanges({ agentId: agent.id, ...input });
}

/**
 * How far the poll may remember having read. Never past a row young enough
 * that a slower transaction could still commit behind it (CURSOR_SETTLE_MS
 * above explains why that happens), and never backwards — the client loops
 * immediately while `hasMore` is set, so a cursor that could retreat would
 * spin. A full page means a real backlog, whose rows are old by definition, so
 * that case advances to the tail as before.
 */
function advanceCursor(
  page: ApplicationChatMessage[],
  cursor: { createdAt: Date; id: string; appendSequence?: string } | undefined,
): string | null {
  const fallback = cursor ? encodeMessageCursor(cursor) : null;
  if (page.length === 0) return fallback;
  const latestAppend = page
    .filter((row) => typeof row.appendSequence === 'string')
    .reduce<ApplicationChatMessage | undefined>(
      (latest, row) =>
        !latest ||
        (row.appendSequence ?? '') > (latest.appendSequence ?? '') ||
        ((row.appendSequence ?? '') === (latest.appendSequence ?? '') && row.id > latest.id)
          ? row
          : latest,
      undefined,
    );
  return latestAppend ? encodeMessageCursor(latestAppend) : fallback;
}
