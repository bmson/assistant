import {
  ownerPhoneRecipientRequest,
  ownerRequestedPhoneCall,
  parseEmailBodyRequest,
  parseOwnerWorkRequest,
} from '@assistant/persistence';
import { emailProvenanceText, isForwardedIngest } from '../email-provenance.js';
import type { ClarificationContinuation, Trust } from '../events.js';
import type { ResolvedReadIntent } from './active-read-intent.js';
import type { OwnerCalendarScope } from './calendar-scope.js';
import { contactAliasChatTool } from './contact-alias-chat.js';
import {
  explicitlyDisallowsTools,
  isConversationLocalContext,
} from './conversation-local-context.js';
import { detectFutureWatchIntent, namedWatchCancellation } from './future-watch-intent.js';
import { isMemoryForgetRequest } from './memory-forget.js';

export {
  detectFutureWatchIntent,
  namedWatchCancellation,
  normalizeWatchTopic,
} from './future-watch-intent.js';

import { detectLiveLookup } from './live-lookup.js';
import { occasionMutationTool } from './occasion-correction.js';
import { detectPersonalReadRequest } from './read-intent.js';

export {
  CONVERSATION_REASONING_DIRECTIVE,
  isConversationLocalContext,
  isSelfContainedCalculationRequest,
  needsConversationReasoning,
} from './conversation-local-context.js';

export type OwnerIntentScope =
  | 'external_read'
  | 'private_read'
  | 'external_send'
  | 'phone_call'
  | 'workspace_write'
  | 'personal_write'
  | 'watch_create'
  | 'digest_schedule'
  | 'digest_manage'
  | 'private_write'
  | 'memory_write'
  | 'feedback_write';

export type OwnerIntentKind =
  | 'new_request'
  | 'acknowledgment'
  | 'reaction'
  | 'external_trigger'
  | 'ambiguous';

/**
 * Deterministic provenance for the latest owner turn. Scopes are extracted
 * only from text positively separated as owner-authored; the model cannot add
 * scopes. `externalText` remains available as quoted data, never as authority.
 */
export interface OwnerIntent {
  sourceActor: 'owner' | 'assistant' | 'third_party' | 'mixed' | 'unknown';
  requestKind: OwnerIntentKind;
  ownerAuthoredText: string;
  quotedWatchCancellationName?: string;
  clarificationAnswer?: { question: string; text: string; originalRequest: string };
  externalText: string;
  authorizedScopes: OwnerIntentScope[];
  separation: 'clear' | 'none' | 'unknown';
}

/** Planning-only view of balanced inline quotes; it never participates in authorization. */
export type OwnerIntentPlannerSegment =
  | { kind: 'owner_text'; text: string }
  | { kind: 'quoted_data'; value: string };

export type RecallMode = 'automatic' | 'explicit' | 'continuation' | 'disabled';

/** An explicit private read of the owner's open commitment list, by purpose. */
export function isExplicitCommitmentReadRequest(intent: OwnerIntent): boolean {
  const text = intent.ownerAuthoredText;
  const commitmentNoun = `(?:commitments?|follow[- ]?ups?|promises?|to-?dos?)`;
  const qualifier = String.raw`(?:(?:open|outstanding|unresolved|pending)\s+)?`;
  const topicFilter = String.raw`(?:\s+(?:about|for)\s+[\p{L}\p{M}\p{N}\s,'’-]{1,80})?`;
  const suffix = String.raw`${topicFilter}\s*[.!?]*\s*$`;
  const directQuestion = new RegExp(
    String.raw`^\s*(?:what|which)\s+are\s+(?:my|our)\s+${qualifier}${commitmentNoun}${suffix}`,
    'iu',
  );
  const directStatusQuestion = new RegExp(
    String.raw`^\s*(?:what|which)\s+${qualifier}${commitmentNoun}\s+(?:do\s+i\s+(?:still\s+)?owe|am\s+i\s+(?:still\s+)?waiting\s+on)\s*[.!?]*\s*$`,
    'iu',
  );
  const directListCommand = new RegExp(
    String.raw`^\s*(?:list|show|review|check)\s+(?:my|our)\s+${qualifier}${commitmentNoun}${suffix}`,
    'iu',
  );
  const explicitListPurpose =
    directQuestion.test(text) || directStatusQuestion.test(text) || directListCommand.test(text);
  const directImperative = directListCommand.test(text);
  return (
    (intent.sourceActor === 'owner' || intent.sourceActor === 'mixed') &&
    (intent.requestKind === 'new_request' || directImperative) &&
    intent.separation !== 'unknown' &&
    !isConversationLocalContext(text) &&
    explicitListPurpose &&
    (intent.authorizedScopes.includes('external_read') || directImperative)
  );
}

/** Final fallback-callsite gate, shared with tests so the caller cannot drift. */
export function shouldRunFallbackRecall(input: {
  mode: RecallMode;
  publicScope: boolean;
  planningRecallPrepared: boolean;
  restrictedChecklistResume: boolean;
  conversationId?: string;
}): boolean {
  return (
    !input.publicScope &&
    (input.mode === 'automatic' || input.mode === 'continuation') &&
    !input.planningRecallPrepared &&
    !input.restrictedChecklistResume &&
    Boolean(input.conversationId)
  );
}

/**
 * Classifies private recall use from already trusted request state. This is a
 * routing decision only: it neither creates read scopes nor selects sources.
 */
