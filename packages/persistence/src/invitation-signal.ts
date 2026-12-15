import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { InvitationAdmission } from './invitation-email.js';
import {
  extractInvitationEvidence,
  invitationMessageId,
  invitationReplyStatus,
  sentInvitationReply,
  singleInvitationAddress,
} from './invitation-email.js';
import type { Records } from './records.js';
import type { Signal, SignalFields } from './signals.js';

const id = z.string().min(1).max(256);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const instant = z.iso.datetime({ precision: 3 });
const emailEvidence = z.object({ sourceId: id, quote: z.string().min(1).max(500) }).strict();
const responseStatus = z.enum(['awaiting', 'accepted', 'declined', 'unknown']);

export const invitationSignalFields = {
  kind: z.literal('invitation'),
  invitationIdentity: digest,
  eventReference: id,
  recipient: z.email(),
  organizer: z.email(),
  threadId: id,
  sourceMessageId: id,
  inReplyTo: id.nullable(),
  sourceReceivedAt: instant,
  invitationSourceId: id,
  rootMessageId: id,
  title: z.string().min(1).max(160),
  eventDate: z.iso.date().nullable(),
  rsvpDeadline: z.iso.date().nullable(),
  organizerEvidence: z
    .object({
      reference: emailEvidence,
      action: emailEvidence,
      eventDate: emailEvidence.nullable(),
      deadline: emailEvidence.nullable(),
      pending: emailEvidence.nullable(),
    })
    .strict(),
  requestsRsvp: z.boolean(),
  lifecycle: z.enum(['active', 'cancelled']),
  responseStatus,
  reply: sentInvitationReply.nullable(),
  replaces: digest.nullable(),
  responseObservedAt: instant.optional(),
};

export type InvitationSignal = SignalFields & z.infer<z.ZodObject<typeof invitationSignalFields>>;

