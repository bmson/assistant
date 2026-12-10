import { createHash } from 'node:crypto';
import { emailIngestReadable } from './email-ingest-readiness.js';
import { type InvitationSignal, invitationProviderSource } from './invitation-signal.js';
import { momentReceiptId } from './moment-framework.js';
import { ownerLocalDay } from './nudge-policy.js';
import type { Records } from './records.js';

export interface InvitationReminderSlot {
  previous: Date;
  due: Date;
  timeZone: string;
}

export interface InvitationReminder {
  signalId: string;
  momentKey: string;
  title: string;
  providerMessageId: string;
  deadline: string | null;
  eventDate: string | null;
}

function hash(fields: string[]): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export function invitationReminderReceiptId(agentId: string, momentKey: string): string {
  return momentReceiptId(agentId, momentKey);
}

export function invitationReminderRootId(signal: InvitationSignal): string {
  return hash([signal.agentId, 'invitation', signal.invitationIdentity]);
}

export function invitationReminderWindowOpen(
  slot: InvitationReminderSlot,
  reminder: Pick<InvitationReminder, 'deadline' | 'eventDate'>,
  now: Date,
): boolean {
  const day = ownerLocalDay(slot.timeZone, now);
  return (
    now >= slot.due &&
    ownerLocalDay(slot.timeZone, slot.due) === day &&
    (reminder.eventDate === null || reminder.eventDate > day) &&
    (reminder.deadline === null || reminder.deadline >= day)
  );
}

export function invitationReminderFromSource(
  signal: InvitationSignal,
  root: InvitationSignal,
  mail: Records['emailIngest'],
  owner: { id: string; email: string; timezone: string },
  slot: InvitationReminderSlot,
  now: Date,
): { firstKey: string; eligible: InvitationReminder[] } | null {
  if (slot.timeZone !== owner.timezone) return null;
  const due = Date.parse(root.sourceReceivedAt) + 48 * 3_600_000;
  const providerMessageId = invitationProviderSource(signal, mail);
  if (
    !invitationReminderWindowOpen(
      slot,
      { eventDate: signal.eventDate, deadline: signal.rsvpDeadline },
      now,
    ) ||
    !Number.isFinite(due) ||
    due > +slot.due ||
    signal.agentId !== owner.id ||
    root.id !== invitationReminderRootId(signal) ||
    root.agentId !== owner.id ||
    root.invitationIdentity !== signal.invitationIdentity ||
    root.sourceMessageId !== signal.rootMessageId ||
    root.sourceRefs[0].id !== signal.invitationSourceId ||
    signal.recipient !== owner.email.toLowerCase() ||
    signal.lifecycle !== 'active' ||
    signal.responseStatus !== 'awaiting' ||
    !signal.requestsRsvp ||
    !signal.organizerEvidence.pending ||
    signal.reply ||
    signal.validFrom > now.toISOString() ||
    signal.validTo !== null ||
    signal.supersededBy !== null ||
    (mail.admittedSourceKind !== 'message' && mail.admittedSourceKind !== 'automated_source') ||
    !emailIngestReadable(mail) ||
    !providerMessageId ||
    !/^[A-Za-z0-9_-]{1,256}$/u.test(providerMessageId)
  )
    return null;
  const firstKey = `rsvp-pending:first:${signal.invitationIdentity}`;
  const fields = {
    signalId: signal.id,
    title: signal.title,
    providerMessageId,
    deadline: signal.rsvpDeadline,
    eventDate: signal.eventDate,
  };
  const day = ownerLocalDay(slot.timeZone, slot.due);
  const leadDate = new Date(Date.parse(`${day}T00:00:00Z`) + 3 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const eligible: InvitationReminder[] = [];
  if (due > +slot.previous) eligible.push({ ...fields, momentKey: firstKey });
  if (signal.rsvpDeadline === leadDate)
    eligible.push({
      ...fields,
      momentKey: `rsvp-pending:deadline:${signal.invitationIdentity}:${leadDate}`,
    });
  return eligible.length ? { firstKey, eligible } : null;
}

/** A first mention on the deadline reminder day satisfies both stages. */
export function selectInvitationReminder(
  candidate: NonNullable<ReturnType<typeof invitationReminderFromSource>>,
  receipts: readonly Pick<Records['commitmentDigestMentions'], 'momentKey' | 'deliveredAt'>[],
  slot: InvitationReminderSlot,
): InvitationReminder | null {
  const today = ownerLocalDay(slot.timeZone, slot.due);
  if (
    receipts.some(
      (receipt) =>
        receipt.momentKey === candidate.firstKey &&
        ownerLocalDay(slot.timeZone, receipt.deliveredAt) === today,
    )
  )
    return null;
  return (
    candidate.eligible.find(
      (item) => !receipts.some((receipt) => receipt.momentKey === item.momentKey),
    ) ?? null
  );
}

export const INVITATION_REMINDER_LIMIT = 5;