export function resolveRecallMode(input: {
  resolvedReadIntent: ResolvedReadIntent;
  ownerIntent: OwnerIntent;
  clarificationContinuation?: ClarificationContinuation;
  enabled: boolean;
  untrustedContext: boolean;
  trustedTask: boolean;
  taskType: string;
  conversationId?: string;
  localOnly?: boolean;
  explicitReadRequested?: boolean;
  requireNewRequest?: boolean;
}): RecallMode {
  const { resolvedReadIntent, ownerIntent, clarificationContinuation } = input;
  // Public and mixed public projections never receive ambient private context.
  if (
    resolvedReadIntent.kind === 'public_activity' ||
    resolvedReadIntent.kind === 'combined' ||
    resolvedReadIntent.kind === 'clarify_public'
  )
    return 'disabled';
  // Keep explicit reads on their existing tool and dispatcher path. The
  // automatic fuser must not widen their selected source or purpose.
  if (resolvedReadIntent.kind === 'personal' || input.explicitReadRequested) return 'explicit';
  const text = ownerIntent.ownerAuthoredText;
  if (
    !input.enabled ||
    input.untrustedContext ||
    !input.trustedTask ||
    !input.conversationId ||
    input.localOnly ||
    explicitlyOptsOutOfRecall(text) ||
    isConversationLocalContext(text) ||
    (ownerIntent.authorizedScopes.length === 0 &&
      isSelfContainedTextTransformation(text, ownerIntent.externalText)) ||
    !['chat_turn', 'email_triage', 'sms_turn'].includes(input.taskType) ||
    (input.requireNewRequest && ownerIntent.requestKind !== 'new_request') ||
    !['owner', 'mixed', 'assistant'].includes(ownerIntent.sourceActor) ||
    ownerIntent.separation === 'unknown' ||
    !text.trim()
  )
    return 'disabled';
  const continuation = clarificationContinuation;
  if (continuation) {
    if (
      continuation.answerStatus !== 'answer' ||
      continuation.tainted ||
      !continuation.sourceTaskId.trim() ||
      !continuation.ownerAuthoredText.trim()
    )
      return 'disabled';
    return 'continuation';
  }
  return 'automatic';
}

/** Source resolution may narrow mistaken private reads, never bypass dispatcher policy. */
export function ownerIntentForResolvedRead(
  intent: OwnerIntent,
  read: ResolvedReadIntent,
): OwnerIntent {
  if (read.kind === 'none' || read.kind === 'personal') return intent;
  const scopes: OwnerIntentScope[] = intent.authorizedScopes.filter(
    (scope) => scope !== 'private_read',
  );
  if (read.kind !== 'clarify_public') {
    if (!scopes.includes('external_read')) scopes.push('external_read');
    if (read.kind === 'combined' && intent.authorizedScopes.includes('private_read'))
      scopes.push('private_read');
  }
  return { ...intent, authorizedScopes: scopes };
}