function hash(values: string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function invitationIdentity(agent: string, to: string, from: string, reference: string): string {
  return hash([agent, to, from, reference]);
}

export function invitationSignalId(signal: InvitationSignal): string {
  if (signal.responseObservedAt && signal.reply)
    return hash([
      signal.agentId,
      'invitation-response',
      signal.invitationIdentity,
      signal.sourceRefs[0].id,
      signal.reply.messageId,
    ]);
  return hash(
    signal.replaces === null
      ? [signal.agentId, 'invitation', signal.invitationIdentity]
      : [signal.agentId, 'invitation', signal.invitationIdentity, signal.sourceRefs[0].id],
  );
}

export function validInvitationSignal(signal: InvitationSignal): boolean {
  const day = signal.eventDate ?? signal.rsvpDeadline;
  const sourceId = signal.sourceRefs[0].id;
  return Boolean(
    day &&
      signal.at === `${day}T00:00:00.000Z` &&
      signal.invitationIdentity ===
        invitationIdentity(
          signal.agentId,
          signal.recipient,
          signal.organizer,
          signal.eventReference,
        ) &&
      invitationMessageId(signal.sourceMessageId) &&
      invitationMessageId(signal.rootMessageId) &&
      (signal.inReplyTo === null || invitationMessageId(signal.inReplyTo)) &&
      signal.sourceReceivedAt <= signal.validFrom &&
      (!signal.responseObservedAt ||
        (signal.replaces !== null &&
          signal.lifecycle === 'active' &&
          signal.responseObservedAt === signal.validFrom &&
          signal.reply &&
          signal.reply.inReplyTo === signal.sourceMessageId &&
          signal.reply.sentAt > signal.sourceReceivedAt)) &&
      (!signal.reply ||
        signal.reply.sentAt > signal.sourceReceivedAt ||
        signal.replaces !== null) &&
      signal.organizerEvidence.reference.sourceId === sourceId &&
      signal.organizerEvidence.action.sourceId === sourceId &&
      (!signal.organizerEvidence.pending ||
        signal.organizerEvidence.pending.sourceId === sourceId) &&
      (signal.eventDate === null) === (signal.organizerEvidence.eventDate === null) &&
      (signal.rsvpDeadline === null) === (signal.organizerEvidence.deadline === null) &&
      (signal.replaces !== null ||
        (signal.lifecycle === 'active' &&
          signal.inReplyTo === null &&
          signal.invitationSourceId === sourceId &&
          signal.rootMessageId === signal.sourceMessageId &&
          (!signal.organizerEvidence.eventDate ||
            signal.organizerEvidence.eventDate.sourceId === sourceId) &&
          (!signal.organizerEvidence.deadline ||
            signal.organizerEvidence.deadline.sourceId === sourceId))) &&
      (signal.responseStatus !== 'awaiting' ||
        (signal.lifecycle === 'active' &&
          signal.requestsRsvp &&
          signal.organizerEvidence.pending !== null)) &&
      (signal.reply
        ? signal.responseStatus === signal.reply.status &&
          signal.reply.from === signal.recipient &&
          signal.reply.to === signal.organizer &&
          signal.reply.threadId === signal.threadId &&
          (signal.replaces !== null || signal.reply.inReplyTo === signal.sourceMessageId) &&
          signal.reply.sentAt <= signal.validFrom &&
          invitationReplyStatus(signal.reply.quote, signal.eventReference) === signal.reply.status
        : signal.responseStatus === 'unknown' || signal.responseStatus === 'awaiting'),
  );
}

export function prepareInvitationObservation(
  row: Partial<Records['emailIngest']>,
  text: string,
  sourceId: string,
  observed: InvitationAdmission | undefined,
) {
  const {
    agentId,
    mailbox,
    fromEmail,
    sourceMessageId,
    providerThreadId,
    providerReceivedAt,
    emailContentProvenance,
  } = row;
  const organizer = singleInvitationAddress(fromEmail ?? '');
  const recipient = singleInvitationAddress(mailbox ?? '');
  if (
    !observed ||
    !agentId ||
    !organizer ||
    !recipient ||
    organizer === recipient ||
    observed.recipient !== recipient ||
    row.ingestMode !== 'direct' ||
    row.authenticated !== true ||
    (row.contentTrust !== 'known' && row.contentTrust !== 'owner') ||
    !emailContentProvenance ||
    !sourceId ||
    !sourceMessageId ||
    invitationMessageId(sourceMessageId) !== sourceMessageId ||
    !providerThreadId ||
    providerThreadId.length > 256 ||
    !(providerReceivedAt instanceof Date) ||
    !Number.isFinite(providerReceivedAt.getTime())
  )
    return null;
  const fact = extractInvitationEvidence(text, emailContentProvenance);
  if (!fact) return null;
  const { inReplyTo, response } = observed;
  if (fact.action === 'invite' ? inReplyTo !== null : !invitationMessageId(inReplyTo ?? ''))
    return null;
  const sourceReceivedAt = providerReceivedAt.toISOString();
  const reply = sentInvitationReply.safeParse(response.reply).data;
  const verifiedReply =
    response.complete &&
    reply &&
    reply.threadId === providerThreadId &&
    reply.from === recipient &&
    reply.to === organizer &&
    reply.inReplyTo === sourceMessageId &&
    reply.sentAt > sourceReceivedAt &&
    invitationReplyStatus(reply.quote, fact.reference.value) === reply.status
      ? reply
      : null;
  return {
    agentId,
    recipient,
    organizer,
    sourceId,
    sourceMessageId,
    sourceReceivedAt,
    inReplyTo,
    threadId: providerThreadId,
    fact,
    reply: verifiedReply,
    responseCovered: response.complete && (response.reply === null || verifiedReply !== null),
    invitationIdentity: invitationIdentity(agentId, recipient, organizer, fact.reference.value),
  };
}

type Observation = NonNullable<ReturnType<typeof prepareInvitationObservation>>;

export function isInvitationReplacement(prior: InvitationSignal, next: InvitationSignal): boolean {
  if (next.responseObservedAt) {
    if (!next.reply) return false;
    const planned = planInvitationResponse(prior, next.reply, next.responseObservedAt);
    return Boolean(
      planned &&
        isDeepStrictEqual(
          { ...planned.next, validTo: next.validTo, supersededBy: next.supersededBy },
          next,
        ),
    );
  }
  const sourceId = next.sourceRefs[0].id;
  const { eventDate, deadline } = next.organizerEvidence;
  return (
    prior.agentId === next.agentId &&
    prior.invitationIdentity === next.invitationIdentity &&
    prior.threadId === next.threadId &&
    prior.rootMessageId === next.rootMessageId &&
    prior.invitationSourceId === next.invitationSourceId &&
    prior.lifecycle === 'active' &&
    next.replaces === prior.id &&
    (next.inReplyTo === prior.sourceMessageId || next.inReplyTo === prior.rootMessageId) &&
    prior.sourceReceivedAt < next.sourceReceivedAt &&
    prior.validFrom < next.validFrom &&
    prior.sourceRefs[0].id !== sourceId &&
    (eventDate?.sourceId === sourceId ||
      (next.eventDate === prior.eventDate &&
        JSON.stringify(eventDate) === JSON.stringify(prior.organizerEvidence.eventDate))) &&
    (deadline?.sourceId === sourceId ||
      (next.rsvpDeadline === prior.rsvpDeadline &&
        JSON.stringify(deadline) === JSON.stringify(prior.organizerEvidence.deadline))) &&
    (!next.reply ||
      (next.reply.inReplyTo === next.sourceMessageId &&
        next.reply.sentAt > next.sourceReceivedAt) ||
      (prior.reply !== null &&
        next.eventDate === prior.eventDate &&
        JSON.stringify(next.reply) === JSON.stringify(prior.reply)))
  );
}

export function planInvitationAdmission(input: Observation, history: readonly Signal[]) {
  const { fact, sourceId, sourceReceivedAt } = input;
  const versions = history.filter(
    (signal): signal is InvitationSignal =>
      signal.kind === 'invitation' &&
      signal.agentId === input.agentId &&
      signal.invitationIdentity === input.invitationIdentity,
  );
  if (versions.length !== history.length) throw new Error('Invitation signal identity mismatch');
  if (
    versions.some(
      (item) =>
        item.sourceRefs[0].id === sourceId || item.sourceMessageId === input.sourceMessageId,
    )
  )
    return null;
  const current = versions.filter((item) => item.validTo === null);
  const prior = current[0];
  if (versions.length && (current.length !== 1 || !prior))
    throw new Error('Invitation has no unique current signal');
  if ((fact.action === 'invite') === Boolean(prior)) return null;
  if (prior && (prior.lifecycle === 'cancelled' || prior.sourceReceivedAt >= sourceReceivedAt))
    return null;

  const eventDate = fact.eventDate?.value ?? prior?.eventDate ?? null;
  const rsvpDeadline = fact.deadline?.value ?? prior?.rsvpDeadline ?? null;
  const day = eventDate ?? rsvpDeadline;
  const title = fact.title ?? prior?.title;
  if (!day || !title || (eventDate && rsvpDeadline && rsvpDeadline > eventDate)) return null;
  const quote = (text: string) => ({ sourceId, quote: text });
  const lifecycle = fact.action === 'cancel' ? 'cancelled' : 'active';
  const requestsRsvp = fact.requestsRsvp || prior?.requestsRsvp === true;
  const priorReply = prior && eventDate === prior.eventDate ? prior.reply : null;
  const reply =
    input.reply && (!priorReply || priorReply.sentAt < input.reply.sentAt)
      ? input.reply
      : priorReply;
  const pending = fact.pendingQuote ? quote(fact.pendingQuote) : null;
  const validFrom = [
    sourceReceivedAt,
    reply?.sentAt,
    prior?.responseObservedAt ? new Date(Date.parse(prior.validFrom) + 1).toISOString() : undefined,
  ].reduce<string>((latest, at) => (at && at > latest ? at : latest), sourceReceivedAt);
  const signal: InvitationSignal = {
    version: 1,
    kind: 'invitation',
    id: '',
    invitationIdentity: input.invitationIdentity,
    agentId: input.agentId,
    subjectPersonIds: [input.agentId],
    sourceRefs: [{ kind: 'email', id: sourceId }],
    sourceMessageId: input.sourceMessageId,
    sourceReceivedAt,
    inReplyTo: input.inReplyTo,
    threadId: input.threadId,
    recipient: input.recipient,
    organizer: input.organizer,
    eventReference: fact.reference.value,
    invitationSourceId: prior?.invitationSourceId ?? sourceId,
    rootMessageId: prior?.rootMessageId ?? input.sourceMessageId,
    title,
    eventDate,
    rsvpDeadline,
    at: `${day}T00:00:00.000Z`,
    requestsRsvp,
    lifecycle,
    validFrom,
    validTo: null,
    supersededBy: null,
    replaces: prior?.id ?? null,
    responseStatus:
      reply?.status ??
      (lifecycle === 'active' && input.responseCovered && pending && requestsRsvp
        ? 'awaiting'
        : 'unknown'),
    reply,
    organizerEvidence: {
      reference: quote(fact.reference.quote),
      action: quote(fact.actionQuote),
      eventDate: fact.eventDate
        ? quote(fact.eventDate.quote)
        : (prior?.organizerEvidence.eventDate ?? null),
      deadline: fact.deadline
        ? quote(fact.deadline.quote)
        : (prior?.organizerEvidence.deadline ?? null),
      pending,
    },
  };
  if (prior && !isInvitationReplacement(prior, signal)) return null;
  const next = { ...signal, id: invitationSignalId(signal) };
  return { next, close: prior ? { ...prior, validTo: validFrom, supersededBy: next.id } : null };
}

export type InvitationResponseReply = z.infer<typeof sentInvitationReply>;

/** Minimal current status returned to an authorized exact-thread reader. */
export interface InvitationResponseReadback {
  lifecycle: 'active' | 'cancelled' | 'unknown';
  organizerSaidAwaiting: boolean;
  responseStatus: 'accepted' | 'declined' | 'unknown';
  /** Private, read-only projection of a complete thread. Never part of a persisted signal. */
  acceptedEvent?: {
    invitationMessageId: string;
    sentMessageId: string;
    title: string;
    eventDate: string;
    timeAndPlace?: { localTime: string; place: string };
    calendarStatus: 'not_checked';
  };
}

export interface InvitationResponseCheckpoint {
  agentId: string;
  threadId: string;
  recipient: string;
  expectedId: string;
  expectedPrivacyGeneration: string | null;
  observedAt: string;
  reply: InvitationResponseReply | null;
}

/** Advance the observed state without changing the organizer revision or its evidence. */
export function planInvitationResponse(
  prior: InvitationSignal,
  reply: InvitationResponseReply,
  observedAt: string,
) {
  if (
    prior.lifecycle !== 'active' ||
    !instant.safeParse(observedAt).success ||
    observedAt <= prior.validFrom ||
    !sentInvitationReply.safeParse(reply).success ||
    reply.threadId !== prior.threadId ||
    reply.from !== prior.recipient ||
    reply.to !== prior.organizer ||
    reply.inReplyTo !== prior.sourceMessageId ||
    reply.sentAt <= prior.sourceReceivedAt ||
    reply.sentAt > observedAt ||
    (prior.reply &&
      (reply.sentAt <= prior.reply.sentAt ||
        reply.messageId === prior.reply.messageId ||
        reply.rfcMessageId === prior.reply.rfcMessageId)) ||
    invitationReplyStatus(reply.quote, prior.eventReference) !== reply.status
  )
    return null;
  const next: InvitationSignal = {
    ...prior,
    id: '',
    reply,
    responseStatus: reply.status,
    replaces: prior.id,
    validFrom: observedAt,
    validTo: null,
    supersededBy: null,
    responseObservedAt: observedAt,
  };
  next.id = invitationSignalId(next);
  return { next, close: { ...prior, validTo: observedAt, supersededBy: next.id } };
}

/** Recover the exact provider anchor for invitations saved before response checks existed. */
export function invitationProviderSource(
  invitation: InvitationSignal,
  row: Partial<Records['emailIngest']> | undefined,
): string | null {
  if (
    !row ||
    row.agentId !== invitation.agentId ||
    row.admittedSourceId !== invitation.sourceRefs[0].id ||
    row.providerThreadId !== invitation.threadId ||
    row.sourceMessageId !== invitation.sourceMessageId ||
    row.providerReceivedAt?.toISOString() !== invitation.sourceReceivedAt ||
    row.mailbox?.toLowerCase() !== invitation.recipient ||
    row.fromEmail?.toLowerCase() !== invitation.organizer ||
    row.ingestMode !== 'direct' ||
    row.authenticated !== true ||
    (row.contentTrust !== 'known' && row.contentTrust !== 'owner') ||
    !row.admittedSourceKind ||
    !row.providerMessageId ||
    row.channelMessageId !== `gmail:${row.providerMessageId}`
  )
    return null;
  return row.providerMessageId;
}
