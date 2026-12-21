import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { configuredOwnerPhoneRecipientFingerprint, outboundEmailAllowed } from '@assistant/config';
import {
  activeAutonomyGrant,
  autonomyFloorBlocks,
  BrowserPlanSchema,
  extractOwnerIntent,
  hasAffirmativePersonalConfirmationEmailRead,
  hasExplicitOwnerCalendarReadSource,
  hasExplicitOwnerMailReadSource,
  hasPublicSourceQualifiedEmailRead,
  isGoalWorkEvidence,
  isJobPending,
  isReadOnlyPlan,
  normalizeJobTitles,
  type OwnerIntentScope,
  withSpan,
} from '@assistant/core';
import { createApproval } from '@assistant/core/workflow/approvals';
import { detectLiveLookups } from '@assistant/core/workflow/live-lookup';
import {
  detectPersonalReadRequest,
  isPublicTransitScheduleRequest,
} from '@assistant/core/workflow/read-intent';
import {
  createPostgresApprovalPolicyRepository,
  createPostgresApprovalRepository,
  createPostgresCostRepository,
  createPostgresToolExecutionRepository,
  type Db,
  type TaskRow,
} from '@assistant/db';
import type {
  ApprovalPolicyAuthority,
  ApprovalPolicyRepository,
  ApprovalRepository,
  BudgetRetry,
  CostRepository,
  ExpectedMcpApprovalBinding,
  ExpectedOwnerAutonomyGrantBinding,
  ExpectedOwnerCallActionGrantBinding,
  ExpectedPhoneCallOwnerNumberGrantBinding,
  Records,
  ReserveOutcome,
  ToolExecutionRepository,
} from '@assistant/persistence';
import {
  approvalPolicyFingerprint,
  birthdayGiftPlanTitle,
  budgetRetry,
  EMAIL_BODY_BINDING,
  emailBodyFromChat,
  hasAmbiguousOrWithdrawnPhoneCallOwnerAction,
  hasEmailBodyBinding,
  ownerPhoneProposalNeedsApproval,
  PROACTIVE_AWARENESS_SCHEDULE,
  parsePhoneCallOwnerActionGrantMatch,
  parsePhoneCallOwnerActionIntent,
  parsePhoneCallToOwnerNumberGrantMatch,
  phoneCallOwnerNumberReviewSourceFingerprint,
  savedNewsSearchOccurrence,
} from '@assistant/persistence';
import { approvalFallbackSummary } from './approval-summaries.js';
import { isAmbiguousGoogleMutationError } from './google/client.js';
import { PartialGoogleArtifactError } from './google/effect-progress.js';
import { isAmbiguousMcpMutationError } from './mcp-transport.js';
import { matchPolicyRows } from './policies.js';
import type { ToolRegistry } from './registry.js';
import { isAmbiguousTwilioDeliveryError } from './twilio/client.js';
import {
  ownerVisibleOnlyFor,
  type RegisteredTool,
  type RiskTier,
  type ToolContext,
} from './types.js';

export interface DispatchInput {
  task: TaskRow;
  step: number;
  /** AI SDK tool-call id, persisted so async tools can rebuild the transcript after a crash. */
  modelToolCallId?: string;
  toolName: string;
  args: Record<string, unknown>;
  ctx: ToolContext;
  /** Provenance for tool_calls.decision. */
  provenance: {
    plannerVersion: number;
    promptVersion: number;
    model: string;
    checklistCorrection?: { revision: number; outcomeId: string; ownerMessageId: string };
    checklistCancellation?: { revision: number; outcomeId: string; ownerMessageId: string };
  };
}

const MISSION_ROOT_TOOLS = new Set([
  'mission.create',
  'mission.start',
  'task.schedule',
  'goals.create',
]);

const OWNER_READ_PROHIBITION_SOURCES: Readonly<Record<string, readonly string[]>> = {
  memory: ['memory', 'memories', 'saved memory', 'saved memories'],
  conversations: [
    'memory',
    'memories',
    'history',
    'past chats',
    'old messages',
    'older messages',
    'previous conversations',
    'old conversations',
    'anything up',
  ],
  github: [
    'github',
    'repository',
    'repositories',
    'repo',
    'repos',
    'pull request',
    'pull requests',
  ],
  gmail: [
    'gmail',
    'email',
    'emails',
    'e-mail',
    'e-mails',
    'mail',
    'mails',
    'mailbox',
    'mailboxes',
    'inbox',
    'inboxes',
  ],
  email: [
    'gmail',
    'email',
    'emails',
    'e-mail',
    'e-mails',
    'mail',
    'mails',
    'mailbox',
    'mailboxes',
    'inbox',
    'inboxes',
  ],
  mail: [
    'gmail',
    'email',
    'emails',
    'e-mail',
    'e-mails',
    'mail',
    'mails',
    'mailbox',
    'mailboxes',
    'inbox',
    'inboxes',
  ],
  calendar: ['calendar', 'calendars', 'schedule', 'schedules'],
  docs: ['google doc', 'google docs', 'doc', 'docs', 'document', 'documents'],
  drive: ['google drive', 'drive'],
  sheets: ['google sheet', 'google sheets', 'sheet', 'sheets', 'spreadsheet', 'spreadsheets'],
  maps: ['maps', 'map', 'directions', 'location', 'locations'],
  contacts: ['contacts', 'contact', 'address book'],
};