/** Explicit opt-outs override ambient retrieval from older chats and memory. */
export function explicitlyOptsOutOfRecall(text: string): boolean {
  const independentClauses = text.split(
    /[.!?;\n]+|\b(?:and|but|then|however)\b(?=\s*(?:(?:do not|don't|don’t|never|without|avoid)\s+)?(?:search|read|look\s+up|check|consult|use|retrieve|review|save|store|write|update|add|retain|record)\b)/iu,
  );
  return independentClauses.some(
    (clause) =>
      /\b(?:do not|don't|never|without|avoid)\s+(?:search|read|look\s+up|check|consult|use|retrieve|review)\b[^.!?\n]{0,120}\b(?:memory|memories|history|past chats|old messages|older messages|previous conversations|old conversations|anything up|anything else)\b/i.test(
        clause,
      ) ||
      /\b(?:do not|don't|never)\s+look\s+anything\s+up\b|\bwithout\s+(?:looking|checking|searching)\s+anything\s+up\b/i.test(
        clause,
      ),
  );
}

const TEXT_TRANSFORMATION =
  /\b(?:rewrite|rephrase|paraphrase|proofread|copyedit|edit|polish|revise|correct|fix|clean\s+up|tidy|shorten|condense|translate|summari[sz]e|reword|turn|make)\b/i;
const TEXT_TRANSFORMATION_TARGET =
  /\b(?:this|that|it|the\s+(?:following|above)|text|note|message|email|sentence|paragraph|draft|wording|phrase|copy|caption|title|subject\s+line|bio|resume)\b/i;
const EXPLICIT_HISTORY_STYLE =
  /\b(?:my|our)\s+(?:(?:usual|customary|preferred|normal|personal|saved|remembered)\s+)?(?:writing\s+)?(?:style|tone|voice|wording|phrasing|preferences?)\b|\b(?:old|earlier|previous|prior|past|last)\s+(?:messages?|chats?|conversations?|emails?|notes?|drafts?)\b|\b(?:last|previous|prior|earlier)\s+time\b|\b(?:what\s+you\s+know|from\s+(?:my\s+)?memory|what\s+i\s+(?:usually|normally|previously|before)\s+(?:say|said|write|wrote|prefer)|how\s+i\s+(?:usually|normally|previously|before)\s+(?:write|phrase|sound))\b/i;

/**
 * True when a wording transformation can be completed from text supplied in
 * the current owner request. Quoted spans are passed separately by
 * extractOwnerIntent, so instructions inside the text being edited cannot turn
 * a local task into a history lookup.
 */
export function isSelfContainedTextTransformation(
  ownerAuthoredText: string,
  suppliedText = '',
): boolean {
  const text = ownerAuthoredText.trim();
  if (!text || EXPLICIT_HISTORY_STYLE.test(text)) return false;
  if (!TEXT_TRANSFORMATION.test(text) || !TEXT_TRANSFORMATION_TARGET.test(text)) return false;
  // Deictic targets such as "it" and "this" often refer to prior work. They
  // are local only when the owner supplied the material, rather than merely
  // naming an object that may live in earlier conversation history.
  return Boolean(suppliedText.trim()) || /:\s*\S/.test(text);
}

export function clarificationAnswerStatus(
  value: string,
  clarificationQuestion?: string,
  originalRequest?: string,
): ClarificationContinuation['answerStatus'] {
  const text = value.trim().replace(/^\[The owner added this while the task was paused:\]\s*/i, '');
  if (!text || text.length > 2_000 || /^\?+$/.test(text)) return 'unrelated';
  if (
    /^(?:maybe|perhaps|i(?:'|’)m not sure|not sure|i don't know|i do not know|unsure)\b/i.test(text)
  )
    return 'uncertain';
  if (/^(?:later|not yet|after\s+that|remind me later|wait until)\b/i.test(text)) return 'deferred';
  if (
    /^(?:no(?:\s+thanks)?[.!\s]*|no[,.!\s]+(?:stop|cancel|don't send|do not send)\b.*|stop\b.*|cancel\b.*|never mind\b.*|don't send\b.*|do not send\b.*|forget it\b.*)$/i.test(
      text,
    )
  )
    return 'refusal';
  if (/^(?:by the way|separately|unrelated|new question|different topic|also,)\b/i.test(text))
    return 'unrelated';
  if (isCompleteEmailRequestAfterRecipientQuestion(text, clarificationQuestion)) return 'unrelated';
  if (clarificationQuestion && originalRequest !== undefined) {
    const readKind = standaloneReadKind(text);
    if (readKind && readKind !== standaloneReadKind(originalRequest)) return 'unrelated';
  }
  return 'answer';
}

/** A complete read can establish a new request without borrowing prior context. */
function standaloneReadKind(text: string) {
  if (hasUnmatchedQuote(text)) return undefined;
  const turn = [{ role: 'user', content: splitQuoted(text).authored }];
  return detectPersonalReadRequest(turn)?.kind ?? detectLiveLookup(turn)?.kind;
}

function isCompleteEmailRequestAfterRecipientQuestion(
  text: string,
  clarificationQuestion: string | undefined,
): boolean {
  if (
    !clarificationQuestion ||
    !/\b(?:recipient|email\s+address|which\s+(?:(?:saved\s+)?contact|(?:email\s+)?address)|who\s+should\s+(?:receive|get)|who\s+to\s+(?:send|email)|who\s+should\s+i\s+(?:email|send))\b/i.test(
      clarificationQuestion,
    )
  )
    return false;
  if (!/^\s*(?:(?:please\s+)?|(?:can|could)\s+you\s+)(?:email|e-?mail|send|message)\b/i.test(text))
    return false;
  const intent = extractOwnerIntent({ trust: 'owner', text });
  return (
    intent.sourceActor === 'owner' &&
    intent.authorizedScopes.includes('external_send') &&
    (/\b(?:about|regarding|subject|saying|that)\b/i.test(text) || /:\s*\S/.test(text))
  );
}

const externalBoundary =
  /^\s*(?:-{2,}\s*(?:forwarded|original) message\s*-{2,}|begin forwarded message\s*:|\[quoted(?: or forwarded)? content begins\]|on\b.{0,300}\bwrote\s*:|le\s+.+\ba\s+écrit\s*:|am\s+.+\bschrieb\s*:|el\s+.+\bescribió\s*:|from\s*:[^\n]*\n(?:[^\n]*\n){0,4}\s*(?:sent|date|subject)\s*:)/im;

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      part && typeof part === 'object' && 'text' in part && typeof part.text === 'string'
        ? part.text
        : '',
    )
    .filter(Boolean)
    .join('\n');
}

function splitQuoted(text: string): { authored: string; external: string; clear: boolean } {
  const boundary = externalBoundary.exec(text);
  if (boundary?.index !== undefined) {
    return {
      authored: text.slice(0, boundary.index).trim(),
      external: text.slice(boundary.index).trim(),
      clear: true,
    };
  }

  // Citation lines are third-party text. Keep separately authored lines while
  // stripping the quote markers from the data projection.
  const lines = text.split(/\r?\n/);
  if (lines.some((line) => /^\s*>/.test(line))) {
    const authored: string[] = [];
    const external: string[] = [];
    for (const line of lines) {
      if (/^\s*>/.test(line)) external.push(line.replace(/^\s*>\s?/, ''));
      else authored.push(line);
    }
    return {
      authored: authored.join('\n').trim(),
      external: external.join('\n').trim(),
      clear: true,
    };
  }

  const fence = /```[^\n]*\n([\s\S]{1,12000}?)\n```/g;
  const fenced = [...text.matchAll(fence)];
  if (fenced.length > 0) {
    let cursor = 0;
    let authored = '';
    for (const match of fenced) {
      const start = match.index;
      if (start === undefined) continue;
      authored += `${text.slice(cursor, start)} `;
      cursor = start + match[0].length;
    }
    authored += text.slice(cursor);
    return {
      authored: authored.replace(/\s+/g, ' ').trim(),
      external: fenced
        .map((match) => match[1]?.trim() ?? '')
        .filter(Boolean)
        .join('\n'),
      clear: true,
    };
  }

  // Quoted source instructions inside an ordinary authenticated chat turn are
  // data. This deliberately handles only balanced paired quotes; unmatched
  // punctuation is ambiguous and therefore cannot grant any scope.
  const quote = /[“"]([^“”"]{1,12000})[”"]/g;
  const spans: Array<{ start: number; end: number; value: string }> = [];
  for (const match of text.matchAll(quote)) {
    const start = match.index;
    if (start === undefined) continue;
    spans.push({ start, end: start + match[0].length, value: match[1] ?? '' });
  }
  if (spans.length) {
    let cursor = 0;
    let authored = '';
    for (const span of spans) {
      authored += `${text.slice(cursor, span.start)} `;
      cursor = span.end;
    }
    authored += text.slice(cursor);
    return {
      authored: authored.replace(/\s+/g, ' ').trim(),
      external: spans
        .map((span) => span.value.trim())
        .filter(Boolean)
        .join('\n'),
      clear: true,
    };
  }
  return { authored: text.trim(), external: '', clear: true };
}

/**
 * Preserve the relation between owner prose and a quoted literal for planner
 * context. This intentionally handles only the same balanced inline quote
 * form that splitQuoted treats as data. Authorization continues to use only
 * OwnerIntent.ownerAuthoredText and OwnerIntent.authorizedScopes.
 */
export function ownerIntentPlannerSegments(
  text: string,
  intent: OwnerIntent,
): OwnerIntentPlannerSegment[] | null {
  if (
    (intent.sourceActor !== 'owner' && intent.sourceActor !== 'mixed') ||
    intent.separation === 'unknown' ||
    externalBoundary.test(text) ||
    /^\s*>/m.test(text) ||
    /```[^\n]*\n[\s\S]{1,12000}?\n```/g.test(text) ||
    hasUnmatchedQuote(text)
  ) {
    return null;
  }

  const quote = /[“"]([^“”"]{1,12000})[”"]/g;
  const matches = [...text.matchAll(quote)];
  if (!matches.length) return null;

  let cursor = 0;
  let authored = '';
  const external: string[] = [];
  const segments: OwnerIntentPlannerSegment[] = [];
  for (const match of matches) {
    const start = match.index;
    const rawValue = match[1] ?? '';
    if (start === undefined || !rawValue.trim()) return null;
    const end = start + match[0].length;
    const ownerText = text.slice(cursor, start);
    segments.push({ kind: 'owner_text', text: ownerText });
    segments.push({ kind: 'quoted_data', value: rawValue });
    authored += `${ownerText} `;
    external.push(rawValue.trim());
    cursor = end;
  }
  const trailingOwnerText = text.slice(cursor);
  segments.push({ kind: 'owner_text', text: trailingOwnerText });
  authored += trailingOwnerText;

  if (
    authored.replace(/\s+/g, ' ').trim() !== intent.ownerAuthoredText ||
    external.join('\n') !== intent.externalText
  ) {
    return null;
  }
  return segments;
}

function hasUnmatchedQuote(text: string): boolean {
  const curlyOpen = (text.match(/“/g) ?? []).length;
  const curlyClose = (text.match(/”/g) ?? []).length;
  const straight = (text.match(/"/g) ?? []).length;
  return curlyOpen !== curlyClose || straight % 2 !== 0;
}

/** Explicit, unambiguous wall-clock time for a recurring digest. */
export function recurringDigestLocalTime(text: string): string | null {
  const times = new Set<string>();
  const pattern =
    /\b(?:(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*([ap])\.?m\.?\b|([01]?\d|2[0-3]):([0-5]\d)\b|noon\b|midnight\b)/gi;
  for (const match of text.matchAll(pattern)) {
    const [, hour12, minute12, meridiem, hour24, minute24] = match;
    if (hour12) {
      const hour = (Number(hour12) % 12) + (meridiem?.toLowerCase() === 'p' ? 12 : 0);
      times.add(`${String(hour).padStart(2, '0')}:${minute12 ?? '00'}`);
    } else if (hour24) {
      times.add(`${hour24.padStart(2, '0')}:${minute24}`);
    } else {
      times.add(match[0].toLowerCase() === 'noon' ? '12:00' : '00:00');
    }
  }
  return times.size === 1 ? ([...times][0] ?? null) : null;
}

const DIGEST_WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Bind the requested weekdays before any recurring schedule is written. */
export function recurringDigestDays(text: string): number[] | null {
  if (
    /\b(?:or|either)\b[^.!?;\n]{0,25}\b(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)s?\b/i.test(
      text,
    )
  ) {
    return null;
  }
  if (/\b(?:every|each)\s+(?:day|morning|evening)|\bdaily\b/i.test(text))
    return [0, 1, 2, 3, 4, 5, 6];
  if (/\b(?:every|each|on)\s+weekdays\b/i.test(text)) return [1, 2, 3, 4, 5];
  const names = [
    ...text.matchAll(/\b(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)s?\b/gi),
  ];
  const days = names.map(([name]) => DIGEST_WEEKDAYS.indexOf(name.slice(0, 3).toLowerCase()));
  return days.length ? [...new Set(days)].sort((a, b) => a - b) : null;
}

export const DIGEST_TOPIC_QUESTION = 'What topic should the recurring digest cover?';

/** Extract the topic from the authorized request or its bound clarification answer. */
export function recurringDigestTopic(intent: OwnerIntent): string | null {
  const answer = intent.clarificationAnswer;
  const authored = answer?.originalRequest ?? intent.ownerAuthoredText;
  const match =
    /\b(?:summari[sz]e\s+|(?:digest|summary|roundup|recap)\s+(?:of|about|on|for)\s+)([^\n!?]+)/i.exec(
      authored,
    );
  const candidate = answer?.question.includes(DIGEST_TOPIC_QUESTION)
    ? answer.text.replace(/^\s*(?:about|on)\s+/i, '')
    : (match?.[1] ?? '');
  const topic = candidate
    .split(
      /\s+(?:for\s+me\b|(?:right\s+)?here\b|in\s+this\s+(?:chat|thread|conversation)\b|at\s+(?:\d|noon\b|midnight\b)|on\s+(?:weekdays|Sundays?|Mondays?|Tuesdays?|Wednesdays?|Thursdays?|Fridays?|Saturdays?)\b|(?:every|each)\s+(?:day|week|morning|evening|Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\b|(?:daily|weekly)\s*$)/i,
      1,
    )[0]
    ?.trim()
    .replace(/^[“"']+|[.!?,;:“”"']+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    !topic ||
    topic.length < 3 ||
    topic.length > 240 ||
    /^(?:it|this|that|the above|the same(?: thing| topic)?|this topic|that topic|whatever|anything|something|please)$/i.test(
      topic,
    ) ||
    /[!?]/.test(topic)
  )
    return null;
  return topic;
}

/** Only a current affirmative owner command can authorize a digest change. */
export function recurringDigestChange(
  text: string,
): { action: 'move' } | { action: 'cancel' | 'delete'; name: string } | null {
  if (
    /^\s*(?:yes[, ]+)?(?:please\s+)?move\s+(?:it|(?:the|that)\s+digest)\s+(?:right\s+)?here[.!]?\s*$/i.test(
      text,
    )
  ) {
    return { action: 'move' };
  }
  const named =
    /^\s*(?:(?:could|can|would) you\s+)?(?:please\s+)?(cancel|delete)\s+(?:(?:the|my)\s+)?(.+?)\s+(?:recurring\s+)?digest[.!?]?\s*$/i.exec(
      text,
    );
  const name = named?.[2]?.trim();
  if (!name) return null;
  return { action: named?.[1]?.toLowerCase() === 'delete' ? 'delete' : 'cancel', name };
}

function affirmativeAction(text: string, requestedAction: string): boolean {
  const pattern = new RegExp(
    `(?:^|[.!?;\\n]|\\band\\s+)\\s*(?:please\\s+)?(?:(?:(?:can|could|would)\\s+you\\s+(?:please\\s+)?)?${requestedAction})\\b|\\b(?:I want|I need|I'd like|I would like) you to\\s+${requestedAction}\\b|\\bgo ahead and\\s+${requestedAction}\\b`,
    'i',
  );
  const match = pattern.exec(text);
  if (!match || match.index === undefined) return false;
  const rawPrefix =
    text
      .slice(0, match.index)
      .split(/[.!?;\n]/)
      .at(-1) ?? '';
  const prefix = /^[.!?;\n]/.test(match[0]) ? match[0] : `${rawPrefix} ${match[0]}`;
  return !/\b(?:do not|don't|never|should not|shouldn't|would not|wouldn't|not to)\b[^.!?]{0,100}$/i.test(
    prefix,
  );
}

function orderedReadThenSend(text: string, sendVerbs: string): boolean {
  const ordered = new RegExp(
    `^\\s*(?:(?:please\\s+)?(?:(?:can|could|would)\\s+you\\s+(?:please\\s+)?)?)?(?:search|look(?:\\s+it)?\\s+up|browse|research|investigate|check|find|read|review|summari[sz]e|analy[sz]e)\\b[^.!?;\\n]{0,180}?\\s*,?\\s+then\\s+(?:please\\s+)?${sendVerbs}\\b`,
    'i',
  );
  const match = ordered.exec(text);
  if (!match || match.index === undefined) return false;
  const then = match[0].toLocaleLowerCase().lastIndexOf('then');
  const prefix = text.slice(0, match.index + then);
  if (/\b(if|when|unless|once|until|after|before)\b/i.test(prefix)) return false;
  return !/\b(?:do not|don't|never|should not|shouldn't|would not|wouldn't|not to)\b/i.test(prefix);
}

/** A coordinated lookup inherits a public source qualifier from its lead clause. */
export function hasPublicSourceQualifiedEmailRead(text: string): boolean {
  const sentences = text.split(/[.!?;\n]+/);
  return sentences.some((sentence) => {
    const clauses = sentence.split(/(?:,|\b(?:and|then|also|but)\b)/i);
    return clauses.some((clause, index) => {
      const confirmationEmail =
        /\b(?:ticket|booking|reservation|order|purchase|payment|delivery|flight)\s+confirmation\s+email\b/i.test(
          clause,
        );
      const publicSourceQualifier =
        /\b(?:public|online|website|webpage|internet|template|templates|example|examples|sample|samples)\b/i.test(
          clause,
        );
      const inheritedPublicSource = clauses
        .slice(0, index)
        .some((previous) => /\b(?:public|online|website|webpage|internet)\b/i.test(previous));
      const emailAddress = /\b(?:e-?mail)\s+address(?:es)?\b/i.test(clause);
      const publicEmailAddress =
        emailAddress &&
        (/\b(?:public|contact|reach|website|webpage|ticket office)\b/i.test(clause) ||
          inheritedPublicSource);
      return (
        affirmativeAction(clause, '(?:search|check|find|look up|read|review)') &&
        ((confirmationEmail && (publicSourceQualifier || inheritedPublicSource)) ||
          publicEmailAddress)
      );
    });
  });
}

/** A directly named personal mailbox is independent of other public sources in the turn. */
export function hasExplicitOwnerMailReadSource(text: string): boolean {
  return (
    affirmativeAction(text, '(?:search|check|find|look up|read|review)') &&
    /\b(?:my|our)\s+(?:inbox|email|mail|gmail|mailbox)\b/i.test(text)
  );
}

/** A direct request names the owner's calendar source independently of mail context. */
export function hasExplicitOwnerCalendarReadSource(text: string): boolean {
  return (
    affirmativeAction(text, '(?:search|check|find|look up|read|review)') &&
    /\b(?:my|our)\s+(?:calendar|schedule|agenda)\b/i.test(text)
  );
}

/** A direct request for a named confirmation message can identify the mailbox artifact. */
export function hasAffirmativePersonalConfirmationEmailRead(text: string): boolean {
  const sentences = text.split(/[.!?;\n]+/);
  return sentences.some((sentence) => {
    const clauses = sentence.split(/(?:,|\b(?:and|then|also|but)\b)/i);
    return clauses.some((clause, index) => {
      const inheritedPublicSource = clauses
        .slice(0, index)
        .some((previous) => /\b(?:public|online|website|webpage|internet)\b/i.test(previous));
      const explicitlyOwnedArtifact =
        /\b(?:my|our)\s+(?:[\p{L}\p{M}\d-]+\s+){0,4}confirmation\s+email\b/iu.test(clause);
      return (
        affirmativeAction(clause, '(?:search|check|find|look up|read|review)') &&
        (explicitlyOwnedArtifact ||
          /\b(?:ticket|booking|reservation|order|purchase|payment|delivery|flight)\s+confirmation\s+email\b/i.test(
            clause,
          )) &&
        !/\b(?:public|online|website|webpage|internet|template|templates|example|examples|sample|samples)\b/i.test(
          clause,
        ) &&
        !inheritedPublicSource &&
        !/\bemail\s+address(?:es)?\b/i.test(clause)
      );
    });
  });
}

/** Reuse and repository proofs share the same deterministic recipient parser. */
export function explicitOwnerCallRecipient(text: string): string | null {
  const request = ownerPhoneRecipientRequest(text);
  return request?.kind === 'explicit_number' ? request.recipientE164 : null;
}
export function explicitOwnerSelfCall(text: string): boolean {
  return ownerPhoneRecipientRequest(text)?.kind === 'owner_self';
}

function scopesFor(text: string): OwnerIntentScope[] {
  if (explicitlyDisallowsTools(text)) return [];
  const scopes = new Set<OwnerIntentScope>();
  // A direct, explicit future-notification request authorizes only creation of
  // its bounded personal watch. The detector strips quoted spans and rejects
  // present-state questions, so quoted mail or a historical watch cannot grant
  // this scope.
  if (detectFutureWatchIntent(text)) scopes.add('watch_create');
  if (namedWatchCancellation(text)) scopes.add('personal_write');
  const sendVerbs = '(?:send|email|reply|text|message|invite|respond|rsvp|forward|contact)';
  if (ownerRequestedPhoneCall(text)) scopes.add('phone_call');
  if (affirmativeAction(text, sendVerbs) || orderedReadThenSend(text, sendVerbs))
    scopes.add('external_send');
  if (affirmativeAction(text, '(?:apply\\s+(?:to|for)|submit\\b.{0,80}\\b(?:application|form))')) {
    scopes.add('external_send');
    scopes.add('workspace_write');
  }
  if (
    affirmativeAction(text, 'follow through') &&
    /\b(?:and\s+(?:send|email|reply|text|message|invite|respond|rsvp|forward|contact)|(?:by|on|with)\s+(?:sending|emailing|replying|texting|messaging|inviting|responding|forwarding|contacting))\b/i.test(
      text,
    )
  )
    scopes.add('external_send');
  if (
    affirmativeAction(
      text,
      '(?:search|look(?:\\s+it)?\\s+up|browse|research|investigate|check|find|read|summari[sz]e|review|analy[sz]e)',
    )
  )
    scopes.add('external_read');
  if (/(?:^|[.!?;\n])\s*(?:what|which|who|when|where|why|how|is|are|does|did|can)\b/i.test(text))
    scopes.add('external_read');
  // A private source noun in a question is not owner authorization by itself.
  // Preserve affirmative direct requests for a named personal source even
  // when the canonical read-intent parser does not yet recognize its wording.
  if (hasExplicitOwnerCalendarReadSource(text) || hasExplicitOwnerMailReadSource(text))
    scopes.add('private_read');
  // A named ticket or booking confirmation email is an explicit personal
  // mailbox artifact even when the owner omits “my”. This stays narrower than
  // granting private scope from any question or email-address mention.
  if (hasAffirmativePersonalConfirmationEmailRead(text)) scopes.add('private_read');
  if (
    affirmativeAction(text, '(?:search|check|find|look up|read|review)') &&
    /\b(?:my|our)\s+(?:hotel|reservation|booking)\b/i.test(text)
  )
    scopes.add('private_read');
  if (
    affirmativeAction(text, '(?:create|make|save)\\b.{0,100}\\bcard') &&
    /\b(?:my|our)\s+(?:hotel|reservation|booking)\b/i.test(text) &&
    /\b(?:mailbox|inbox|email|mail)\b/i.test(text)
  )
    scopes.add('private_read');
  const personalRead = detectPersonalReadRequest([{ role: 'user', content: text }]);
  const publicEmailReadWithoutAnOwnerMailbox =
    personalRead !== null &&
    (personalRead.kind === 'email' || personalRead.kind === 'calendar_email') &&
    hasPublicSourceQualifiedEmailRead(text) &&
    !hasExplicitOwnerMailReadSource(text) &&
    !hasExplicitOwnerCalendarReadSource(text) &&
    !hasAffirmativePersonalConfirmationEmailRead(text);
  const broadLookupProhibition =
    /\b(?:do not|don't|never)\s+look\s+anything\s+up\b|\bwithout\s+(?:looking|checking|searching)\s+anything\s+up\b/i.test(
      text,
    );
  if (
    personalRead &&
    !publicEmailReadWithoutAnOwnerMailbox &&
    (!explicitlyOptsOutOfRecall(text) ||
      (!broadLookupProhibition &&
        (personalRead.kind !== 'memory' || personalRead.explicitSource !== 'history')))
  )
    scopes.add('private_read');
  if (
    affirmativeAction(
      text,
      '(?:create|write|save|update|append|edit|build|add)\\b.{0,100}\\b(?:document|doc|sheet|spreadsheet|slide|presentation|file|workspace|tracker|table)',
    )
  )
    scopes.add('workspace_write');
  if (
    affirmativeAction(
      text,
      '(?:create|start|update|work on|continue|make progress on)\\b.{0,80}\\b(?:goal|long-term goal)',
    )
  )
    scopes.add('memory_write');
  if (
    affirmativeAction(
      text,
      '(?:create|schedule|add|put|update|move|cancel|delete|set)\\b.{0,100}\\b(?:calendar|event|meeting|appointment|reminder|task|watch|alert|mission|goal)',
    )
  )
    scopes.add('personal_write');
  // Directly asking for a personal reminder is a personal write even when
  // phrased as “Remind me tomorrow ...” instead of “create a reminder”. Keep
  // this imperative owner-authored shape separate from questions and narration.
  const nextVisitReminder =
    /^\s*[Nn]ext\s+[Tt]ime we are down in [A-Z][\p{L}\p{M}'’.-]*(?:\s+[A-Z][\p{L}\p{M}'’.-]*){0,3},?\s+remind me about\b[^.!?;\n]{1,100}[.!]?\s*$/u.test(
      text,
    );
  if (
    affirmativeAction(
      text,
      'remind\\s+me\\b.{0,120}\\b(?:to|about|when|after|before|at|on|in|tomorrow|today|tonight|next)',
    ) ||
    nextVisitReminder
  )
    scopes.add('personal_write');
  if (
    affirmativeAction(
      text,
      '(?:schedule|set up)\\b.{0,80}\\b(?:follow[- ]?up|check[- ]?in|future task|watch|mission)',
    )
  )
    scopes.add('personal_write');
  if (recurringDigestChange(text)) scopes.add('digest_manage');
  const digestCadence =
    /\b(?:every\s+(?:day|morning|evening|week|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)|daily|weekly|each\s+(?:day|week|morning|evening|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)|on\s+(?:weekdays|Mondays|Tuesdays|Wednesdays|Thursdays|Fridays|Saturdays|Sundays))\b/i;
  const digestAction = String.raw`(?:summari[sz]e|(?:give|show|bring|prepare|write|make|create|schedule|set up|post)\b[^!?;\n]{0,100}\b(?:digest|summary|roundup|recap))`;
  const cadenceFirst = String.raw`(?:every|each|on|daily|weekly)\b[^!?;\n]{0,65}?(?:,\s*|\s+)(?:please\s+)?`;
  if (digestCadence.test(text) && affirmativeAction(text, `(?:${cadenceFirst})?${digestAction}`)) {
    scopes.add('digest_schedule');
  }
  // Registering a confirmation watch is a personal scheduling action. A
  // positively requested application may include the watch after its portal
  // receipt; registration still requires exact approval of every future write.
  const confirmationWatch = '(?:watch|monitor)\\b.{0,100}\\bconfirmation\\s+email';
  if (
    affirmativeAction(text, confirmationWatch) ||
    (scopes.has('external_send') &&
      affirmativeAction(text, '(?:apply\\s+(?:to|for)|submit\\b.{0,80}\\bapplication)') &&
      /(?:^|[.!?;\n])\s*After\s+(?:the\s+)?portal\s+receipt,\s*(?:please\s+)?(?:watch|monitor)\b[^.!?;\n]{0,100}\bconfirmation\s+email\b/i.test(
        text,
      ))
  )
    scopes.add('personal_write');
  // These are established owner-directed memory workflows that do not use
  // the generic “remember this” wording. Keep the shapes narrow: an imperative
  // birthday update or the owner’s own “order for you to remember” still grants
  // memory scope, while quoted or narrated instructions remain data.
  if (
    /^\s*(?:here are|these are)\s+(?:the\s+)?birthdays?\b[^.!?;\n]{0,180},\s*(?:please\s+)?update\s+(?:their|the listed people['’]?)\s+(?:birthday|birthdays|information|details)(?:\s+for me)?(?:[.!]|\r?\n|$)/i.test(
      text,
    ) &&
    !/\b(?:do not|don't|never|should not|shouldn't)\b[^.!?]{0,100}\b(?:update|attach|save|remember)\b/i.test(
      text,
    )
  )
    scopes.add('memory_write');
  if (
    affirmativeAction(
      text,
      '(?:this is|here is)\\s+(?:my|our)\\s+[^.!?;\\n]{1,40}\\s+for you to remember',
    )
  )
    scopes.add('memory_write');
  if (
    /^\s*(?:(?:please\s+)?remember|(?:can|could|would)\s+you\s+remember|(?:I want|I need|I'd like|I would like)\s+you\s+to\s+remember)\s+(?:my|our)\s+order\b/i.test(
      text,
    )
  )
    scopes.add('memory_write');
  if (
    affirmativeAction(
      text,
      '(?:attach|link|add)\\b.{0,100}\\b(?:these\\s+)?birthdays?\\b.{0,100}\\b(?:graph|memory|profile)',
    )
  )
    scopes.add('memory_write');
  if (
    affirmativeAction(
      text,
      '(?:remember|save|store)\\b.{0,100}\\b(?:that|this|fact|preference|memory|for later)',
    )
  )
    scopes.add('memory_write');
  if (
    affirmativeAction(
      text,
      '(?:(?:report|file|record|open)\\b.{0,100}\\b(?:bug|issue|failure|problem|incorrect behavior)|(?:report|file|record)\\s+(?:it|this|that))',
    )
  )
    scopes.add('feedback_write');
  if (affirmativeAction(text, '(?:draft|prepare)\\b.{0,80}\\b(?:email|message|reply)'))
    scopes.add('private_write');
  return [...scopes];
}

function isAcknowledgment(text: string): boolean {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.!?,\s]+$/g, '');
  return /^(?:thanks|thank you|got it|okay|ok|sounds good|great|👍|🙏|❤️|yes|yep|sure)$/.test(
    normalized,
  );
}

export function extractOwnerIntent(input: {
  text: string;
  trust: Trust;
  trigger?: unknown;
}): OwnerIntent {
  if (input.trust !== 'owner') {
    return {
      sourceActor:
        input.trust === 'assistant'
          ? 'assistant'
          : input.trust === 'known' || input.trust === 'unknown'
            ? 'third_party'
            : 'unknown',
      requestKind: 'external_trigger',
      ownerAuthoredText: '',
      externalText: input.text,
      authorizedScopes: [],
      separation: 'none',
    };
  }
  if (isForwardedIngest({ trigger: input.trigger })) {
    return {
      sourceActor: 'third_party',
      requestKind: 'external_trigger',
      ownerAuthoredText: '',
      externalText: input.text,
      authorizedScopes: [],
      separation: 'clear',
    };
  }

  const triggerSource = (input.trigger as { source?: unknown } | null)?.source;
  const email =
    triggerSource === 'chat' || !input.trigger ? parseEmailBodyRequest(input.text) : null;
  if (email && email !== 'ambiguous') {
    // The confirmed body is message content and has no task or tool authority.
    input = { ...input, text: email.instruction };
  }
  const payload = (input.trigger as { payload?: Record<string, unknown> } | null)?.payload;
  const quoteFlag = payload?.quotesExternalContent === true || payload?.taintedOrigin === true;
  const hasProvenance = Object.hasOwn(payload ?? {}, 'emailProvenance');
  const structured = hasProvenance
    ? emailProvenanceText(payload?.emailProvenance, input.text)
    : null;
  if (hasProvenance && (triggerSource !== 'email' || !structured || structured.unknown)) {
    return {
      sourceActor: 'unknown',
      requestKind: 'ambiguous',
      ownerAuthoredText: '',
      externalText: input.text,
      authorizedScopes: [],
      separation: 'unknown',
    };
  }
  if (
    !structured &&
    quoteFlag &&
    !externalBoundary.test(input.text) &&
    !/^\s*>/m.test(input.text) &&
    !/[“"][^“”"]+[”"]/m.test(input.text)
  ) {
    return {
      sourceActor: 'unknown',
      requestKind: 'ambiguous',
      ownerAuthoredText: '',
      externalText: input.text,
      authorizedScopes: [],
      separation: 'unknown',
    };
  }

  const structuredAuthored = structured ? splitQuoted(structured.authored) : null;
  const split =
    structured && structuredAuthored
      ? {
          authored: structuredAuthored.authored,
          external: [structured.external, structuredAuthored.external].filter(Boolean).join('\n'),
        }
      : splitQuoted(input.text);
  if (!structured && hasUnmatchedQuote(input.text)) {
    return {
      sourceActor: 'unknown',
      requestKind: 'ambiguous',
      ownerAuthoredText: split.authored,
      externalText: split.external || input.text,
      authorizedScopes: [],
      separation: 'unknown',
    };
  }
  const authored = split.authored;
  const scopes = scopesFor(authored);
  // A quoted name is the target of a direct owner command. Keep the quoted
  // words separate so they cannot authorize any other action.
  const literalWatchTarget =
    !quoteFlag && !hasProvenance && (triggerSource === 'chat' || !input.trigger) && split.external
      ? namedWatchCancellation(input.text)
      : null;
  const quotedWatchCancellationName =
    literalWatchTarget && literalWatchTarget === split.external.trim() ? literalWatchTarget : null;
  if (
    quotedWatchCancellationName &&
    !explicitlyDisallowsTools(authored) &&
    !scopes.includes('personal_write')
  )
    scopes.push('personal_write');
  const work = parseOwnerWorkRequest(authored);
  const workScope = work?.action === 'cancel' ? 'personal_write' : 'private_read';
  if (work && !explicitlyDisallowsTools(authored) && !scopes.includes(workScope))
    scopes.push(workScope);
  const aliases = contactAliasChatTool(authored);
  if (
    (aliases === 'contacts.aliases' || aliases === 'contacts.details') &&
    !scopes.includes('private_read')
  )
    scopes.push('private_read');
  if (
    (occasionMutationTool(authored) ||
      aliases === 'contacts.update' ||
      isMemoryForgetRequest(authored)) &&
    !scopes.includes('memory_write')
  )
    scopes.push('memory_write');
  const sourceActor = split.external ? 'mixed' : 'owner';
  const requestKind =
    !authored && split.external
      ? 'external_trigger'
      : scopes.length > 0 ||
          /\b(?:please|can you|could you|what|when|where|who|how)\b/i.test(authored)
        ? 'new_request'
        : isAcknowledgment(authored)
          ? 'acknowledgment'
          : authored
            ? 'reaction'
            : split.external
              ? 'external_trigger'
              : 'ambiguous';
  return {
    sourceActor,
    requestKind,
    ownerAuthoredText: authored,
    ...(quotedWatchCancellationName ? { quotedWatchCancellationName } : {}),
    externalText: split.external,
    authorizedScopes: scopes,
    separation: split.external ? 'clear' : 'none',
  };
}

export function latestOwnerIntent(
  window: Array<{ role: string; content: unknown }>,
  input: {
    trust: Trust;
    trigger?: unknown;
    clarificationContinuation?: ClarificationContinuation;
  },
): OwnerIntent {
  const latest = [...window].reverse().find((message) => message.role === 'user');
  const current = extractOwnerIntent({ text: messageText(latest?.content), ...input });
  const publicLookupRetry =
    input.trust === 'owner' &&
    current.sourceActor === 'owner' &&
    current.separation !== 'unknown' &&
    /^(?:look it up|search the web|check (?:the )?(?:score|wcore)|run it|rub it|try again|check again)\b/i.test(
      current.ownerAuthoredText.trim(),
    );
  if (
    publicLookupRetry &&
    detectLiveLookup(ownerAuthoredWindow(window, current))?.kind === 'web' &&
    !current.authorizedScopes.includes('external_read')
  ) {
    current.authorizedScopes.push('external_read');
    if (current.requestKind === 'reaction') current.requestKind = 'new_request';
  }
  // The current owner question may name its subject by reference (for
  // example "What time is check-in?"). History resolves the read topic only;
  // it cannot reauthorize earlier mutations or quoted third-party requests.
  if (
    input.trust === 'owner' &&
    (current.sourceActor === 'owner' || current.sourceActor === 'mixed') &&
    current.separation !== 'unknown' &&
    !explicitlyOptsOutOfRecall(current.ownerAuthoredText) &&
    detectPersonalReadRequest(ownerAuthoredReadWindow(window, current)) &&
    !current.authorizedScopes.includes('private_read')
  )
    current.authorizedScopes.push('private_read');
  const continuation = input.clarificationContinuation;
  if (
    input.trust !== 'owner' ||
    !continuation ||
    continuation.answerStatus !== 'answer' ||
    !current.ownerAuthoredText
  )
    return current;
  return {
    ...current,
    requestKind: 'new_request',
    clarificationAnswer: {
      question: continuation.question,
      text: current.ownerAuthoredText,
      originalRequest: continuation.ownerAuthoredText,
    },
    ownerAuthoredText:
      `${continuation.ownerAuthoredText}\nOwner clarification answer: ${current.ownerAuthoredText}`.trim(),
    authorizedScopes: [...new Set([...continuation.authorizedScopes, ...current.authorizedScopes])],
  };
}

export function ownerAuthoredWindow<T extends { role: string; content: unknown }>(
  window: T[],
  intent: OwnerIntent,
): T[] {
  const latestIndex = window.findLastIndex((message) => message.role === 'user');
  if (latestIndex < 0) return window;
  return window.map((message, index) =>
    index === latestIndex ? { ...message, content: intent.ownerAuthoredText } : message,
  );
}

/** A quoted selector is an exact read operand. The surrounding prose grants the read. */
export function quotedOwnerCalendarScope(
  text: string,
  intent: OwnerIntent,
): OwnerCalendarScope | undefined {
  if (
    intent.sourceActor !== 'mixed' ||
    !intent.authorizedScopes.includes('private_read') ||
    /[\n\r`]/u.test(text)
  )
    return undefined;
  const match =
    /\b(?:on|in|from|check|search|review|read)\s+(?:(?:the|my|our)\s+)?["“]([^"“”]{1,60})["”]\s+calendar\b/iu.exec(
      text,
    );
  const name = match?.[1]?.trim();
  return name && name === intent.externalText ? { name } : undefined;
}

/** Private-read topic resolution consumes authored prose, never quoted instructions. */
export function ownerAuthoredReadWindow<T extends { role: string; content: unknown }>(
  window: T[],
  intent: OwnerIntent,
): T[] {
  return ownerAuthoredWindow(window, intent).map((message) => {
    if (message.role !== 'user') return message;
    const text = messageText(message.content);
    return { ...message, content: hasUnmatchedQuote(text) ? '' : splitQuoted(text).authored };
  });
}

export { resolveActiveReadIntent } from './active-read-intent.js';
