import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { emailIngestReadable } from './email-ingest-readiness.js';
import type { EmailSyncLease } from './email-sync.js';
import { scoreEligibleMoment } from './moment-framework.js';
import { pulseNoticeMessageId } from './pulse-deliveries.js';
import type { Records } from './records.js';

export const emailReplyCommitmentPrefix = 'email-reply:v1:';

export interface LinkedEmailReply {
  commitmentId: string;
  agentId: string;
  mailbox: string;
  threadId: string;
  originalProviderId: string;
  originalMessageId: string;
  originalReceivedAt: Date;
  correspondent: string;
}

export interface EmailReplyScanScope {
  agentId: string;
  mailbox: string;
  expectedPrivacyGeneration: string | null;
}

export interface EmailReplyScanPage {
  bindings: LinkedEmailReply[];
  after: string | null;
  /** Last scanned source key, including rows that failed validation. Null wraps to the start. */
  nextAfter: string | null;
}

export function emailReplyScanCheckpoint(scope: EmailReplyScanScope): string {
  const identity = createHash('sha256')
    .update(JSON.stringify([scope.agentId, scope.mailbox.toLowerCase()]))
    .digest('hex');
  return `gmail-reply-scan:v1:${identity}`;
}

export function emailReplyScanAfter(value: unknown, scope: EmailReplyScanScope): string | null {
  if (typeof value !== 'string') return null;
  try {
    const cursor = JSON.parse(value) as { after?: unknown; privacyGeneration?: unknown } | null;
    const after = cursor?.after;
    return cursor?.privacyGeneration === scope.expectedPrivacyGeneration &&
      typeof after === 'string' &&
      /^email-reply:v1:[a-f0-9]{64}$/u.test(after)
      ? after
      : null;
  } catch {
    return null;
  }
}

export function encodeEmailReplyScanAfter(
  after: string | null,
  scope: EmailReplyScanScope,
): string {
  return JSON.stringify({ after, privacyGeneration: scope.expectedPrivacyGeneration });
}

export type ReferencedReplyParent = Pick<
  LinkedEmailReply,
  'originalProviderId' | 'originalMessageId' | 'originalReceivedAt'
>;

export interface SentReplySettlement {
  referencedParent?: ReferencedReplyParent;
  binding: LinkedEmailReply;
  sentProviderId: string;
  sentMessageId: string;
  /** Present only when the authenticated provider reply may produce a private closure notice. */
  closureNoticeSentAt?: Date;
  expectedPrivacyGeneration: string | null;
  lease: EmailSyncLease;
}

export function exactEmailMessageId(value: string | null | undefined): string | null {
  const id = value?.trim();
  return id && /^<[^<>@\s]+@[^<>@\s]+>$/u.test(id) && id.length <= 250 ? id : null;
}

export function linkedEmailReply(
  source: Partial<Records['emailIngest']>,
  commitmentId: string,
): LinkedEmailReply | null {
  const originalMessageId = exactEmailMessageId(source.sourceMessageId);
  if (
    source.ingestMode !== 'direct' ||
    source.authenticated !== true ||
    source.contentTrust !== 'known' ||
    !source.agentId ||
    !source.mailbox ||
    !source.providerThreadId ||
    !source.providerMessageId ||
    !source.fromEmail ||
    source.fromEmail === source.mailbox ||
    !originalMessageId ||
    !source.providerReceivedAt ||
    !Number.isFinite(source.providerReceivedAt.getTime())
  )
    return null;
  return {
    commitmentId,
    agentId: source.agentId,
    mailbox: source.mailbox.toLowerCase(),
    threadId: source.providerThreadId,
    originalProviderId: source.providerMessageId,
    originalMessageId,
    originalReceivedAt: source.providerReceivedAt,
    correspondent: source.fromEmail.toLowerCase(),
  };
}

export function emailReplyCommitmentKey(binding: LinkedEmailReply): string {
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        binding.agentId,
        binding.mailbox,
        binding.threadId,
        binding.originalProviderId,
        binding.originalMessageId,
        binding.correspondent,
      ]),
    )
    .digest('hex');
  return `${emailReplyCommitmentPrefix}${hash}`;
}

export function openEmailReplyCommitment(
  source: Partial<Records['emailIngest']>,
  message: { id: string; conversationId: string },
  now: Date,
): Records['commitments'] | null {
  const binding = linkedEmailReply(source, message.id);
  if (!binding) return null;
  const key = emailReplyCommitmentKey(binding);
  return {
    id: message.id,
    agentId: binding.agentId,
    conversationId: message.conversationId,
    sourceMessageId: message.id,
    sourceTaskId: null,
    sourceOccurrenceKey: key,
    reopenedFromId: null,
    reopenOperationId: null,
    kind: 'waiting_on',
    title: source.subject?.trim()
      ? `Draft a reply: ${source.subject.trim().slice(0, 160)}`
      : 'Draft a reply',
    details: source.subject ?? '',
    nextAction: `Reply to ${binding.correspondent}.`,
    status: 'open',
    dueAt: null,
    snoozedUntil: null,
    resolvedAt: null,
    resolution: null,
    confidence: '1.00',
    contentHash: key,
    createdAt: now,
    updatedAt: now,
  };
}

