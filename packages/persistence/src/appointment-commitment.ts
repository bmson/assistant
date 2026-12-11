import { createHash } from 'node:crypto';
import { appointmentRescheduleMail } from './appointment-reschedule-mail.js';
import {
  emailBookingKey,
  emailBookingObservationIsNewer,
  emailBookingOccurrenceId,
} from './email-booking.js';
import type { EmailAdmissionCommitInput } from './email-sync.js';
import type { Records } from './records.js';
import { emailObserverMessageBody } from './voice-context.js';

type Ingest = Pick<
  Records['emailIngest'],
  | 'agentId'
  | 'mailbox'
  | 'providerThreadId'
  | 'providerReceivedAt'
  | 'channelMessageId'
  | 'fromEmail'
  | 'authenticated'
  | 'ingestMode'
  | 'contentTrust'
>;

export function appointmentCommitmentObservation(
  ingest: Ingest,
  input: EmailAdmissionCommitInput,
  provenance: Records['emailIngest']['emailContentProvenance'],
) {
  if (
    !ingest.agentId ||
    !ingest.fromEmail ||
    ingest.ingestMode !== 'direct' ||
    !ingest.authenticated ||
    !['known', 'owner'].includes(ingest.contentTrust) ||
    !ingest.mailbox ||
    !ingest.providerThreadId ||
    !ingest.providerReceivedAt ||
    !Number.isFinite(ingest.providerReceivedAt.getTime()) ||
    !provenance?.authenticated ||
    provenance.hasExternalOrUnknown
  )
    return null;

  const body =
    input.source.kind === 'automated_source'
      ? input.source.body
      : emailObserverMessageBody(input.source.message.parts);
  if (!body) return null;
  const line = body.trim();
  const start = body.indexOf(line);
  if (
    !provenance.spans.some(
      (span) => span.author === 'sender' && span.start <= start && span.end >= start + line.length,
    )
  )
    return null;

  // A complete standalone notice keeps the status, printed reference and any time together.
  const match =
    /^Appointment ([A-Z0-9][A-Z0-9-]{2,39}) is (confirmed|cancelled|canceled)(?: for (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z))?\.?$/iu.exec(
      line,
    );
  const reschedule = match ? null : appointmentRescheduleMail(line, ingest.providerReceivedAt);
  const printedReference = match?.[1] ?? reschedule?.reference;
  if (!printedReference) return null;
  const lifecycle = reschedule
    ? 'rescheduled'
    : match?.[2]?.toLowerCase() === 'confirmed'
      ? 'confirmed'
      : 'cancelled';
  const at = match?.[3] ? new Date(match[3]) : (reschedule?.previous ?? null);
  if (
    at &&
    match?.[3] &&
    (!Number.isFinite(at.getTime()) || at.toISOString() !== match[3].replace(/Z$/i, '.000Z'))
  )
    return null;
  if (lifecycle === 'confirmed' && (!at || !(at > ingest.providerReceivedAt))) return null;

  const reference = printedReference.toUpperCase();
  const sourceIdentity = createHash('sha256')
    .update(
      JSON.stringify([
        ingest.mailbox.toLowerCase(),
        ingest.fromEmail.toLowerCase(),
        ingest.providerThreadId,
        reference,
      ]),
    )
    .digest('hex');
  const bookingKey = emailBookingKey(ingest.agentId, `appointment-commitment-v1:${sourceIdentity}`);
  return {
    id: emailBookingOccurrenceId(ingest.agentId, bookingKey),
    bookingKey,
    reference,
    lifecycle,
    at,
    replacementAt: reschedule?.next ?? null,
    receivedAt: ingest.providerReceivedAt,
    channelMessageId: ingest.channelMessageId,
  } as const;
}

export function activeAppointmentCommitmentId(
  booking: Records['emailBookingOccurrences'] | null,
  fallbackId: string,
): string | null {
  if (!booking || booking.lifecycle === 'confirmed') return fallbackId;
  if (booking.lifecycle !== 'rescheduled' || !Array.isArray(booking.dates)) return null;
  const [entry] = booking.dates;
  return entry?.kind === 'appointment-commitment' &&
    typeof entry.commitmentId === 'string' &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(entry.commitmentId)
    ? entry.commitmentId
    : null;
}