const EXPLICIT_READ_PROHIBITION =
  /\b(?:do\s+not|don['’]t|never|without)\s+(?:(?:want\s+you\s+to|you\s+to)\s+)?(?:read(?:ing)?|search(?:ing)?|access(?:ing)?|check(?:ing)?|open(?:ing)?|review(?:ing)?|fetch(?:ing)?|scan(?:ning)?|use|using|look(?:\s+(?:at|through|up))?)(?:\s+through)?[\s:]+([^.!?;\n]{0,120})/giu;

function ownerExplicitlyProhibitsPrivateRead(
  toolName: string,
  ctx: ToolContext,
  flags: RegisteredTool['flags'],
  args?: unknown,
): boolean {
  if (ctx.trust !== 'owner' || flags.confidentialRead !== true) return false;
  const intent = ctx.ownerIntent;
  if (
    !intent ||
    (intent.sourceActor !== 'owner' && intent.sourceActor !== 'mixed') ||
    !intent.ownerAuthoredText.trim()
  ) {
    return false;
  }

  const toolFamily = toolName.split('.', 1)[0]?.toLowerCase();
  if (
    !hasOwnerPersonalReadForToolFamily(toolFamily, intent) &&
    ((toolFamily === 'gmail' && hasPublicSourceQualifiedEmailRead(intent.ownerAuthoredText)) ||
      (toolFamily === 'calendar' && isPublicTransitScheduleRequest(intent.ownerAuthoredText)))
  )
    return true;
  const aliases = OWNER_READ_PROHIBITION_SOURCES[toolFamily ?? ''];
  if (!aliases) return false;
  const sourcePattern = new RegExp(
    `\\b(?:${aliases.map((alias) => alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
    'iu',
  );
  const authoredText = intent.ownerAuthoredText;
  if (toolFamily === 'docs') {
    const requestedDocumentId =
      args &&
      typeof args === 'object' &&
      'documentId' in args &&
      typeof (args as { documentId?: unknown }).documentId === 'string'
        ? (args as { documentId: string }).documentId
        : undefined;
    const deniedDocumentIds = new Set<string>();
    let sourceWideDocsProhibition = false;
    const documentUrl =
      /https:\/\/docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]{10,200})(?:[/?#][^\s]*)?/gi;
    for (const match of authoredText.matchAll(
      new RegExp(EXPLICIT_READ_PROHIBITION.source, 'giu'),
    )) {
      const matchStart = match.index ?? 0;
      const clauseText = authoredText.slice(matchStart).split(/[;\n]|[.!?](?=\s)/, 1)[0] ?? '';
      const prohibitedClause =
        clauseText
          .split(
            /\b(?:but|however|instead|just|then)\b|\band\s+(?:(?:do|please)\s+)?(?:read|search|access|check|open|review|fetch|scan|look)\b/i,
            1,
          )[0]
          ?.trim() ?? '';
      const targetUrl = new RegExp(documentUrl.source, 'i').exec(prohibitedClause);
      const directObject = targetUrl
        ? prohibitedClause.slice(0, targetUrl.index)
        : (match[1] ?? '');
      const directUrlRemainder = directObject.replace(
        /^\s*(?:do\s+not|don['’]t|never|without)\s+(?:(?:want\s+you\s+to|you\s+to)\s+)?(?:read(?:ing)?|search(?:ing)?|access(?:ing)?|check(?:ing)?|open(?:ing)?|review(?:ing)?|fetch(?:ing)?|scan(?:ning)?|look(?:\s+(?:at|through|up))?)(?:\s+through)?(?:\s*[:,-]\s*|\s+)/i,
        '',
      );
      const directUrlNamesDocs =
        !!targetUrl &&
        /^(?:(?:either|both|these|those|any(?:\s+of\s+(?:these|those))?|the\s+following)\s*)?(?:(?:this|that|the)\s+)?(?:google\s+)?(?:docs?|documents?|urls?)?$/i.test(
          directUrlRemainder.trim(),
        );
      const sourcePhrase = directObject.replace(/^(?:(?:in|from|through|at|on)\s+)+/i, '');
      const prohibitedTargets = sourcePhrase
        .split(/\b(?:about|regarding|for|with|of|on|in|at|from|containing|named|called)\b/i, 1)[0]
        ?.trim();
      if (!prohibitedTargets || (!sourcePattern.test(prohibitedTargets) && !directUrlNamesDocs))
        continue;
      if (!targetUrl) {
        sourceWideDocsProhibition = true;
        continue;
      }
      const targetIds = [...prohibitedClause.matchAll(new RegExp(documentUrl.source, 'gi'))]
        .map((urlMatch) => urlMatch[1])
        .filter((id): id is string => typeof id === 'string');
      if (targetIds.length === 0) sourceWideDocsProhibition = true;
      else for (const id of targetIds) deniedDocumentIds.add(id);
    }
    if (sourceWideDocsProhibition) return true;
    if (deniedDocumentIds.size === 0) return false;
    if (!requestedDocumentId || deniedDocumentIds.has(requestedDocumentId)) return true;

    // A different Docs target is exempt only when the owner directly names
    // that exact URL in an affirmative read clause. Unqualified and unknown
    // targets remain denied; this does not authorize a scope or bypass policy.
    const affirmativeDocumentIds = new Set<string>();
    for (const clause of authoredText.split(
      /[;\n]|[.!?](?=\s)|\b(?:but|however|instead|just|then)\b|\band\s+(?=(?:(?:do|please)\s+)?(?:read|open|access|fetch|review)\b)/i,
    )) {
      for (const urlMatch of clause.matchAll(new RegExp(documentUrl.source, 'gi'))) {
        const id = urlMatch[1];
        const urlIndex = urlMatch.index ?? 0;
        const prefix = clause.slice(0, urlIndex);
        const directReadRequest =
          /^(?:(?:and|but|however|instead|just|then)\s+)*(?:(?:(?:can|could|would)\s+you|i\s+(?:want|would like|['’]d like)\s+you\s+to)\s+(?:please\s+)?)?(?:please\s+)?(?:read|open|access|fetch|review)\b(?:\s+(?:(?:this|that|the|a|an|my|our)\s+)?(?:(?:(?:shared|linked|attached|existing|current)\s+)?(?:google\s+)?(?:docs?|documents?)|urls?|links?)(?:\s+(?:url|link))?(?:\s+(?:at|on))?)?\s*:?$/i.test(
            prefix.trim(),
          );
        if (id && directReadRequest) affirmativeDocumentIds.add(id);
      }
    }
    return !affirmativeDocumentIds.has(requestedDocumentId);
  }

  for (const match of authoredText.matchAll(EXPLICIT_READ_PROHIBITION)) {
    // A contrast clause can name another source the owner still permits, as in
    // “Don't read Gmail, but check my calendar.” Keep the deny scoped to the
    // source named before that change of instruction.
    const prohibitedClause =
      (match[1] ?? '')
        .split(
          /\b(?:but|however|instead|just|then)\b|\band\s+(?:(?:do|please)\s+)?(?:read|search|access|check|open|review|fetch|scan|look)\b/i,
          1,
        )[0]
        ?.trim() ?? '';
    // Bind the deny to the direct object list. A source mentioned later as
    // context ("the email about the calendar invite") is not itself denied;
    // coordinated direct objects ("Gmail or calendar") remain a source list.
    const sourcePhrase = prohibitedClause.replace(/^(?:(?:in|from|through|at|on)\s+)+/i, '');
    const prohibitedTargets = sourcePhrase
      .split(/\b(?:about|regarding|for|with|of|on|in|at|from|containing|named|called)\b/i, 1)[0]
      ?.trim();
    if (prohibitedTargets && sourcePattern.test(prohibitedTargets)) {
      const savedMemoriesOnly =
        toolFamily === 'conversations' &&
        /^\s*(?:(?:my|our|the)\s+)?saved memor(?:y|ies)\s*$/i.test(prohibitedTargets);
      const ownerSelectedHistory = authoredText
        .split(/[;\n]|[.!?](?=\s)|\b(?:but|however|instead|then)\b/i)
        .some((clause) =>
          /^(?:(?:and|but|however|instead|then)\s+)*(?:please\s+)?(?:use|search|read|look\s+up|consult|review|retrieve|check|find)\s+(?:(?:my|our|previous|past|earlier|old|older)\s+)*(?:conversations?|chats?|history|messages)\b/i.test(
            clause.trim(),
          ),
        );
      // A source-specific saved-memory prohibition can coexist with an explicit
      // owner choice to read chat history. Broad memory opt-outs still prohibit
      // conversations, and quoted history choices are absent from authoredText.
      if (savedMemoriesOnly && ownerSelectedHistory) continue;
      return true;
    }
  }
  return false;
}

function readProhibitionReason(toolName: string): string {
  return `owner explicitly prohibited reading data from ${toolName.split('.', 1)[0]}`;
}

function hasOwnerPersonalReadForToolFamily(
  toolFamily: string | undefined,
  intent: NonNullable<ToolContext['ownerIntent']>,
): boolean {
  const text = intent.ownerAuthoredText;
  const request = detectPersonalReadRequest([{ role: 'user', content: text }]);
  const sourceReads = request?.sourceReads ?? [];
  const publicEmailRead = hasPublicSourceQualifiedEmailRead(text);
  if (toolFamily === 'gmail')
    return (
      (!publicEmailRead && (request?.kind === 'email' || request?.kind === 'calendar_email')) ||
      (!publicEmailRead && sourceReads.some((source) => source.kind === 'email')) ||
      hasExplicitOwnerMailReadSource(text) ||
      hasAffirmativePersonalConfirmationEmailRead(text)
    );
  if (toolFamily === 'calendar')
    return (
      request?.kind === 'calendar' ||
      (request?.kind === 'calendar_email' &&
        (!publicEmailRead || hasExplicitOwnerCalendarReadSource(text))) ||
      sourceReads.some((source) => source.kind === 'calendar') ||
      hasExplicitOwnerCalendarReadSource(text)
    );
  return false;
}

function requiredOwnerIntentScopes(
  toolName: string,
  flags: RegisteredTool['flags'],
  acceptsUntrustedInput: boolean,
  args: unknown,
): OwnerIntentScope[] {
  if (ownerVisibleOnlyFor(flags, args)) return [];
  // A public, anonymous read-only browser plan is a network read. It still
  // retains the ordinary taint-to-exact-plan approval below, but its scope
  // comes from the owner's request to browse rather than implying a separate
  // send or workspace-write request from static capabilities shared with
  // interactive/profile browser plans.
  if (toolName === 'browser.execute' && isAnonymousReadOnlyBrowserPlan(args)) {
    return ['external_read'];
  }
  const required = new Set<OwnerIntentScope>();
  if (toolName === 'phone.call') required.add('phone_call');
  else if (flags.outwardFacing === true) required.add('external_send');
  if (toolName !== 'phone.call' && flags.networkEgress === true) {
    required.add(flags.outwardFacing === true ? 'external_send' : 'external_read');
  }
  if (flags.confidentialRead === true) required.add('private_read');
  if (flags.writesWorkspace === true) required.add('workspace_write');
  if (flags.writesMemory === true) required.add('memory_write');
  if (flags.privateWrite === true) {
    if (toolName === 'digest.schedule') {
      required.add('digest_schedule');
    } else if (toolName === 'digest.manage') {
      required.add('digest_manage');
    } else if (toolName === 'watch.create' || toolName === 'watch.web') {
      required.add('watch_create');
    } else if (
      /^(?:calendar|reminder|reminders|watches|goals|tasks)\./.test(toolName) ||
      toolName === 'watch.cancel' ||
      toolName === 'applications.watch_confirmation' ||
      toolName === 'applications.cancel_confirmation'
    ) {
      required.add('personal_write');
    } else if (/^(?:docs|sheets|slides|drive)\./.test(toolName)) {
      required.add('workspace_write');
    } else if (/^(?:gmail|mail)\./.test(toolName)) {
      required.add('private_write');
    } else {
      required.add('private_write');
    }
  }
  if (
    toolName === 'applications.watch_confirmation' &&
    args &&
    typeof args === 'object' &&
    ('trackerUpdate' in args || 'documentUpdate' in args)
  ) {
    required.add('workspace_write');
  }
  if (toolName === 'improvement.report') required.add('feedback_write');
  if (toolName === 'task.schedule') required.add('personal_write');
  if (toolName === 'goals.create') required.add('memory_write');
  // Unknown sensitive tools do not inherit an owner-intent category merely
  // because their schema permits tainted arguments; callers must declare an
  // effect capability. This conservative fallback handles the legacy
  // untrusted-input rejection flag without expanding the tool registry.
  if (acceptsUntrustedInput === false && required.size === 0) {
    required.add('private_write');
  }
  return [...required];
}

function isAnonymousReadOnlyBrowserPlan(args: unknown): boolean {
  if (!args || typeof args !== 'object' || !('plan' in args)) return false;
  const parsed = BrowserPlanSchema.safeParse(args.plan);
  if (!parsed.success) return false;
  const plan = parsed.data;
  if (
    plan.useProfile ||
    (plan.rung !== 'headless' && plan.rung !== 'visual') ||
    plan.steps.length === 0 ||
    !isReadOnlyPlan(plan)
  ) {
    return false;
  }
  const start = plan.steps[0];
  if (start?.action !== 'goto' || !start.url) return false;
  for (const step of plan.steps) {
    if (step.action !== 'goto') continue;
    if (!step.url) return false;
    try {
      const url = new URL(step.url);
      if (
        (url.protocol !== 'http:' && url.protocol !== 'https:') ||
        url.username.length > 0 ||
        url.password.length > 0
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function isMissionSession(
  task: Pick<TaskRow, 'type' | 'parentTaskId' | 'trust' | 'trigger'>,
): boolean {
  if (
    task.type !== 'adhoc' ||
    (task.trust !== 'owner' && task.trust !== 'assistant') ||
    !task.parentTaskId
  ) {
    return false;
  }
  const trigger = task.trigger as { source?: unknown; payload?: { missionId?: unknown } } | null;
  return trigger?.source === 'mission_wake' && trigger.payload?.missionId === task.parentTaskId;
}

function missionRootToolRejection(toolName: string): string {
  return `tool ${toolName} cannot create separate work from inside an existing mission session`;
}

async function savedNewsSearchIsCurrent(input: DispatchInput): Promise<boolean> {
  const saved = input.ctx.savedNewsSearchRead;
  const occurrence = savedNewsSearchOccurrence(input.task.trigger);
  if (
    !saved ||
    !occurrence ||
    input.task.type !== 'scheduled' ||
    input.task.trust !== 'assistant' ||
    input.ctx.trust !== 'assistant' ||
    input.task.parentTaskId ||
    saved.taskId !== input.task.id ||
    input.ctx.taskId !== input.task.id ||
    input.ctx.agentId !== input.task.agentId ||
    !input.task.leaseToken ||
    input.ctx.taskLeaseToken !== input.task.leaseToken ||
    occurrence.occurrenceId !== input.task.externalEventId ||
    occurrence.newsSearchRevision !== saved.revision ||
    saved.tool !== input.toolName ||
    input.ctx.signal.aborted
  )
    return false;
  return saved.isCurrent().catch(() => false);
}

async function authorizedSavedNewsSearch(
  repository: ToolExecutionRepository,
  input: DispatchInput,
): Promise<boolean> {
  const saved = input.ctx.savedNewsSearchRead;
  if (!saved || !(await savedNewsSearchIsCurrent(input))) return false;
  if (saved.tool === 'web.search')
    return isDeepStrictEqual(input.args, { query: saved.query, count: saved.count });
  if (!isDeepStrictEqual(input.args, { url: saved.url })) return false;
  const loaded = await repository.load(input.task.agentId, input.task.id, saved.searchCallId);
  const call = loaded?.toolCall;
  const result = call?.result as { query?: unknown; results?: Array<{ url?: unknown }> } | null;
  return (
    call?.toolName === 'web.search' &&
    call.status === 'succeeded' &&
    isDeepStrictEqual(call.args, { query: saved.query, count: saved.count }) &&
    result?.query === saved.query &&
    Array.isArray(result.results) &&
    result.results[0]?.url === saved.url
  );
}

/** The read may only reuse an exact URL already disclosed by a search the owner requested. */
async function authorizedPublicSourceRead(
  repository: ToolExecutionRepository,
  input: DispatchInput,
  args: Record<string, unknown>,
): Promise<boolean> {
  const trigger = input.task.trigger as {
    source?: string;
    payload?: { text?: string; schedule?: string; instruction?: string; taintedOrigin?: boolean };
  } | null;
  // The shipped awareness review may continue its own public search into exact
  // returned pages. This cannot authorize another search under taint, a mutated
  // URL, an external-origin schedule, or an owner-edited instruction.
  if (
    input.toolName === 'web.fetch' &&
    typeof args.url === 'string' &&
    input.task.type === 'scheduled' &&
    input.task.trust === 'assistant' &&
    input.ctx.trust === 'assistant' &&
    trigger?.source === 'schedule' &&
    trigger.payload?.schedule === PROACTIVE_AWARENESS_SCHEDULE.name &&
    trigger.payload.instruction === PROACTIVE_AWARENESS_SCHEDULE.taskTemplate.instruction &&
    trigger.payload.taintedOrigin !== true
  ) {
    const searches = await repository.searchResults(input.task.id);
    return searches.some((result) => {
      const value = result as { error?: unknown; results?: Array<{ url?: unknown }> } | null;
      return (
        !value?.error &&
        Array.isArray(value?.results) &&
        value.results.some((row) => row.url === args.url)
      );
    });
  }
  if (
    (input.toolName !== 'web.fetch' && input.toolName !== 'web.search') ||
    input.task.type !== 'chat_turn' ||
    input.task.trust !== 'owner' ||
    input.ctx.trust !== 'owner' ||
    trigger?.source !== 'chat' ||
    typeof trigger.payload?.text !== 'string'
  )
    return false;
  const directRequest = detectPersonalReadRequest(
    [{ role: 'user', content: trigger.payload.text }],
    { now: input.task.createdAt },
  );
  const tripRequest = directRequest?.compoundTripDiscovery === true;
  if (tripRequest) {
    const authorization = input.ctx.authorizedCompoundTripPublicRead;
    if (
      !authorization ||
      authorization.taskId !== input.task.id ||
      authorization.toolName !== input.toolName ||
      !input.ctx.ownerIntent?.authorizedScopes.includes('external_read')
    )
      return false;
    if (input.toolName === 'web.search') {
      return (
        authorization.toolName === 'web.search' &&
        typeof args.query === 'string' &&
        args.query === authorization.query &&
        args.count === 5
      );
    }
    if (
      authorization.toolName !== 'web.fetch' ||
      typeof args.url !== 'string' ||
      args.url !== authorization.url
    )
      return false;
    const searches = await repository.searchResults(input.task.id);
    return searches.some((result) => {
      const value = result as {
        query?: unknown;
        results?: Array<{ url?: unknown }>;
        error?: unknown;
      } | null;
      return (
        !value?.error &&
        value?.query === authorization.query &&
        Array.isArray(value.results) &&
        value.results.some((row) => row.url === authorization.url)
      );
    });
  }
  // A compound-trip request may only use the runtime-bound route-research
  // capability above. Do not let the generic live-lookup path broaden it to a
  // different search or fetched URL.
  if (input.ctx.authorizedCompoundTripPublicRead) return false;
  if (input.toolName !== 'web.fetch' || typeof args.url !== 'string') return false;
  let lookups = detectLiveLookups([{ role: 'user', content: trigger.payload.text }]);
  if (lookups.length === 0 && input.task.conversationId) {
    // A terse retry may refer to an earlier owner question. Resolve only
    // persisted owner words from this chat before this task was created.
    const owners = await repository.ownerMessageHistory(
      input.task.agentId,
      input.task.conversationId,
      input.task.createdAt,
    );
    const history = owners.map((text) => ({ role: 'user' as const, content: text }));
    if (history.at(-1)?.content !== trigger.payload.text)
      history.push({ role: 'user', content: trigger.payload.text });
    lookups = detectLiveLookups(history);
  }
  // A sports lookup falls back to search-then-fetch for an uncovered league.
  // Any part of a compound question may be the one that searched.
  if (!lookups.some((lookup) => lookup.kind === 'web' || lookup.kind === 'sports')) return false;
  const searches = await repository.searchResults(input.task.id);
  return searches.some((result) => {
    const value = result as { results?: Array<{ url?: unknown }>; error?: unknown } | null;
    return (
      !value?.error &&
      Array.isArray(value?.results) &&
      value.results.some((row) => row.url === args.url)
    );
  });
}

export type DispatchOutcome =
  | { kind: 'executed'; toolCallId: string; result: unknown; cached: boolean }
  | {
      kind: 'recorded';
      toolCallId: string;
      effectOutcome: 'completed' | 'failed' | 'unknown' | 'not_executed';
      detailsExpired: true;
      requestedArgumentsVerified: false;
    }
  | {
      kind: 'awaiting_approval';
      toolCallId: string;
      approvalId: string;
      shortCode: string;
      summary: string;
    }
  | { kind: 'rejected'; reason: string }
  /** Pre-flight reservation failed — the executor parks the task as waiting_budget. */
  | { kind: 'budget_blocked'; reason: string; resumeAt: Date; budgetRetry?: BudgetRetry };

// A saved recipient or free-range grant does not approve a job application.
// Check both sides of the optional voice rewrite, plus the owner's request.
function namesJobApplication(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /\b(?:(?:job|employment)\s+applications?|(?:apply(?:ing)?|applications?)\s+(?:for|to)\s+[^.!?\n]{0,80}\b(?:roles?|positions?|jobs?|openings?|postings?|vacanc(?:y|ies)))\b/iu.test(
      normalizeJobTitles(value),
    )
  );
}

const SPLIT_JOB_APPLICATIONS =
  'Send a separate email for each job application and request approval for each one.';

// Judge the message being sent. A request covering several roles may produce
// separate, valid applications. A draft alone does not submit an application.
function bundledApplicationEmail(args: Record<string, unknown>): boolean {
  const subject = typeof args.subject === 'string' ? args.subject : '';
  const body = typeof args.body === 'string' ? args.body : '';
  const titles = new Set<string>();
  const applications =
    /(?:^|[.!?,]\s+)(?:(?:please\s+)?(?:consider|accept|review)\s+my\s+(?:job\s+)?application|(?:job\s+)?applications?|applying|i(?:['’]m| am) applying|i(?:['’]d like| would like| wish| am writing) to apply|i apply)\s+(?:to|for)\s+([^.!?\n]{1,120})/gimu;
  for (const [, target] of normalizeJobTitles(`${subject}\n${body}`).matchAll(applications)) {
    // Stop at the first occupation noun. "One of two roles" and "the analyst
    // role and my previous jobs" each refer to one current application.
    const posting = target?.match(
      /^(.{0,100}?)\b(?:(?:job\s+)?(?:roles?|positions?|openings?|postings?|vacanc(?:y|ies))|jobs?)\b/iu,
    );
    if (!target || !posting) continue;
    const prefix = posting[1] ?? '';
    if (!/s$/iu.test(posting[0])) {
      // The subject and body often name the same job using different nouns.
      const suffix = target.slice(posting[0].length);
      // "the position of Analyst" and "the Analyst role" name one job.
      // Do not include a following clause about experience or availability.
      const namedAfter = suffix.match(/^\s+of\s+(.+)$/iu)?.[1];
      if (
        namedAfter &&
        /\s+(?:and|&)\s+(?:(?:the|your)\s+)?(?:role|job|position|opening|posting|vacancy)\s+of\s+\S/iu.test(
          namedAfter,
        )
      )
        return true;
      const title = (namedAfter?.split(/[,;]|\s+(?:and|at|with|in|for|on)\s+/iu, 1)[0] ?? prefix)
        .trim()
        .toLowerCase()
        .replace(/\s+/gu, ' ')
        .replace(/^(?:the same|the|your|this|a|an|same)\b\s*/u, '');
      if (title) titles.add(title);
      if (titles.size > 1) return true;
      // A second named position can omit its article. Don't count statements
      // about previous work or a follow-up discussion as another application.
      const second = suffix.match(
        /^\s+(?:and|&)\s+([^.!?,\n]{1,56}?)\s+(?:role|job|position|opening|posting|vacancy)\b/iu,
      )?.[1];
      if (
        second &&
        (/^(?:the|your)\s/iu.test(second) ||
          !/\b(?:my|previous|past|prior|former|current|last|held|have|had|worked|discuss|about|would|hope|this|that|same)\b/iu.test(
            second,
          ))
      )
        return true;
      continue;
    }
    if (
      /^(?:(?:these|the|your)\s+)?(?:both|all|multiple|several|two|three|four|five|six|seven|eight|nine|ten|[2-9]|[1-9]\d+)\b/iu.test(
        prefix,
      ) ||
      /\S\s+(?:and|&)\s+\S/iu.test(prefix)
    )
      return true;
  }
  return false;
}

/** Tools whose recipient must be provenance-checked before an autonomous send. */
const RECIPIENT_TOOLS = new Set([
  'gmail.send',
  'gmail.create_draft',
  'calendar.create_event',
  'sms.send',
]);

const normalizeEmail = (value: string): string => value.trim().toLowerCase();
const normalizePhone = (value: string): string => value.replace(/[^\d+]/g, '');

/** The email/phone recipients a send-style tool call would actually reach. */
function recipientsFrom(
  toolName: string,
  args: Record<string, unknown>,
): { emails: string[]; phones: string[] } {
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  if (toolName === 'sms.send') {
    return { emails: [], phones: typeof args.to === 'string' ? [args.to] : [] };
  }
  if (toolName === 'calendar.create_event') {
    return { emails: strings(args.attendees), phones: [] };
  }
  return { emails: strings(args.to), phones: [] };
}

type ToolReservation =
  | {
      ok: true;
      reservationId: string;
      estimatedUsd: number;
      quantity: number;
      unit: string;
      unitPriceUsd: number;
      description: string;
      evidence?: import('@assistant/persistence').CostEvidence;
    }
  | Extract<ReserveOutcome, { ok: false }>;

function cacheKey(agentId: string, toolName: string, args: Record<string, unknown>): string {
  return createHash('sha256')
    .update(`${agentId}:${toolName}:${JSON.stringify(args)}`)
    .digest('hex');
}

function reconciledToolCost(
  registered: RegisteredTool,
  args: Record<string, unknown>,
  result: unknown,
  reserved: Extract<ToolReservation, { ok: true }>,
  toolCallId: string,
  descriptionSuffix = '',
) {
  const actual = registered.tool.reconcileCost?.(args, result);
  const quantity = actual?.quantity ?? reserved.quantity;
  const usd =
    actual?.usd ??
    (actual?.quantity !== undefined ? quantity * reserved.unitPriceUsd : reserved.estimatedUsd);
  return {
    evidence: actual?.evidence ?? reserved.evidence,
    usd,
    quantity,
    unit: actual?.unit ?? reserved.unit,
    unitPriceUsd:
      actual?.unitPriceUsd ??
      (actual?.usd !== undefined && quantity > 0 ? actual.usd / quantity : reserved.unitPriceUsd),
    toolCallId,
    description: `${actual?.description ?? reserved.description}${descriptionSuffix}`,
  };
}

function recordedReadArguments(
  call: Records['toolCalls'],
  approval?: Records['approvals'] | null,
): unknown {
  if (!call.approvalId) return call.args;
  if (approval?.id !== call.approvalId || approval.toolCallId !== call.id) return undefined;
  return approval.resolutionPayload ?? call.args;
}

function recoveredOutcome(
  prior: Awaited<ReturnType<NonNullable<ToolExecutionRepository['findByModelToolCallId']>>>,
): DispatchOutcome | null {
  if (!prior) return null;
  const { toolCall, approval } = prior;
  if (toolCall.status === 'succeeded') {
    return {
      kind: 'executed',
      toolCallId: toolCall.id,
      result: toolCall.result,
      cached: false,
    };
  }
  if (toolCall.status === 'awaiting_approval' || toolCall.status === 'approved') {
    if (!approval || approval.toolCallId !== toolCall.id) {
      return { kind: 'rejected', reason: 'approval receipt is missing; execution was not retried' };
    }
    if (approval.status === 'pending' || approval.status === 'approved') {
      return {
        kind: 'awaiting_approval',
        toolCallId: toolCall.id,
        approvalId: approval.id,
        shortCode: approval.shortCode,
        summary: approval.summary,
      };
    }
    return {
      kind: 'rejected',
      reason:
        approval.status === 'expired'
          ? 'approval expired before the executor checkpointed it'
          : 'the owner denied this action',
    };
  }
  if (toolCall.status === 'failed' || toolCall.status === 'denied') {
    return { kind: 'rejected', reason: toolCall.error ?? `tool call is ${toolCall.status}` };
  }
  if (toolCall.status === 'executing') {
    return {
      kind: 'rejected',
      reason: 'the provider outcome is unknown; the call was not retried automatically',
    };
  }
  return {
    kind: 'rejected',
    reason: `tool call is in unexpected state ${toolCall.status}; the call was not retried`,
  };
}

function compactRecordedOutcome(
  receipt: import('@assistant/persistence').Records['toolCallReceipts'],
): Extract<DispatchOutcome, { kind: 'recorded' }> {
  return {
    kind: 'recorded',
    toolCallId: receipt.toolCallId,
    effectOutcome: receipt.effectOutcome,
    detailsExpired: true,
    requestedArgumentsVerified: false,
  };
}

/**
 * The risk gate — the enforcement boundary between model output and the world.
 * Evaluation order is part of the security contract:
 *   1. tool exists & is in this task's trust-scoped registry (forbidden-by-construction)
 *   2. taint check (acceptsUntrustedInput)
 *   3. approval_policies match (deny, then allow)
 *   4. dynamic risk function → default tier
 *   5. rate limits, cache, idempotent execution
 */
export class ToolDispatcher {
  constructor(
    db: Db,
    private registry: ToolRegistry,
    executionRepository?: ToolExecutionRepository,
    costRepository?: CostRepository,
    approvalRepository?: ApprovalRepository,
    policyRepository?: ApprovalPolicyRepository,
  ) {
    this.executionRepository = executionRepository ?? createPostgresToolExecutionRepository(db);
    this.costRepository = costRepository ?? createPostgresCostRepository(db);
    this.approvalRepository = approvalRepository ?? createPostgresApprovalRepository(db);
    this.policyRepository = policyRepository ?? createPostgresApprovalPolicyRepository(db);
  }

  private executionRepository: ToolExecutionRepository;
  private costRepository: CostRepository;
  private approvalRepository: ApprovalRepository;
  private policyRepository: ApprovalPolicyRepository;

  /**
   * Model-facing tool definitions for a task's trust level (no execute
   * functions). Taint deliberately does not narrow this set for a privileged
   * task — it changes the risk tier at dispatch instead. See `toolsForTask`.
   */
  toolDefs(
    trust: ToolContext['trust'],
    scope: { isMissionSession: boolean } = { isMissionSession: false },
  ) {
    return (
      this.registry
        .toolsForTask(trust)
        // mission.update writes the parent mission. A normal chat task has no
        // parent, so exposing it lets the model manufacture a progress update
        // that can only fail after it has already narrated the work.
        .filter((tool) => tool.name !== 'mission.update' || scope.isMissionSession)
        // A mission wake is one bounded increment of an existing root. It may
        // update that parent, but cannot manufacture another mission, goal, or
        // scheduled child as a side effect of the current session.
        .filter((tool) => !scope.isMissionSession || !MISSION_ROOT_TOOLS.has(tool.name))
        // Deterministic internal tools are never model capabilities.
        .filter((tool) => !this.registry.get(tool.name)?.flags.internalEventKind)
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }))
    );
  }

  /** Used by the workflow to durably propagate tool-result provenance. */
  resultIsUntrusted(toolName: string): boolean {
    return this.registry.resultIsUntrusted(toolName);
  }

  /**
   * Execute a tool call the owner approved (possibly with edited args in the
   * approval's resolution_payload). Idempotent: if a crash-retry finds the
   * call already succeeded, the recorded result is returned.
   */
  async executeApproved(
    toolCallId: string,
    ctx: ToolContext,
    expectedToolName?: string,
  ): Promise<
    | { kind: 'executed'; result: unknown }
    | {
        kind: 'recorded';
        toolCallId: string;
        effectOutcome: 'completed' | 'failed' | 'unknown' | 'not_executed';
        detailsExpired: true;
        requestedArgumentsVerified: false;
      }
    | { kind: 'failed'; error: string }
    | { kind: 'budget_blocked'; reason: string; resumeAt: Date; budgetRetry?: BudgetRetry }
  > {
    const compactReceipt = await this.executionRepository.findReceiptByToolCallId?.(
      ctx.agentId,
      ctx.taskId,
      toolCallId,
    );
    if (
      compactReceipt &&
      ownerExplicitlyProhibitsPrivateRead(
        compactReceipt.toolName,
        ctx,
        this.registry.get(compactReceipt.toolName)?.flags ?? {},
      )
    ) {
      return { kind: 'failed', error: readProhibitionReason(compactReceipt.toolName) };
    }
    if (compactReceipt && expectedToolName && compactReceipt.toolName !== expectedToolName)
      return {
        kind: 'failed',
        error:
          'recorded approval belongs to a different tool; refusing to present it as this action',
      };
    if (compactReceipt) return compactRecordedOutcome(compactReceipt);
    const loaded = await this.executionRepository.load(ctx.agentId, ctx.taskId, toolCallId);
    const call = loaded?.toolCall;
    if (!loaded || !call) return { kind: 'failed', error: 'tool call not found' };
    if (expectedToolName && call.toolName !== expectedToolName)
      return {
        kind: 'failed',
        error: 'approval belongs to a different tool; refusing to execute it as this action',
      };
    const replayArgs =
      call.approvalId && loaded.approval?.resolutionPayload
        ? (loaded.approval.resolutionPayload as Record<string, unknown>)
        : call.args;
    if (
      ownerExplicitlyProhibitsPrivateRead(
        call.toolName,
        ctx,
        this.registry.get(call.toolName)?.flags ?? {},
        replayArgs,
      )
    ) {
      if (call.status === 'approved') {
        const persisted = await this.executionRepository.outcome({
          agentId: ctx.agentId,
          taskId: ctx.taskId,
          toolCallId,
          status: 'failed',
          fromStatus: 'approved',
          error: readProhibitionReason(call.toolName),
        });
        return {
          kind: 'failed',
          error: persisted
            ? readProhibitionReason(call.toolName)
            : 'approved tool failure could not be persisted',
        };
      }
      return { kind: 'failed', error: readProhibitionReason(call.toolName) };
    }
    if (isJobPending(call.result)) return { kind: 'executed', result: call.result };
    if (call.status === 'succeeded') return { kind: 'executed', result: call.result };
    const transactionallyResuming =
      call.status === 'executing' &&
      this.registry.get(call.toolName)?.tool.transactionalOutcome === true;
    if (call.status !== 'approved' && !transactionallyResuming) {
      return { kind: 'failed', error: `tool call is ${call.status}, not approved` };
    }

    const failApproved = async (error: string) => {
      const persisted = await this.executionRepository.outcome({
        agentId: ctx.agentId,
        taskId: ctx.taskId,
        toolCallId,
        status: 'failed',
        fromStatus: 'approved',
        error,
      });
      return {
        kind: 'failed' as const,
        error: persisted ? error : 'approved tool failure could not be persisted',
      };
    };

    if (isMissionSession(loaded.task) && MISSION_ROOT_TOOLS.has(call.toolName)) {
      return failApproved(missionRootToolRejection(call.toolName));
    }

    const registered = this.registry.get(call.toolName);
    if (!registered) {
      return failApproved(`tool ${call.toolName} no longer registered; approval cannot execute`);
    }

    if (
      registered.tool.transactionalOutcome &&
      (loaded.approval?.resolvedVia !== 'web' || loaded.approval.resolutionPayload != null)
    )
      return failApproved('Use signed-in confirmation for the original action');
    let args = (call.args ?? {}) as Record<string, unknown>;
    if (call.approvalId) {
      if (loaded.approval?.resolutionPayload) {
        args = loaded.approval.resolutionPayload as Record<string, unknown>;
      }
    }

    const parsed = registered.tool.inputSchema.safeParse(args);
    if (!parsed.success) {
      const persisted = await this.executionRepository.outcome({
        agentId: ctx.agentId,
        taskId: ctx.taskId,
        toolCallId,
        status: 'failed',
        fromStatus: 'approved',
        error: `invalid approved args: ${parsed.error.message}`,
      });
      if (!persisted)
        return { kind: 'failed', error: 'approved tool failure could not be persisted' };
      return { kind: 'failed', error: 'approved args failed validation' };
    }

    // The model-facing schema strips internal binding metadata. Restore only
    // the original dispatcher snapshot, never one supplied in edited arguments.
    const bindingArgument =
      registered.tool.approvalBindingArgument ??
      (call.toolName === 'mcp.call' ? '_approvalMcpScope' : undefined);
    if (bindingArgument) {
      const original = call.args as Record<string, unknown> | null;
      if (original && Object.hasOwn(original, bindingArgument)) {
        (parsed.data as Record<string, unknown>)[bindingArgument] = original[bindingArgument];
      }
    }

    const approvedArgs = parsed.data as Record<string, unknown>;
    if (call.toolName === 'gmail.send' && bundledApplicationEmail(approvedArgs))
      return failApproved(SPLIT_JOB_APPLICATIONS);
    if (call.toolName === 'calendar.create_event') {
      const original = call.args as Record<string, unknown> | null;
      if (original?.account === 'personal' && approvedArgs.account !== 'personal')
        return failApproved('personal Calendar account changed; request fresh approval');
      if (approvedArgs.account === 'personal' && original?._approvalCalendarScope)
        approvedArgs._approvalCalendarScope = original._approvalCalendarScope;
    }
    // Re-run mandatory identity/scope preparation on the approved payload.
    // Legacy calls without a binding fail closed; cosmetic preparation remains
    // deliberately limited to the pre-approval path.
    if (registered.tool.prepareSecurity) {
      try {
        await registered.tool.prepareSecurity(approvedArgs, ctx, 'approved');
      } catch {
        return failApproved('security binding is missing or changed; request fresh approval');
      }
    }

    // Approval is a snapshot of owner intent, not a permanent capability.
    // Re-evaluate current trust, deny rules, hard risk, outbound restrictions,
    // and cancellation immediately before reserving and claiming the effect.
    const taskTrust = loaded.task.trust as ToolContext['trust'];
    if (taskTrust !== ctx.trust) {
      return failApproved('task trust changed; request fresh approval');
    }
    const approvedPhoneTrigger = loaded.task.trigger as { payload?: { text?: unknown } } | null;
    if (
      call.toolName === 'phone.call' &&
      loaded.task.type === 'chat_turn' &&
      taskTrust === 'owner' &&
      typeof approvedPhoneTrigger?.payload?.text === 'string' &&
      hasAmbiguousOrWithdrawnPhoneCallOwnerAction(approvedPhoneTrigger.payload.text)
    )
      return failApproved(
        'the current owner call request is ambiguous or withdrawn; no call was started',
      );
    if (
      call.toolName === 'improvement.report' &&
      (taskTrust !== 'owner' || !ctx.ownerIntent?.authorizedScopes.includes('feedback_write'))
    ) {
      return failApproved(
        'a direct owner feedback request is no longer present; request fresh approval',
      );
    }
    if (!this.registry.toolsForTask(taskTrust).some((tool) => tool.name === call.toolName)) {
      return failApproved('tool capability is no longer available for this task');
    }
    if (ctx.signal.aborted || loaded.task.status !== 'running') {
      return failApproved('task was cancelled or is no longer running');
    }
    let expectedPolicyFingerprint: string;
    let expectedPhoneCallOwnerNumberGrant: ExpectedPhoneCallOwnerNumberGrantBinding | undefined;
    let expectedMcpBinding: ExpectedMcpApprovalBinding | undefined;
    try {
      const policyRows = await this.policyRepository.list(ctx.agentId, {
        toolName: call.toolName,
      });
      const currentPolicy = matchPolicyRows(policyRows, {
        agentId: ctx.agentId,
        toolName: call.toolName,
        args: approvedArgs,
        ctx: { ...ctx, ownerCallRequest: undefined },
      });
      expectedPolicyFingerprint = approvalPolicyFingerprint(
        policyRows as ApprovalPolicyAuthority[],
      );
      if (currentPolicy?.effect === 'deny') return failApproved('denied by current policy');
    } catch {
      return failApproved('current policy could not be verified');
    }
    if (call.toolName === 'mcp.call') {
      const scope = (approvedArgs as Record<string, unknown>)._approvalMcpScope as
        | { connectionId?: unknown; fingerprint?: unknown }
        | undefined;
      if (
        !scope ||
        scope.connectionId !== approvedArgs.connectionId ||
        typeof scope.connectionId !== 'string' ||
        typeof scope.fingerprint !== 'string' ||
        !/^[a-f0-9]{64}$/.test(scope.fingerprint)
      ) {
        return failApproved('security binding is missing or changed; request fresh approval');
      }
      expectedMcpBinding = {
        connectionId: scope.connectionId,
        fingerprint: scope.fingerprint,
      };
    }
    let currentTier: RiskTier;
    try {
      currentTier =
        typeof registered.tool.risk === 'function'
          ? registered.tool.risk(approvedArgs, ctx)
          : registered.tool.risk;
    } catch {
      return failApproved('current tool risk could not be verified');
    }
    if (currentTier === 'forbidden') return failApproved('tool is currently forbidden');
    const blockedRecipients = (
      RECIPIENT_TOOLS.has(call.toolName) ? recipientsFrom(call.toolName, approvedArgs).emails : []
    ).filter((email) => !outboundEmailAllowed(email));
    if (blockedRecipients.length)
      return failApproved('recipient is outside permitted email domains');

    // Approved calls reserve too — approval grants permission, not budget.
    const reserved = await this.reserveForTool(registered, approvedArgs, call.taskId);
    if (reserved && !reserved.ok) {
      return {
        kind: 'budget_blocked',
        reason: reserved.reason,
        resumeAt: reserved.resumeAt,
        budgetRetry: budgetRetry(reserved.budget),
      };
    }
    const decision = {
      ...((call.decision ?? {}) as Record<string, unknown>),
      ...(reserved?.ok ? { reservationId: reserved.reservationId } : {}),
    };

    let claimed: Awaited<ReturnType<ToolExecutionRepository['claim']>>;
    try {
      claimed = transactionallyResuming
        ? loaded
        : await this.executionRepository.claim({
            agentId: ctx.agentId,
            taskId: ctx.taskId,
            toolCallId,
            args: approvedArgs,
            decision,
            expectedApprovalId: call.approvalId,
            expectedResolutionPayload: loaded.approval?.resolutionPayload ?? null,
            expectedPolicyFingerprint,
            ...(expectedPhoneCallOwnerNumberGrant ? { expectedPhoneCallOwnerNumberGrant } : {}),
            expectedTaskTrust: taskTrust,
            ...(expectedMcpBinding ? { expectedMcpBinding } : {}),
            expectedTaskStatus: 'running',
          });
    } catch {
      // A thrown claim may be a pre-commit failure or a lost commit response.
      // The provider is never entered on this path. Release this invocation's
      // reservation, but leave any uncertain concurrent/committed claim alone.
      if (reserved?.ok) await this.costRepository.release(reserved.reservationId).catch(() => {});
      return {
        kind: 'failed',
        error: 'authorization claim could not be confirmed; provider was not invoked',
      };
    }
    if (claimed && 'type' in claimed && claimed.type === 'stale_authorization') {
      if (reserved?.ok) await this.costRepository.release(reserved.reservationId).catch(() => {});
      return { kind: 'failed', error: claimed.error };
    }
    if (!claimed) {
      if (reserved?.ok) await this.costRepository.release(reserved.reservationId).catch(() => {});
      const current = await this.executionRepository.load(ctx.agentId, ctx.taskId, toolCallId);
      if (current?.toolCall.status === 'succeeded')
        return { kind: 'executed', result: current.toolCall.result };
      if (current?.toolCall.status === 'approved') {
        const error = 'approval authority changed before execution; request fresh approval';
        return {
          kind: 'failed',
          error: `${error}; execution authority could not be reconciled`,
        };
      }
      return {
        kind: 'failed',
        error: `tool call is ${current?.toolCall.status ?? 'missing'}; provider was not invoked`,
      };
    }

    // Cancellation can arrive while preparation or the reservation is in
    // flight. The repository claim fences the task state atomically; this
    // second read also honors an aborted worker signal before provider entry.
    const afterClaim = await this.executionRepository.load(ctx.agentId, ctx.taskId, toolCallId);
    if (ctx.signal.aborted || afterClaim?.task.status !== 'running') {
      const persisted = await this.executionRepository.outcome({
        agentId: ctx.agentId,
        taskId: ctx.taskId,
        toolCallId,
        status: 'failed',
        fromStatus: 'executing',
        error: 'task was cancelled before provider execution',
      });
      if (reserved?.ok) await this.costRepository.release(reserved.reservationId).catch(() => {});
      return {
        kind: 'failed',
        error: persisted ? 'task was cancelled before provider execution' : 'tool claim was lost',
      };
    }

    let providerCompleted = false;
    let completedResult: unknown;
    try {
      const result = await withSpan(
        'tool.execute',
        { tool: call.toolName, taskId: call.taskId, step: call.step, approved: true },
        async () =>
          registered.tool.execute(
            approvedArgs,
            this.executionContext(
              ctx,
              toolCallId,
              call.toolName,
              ((call.decision ?? {}) as { modelToolCallId?: string }).modelToolCallId,
              loaded.task.leaseToken,
            ),
          ),
      );
      if (registered.tool.transactionalOutcome) {
        const receipt = await this.executionRepository.load(ctx.agentId, ctx.taskId, toolCallId);
        if (
          receipt?.toolCall.status !== 'succeeded' ||
          !isDeepStrictEqual(receipt.toolCall.args, approvedArgs) ||
          !isDeepStrictEqual(receipt.toolCall.result, result)
        )
          throw new Error('Approved transactional call did not return its committed receipt');
        return { kind: 'executed', result: receipt.toolCall.result };
      }
      completedResult = result;
      providerCompleted = true;
      if (reserved?.ok && !isJobPending(result)) {
        await this.costRepository
          .reconcile(
            reserved.reservationId,
            reconciledToolCost(registered, approvedArgs, result, reserved, toolCallId),
          )
          .catch((error) => console.error('approved tool cost reconciliation failed', error));
      }
      const persisted = await this.executionRepository.outcome({
        agentId: ctx.agentId,
        taskId: ctx.taskId,
        toolCallId,
        status: 'succeeded',
        ...(isJobPending(result) ? {} : { result: result ?? null }),
      });
      if (!persisted)
        return { kind: 'failed', error: 'tool success could not be persisted; retry suppressed' };
      return { kind: 'executed', result };
    } catch (err) {
      if (registered.tool.transactionalOutcome) throw err;
      if (providerCompleted) {
        if (reserved?.ok)
          await this.costRepository
            .reconcile(
              reserved.reservationId,
              reconciledToolCost(
                registered,
                approvedArgs,
                completedResult,
                reserved,
                toolCallId,
                ' (persistence outcome unknown)',
              ),
            )
            .catch(() => {});
        return {
          kind: 'failed',
          error: 'provider completed but outcome persistence failed; retry suppressed',
        };
      }
      if (
        isAmbiguousTwilioDeliveryError(err) ||
        isAmbiguousGoogleMutationError(err) ||
        isAmbiguousMcpMutationError(err) ||
        err instanceof PartialGoogleArtifactError
      ) {
        const result = {
          deliveryStatus: 'unknown',
          ...(err instanceof PartialGoogleArtifactError
            ? { externalEffect: err.progress, partialCompletion: true }
            : {}),
          ...(err instanceof PartialGoogleArtifactError && err.progress.kind === 'calendar_event'
            ? {
                reconciliation: {
                  toolName: 'calendar.reconcile_event_creation',
                  taskId: ctx.taskId,
                  toolCallId,
                },
              }
            : {}),
          retrySuppressed: true,
          note: 'The provider may have accepted this mutation; do not retry automatically.',
          ...(reserved?.ok && reserved.evidence?.sms
            ? { smsAccounting: reserved.evidence.sms }
            : {}),
        };
        if (reserved?.ok) {
          await this.costRepository
            .reconcile(reserved.reservationId, {
              usd: reserved.estimatedUsd,
              quantity: reserved.quantity,
              unit: reserved.unit,
              unitPriceUsd: reserved.unitPriceUsd,
              evidence: reserved.evidence,
              toolCallId,
              description: `${reserved.description} (delivery outcome unknown)`,
            })
            .catch((error) =>
              console.error('ambiguous approved tool cost reconciliation failed', error),
            );
        }
        const persisted = await this.executionRepository.outcome({
          agentId: ctx.agentId,
          taskId: ctx.taskId,
          toolCallId,
          status: 'succeeded',
          result,
        });
        if (!persisted)
          return {
            kind: 'failed',
            error: 'ambiguous delivery state could not be persisted; retry suppressed',
          };
        return { kind: 'executed', result };
      }
      if (reserved?.ok) await this.costRepository.release(reserved.reservationId).catch(() => {});
      const persisted = await this.executionRepository.outcome({
        agentId: ctx.agentId,
        taskId: ctx.taskId,
        toolCallId,
        status: 'failed',
        error: String(err).slice(0, 2000),
      });
      if (!persisted)
        return { kind: 'failed', error: 'tool failure could not be persisted; retry suppressed' };
      return { kind: 'failed', error: String(err).slice(0, 500) };
    }
  }

  /**
   * Recipients a send would reach that are neither in the owner/thread-provided
   * set nor a saved contact. An empty result means every recipient is accounted
   * for. Contacts are queried per call (small, single-agent table); this only
   * runs for RECIPIENT_TOOLS on the non-policy-allow path.
   */
  private async unverifiedRecipients(
    toolName: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<string[]> {
    const { emails, phones } = recipientsFrom(toolName, args);
    if (emails.length === 0 && phones.length === 0) return [];
    const verifiedEmails = new Set((ctx.knownAddresses?.emails ?? []).map(normalizeEmail));
    const verifiedPhones = new Set((ctx.knownAddresses?.phones ?? []).map(normalizePhone));
    const rows = await this.executionRepository.contacts();
    for (const row of rows) {
      for (const e of row.emails) verifiedEmails.add(normalizeEmail(e));
      for (const p of row.phones) verifiedPhones.add(normalizePhone(p));
    }
    const unverified: string[] = [];
    for (const e of emails) if (!verifiedEmails.has(normalizeEmail(e))) unverified.push(e);
    for (const p of phones) if (!verifiedPhones.has(normalizePhone(p))) unverified.push(p);
    return unverified;
  }

  async dispatch(input: DispatchInput): Promise<DispatchOutcome> {
    const savedNewsRead = !!input.ctx.savedNewsSearchRead;
    if (savedNewsRead && !(await authorizedSavedNewsSearch(this.executionRepository, input))) {
      return { kind: 'rejected', reason: 'Saved news source authorization is no longer current' };
    }
    const registered = this.registry.get(input.toolName);
    const allowedForTrust = this.registry
      .toolsForTask(input.ctx.trust)
      .some((t) => t.name === input.toolName);
    if (!registered || !allowedForTrust) {
      return {
        kind: 'rejected',
        reason: `tool ${input.toolName} is not available for this task`,
      };
    }
    if (isMissionSession(input.task) && MISSION_ROOT_TOOLS.has(input.toolName)) {
      return {
        kind: 'rejected',
        reason: missionRootToolRejection(input.toolName),
      };
    }
    if (
      ownerExplicitlyProhibitsPrivateRead(input.toolName, input.ctx, registered.flags, input.args)
    ) {
      return { kind: 'rejected', reason: readProhibitionReason(input.toolName) };
    }
    if (input.modelToolCallId && this.executionRepository.findByModelToolCallId) {
      const compactReceipt = await this.executionRepository.findReceiptByModelToolCallId?.(
        input.task.agentId,
        input.task.id,
        input.modelToolCallId,
      );
      const prior = await this.executionRepository.findByModelToolCallId(
        input.task.agentId,
        input.task.id,
        input.modelToolCallId,
      );
      if (compactReceipt && prior)
        return {
          kind: 'rejected',
          reason: 'conflicting live and compact tool receipts; refusing to replay the action',
        };
      if (compactReceipt && compactReceipt.toolName !== input.toolName)
        return {
          kind: 'rejected',
          reason: 'recorded tool-call identity belongs to a different tool; refusing to replay it',
        };
      if (prior && prior.toolCall.toolName !== input.toolName)
        return {
          kind: 'rejected',
          reason: 'recorded tool-call identity belongs to a different tool; refusing to replay it',
        };
      if (
        (compactReceipt &&
          ownerExplicitlyProhibitsPrivateRead(input.toolName, input.ctx, registered.flags)) ||
        (prior &&
          ownerExplicitlyProhibitsPrivateRead(
            input.toolName,
            input.ctx,
            registered.flags,
            recordedReadArguments(prior.toolCall, prior.approval),
          ))
      )
        return { kind: 'rejected', reason: readProhibitionReason(input.toolName) };
      if (compactReceipt && registered.tool.transactionalOutcome)
        return { kind: 'rejected', reason: 'transactional call arguments cannot be verified' };
      if (compactReceipt) return compactRecordedOutcome(compactReceipt);
      if (prior?.toolCall.status === 'executing' && !registered.tool.transactionalOutcome) {
        const error = 'the provider outcome is unknown; the call was not retried automatically';
        const recorded = await this.executionRepository.outcome({
          agentId: input.task.agentId,
          taskId: input.task.id,
          toolCallId: prior.toolCall.id,
          status: 'failed',
          fromStatus: 'executing',
          error,
        });
        if (recorded) return { kind: 'rejected', reason: error };
        // The first worker may have persisted its terminal receipt while this
        // retry was reconciling. Re-read once and use that durable result.
        const latest = await this.executionRepository.findByModelToolCallId(
          input.task.agentId,
          input.task.id,
          input.modelToolCallId,
        );
        const compactLatest = await this.executionRepository.findReceiptByModelToolCallId?.(
          input.task.agentId,
          input.task.id,
          input.modelToolCallId,
        );
        if (compactLatest && latest)
          return {
            kind: 'rejected',
            reason: 'conflicting live and compact tool receipts; refusing to replay the action',
          };
        if (compactLatest && compactLatest.toolName !== input.toolName)
          return {
            kind: 'rejected',
            reason:
              'recorded tool-call identity belongs to a different tool; refusing to replay it',
          };
        if (latest && latest.toolCall.toolName !== input.toolName)
          return {
            kind: 'rejected',
            reason:
              'recorded tool-call identity belongs to a different tool; refusing to replay it',
          };
        if (
          (compactLatest &&
            ownerExplicitlyProhibitsPrivateRead(input.toolName, input.ctx, registered.flags)) ||
          (latest &&
            ownerExplicitlyProhibitsPrivateRead(
              input.toolName,
              input.ctx,
              registered.flags,
              recordedReadArguments(latest.toolCall, latest.approval),
            ))
        )
          return { kind: 'rejected', reason: readProhibitionReason(input.toolName) };
        if (compactLatest) return compactRecordedOutcome(compactLatest);
        if (latest) {
          const outcome = recoveredOutcome(latest);
          if (outcome) return outcome;
        }
        return { kind: 'rejected', reason: error };
      }
      if (
        prior &&
        registered.tool.transactionalOutcome &&
        registered.tool.approvalBindingArgument
      ) {
        const original = registered.tool.inputSchema.safeParse(prior.toolCall.args);
        const requested = registered.tool.inputSchema.safeParse(input.args);
        if (
          !original.success ||
          !requested.success ||
          !isDeepStrictEqual(original.data, requested.data)
        )
          return {
            kind: 'rejected',
            reason: 'the requested action differs from the recorded operation',
          };
        if (prior.toolCall.status === 'executing' && prior.approval?.status === 'approved')
          return {
            kind: 'awaiting_approval',
            toolCallId: prior.toolCall.id,
            approvalId: prior.approval.id,
            shortCode: prior.approval.shortCode,
            summary: prior.approval.summary,
          };
        const recovered = recoveredOutcome(prior);
        if (recovered) return recovered;
      }
      // Transactional calls reconcile after schema, trust, policy and argument checks.
      if (!registered.tool.transactionalOutcome) {
        const outcome = recoveredOutcome(prior);
        if (outcome) return outcome;
      }
    }
    if (registered.flags.internalEventKind) {
      const trigger = input.task.trigger as
        | { source?: unknown; payload?: Record<string, unknown> }
        | undefined;
      if (
        input.ctx.trust !== 'assistant' ||
        trigger?.source !== 'internal' ||
        trigger.payload?.kind !== registered.flags.internalEventKind ||
        (registered.flags.internalEventArgument !== undefined &&
          input.args[registered.flags.internalEventArgument] !==
            trigger.payload?.[registered.flags.internalEventArgument])
      ) {
        return {
          kind: 'rejected',
          reason: `tool ${input.toolName} is restricted to internal ${registered.flags.internalEventKind} events`,
        };
      }
    }
    // Hiding a tool from the model is not an enforcement boundary: models can
    // still emit a guessed tool name. Mission progress may only be written by
    // the bounded child session created from an actual mission.
    if (input.toolName === 'mission.update') {
      if (!input.task.parentTaskId) {
        return {
          kind: 'rejected',
          reason: 'mission.update is available only inside a mission work session',
        };
      }
      if (
        !(await this.executionRepository.parentIsMission(
          input.task.agentId,
          input.task.parentTaskId,
        ))
      ) {
        return {
          kind: 'rejected',
          reason: 'mission.update requires a mission as its parent task',
        };
      }
    }
    // goals.update_progress writes an owner-owned goal row and is intentionally
    // kept available under taint (see builtin/index.ts) so a research-then-report
    // goal loop can record progress without an approval on every step. Because it
    // slips the taint-approval gate, bind the write to the goal this task is
    // actually working: it may only update the task's own goal (scheduled goal
    // automation / goal work task) or the goal its work chat belongs to. Untrusted
    // content that entered the session therefore cannot redirect the write to a
    // different goal or drive one from a task that owns no goal at all.
    if (input.toolName === 'goals.update_progress') {
      const argGoalId =
        typeof input.args.goalId === 'string' ? (input.args.goalId as string) : null;
      let boundGoalId = input.task.goalId ?? null;
      if (!boundGoalId && input.task.conversationId) {
        boundGoalId = await this.executionRepository.conversationGoalId(
          input.task.agentId,
          input.task.conversationId,
        );
      }
      if (!argGoalId || !boundGoalId || argGoalId !== boundGoalId) {
        return {
          kind: 'rejected',
          reason:
            'goals.update_progress may only update the goal this task or its work chat is bound to',
        };
      }
      const unattended = input.task.type !== 'chat_turn' && input.task.type !== 'sms_turn';
      if (unattended) {
        const prior = await this.executionRepository.goalWorkEvidence(
          input.task.agentId,
          input.task.id,
        );
        if (!prior.some(isGoalWorkEvidence)) {
          return {
            kind: 'rejected',
            reason: 'record progress only after this goal session completes a verified work step',
          };
        }
      }
    }
    const { tool } = registered;

    // Taint: an external sender may never reach a tool that declares it cannot
    // consume externally-derived arguments. There is no owner in the loop to
    // adjudicate, so this stays a hard rejection.
    //
    // A privileged owner/assistant task is the case with a human present. The
    // call is NOT rejected here — it falls through to `taintNeedsApproval`
    // below, which pins it to the approval path so the owner confirms the exact
    // arguments before anything executes. The workflow also propagates taint
    // from marked tool results.
    if (
      !tool.acceptsUntrustedInput &&
      (input.ctx.trust === 'unknown' || input.ctx.trust === 'known')
    ) {
      return {
        kind: 'rejected',
        reason: `tool ${input.toolName} does not accept externally sourced input`,
      };
    }

    const parsed = tool.inputSchema.safeParse(input.args);
    if (!parsed.success) {
      return { kind: 'rejected', reason: `invalid args: ${parsed.error.message}` };
    }
    let args = parsed.data as Record<string, unknown>;

    if (
      input.toolName === 'improvement.report' &&
      (input.ctx.trust !== 'owner' ||
        !input.ctx.ownerIntent?.authorizedScopes.includes('feedback_write'))
    ) {
      return {
        kind: 'rejected',
        reason: 'no direct owner feedback-report request authorized this action',
      };
    }

    // C is available only to an authenticated current owner-chat admission.
    let ownerCallRequest: Awaited<
      ReturnType<NonNullable<ToolExecutionRepository['ownerCallRequest']>>
    > = null;
    if (
      input.toolName === 'phone.call' &&
      input.task.type === 'chat_turn' &&
      input.task.trust === 'owner'
    ) {
      try {
        ownerCallRequest =
          (await this.executionRepository.ownerCallRequest?.(input.task.agentId, input.task.id)) ??
          null;
      } catch {
        /* C fails closed; exact approval remains available. */
      }
    }
    const phoneTrigger = input.task.trigger as { payload?: { text?: unknown } } | null;
    const currentOwnerText =
      typeof phoneTrigger?.payload?.text === 'string' ? phoneTrigger.payload.text : null;
    const parsedOwnerCallActionIntent =
      input.toolName === 'phone.call' &&
      input.ctx.trust === 'owner' &&
      ownerCallRequest !== null &&
      currentOwnerText !== null &&
      phoneCallOwnerNumberReviewSourceFingerprint(input.task.trigger) ===
        ownerCallRequest.taskTriggerFingerprint
        ? parsePhoneCallOwnerActionIntent(currentOwnerText)
        : null;
    const ownerCallActionIntent =
      parsedOwnerCallActionIntent &&
      ownerCallRequest !== null &&
      (!ownerCallRequest.recipientRequest ||
        (parsedOwnerCallActionIntent.recipientRequest.kind ===
          ownerCallRequest.recipientRequest.kind &&
          (parsedOwnerCallActionIntent.recipientRequest.kind === 'owner_self' ||
            (ownerCallRequest.recipientRequest.kind === 'explicit_number' &&
              parsedOwnerCallActionIntent.recipientRequest.recipientE164 ===
                ownerCallRequest.recipientRequest.recipientE164))))
        ? parsedOwnerCallActionIntent
        : null;
    if (
      input.toolName === 'phone.call' &&
      input.task.type === 'chat_turn' &&
      input.task.trust === 'owner' &&
      input.ctx.trust === 'owner' &&
      currentOwnerText !== null &&
      hasAmbiguousOrWithdrawnPhoneCallOwnerAction(currentOwnerText)
    )
      return {
        kind: 'rejected',
        reason: 'the current owner call request is ambiguous or withdrawn; no call was started',
      };
    // A named/ambiguous proposal can only create a review for this exact action.
    // Classification is bound to the current persisted admitted message, not model args.
    const reviewOnlyPhoneProposal =
      input.toolName === 'phone.call' &&
      input.ctx.trust === 'owner' &&
      ownerCallRequest !== null &&
      phoneCallOwnerNumberReviewSourceFingerprint(input.task.trigger) ===
        ownerCallRequest.taskTriggerFingerprint &&
      currentOwnerText !== null &&
      ownerPhoneProposalNeedsApproval(currentOwnerText);

    // A source can be present in an authenticated owner message without being
    // an owner request. Every direct owner chat turn must therefore carry the
    // parsed scope for a sensitive action, even when its context is otherwise
    // clean. Earlier completed actions and recalled material are evidence, not
    // fresh authority. Tainted owner/assistant workflows keep the same guard;
    // non-chat autonomous task classes retain their existing policy.
    const directOwnerChat = input.task.type === 'chat_turn' && input.ctx.trust === 'owner';
    const enforceFullIntentScopes =
      input.ctx.tainted && (input.ctx.trust === 'owner' || input.ctx.trust === 'assistant');
    const bookingReview =
      input.toolName === 'calendar.create_event' && input.ctx.trust === 'owner'
        ? input.ctx.acceptedBookingCalendarProposal
        : undefined;
    if (bookingReview) {
      if (
        !Array.isArray(args.attendees) ||
        args.attendees.length !== 0 ||
        args.description !== '' ||
        args.location !== '' ||
        args.summary !== bookingReview.title ||
        args.allDay !== bookingReview.allDay ||
        typeof args.start !== 'string' ||
        (bookingReview.allDay
          ? args.start !== bookingReview.start || args.end !== bookingReview.end
          : Date.parse(args.start) !== Date.parse(bookingReview.start))
      ) {
        return {
          kind: 'rejected',
          reason: 'Calendar details do not match the saved owner-only booking proposal.',
        };
      }
      // The saved action names the owner's calendar. Resolve its stable ID
      // before approval, independently of any destination suggested by a model.
      args.account = 'personal';
      args.calendarId = 'primary';
    }
    if (directOwnerChat || enforceFullIntentScopes) {
      const requiredScopes = requiredOwnerIntentScopes(
        input.toolName,
        registered.flags,
        tool.acceptsUntrustedInput,
        args,
      );
      // Clean owner chat keeps the existing autonomous read path. A fresh
      // owner-authored scope is required only for writes, outward actions, and
      // other mutation scopes. Once context is tainted, preserve the full
      // existing intent check, including private/external reads.
      const guardedScopes =
        directOwnerChat && !input.ctx.tainted
          ? requiredScopes.filter((scope) => scope !== 'private_read' && scope !== 'external_read')
          : requiredScopes;
      const authorizedScopes = new Set(input.ctx.ownerIntent?.authorizedScopes ?? []);
      // A directly quoted watch target only authorizes cancelling that watch.
      if (input.ctx.ownerIntent?.quotedWatchCancellationName && input.toolName !== 'watch.cancel')
        authorizedScopes.delete('personal_write');
      if (savedNewsRead) authorizedScopes.add('external_read');
      // The scope is local to this call, which still takes personal Calendar approval.
      if (bookingReview) authorizedScopes.add('external_send');
      if (
        input.ctx.trust === 'owner' &&
        input.toolName === 'situations.change' &&
        args.action === 'create' &&
        args.title === birthdayGiftPlanTitle &&
        typeof input.ctx.acceptedBirthdayGiftPlan === 'string' &&
        args.creationKey === input.ctx.acceptedBirthdayGiftPlan &&
        (!Array.isArray(args.initialNotes) || args.initialNotes.length === 0)
      ) {
        authorizedScopes.add('memory_write');
        authorizedScopes.add('private_write');
      }
      const missing = guardedScopes.filter((scope) => !authorizedScopes.has(scope));
      if (
        missing.length > 0 &&
        !(
          (reviewOnlyPhoneProposal || ownerCallActionIntent !== null) &&
          missing.length === 1 &&
          missing[0] === 'phone_call'
        )
      ) {
        return {
          kind: 'rejected',
          reason: `no positively authored owner request authorized this action (${missing.join(', ')}); ask the owner to state the intended action directly`,
        };
      }
    }

    const trigger = input.task.trigger as { source?: string; payload?: { text?: unknown } } | null;
    const emailRequest =
      input.task.type === 'chat_turn' &&
      input.task.trust === 'owner' &&
      input.ctx.trust === 'owner' &&
      trigger?.source === 'chat' &&
      typeof trigger.payload?.text === 'string'
        ? emailBodyFromChat(trigger.payload.text, trigger)
        : null;
    if (emailRequest && (emailRequest === 'ambiguous' || emailRequest.tool !== input.toolName)) {
      return {
        kind: 'rejected',
        reason: 'Use the explicitly requested email action with a complete, confirmed body.',
      };
    }
    if (emailRequest) {
      // Only the persisted owner turn may supply literal wording and the rewrite opt-in.
      args.body = emailRequest.body;
      if (emailRequest.address) args.to = [emailRequest.address];
      args[EMAIL_BODY_BINDING] = { version: 1, proposed: null };
      delete args.voiceFlag;
    }

    // Prepare hook (e.g. voice rewrite) — runs BEFORE the approval card is
    // built so what the owner approves is exactly what executes. It is
    // best-effort: today's only hook is the voice rewrite, which is explicitly
    // documented to fail safe to the original draft. A rewrite/embed error (or
    // its budget reservation) must therefore never propagate — that would park
    // or dead-letter the owner's outbound message itself instead of sending it.
    if (tool.prepare) {
      try {
        args = (await tool.prepare(
          args,
          emailRequest
            ? { ...input.ctx, emailBodyRewriteRequested: emailRequest.rewrite }
            : input.ctx,
        )) as Record<string, unknown>;
      } catch (err) {
        console.error(
          `tool ${input.toolName} prepare hook failed; dispatching with un-prepared args`,
          err,
        );
      }
    }

    if (input.toolName === 'gmail.send' && bundledApplicationEmail(args))
      return { kind: 'rejected', reason: SPLIT_JOB_APPLICATIONS };

    // Security preparation creates the binding that an approval records. Unlike
    // a cosmetic rewrite, it is mandatory: a transient lookup failure must not
    // leave an unbound approval that could execute later.
    if (tool.prepareSecurity) {
      try {
        args = (await tool.prepareSecurity(args, input.ctx, 'dispatch')) as Record<string, unknown>;
      } catch {
        return {
          kind: 'rejected',
          reason: 'required security preparation failed; no approval or execution was created',
        };
      }
    }

    // Preparation may resolve or normalize a resource reference. Check the
    // resource that will actually execute before policies or cache can use it.
    if (ownerExplicitlyProhibitsPrivateRead(input.toolName, input.ctx, registered.flags, args)) {
      return { kind: 'rejected', reason: readProhibitionReason(input.toolName) };
    }

    // Outbound domain allowlist. Mirrors a restriction the mail provider itself
    // enforces (a bot account blocked from mailing outside its own org), so a
    // send outside it cannot succeed no matter who approves it. Rejected here
    // rather than gated: queuing an approval card for mail that will bounce
    // teaches the owner to approve things that never happen, and it must not be
    // overridable by a policy allow rule or an autonomy grant, both of which are
    // evaluated below.
    const blockedRecipients = (
      RECIPIENT_TOOLS.has(input.toolName) ? recipientsFrom(input.toolName, args).emails : []
    ).filter((email) => !outboundEmailAllowed(email));
    if (blockedRecipients.length > 0) {
      return {
        kind: 'rejected',
        reason:
          `cannot send to ${blockedRecipients.join(', ')}: outside the domains this assistant ` +
          'is permitted to email (EMAIL_OUTBOUND_DOMAINS)',
      };
    }

    let ownerCallRecipient: string | null = null;
    let boundOwnerCallActionIntent: typeof ownerCallActionIntent = null;
    let ownerCallRecipientAuthority:
      | ExpectedPhoneCallOwnerNumberGrantBinding['recipientAuthority']
      | undefined;
    if (ownerCallRequest) {
      const trigger = input.task.trigger as { payload?: { text?: unknown } } | null;
      const sourceIntent =
        typeof trigger?.payload?.text === 'string'
          ? extractOwnerIntent({
              text: trigger.payload.text,
              trust: 'owner',
              trigger: input.task.trigger,
            })
          : null;
      const requestedRecipient =
        ownerCallRequest.recipientRequest ?? ownerCallActionIntent?.recipientRequest ?? null;
      ownerCallRecipient =
        requestedRecipient?.kind === 'explicit_number' ? requestedRecipient.recipientE164 : null;
      if (ownerCallRecipient)
        ownerCallRecipientAuthority = {
          kind: 'explicit_number',
          recipientE164: ownerCallRecipient,
        };
      else if (requestedRecipient?.kind === 'owner_self') {
        const recipient = (args as { brief?: { to?: unknown } }).brief?.to;
        const fingerprint =
          typeof recipient === 'string'
            ? configuredOwnerPhoneRecipientFingerprint(recipient)
            : null;
        if (typeof recipient === 'string' && fingerprint) {
          ownerCallRecipient = recipient;
          ownerCallRecipientAuthority = {
            kind: 'configured_owner_phone',
            recipientE164: recipient,
            fingerprint,
          };
        }
      }
      if (
        !ownerCallRecipient ||
        phoneCallOwnerNumberReviewSourceFingerprint(input.task.trigger) !==
          ownerCallRequest.taskTriggerFingerprint ||
        sourceIntent?.sourceActor !== 'owner' ||
        (!sourceIntent.authorizedScopes.includes('phone_call') && !ownerCallActionIntent)
      )
        ownerCallRequest = null;
      else if (
        ownerCallActionIntent &&
        (!ownerCallRequest.recipientRequest ||
          (ownerCallRequest.recipientRequest.kind === 'owner_self' &&
            ownerCallActionIntent.recipientRequest.kind === 'owner_self') ||
          (ownerCallRequest.recipientRequest.kind === 'explicit_number' &&
            ownerCallActionIntent.recipientRequest.kind === 'explicit_number' &&
            ownerCallRequest.recipientRequest.recipientE164 ===
              ownerCallActionIntent.recipientRequest.recipientE164))
      ) {
        boundOwnerCallActionIntent = ownerCallActionIntent;
      }
    }
    const policyContext = {
      ...input.ctx,
      ownerCallRequest: ownerCallRequest ?? undefined,
      ownerCallRecipient: ownerCallRecipient ?? undefined,
      ownerCallActionIntent: boundOwnerCallActionIntent ?? undefined,
    };

    // Policy match (templates only; unknown templates fail closed)
    let policyRows: Awaited<ReturnType<ApprovalPolicyRepository['list']>>;
    let expectedPolicyFingerprint: string;
    let policyMatch: ReturnType<typeof matchPolicyRows>;
    let ownerCallGrantQuote: number | null = null;
    try {
      policyRows = await this.policyRepository.list(input.task.agentId, {
        toolName: input.toolName,
      });
      expectedPolicyFingerprint = approvalPolicyFingerprint(
        policyRows as ApprovalPolicyAuthority[],
      );
      policyMatch = matchPolicyRows(
        reviewOnlyPhoneProposal
          ? policyRows.filter(
              (row) =>
                row.effect === 'deny' ||
                (boundOwnerCallActionIntent &&
                  row.effect === 'allow' &&
                  row.templateKey === 'phone.call.owner_action.v2'),
            )
          : policyRows,
        {
          agentId: input.task.agentId,
          toolName: input.toolName,
          args,
          ctx: policyContext,
        },
      );
      if (
        policyMatch?.effect === 'allow' &&
        policyMatch.policy.templateKey === 'phone.call.owner_action.v2' &&
        boundOwnerCallActionIntent &&
        registered.tool.quoteOwnerCallCostUsdMicros
      ) {
        ownerCallGrantQuote = await registered.tool.quoteOwnerCallCostUsdMicros(
          args,
          policyContext,
        );
        if (
          typeof ownerCallGrantQuote !== 'number' ||
          !Number.isSafeInteger(ownerCallGrantQuote) ||
          ownerCallGrantQuote < 1
        )
          ownerCallGrantQuote = null;
      }
    } catch {
      return { kind: 'rejected', reason: 'approval policy could not be verified' };
    }
    if (policyMatch?.effect === 'deny') {
      return {
        kind: 'rejected',
        reason: `denied by policy ${policyMatch.policy.templateKey}`,
      };
    }
    let expectedPhoneCallOwnerNumberGrant: ExpectedPhoneCallOwnerNumberGrantBinding | undefined;
    let expectedPhoneCallOwnerActionGrant: ExpectedOwnerCallActionGrantBinding | undefined;
    if (policyMatch?.policy.templateKey === 'phone.call.to_owner_number.v1') {
      const match = parsePhoneCallToOwnerNumberGrantMatch(policyMatch.policy.match);
      if (
        input.ctx.trust !== 'owner' ||
        policyMatch.policy.effect !== 'allow' ||
        !match ||
        !ownerCallRequest
      ) {
        return { kind: 'rejected', reason: 'owner-call grant could not be verified' };
      }
      expectedPhoneCallOwnerNumberGrant = {
        policyId: policyMatch.policy.id,
        match,
        directOwnerRequest: ownerCallRequest,
        recipientAuthority: ownerCallRecipientAuthority!,
      };
    }
    if (policyMatch?.policy.templateKey === 'phone.call.owner_action.v2') {
      const match = parsePhoneCallOwnerActionGrantMatch(policyMatch.policy.match);
      if (
        input.ctx.trust !== 'owner' ||
        policyMatch.policy.effect !== 'allow' ||
        !match ||
        !ownerCallRequest ||
        !boundOwnerCallActionIntent ||
        ownerCallGrantQuote === null ||
        ownerCallGrantQuote > match.maxCostUsdMicrosPerCall
      ) {
        // An unavailable or over-cap read-only quote removes only standing
        // authority. The ordinary exact-brief approval path remains available.
        policyMatch = null;
      } else {
        expectedPhoneCallOwnerActionGrant = {
          policyId: policyMatch.policy.id,
          match,
          directOwnerRequest: ownerCallRequest,
          ownerActionIntent: {
            intent: boundOwnerCallActionIntent,
            ownerMessageFingerprint: ownerCallRequest.ownerMessageFingerprint,
          },
          recipientAuthority: ownerCallRecipientAuthority!,
          estimatedCostUsdMicros: ownerCallGrantQuote,
        };
      }
    }

    // Tier: policy allow overrides an 'approval' tier; dynamic fn otherwise.
    const baseTier: RiskTier =
      typeof tool.risk === 'function' ? tool.risk(args, input.ctx) : tool.risk;
    if (baseTier === 'forbidden') {
      return { kind: 'rejected', reason: `tool ${input.toolName} is forbidden` };
    }
    // Once attacker-controlled content enters a privileged owner/assistant
    // workflow, persistence into durable memory, network egress, any
    // outward-facing action, and anything declaring acceptsUntrustedInput:false
    // need exact-argument owner approval. Private reads and writes to the
    // assistant's own workspace remain autonomous: they cannot disclose data by
    // themselves, and the eventual outward/network sink is still gated here.
    // acceptsUntrustedInput is included because the registry now keeps those
    // tools visible under privileged taint (see toolsForTask): this gate is what
    // makes that safe, and without it such a tool could run autonomously on
    // arguments lifted straight out of a forwarded email.
    // Ordinary policy allow rules cannot override this provenance boundary.
    // An explicit any-arguments grant for one identity-bound MCP tool is the
    // only exception, checked against that tool's prepared binding below.
    // outwardFacing is listed explicitly so a future outward tool that accepts
    // untrusted input but is NOT marked networkEgress still cannot act
    // autonomously under taint (today every such tool also carries networkEgress,
    // so this is defense-in-depth that makes the invariant enforced, not merely
    // conventional).
    const privilegedTaint =
      input.ctx.tainted && (input.ctx.trust === 'owner' || input.ctx.trust === 'assistant');
    // Public research does not need another approval for an unchanged search
    // result URL. This never permits a model-built query, a new destination,
    // a private-data lookup, or an outward mutation. URL/redirect SSRF checks
    // and explicit policy denies still apply in their existing layers.
    const sourceRead =
      savedNewsRead ||
      (privilegedTaint &&
        (await authorizedPublicSourceRead(this.executionRepository, input, args)));
    // A tool flagged blanketAllowIneligible may never be downgraded to
    // autonomous by a standing "always allow" policy, except for explicitly
    // registered bounded templates. Otherwise its risk must always be
    // decided per-call. Enforced here at match time (not just at policy
    // creation) so a hand-inserted or legacy allow row for such a tool still
    // fails closed. The taint gate below still overrides ordinary policy allow.
    const personalCalendarCreation =
      input.toolName === 'calendar.create_event' && args.account === 'personal';
    const invitationRsvp = input.toolName === 'gmail.send' && !!input.ctx.invitationRsvp;
    const householdHandoff = input.toolName === 'sms.send' && !!input.ctx.householdHandoff;
    const emailNeedsReview =
      input.toolName === 'gmail.send' &&
      (hasEmailBodyBinding(args) ||
        [input.ctx.ownerIntent?.ownerAuthoredText, input.args.body, args.body, args.subject].some(
          namesJobApplication,
        ));
    const policyAllows =
      !invitationRsvp &&
      !householdHandoff &&
      !emailNeedsReview &&
      !personalCalendarCreation &&
      policyMatch?.effect === 'allow' &&
      (registered.flags.blanketAllowIneligible !== true ||
        registered.flags.scopedAllowTemplates?.includes(policyMatch?.policy.templateKey ?? '') ===
          true);
    const explicitlyAllowedUnderTaint =
      policyAllows &&
      input.ctx.trust === 'owner' &&
      registered.flags.scopedAllowUnderTaintTemplates?.includes(
        policyMatch?.policy.templateKey ?? '',
      ) === true;
    const taintNeedsApproval =
      privilegedTaint &&
      !explicitlyAllowedUnderTaint &&
      !sourceRead &&
      // A tool whose only sink is the owner's own dashboard cannot exfiltrate or
      // reach a third party, so it stays autonomous under taint (D6). Every
      // other capability that could disclose data or act outward is gated.
      // Evaluated per call, because for some tools the property depends on the
      // arguments — an event with attendees mails them, one without does not.
      !ownerVisibleOnlyFor(registered.flags, args) &&
      (tool.acceptsUntrustedInput === false ||
        registered.flags.writesMemory === true ||
        registered.flags.networkEgress === true ||
        registered.flags.outwardFacing === true);
    // Provenance guard: a send to a recipient the owner/thread never provided
    // (and that is not a saved contact) is held for owner confirmation, so the
    // model cannot autonomously email or text a fabricated address. A matching
    // allow policy is recipient-specific, so it still wins. Never a hard block —
    // the owner approving the card IS the confirmation.
    const unverifiedRecipients =
      !policyAllows && RECIPIENT_TOOLS.has(input.toolName)
        ? await this.unverifiedRecipients(input.toolName, args, input.ctx)
        : [];
    const recipientUnverified = unverifiedRecipients.length > 0;
    const computedTier: RiskTier =
      emailNeedsReview ||
      householdHandoff ||
      (reviewOnlyPhoneProposal && !expectedPhoneCallOwnerActionGrant) ||
      invitationRsvp ||
      taintNeedsApproval
        ? 'approval'
        : policyAllows
          ? 'autonomous'
          : recipientUnverified
            ? 'approval'
            : baseTier;

    // Free-range grant: an owner-armed grant downgrades an otherwise
    // approval-gated call to autonomous, unless the call is on the hard floor
    // (memory write under taint, unverified recipient, or a floor-flagged
    // high-consequence tool). Policy denies already returned above, and budget
    // is still reserved on the autonomous path — both stay enforced.
    const grant = computedTier === 'approval' ? activeAutonomyGrant(input.task, Date.now()) : null;
    const grantApplied =
      !householdHandoff &&
      !emailNeedsReview &&
      !invitationRsvp &&
      !personalCalendarCreation &&
      !(reviewOnlyPhoneProposal && !expectedPhoneCallOwnerActionGrant) &&
      grant !== null &&
      !autonomyFloorBlocks({
        flags: registered.flags,
        tainted: input.ctx.tainted,
        recipientUnverified,
      });
    const tier: RiskTier = grantApplied ? 'autonomous' : computedTier;
    const expectedOwnerAutonomyGrant: ExpectedOwnerAutonomyGrantBinding | undefined =
      grantApplied && grant && input.task.trust === 'owner'
        ? { trust: 'owner', grant: structuredClone(grant) }
        : undefined;

    const decision = {
      riskTier: tier,
      reason: grantApplied
        ? `autonomous under your free-range grant (armed via ${grant?.grantedVia})`
        : taintNeedsApproval
          ? 'owner approval required because untrusted content entered this workflow'
          : policyAllows
            ? `allowed by policy ${policyMatch?.policy.templateKey}`
            : recipientUnverified
              ? `owner approval required: unverified recipient (${unverifiedRecipients.join(', ')}) — not in this conversation or your contacts`
              : sourceRead
                ? savedNewsRead
                  ? 'exact owner-approved saved news source'
                  : 'read of an unchanged URL returned by this owner-requested public search'
                : `tool default (${baseTier})`,
      policyId: policyMatch?.policy.id,
      policyVersion: policyMatch?.policy.version,
      plannerVersion: input.provenance.plannerVersion,
      promptVersion: input.provenance.promptVersion,
      model: input.provenance.model,
      modelToolCallId: input.modelToolCallId,
      ...(input.provenance.checklistCorrection
        ? { checklistCorrection: input.provenance.checklistCorrection }
        : {}),
      ...(input.provenance.checklistCancellation
        ? { checklistCancellation: input.provenance.checklistCancellation }
        : {}),
    };

    if (tier === 'approval') {
      if (savedNewsRead) return { kind: 'rejected', reason: 'Saved news tool requires approval' };
      return this.parkForApproval({ input, args, decision, registered });
    }

    // Rate limit (autonomous executions only — approvals are human-gated anyway)
    if (
      !(await this.executionRepository.underRateLimit(`tool:${input.toolName}`, input.toolName))
    ) {
      return { kind: 'rejected', reason: `rate limit exceeded for ${input.toolName}` };
    }

    // Cache
    const key = cacheKey(input.task.agentId, input.toolName, args);
    if (tool.cacheTtlSeconds && !savedNewsRead) {
      const hit = await this.executionRepository.cacheGet(key);
      if (hit) {
        const row = await this.executionRepository.cached({
          taskId: input.task.id,
          agentId: input.task.agentId,
          step: input.step,
          toolName: input.toolName,
          args,
          idempotencyKey: null,
          result: hit.result,
          decision: { ...decision, cached: true },
        });
        return {
          kind: 'executed',
          toolCallId: row.id,
          result: hit.result,
          cached: true,
        };
      }
    }

    return this.execute({
      input,
      args,
      decision,
      registered,
      expectedPolicyFingerprint,
      ...(expectedPhoneCallOwnerNumberGrant ? { expectedPhoneCallOwnerNumberGrant } : {}),
      ...(expectedPhoneCallOwnerActionGrant ? { expectedPhoneCallOwnerActionGrant } : {}),
      ...(expectedOwnerAutonomyGrant ? { expectedOwnerAutonomyGrant } : {}),
    });
  }

  /** Reserve a tool's declared cost estimate. null = tool has no estimate (nothing to reserve). */
  private async reserveForTool(
    registered: RegisteredTool,
    args: Record<string, unknown>,
    taskId: string,
  ): Promise<ToolReservation | null> {
    const estimate = registered.tool.estimateCost?.(args);
    if (!estimate) return null;
    const rate = await this.costRepository.getRate(estimate.rateKey);
    if (!rate) return null;
    const estimatedUsd = estimate.quantity * rate.unitPriceUsd;
    if (estimatedUsd <= 0) return null;
    const reservation = await this.costRepository.reserve({
      source: estimate.source,
      estimatedUsd,
      taskId,
      description: estimate.description ?? registered.tool.name,
    });
    return reservation.ok
      ? {
          ...reservation,
          estimatedUsd,
          quantity: estimate.quantity,
          unit: estimate.unit ?? rate.unit,
          unitPriceUsd: rate.unitPriceUsd,
          description: estimate.description ?? registered.tool.name,
          ...(estimate.evidence ? { evidence: estimate.evidence } : {}),
        }
      : reservation;
  }

  private async parkForApproval(opts: {
    input: DispatchInput;
    args: Record<string, unknown>;
    decision: Record<string, unknown>;
    registered: RegisteredTool;
  }): Promise<DispatchOutcome> {
    const { input, args, decision, registered } = opts;
    const summary =
      registered.tool.approvalSummary?.(args) ?? approvalFallbackSummary(input.toolName, args);

    const parked = await createApproval(this.approvalRepository, {
      taskId: input.task.id,
      step: input.step,
      toolName: input.toolName,
      args,
      decision,
      summary,
    });
    return { kind: 'awaiting_approval', ...parked };
  }

  private async execute(opts: {
    input: DispatchInput;
    args: Record<string, unknown>;
    decision: Record<string, unknown>;
    registered: RegisteredTool;
    expectedPolicyFingerprint: string;
    expectedPhoneCallOwnerNumberGrant?: ExpectedPhoneCallOwnerNumberGrantBinding;
    expectedPhoneCallOwnerActionGrant?: ExpectedOwnerCallActionGrantBinding;
    expectedOwnerAutonomyGrant?: ExpectedOwnerAutonomyGrantBinding;
  }): Promise<DispatchOutcome> {
    const {
      input,
      args,
      decision,
      registered,
      expectedPolicyFingerprint,
      expectedPhoneCallOwnerNumberGrant,
      expectedPhoneCallOwnerActionGrant,
      expectedOwnerAutonomyGrant,
    } = opts;
    const idempotencyKey = registered.tool.idempotencyKey?.(args, {
      ...input.ctx,
      operationId: input.modelToolCallId,
    });

    let resumableCall: { id: string } | undefined;
    // Crash-retry protection: if this exact side effect already succeeded,
    // return the recorded result instead of executing again.
    if (idempotencyKey) {
      const compactReceipt = await this.executionRepository.findReceiptByIdempotencyKey?.(
        input.task.agentId,
        input.task.id,
        idempotencyKey,
      );
      const prior = await this.executionRepository.findIdempotent(
        input.task.agentId,
        input.task.id,
        idempotencyKey,
      );
      if (compactReceipt && prior)
        return {
          kind: 'rejected',
          reason: 'conflicting live and compact tool receipts; refusing to replay the action',
        };
      if (compactReceipt && compactReceipt.toolName !== input.toolName)
        return {
          kind: 'rejected',
          reason: 'idempotency identity belongs to a different tool; refusing to replay it',
        };
      if (prior && prior.toolName !== input.toolName)
        return {
          kind: 'rejected',
          reason: 'idempotency identity belongs to a different tool; refusing to replay it',
        };
      let priorArgs: unknown = prior?.args;
      if (
        prior?.approvalId &&
        ownerExplicitlyProhibitsPrivateRead(input.toolName, input.ctx, registered.flags)
      ) {
        const loaded = await this.executionRepository.load(
          input.task.agentId,
          input.task.id,
          prior.id,
        );
        priorArgs =
          loaded &&
          loaded.task.id === input.task.id &&
          loaded.task.agentId === input.task.agentId &&
          loaded.toolCall.id === prior.id &&
          loaded.toolCall.toolName === input.toolName
            ? recordedReadArguments(loaded.toolCall, loaded.approval)
            : undefined;
      }
      if (
        (compactReceipt &&
          ownerExplicitlyProhibitsPrivateRead(input.toolName, input.ctx, registered.flags)) ||
        (prior &&
          ownerExplicitlyProhibitsPrivateRead(
            input.toolName,
            input.ctx,
            registered.flags,
            priorArgs,
          ))
      )
        return { kind: 'rejected', reason: readProhibitionReason(input.toolName) };
      if (
        registered.tool.transactionalOutcome &&
        (compactReceipt || (prior && !isDeepStrictEqual(prior.args, args)))
      )
        return { kind: 'rejected', reason: 'transactional call arguments cannot be verified' };
      if (compactReceipt) return compactRecordedOutcome(compactReceipt);
      if (prior?.status === 'succeeded') {
        return { kind: 'executed', toolCallId: prior.id, result: prior.result, cached: false };
      }
      if (prior?.status === 'executing' && registered.tool.transactionalOutcome) {
        // The adapter rechecks this row and the current task lease inside the
        // domain transaction. An executing row has no committed domain mutation.
        resumableCall = prior;
      } else if (prior?.status === 'executing') {
        return { kind: 'rejected', reason: 'identical call already executing' };
      } else if (prior) {
        return {
          kind: 'rejected',
          reason: `identical call is already recorded as ${prior.status}; refusing an ambiguous side-effect retry`,
        };
      }
    }

    // Reserve only after cache/idempotency shortcuts. A free replay must not
    // strand a budget hold until the stale-reservation sweeper runs.
    const reserved = await this.reserveForTool(registered, args, input.task.id);
    if (reserved && !reserved.ok) {
      return {
        kind: 'budget_blocked',
        reason: reserved.reason,
        resumeAt: reserved.resumeAt,
        budgetRetry: budgetRetry(reserved.budget),
      };
    }
    if (reserved?.ok) decision.reservationId = reserved.reservationId;

    const row =
      resumableCall ??
      (await this.executionRepository.start({
        agentId: input.task.agentId,
        taskId: input.task.id,
        step: input.step,
        toolName: input.toolName,
        args,
        idempotencyKey: idempotencyKey ?? null,
        decision,
        expectedPolicyFingerprint,
        ...(expectedPhoneCallOwnerNumberGrant ? { expectedPhoneCallOwnerNumberGrant } : {}),
        ...(expectedPhoneCallOwnerActionGrant ? { expectedPhoneCallOwnerActionGrant } : {}),
        ...(expectedOwnerAutonomyGrant ? { expectedOwnerAutonomyGrant } : {}),
      }));
    if (!row) {
      // lost an idempotency race to a concurrent executor
      if (reserved?.ok) await this.costRepository.release(reserved.reservationId).catch(() => {});
      return {
        kind: 'rejected',
        reason: 'autonomous authorization changed or identical call is already in flight',
      };
    }

    // Cancellation or lease replacement can commit after the durable call
    // row is created but before this worker enters the tool. Re-read the
    // owner-linked task at that boundary; the initial dispatch snapshot is
    // not enough authority to start an effect.
    let beforeExecution: Awaited<ReturnType<ToolExecutionRepository['load']>>;
    try {
      beforeExecution = await this.executionRepository.load(
        input.task.agentId,
        input.task.id,
        row.id,
      );
    } catch {
      if (reserved?.ok) await this.costRepository.release(reserved.reservationId).catch(() => {});
      return {
        kind: 'rejected',
        reason: 'task authority could not be confirmed; tool was not invoked',
      };
    }
    const taskAuthorityIntact =
      beforeExecution?.task.id === input.task.id &&
      beforeExecution.task.agentId === input.task.agentId &&
      beforeExecution.task.status === 'running' &&
      beforeExecution.task.leaseToken === input.task.leaseToken;
    if (input.ctx.signal.aborted || !taskAuthorityIntact) {
      const error = input.ctx.signal.aborted
        ? 'task was cancelled before tool execution'
        : 'task was cancelled or its lease changed before tool execution';
      if (registered.tool.transactionalOutcome) return { kind: 'rejected', reason: error };
      const persisted = await this.executionRepository.outcome({
        agentId: input.task.agentId,
        taskId: input.task.id,
        toolCallId: row.id,
        status: 'failed',
        fromStatus: 'executing',
        error,
      });
      if (reserved?.ok) await this.costRepository.release(reserved.reservationId).catch(() => {});
      return {
        kind: 'rejected',
        reason: persisted ? error : 'tool claim was lost before invocation; retry suppressed',
      };
    }

    let providerCompleted = false;
    let completedResult: unknown;
    try {
      const assertSavedNewsCurrent = async () => {
        if (input.ctx.savedNewsSearchRead && !(await savedNewsSearchIsCurrent(input)))
          throw new Error('Saved news source authorization is no longer current');
      };
      if (input.ctx.savedNewsSearchRead) await assertSavedNewsCurrent();
      // The span brackets only the provider call itself — risk gating, budget
      // reservation, and ledger writes are the dispatcher's own fast work.
      const result = await withSpan(
        'tool.execute',
        {
          tool: input.toolName,
          taskId: input.task.id,
          step: input.step,
          trust: input.ctx.trust,
        },
        async () =>
          registered.tool.execute(
            args,
            this.executionContext(
              {
                ...input.ctx,
                ...(expectedPhoneCallOwnerActionGrant
                  ? {
                      ownerCallGrantCostUsdMicros:
                        expectedPhoneCallOwnerActionGrant.estimatedCostUsdMicros,
                    }
                  : {}),
              },
              row.id,
              input.toolName,
              input.modelToolCallId,
              input.task.leaseToken,
            ),
          ),
      );
      if (input.ctx.savedNewsSearchRead) await assertSavedNewsCurrent();
      if (registered.tool.transactionalOutcome) {
        const persisted = await this.executionRepository.load(
          input.task.agentId,
          input.task.id,
          row.id,
        );
        if (!persisted) throw new Error('Transactional call receipt lookup failed');
        if (persisted.toolCall.status === 'succeeded') {
          if (
            persisted.toolCall.toolName !== input.toolName ||
            !isDeepStrictEqual(persisted.toolCall.args, args) ||
            !isDeepStrictEqual(persisted.toolCall.result, result)
          )
            throw new Error('Transactional call receipt does not match the admitted operation');
          return {
            kind: 'executed',
            toolCallId: row.id,
            result: persisted.toolCall.result,
            cached: false,
          };
        }
        if (
          persisted.toolCall.status !== 'executing' ||
          result === null ||
          typeof result !== 'object' ||
          !('ok' in result) ||
          result.ok !== false
        )
          throw new Error('Transactional call did not commit its receipt');
      }
      completedResult = result;
      providerCompleted = true;
      if (reserved?.ok && !isJobPending(result)) {
        await this.costRepository
          .reconcile(
            reserved.reservationId,
            reconciledToolCost(registered, args, result, reserved, row.id),
          )
          .catch(() => {});
      }
      const persisted = await this.executionRepository.outcome({
        agentId: input.task.agentId,
        taskId: input.task.id,
        toolCallId: row.id,
        status: 'succeeded',
        fromStatus: 'executing',
        ...(isJobPending(result) ? {} : { result: result ?? null }),
      });
      if (!persisted)
        return {
          kind: 'rejected',
          reason: 'tool success could not be persisted; retry suppressed',
        };

      if (registered.tool.cacheTtlSeconds && !input.ctx.savedNewsSearchRead) {
        await this.executionRepository.cachePut({
          cacheKey: cacheKey(input.task.agentId, input.toolName, args),
          toolName: input.toolName,
          result: result ?? null,
          expiresAt: new Date(Date.now() + registered.tool.cacheTtlSeconds * 1000),
        });
      }

      return { kind: 'executed', toolCallId: row.id, result, cached: false };
    } catch (err) {
      // Keep the checkpointed call pending for the executor's bounded retry.
      // The transactional adapter either committed its receipt with the write or
      // rolled back both. The same pending call can safely reconcile or resume.
      if (registered.tool.transactionalOutcome) throw err;
      if (providerCompleted) {
        if (reserved?.ok)
          await this.costRepository
            .reconcile(
              reserved.reservationId,
              reconciledToolCost(
                registered,
                args,
                completedResult,
                reserved,
                row.id,
                ' (persistence outcome unknown)',
              ),
            )
            .catch(() => {});
        return {
          kind: 'rejected',
          reason: 'provider completed but outcome persistence failed; retry suppressed',
        };
      }
      if (
        isAmbiguousTwilioDeliveryError(err) ||
        isAmbiguousGoogleMutationError(err) ||
        isAmbiguousMcpMutationError(err) ||
        err instanceof PartialGoogleArtifactError
      ) {
        const result = {
          deliveryStatus: 'unknown',
          ...(err instanceof PartialGoogleArtifactError
            ? { externalEffect: err.progress, partialCompletion: true }
            : {}),
          ...(err instanceof PartialGoogleArtifactError && err.progress.kind === 'calendar_event'
            ? {
                reconciliation: {
                  toolName: 'calendar.reconcile_event_creation',
                  taskId: input.task.id,
                  toolCallId: row.id,
                },
              }
            : {}),
          retrySuppressed: true,
          note: 'The provider may have accepted this mutation; do not retry automatically.',
          ...(reserved?.ok && reserved.evidence?.sms
            ? { smsAccounting: reserved.evidence.sms }
            : {}),
        };
        if (reserved?.ok) {
          await this.costRepository
            .reconcile(reserved.reservationId, {
              usd: reserved.estimatedUsd,
              quantity: reserved.quantity,
              unit: reserved.unit,
              unitPriceUsd: reserved.unitPriceUsd,
              evidence: reserved.evidence,
              toolCallId: row.id,
              description: `${reserved.description} (delivery outcome unknown)`,
            })
            .catch((error) => console.error('ambiguous tool cost reconciliation failed', error));
        }
        const persisted = await this.executionRepository.outcome({
          agentId: input.task.agentId,
          taskId: input.task.id,
          toolCallId: row.id,
          status: 'succeeded',
          fromStatus: 'executing',
          result,
        });
        if (!persisted)
          return {
            kind: 'rejected',
            reason: 'ambiguous delivery state could not be persisted; retry suppressed',
          };
        return { kind: 'executed', toolCallId: row.id, result, cached: false };
      }

      // A definitive rejection means the reserved work never happened.
      const reservationId = (decision as Record<string, unknown>).reservationId;
      if (typeof reservationId === 'string') {
        await this.costRepository.release(reservationId).catch(() => {});
      }
      const persisted = await this.executionRepository.outcome({
        agentId: input.task.agentId,
        taskId: input.task.id,
        toolCallId: row.id,
        status: 'failed',
        fromStatus: 'executing',
        error: String(err).slice(0, 2000),
      });
      if (!persisted)
        return {
          kind: 'rejected',
          reason: 'tool failure could not be persisted; retry suppressed',
        };
      return { kind: 'rejected', reason: `execution failed: ${String(err).slice(0, 500)}` };
    }
  }

  private executionContext(
    ctx: ToolContext,
    dbToolCallId: string,
    toolName: string,
    modelToolCallId?: string,
    taskLeaseToken?: string | null,
  ): ToolContext {
    return {
      ...ctx,
      taskLeaseToken,
      operationId: modelToolCallId ?? dbToolCallId,
      checkpointExternalEffect: async (progress) => {
        const current = await this.executionRepository.load(ctx.agentId, ctx.taskId, dbToolCallId);
        if (!current || !this.executionRepository.checkpointExternalEffect)
          throw new Error('External effect checkpoint is unavailable');
        const payloadDigest = createHash('sha256')
          .update(JSON.stringify(current.toolCall.args))
          .digest('hex');
        const saved = await this.executionRepository.checkpointExternalEffect({
          agentId: ctx.agentId,
          taskId: ctx.taskId,
          toolCallId: dbToolCallId,
          progress: { ...progress, payloadDigest },
        });
        if (!saved) throw new Error('External effect checkpoint lost its execution fence');
      },
      execution: {
        dbToolCallId,
        modelToolCallId: modelToolCallId ?? '',
        toolName,
      },
    };
  }
}