export function readEmailReplyBinding(
  source: Partial<Records['emailIngest']> | null,
  row: Partial<Records['commitments']> | null,
  message: Pick<
    Records['messages'],
    'id' | 'channelMessageId' | 'conversationId' | 'hiddenAt'
  > | null,
  previouslySettledBy?: Pick<SentReplySettlement, 'sentProviderId' | 'sentMessageId'>,
): LinkedEmailReply | null {
  if (
    !source ||
    !row?.id ||
    !message ||
    message.hiddenAt != null ||
    message.id !== row.sourceMessageId ||
    message.conversationId !== row.conversationId ||
    message.channelMessageId !== source.channelMessageId ||
    !emailIngestReadable(source) ||
    source.admittedSourceKind !== 'message' ||
    !source.admittedSourceId ||
    source.admittedSourceId !== row.sourceMessageId ||
    source.conversationId !== row.conversationId ||
    row.agentId !== source.agentId
  )
    return null;
  const active = row.resolvedAt === null && ['open', 'snoozed', 'stale'].includes(row.status ?? '');
  const alreadySettled =
    previouslySettledBy &&
    row.status === 'resolved' &&
    row.resolvedAt instanceof Date &&
    row.resolution === sentReplyEvidence(previouslySettledBy);
  if (!active && !alreadySettled) return null;
  const binding = linkedEmailReply(source, row.id);
  return binding && emailReplyCommitmentKey(binding) === row.sourceOccurrenceKey ? binding : null;
}

export function matchesReferencedReplyParent(
  input: SentReplySettlement,
  parent: LinkedEmailReply | null,
): boolean {
  return (
    !!input.referencedParent &&
    !!parent &&
    isDeepStrictEqual(parent, {
      ...input.binding,
      ...input.referencedParent,
      commitmentId: parent.commitmentId,
    })
  );
}

function sentReplyEvidence(input: Pick<SentReplySettlement, 'sentProviderId' | 'sentMessageId'>) {
  return `Reply sent. Evidence: gmail:${input.sentProviderId} ${input.sentMessageId}`;
}

export function sentReplyResolution(input: SentReplySettlement, now: Date) {
  return {
    status: 'resolved',
    resolution: sentReplyEvidence(input),
    resolvedAt: now,
    snoozedUntil: null,
    updatedAt: now,
  };
}

/** Call only at the existing authenticated settlement boundary, after rechecking both sources.
 * Several matching obligations from one sent response share one quiet message. Each original
 * commitment keeps its own digest receipt. No mailbox text or participant identifier enters it.
 */
export function settledReplyCandidate(input: SentReplySettlement, now: Date, enabled: boolean) {
  const at = input.closureNoticeSentAt?.getTime();
  if (
    at === undefined ||
    !Number.isFinite(at) ||
    at > now.getTime() ||
    now.getTime() - at >= 86_400_000
  )
    return null;
  const score = scoreEligibleMoment('commitment-closed', {
    urgency: 1 / (1 + (now.getTime() - at) / 86_400_000),
    confidence: 1,
    novelty: 1,
    preference: enabled ? 1 : 0,
  });
  const group = createHash('sha256')
    .update(
      JSON.stringify([
        input.binding.agentId,
        input.binding.mailbox,
        input.binding.threadId,
        input.sentProviderId,
        input.sentMessageId,
      ]),
    )
    .digest('hex');
  return { key: `commitment-closed:${group}`, score };
}

export function settledReplyNotice(input: SentReplySettlement, now: Date, enabled: boolean) {
  const candidate = settledReplyCandidate(input, now, enabled);
  if (!candidate?.score) return null;
  const { key } = candidate;
  const text = 'Your sent reply closed the matching tracked email work.';
  return {
    key,
    receiptKey: `${key}:${input.binding.commitmentId}`,
    messageId: pulseNoticeMessageId(input.binding.agentId, key),
    // Only this fixed notice is composed without a model. This says nothing about
    // extracting the original commitment or drafting the owner's reply.
    costWitness: {
      type: 'data-closure-no-model-dispatch',
      data: { momentKey: key, publishedAtMs: +now },
    },
    text,
    card: {
      type: 'data-card',
      data: {
        kind: 'proactive-alert',
        id: key,
        category: 'commitment',
        urgencyLabel: 'Recently closed',
        title: 'Reply sent',
        summary: text,
        details: [{ label: 'Review', value: 'Recently closed commitments' }],
      },
    },
  };
}
