import {
  type ExecutionPersistence,
  type InvitationRsvpRequest,
  type InvitationRsvpScope,
  invitationRsvpEventId,
  invitationRsvpRequest,
  ownerLocalDay,
  type Records,
} from '@assistant/persistence';
import { enqueueTask, taskState } from './machine.js';

type Ports = Pick<
  ExecutionPersistence,
  'emailSync' | 'tasks' | 'executionContext' | 'executionJobs'
>;

export async function invitationRsvpTarget(
  ports: Ports,
  agentId: string,
  scope: InvitationRsvpScope,
) {
  const sync = ports.emailSync;
  const anchor = await sync?.readInvitationRsvpDelivery?.(agentId, scope);
  if (!sync || !anchor) return null;
  const current = await sync.currentInvitation?.(agentId, anchor.threadId);
  if (!current || current.providerMessageId !== anchor.providerMessageId) return null;
  const { invitationIdentity, rsvpDeadline } = current.invitation;
  if (
    anchor.momentKey !== `rsvp-pending:first:${invitationIdentity}` &&
    !(
      anchor.channel === 'provider' &&
      rsvpDeadline &&
      anchor.momentKey === `rsvp-pending:deadline:${invitationIdentity}:${rsvpDeadline}`
    )
  )
    return null;
  return { anchor, current, sync };
}

async function eligibleEmailSubject(
  ports: Ports,
  agentId: string,
  scope: InvitationRsvpScope,
  target: NonNullable<Awaited<ReturnType<typeof invitationRsvpTarget>>>,
  now: Date,
) {
  const { current, sync } = target;
  const signal = current.invitation;
  const owner = await ports.executionContext.getAgent(agentId);
  if (
    !owner ||
    !current.emailReplySubject ||
    signal.id !== scope.signalId ||
    signal.responseStatus !== 'awaiting' ||
    signal.reply ||
    !signal.requestsRsvp ||
    !signal.organizerEvidence.pending ||
    signal.validFrom > now.toISOString() ||
    signal.lifecycle !== 'active'
  )
    return null;
  const day = ownerLocalDay(owner.timezone, now);
  if (
    (signal.eventDate && signal.eventDate <= day) ||
    (signal.rsvpDeadline && signal.rsvpDeadline < day)
  )
    return null;
  const mailbox = await sync.mailbox();
  if (
    mailbox.agentId !== agentId ||
    mailbox.email.toLowerCase() !== signal.recipient ||
    owner.email.toLowerCase() !== signal.recipient
  )
    return null;
  const subject = /^re:/iu.test(current.emailReplySubject)
    ? current.emailReplySubject
    : `Re: ${current.emailReplySubject}`;
  if (subject.length > 200 || /[\r\n]/u.test(subject)) return null;
  return subject;
}

export async function currentInvitationRsvpDraft(
  ports: Ports,
  agentId: string,
  input: InvitationRsvpRequest,
  now: Date,
) {
  const target = await invitationRsvpTarget(ports, agentId, input.scope);
  if (!target || target.anchor.channel !== 'email') return null;
  const subject = await eligibleEmailSubject(ports, agentId, input.scope, target, now);
  if (!subject) return null;
  const { current } = target;
  const signal = current.invitation;
  return {
    source: {
      mailbox: signal.recipient,
      organizer: signal.organizer,
      providerMessageId: current.providerMessageId,
      threadId: signal.threadId,
      sourceReceivedAt: signal.sourceReceivedAt,
      sourceInReplyTo: signal.inReplyTo,
    },
    args: {
      to: [signal.organizer],
      invitationRsvpMailbox: signal.recipient,
      subject,
      body: `RSVP for ${signal.eventReference}: ${input.choice}.\n\n> ${signal.organizerEvidence.reference.quote}`,
      threadId: signal.threadId,
      inReplyToRfcId: signal.sourceMessageId,
    },
  };
}

function taskRequest(task: Records['tasks']) {
  const trigger = task.trigger as {
    source?: unknown;
    payload?: { invitationRsvp?: unknown };
  } | null;
  const request = invitationRsvpRequest.safeParse(trigger?.payload?.invitationRsvp);
  if (
    task.type !== 'adhoc' ||
    task.trust !== 'owner' ||
    trigger?.source !== 'internal' ||
    !request.success ||
    task.conversationId !== request.data.scope.conversationId ||
    task.externalEventId !== invitationRsvpEventId(task.agentId, request.data.scope)
  )
    return null;
  return request.data;
}