export function planAppointmentCommitment(
  agentId: string,
  observation: NonNullable<ReturnType<typeof appointmentCommitmentObservation>>,
  current: Records['emailBookingOccurrences'] | null,
  commitment: Records['commitments'] | null,
  source: { id: string; conversationId: string | null },
  now: Date,
) {
  if (
    !emailBookingObservationIsNewer(observation.receivedAt, observation.channelMessageId, current)
  )
    return null;

  const booking = {
    id: observation.id,
    agentId,
    bookingKey: observation.bookingKey,
    lifecycle: observation.lifecycle,
    dates: [],
    sourceChannelMessageId: observation.channelMessageId,
    sourceReceivedAt: observation.receivedAt,
    sourceAuthenticated: true,
    version: (current?.version ?? 0) + 1,
    createdAt: current?.createdAt ?? now,
    updatedAt: now,
  } satisfies Records['emailBookingOccurrences'];

  if (observation.lifecycle === 'confirmed') {
    if (current || commitment || !observation.at || !source.conversationId) return null;
    return {
      booking,
      open: {
        id: observation.id,
        agentId,
        title: `Appointment ${observation.reference}`,
        status: 'open',
        nextAction: 'Attend the appointment.',
        conversationId: source.conversationId,
        sourceMessageId: source.id,
        sourceTaskId: null,
        sourceOccurrenceKey: `appointment:${observation.bookingKey}`,
        reopenedFromId: null,
        reopenOperationId: null,
        kind: 'waiting_on',
        details: '',
        dueAt: observation.at,
        snoozedUntil: null,
        resolvedAt: null,
        resolution: null,
        confidence: '1.00',
        contentHash: observation.bookingKey,
        createdAt: now,
        updatedAt: now,
      } satisfies Records['commitments'],
      close: null,
    };
  }

  if (
    current?.agentId !== agentId ||
    current.bookingKey !== observation.bookingKey ||
    current.sourceAuthenticated !== true ||
    commitment?.id !== activeAppointmentCommitmentId(current, observation.id) ||
    observation.receivedAt <= current.sourceReceivedAt ||
    commitment?.agentId !== agentId ||
    !['open', 'snoozed', 'stale'].includes(commitment.status) ||
    commitment.resolvedAt !== null ||
    commitment.sourceOccurrenceKey !==
      (commitment.id === observation.id
        ? `appointment:${observation.bookingKey}`
        : `appointment:${observation.bookingKey}:${commitment.id}`) ||
    (observation.at && observation.at.getTime() !== commitment.dueAt?.getTime())
  )
    return null;
  const replacementAt = observation.replacementAt;
  const replacementId = replacementAt
    ? emailBookingOccurrenceId(
        agentId,
        JSON.stringify([observation.bookingKey, observation.channelMessageId]),
      )
    : null;
  if (
    replacementId &&
    (!source.conversationId || source.conversationId !== commitment.conversationId)
  )
    return null;
  const open =
    replacementId && replacementAt
      ? {
          ...commitment,
          id: replacementId,
          status: 'open',
          sourceMessageId: source.id,
          sourceOccurrenceKey: `appointment:${observation.bookingKey}:${replacementId}`,
          dueAt: replacementAt,
          snoozedUntil: null,
          resolvedAt: null,
          resolution: null,
          createdAt: now,
          updatedAt: now,
        }
      : null;
  return {
    booking: {
      ...booking,
      dates: open ? [{ kind: 'appointment-commitment', commitmentId: open.id }] : [],
    },
    open,
    close: {
      id: commitment.id,
      patch: {
        status: 'resolved',
        resolvedAt: now,
        snoozedUntil: null,
        resolution: `Appointment ${open ? 'rescheduled' : 'cancelled'}. Evidence: ${observation.channelMessageId}`,
        updatedAt: now,
      },
    },
  };
}

export function commitmentWasRescheduled(resolution: string | null | undefined): boolean {
  return /^Appointment rescheduled\. Evidence: gmail:[^\s]+$/.test(resolution ?? '');
}

export function commitmentIsLinkedAppointment(key: string | null | undefined): boolean {
  return key?.startsWith('appointment:') === true;
}