export { taskRequest as invitationRsvpTaskRequest };

export async function readInvitationRsvp(
  ports: Ports,
  agentId: string,
  scope: InvitationRsvpScope,
  emailAuthorized = true,
) {
  const target = await invitationRsvpTarget(ports, agentId, scope);
  if (!target) return null;
  const signal = target.current.invitation;
  if (target.anchor.channel === 'provider') {
    const owner = await ports.executionContext.getAgent(agentId);
    const now = new Date();
    const day = owner ? ownerLocalDay(owner.timezone, now) : '';
    const providerRsvpURL =
      target.anchor.providerRsvpURL === target.current.providerRsvpURL &&
      owner?.email.toLowerCase() === signal.recipient &&
      signal.lifecycle === 'active' &&
      signal.id === scope.signalId &&
      signal.requestsRsvp &&
      signal.organizerEvidence.pending &&
      signal.responseStatus === 'awaiting' &&
      !signal.reply &&
      signal.validFrom <= now.toISOString() &&
      (!signal.eventDate || signal.eventDate > day) &&
      (!signal.rsvpDeadline || signal.rsvpDeadline >= day)
        ? target.current.providerRsvpURL
        : undefined;
    return {
      status: providerRsvpURL ? 'provider_available' : 'unavailable',
      providerRsvpURL,
      organizer: signal.organizer,
      mailbox: signal.recipient,
      threadId: signal.threadId,
    };
  }
  const task = await ports.tasks.findOwnerTaskByExternalEvent?.(
    agentId,
    invitationRsvpEventId(agentId, scope),
  );
  if (!task)
    return {
      status:
        emailAuthorized && (await eligibleEmailSubject(ports, agentId, scope, target, new Date()))
          ? 'available'
          : 'unavailable',
      organizer: signal.organizer,
      mailbox: signal.recipient,
      threadId: signal.threadId,
    };
  const request = taskRequest(task);
  if (!request) return null;
  const pending = taskState(task).pendingApprovals[0];
  const [approval, call] = pending
    ? await Promise.all([
        ports.executionJobs
          .listPendingApprovals(agentId, task.id, [pending.approvalId])
          .then((rows) => rows[0]),
        ports.executionJobs.loadToolCall(agentId, task.id, pending.dbToolCallId),
      ])
    : [undefined, null];
  if (approval && (!call || approval.toolCallId !== call.id || call.toolName !== 'gmail.send'))
    return null;
  const result = call?.result as {
    messageId?: unknown;
    threadId?: unknown;
    deliveryStatus?: unknown;
  } | null;
  const receipt =
    approval?.status === 'approved' &&
    result?.deliveryStatus === 'accepted' &&
    typeof result.messageId === 'string' &&
    result.threadId === signal.threadId
      ? { messageId: result.messageId, threadId: signal.threadId }
      : null;
  const observed =
    receipt &&
    signal.reply?.messageId === receipt.messageId &&
    signal.responseStatus === request.choice;
  return {
    status: observed
      ? request.choice
      : receipt
        ? 'sent'
        : approval?.status === 'pending'
          ? 'approval_pending'
          : approval && approval.status !== 'approved'
            ? 'not_approved'
            : task.status === 'needs_attention' ||
                task.status === 'failed' ||
                task.status === 'cancelled'
              ? 'unconfirmed'
              : 'preparing',
    organizer: signal.organizer,
    mailbox: signal.recipient,
    threadId: signal.threadId,
    choice: request.choice,
    approval: approval
      ? { id: approval.id, shortCode: approval.shortCode, status: approval.status }
      : null,
    receipt,
  };
}

export async function requestInvitationRsvp(
  ports: Ports,
  agentId: string,
  input: InvitationRsvpRequest,
  now: Date,
  emailAuthorized = true,
) {
  const prior = await readInvitationRsvp(ports, agentId, input.scope, emailAuthorized);
  if (!prior || prior.status !== 'available') return prior;
  if (!(await currentInvitationRsvpDraft(ports, agentId, input, now))) return null;
  await enqueueTask(ports.tasks, {
    type: 'adhoc',
    event: {
      source: 'internal',
      agentId,
      conversationId: input.scope.conversationId,
      externalEventId: invitationRsvpEventId(agentId, input.scope),
      trust: 'owner',
      payload: { invitationRsvp: input, subject: 'Review an invitation RSVP', taintedOrigin: true },
    },
  });
  return readInvitationRsvp(ports, agentId, input.scope);
}
