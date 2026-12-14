import { createHash } from 'node:crypto';
import { emailIngestReadable } from './email-ingest-readiness.js';
import { completeSenderLines } from './email-provenance-text.js';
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
  emailReply?: InvitationEmailReplyAnchor;
  providerRsvp?: InvitationEmailReplyAnchor & { providerRsvpURL: string };
}

export interface InvitationEmailReplyAnchor {
  signalId: string;
  momentKey: string;
  threadId: string;
  providerMessageId: string;
}

/** Require an instruction from the verified sender in the complete, admitted mail. */
export function invitationExplicitlyRequestsEmailReply(
  text: string,
  provenance: Records['emailIngest']['emailContentProvenance'],
): boolean {
  if (!provenance) return false;
  const lines = completeSenderLines(text, provenance);
  return lines.some((line) =>
    /^Please (?:RSVP by replying to this email|reply to this email (?:with|to confirm) your RSVP)(?: by \d{4}-\d{2}-\d{2})?\.?$/iu.test(
      line,
    ),
  );
}

/** Admit only a sender-authored instruction pointing at a provider event view. */
export function invitationProviderRsvpURL(
  text: string,
  provenance: Records['emailIngest']['emailContentProvenance'],
): string | undefined {
  if (!provenance) return;
  const links = new Set(
    completeSenderLines(text, provenance).flatMap((line) => {
      const match =
        /^Please RSVP at (https:\/\/calendar\.google\.com\/calendar\/event\?eid=[A-Za-z0-9_-]{8,512})\.?$/u.exec(
          line,
        );
      return match?.[1] ? [match[1]] : [];
    }),
  );
  return links.size === 1 ? [...links][0] : undefined;
}

function withInvitationResponseChannel(
  reminder: InvitationReminder,
  signal: InvitationSignal,
  source: Records['emailIngest'],
  text: string,
  earlyFirstKey?: string,
): InvitationReminder {
  if (source.admittedSourceKind !== 'message') return reminder;
  const anchor = {
    signalId: reminder.signalId,
    momentKey: reminder.momentKey,
    providerMessageId: reminder.providerMessageId,
    threadId: signal.threadId,
  };
  if (invitationExplicitlyRequestsEmailReply(text, source.emailContentProvenance)) {
    const momentKey = earlyFirstKey ?? reminder.momentKey;
    return momentKey.startsWith('rsvp-pending:first:')
      ? { ...reminder, momentKey, emailReply: { ...anchor, momentKey } }
      : reminder;
  }
  const providerRsvpURL = invitationProviderRsvpURL(text, source.emailContentProvenance);
  if (providerRsvpURL) return { ...reminder, providerRsvp: { ...anchor, providerRsvpURL } };
  return reminder;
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
): {
  firstKey: string;
  firstPending: boolean;
  deadlineKey: string | null;
  receiptKeys: string[];
  eligible: InvitationReminder[];
} | null {
  if (slot.timeZone !== owner.timezone) return null;
  const receivedAt = Date.parse(root.sourceReceivedAt);
  const firstDue = receivedAt + 48 * 3_600_000;
  const providerMessageId = invitationProviderSource(signal, mail);
  if (
    !invitationReminderWindowOpen(
      slot,
      { eventDate: signal.eventDate, deadline: signal.rsvpDeadline },
      now,
    ) ||
    !Number.isFinite(receivedAt) ||
    receivedAt > +slot.due ||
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
  const deadlineKey = signal.rsvpDeadline
    ? `rsvp-pending:deadline:${signal.invitationIdentity}:${signal.rsvpDeadline}`
    : null;
  if (firstDue > +slot.previous && firstDue <= +slot.due)
    eligible.push({ ...fields, momentKey: firstKey });
  if (deadlineKey && signal.rsvpDeadline === leadDate)
    eligible.push({ ...fields, momentKey: deadlineKey });
  const receiptKeys = deadlineKey ? [firstKey, deadlineKey] : [firstKey];
  return eligible.length
    ? { firstKey, firstPending: firstDue > +slot.due, deadlineKey, receiptKeys, eligible }
    : null;
}

/** A first mention on the deadline day covers both stages. A deadline reminder
 * that fires first also covers the later first mention for that same deadline. */
export function selectInvitationReminder(
  candidate: NonNullable<ReturnType<typeof invitationReminderFromSource>>,
  receipts: readonly Pick<Records['commitmentDigestMentions'], 'momentKey' | 'deliveredAt'>[],
  slot: InvitationReminderSlot,
  evidence: { signal: InvitationSignal; source: Records['emailIngest']; text: string },
): InvitationReminder | null {
  const today = ownerLocalDay(slot.timeZone, slot.due);
  if (
    receipts.some(
      (receipt) =>
        receipt.momentKey === candidate.deadlineKey ||
        (receipt.momentKey === candidate.firstKey &&
          ownerLocalDay(slot.timeZone, receipt.deliveredAt) === today),
    )
  )
    return null;
  const selected = candidate.eligible.find(
    (item) => !receipts.some((receipt) => receipt.momentKey === item.momentKey),
  );
  if (!selected) return null;
  // Keep the existing first-key reply contract when an authorized deadline
  // reminder is also the owner's first opportunity to respond.
  const earlyFirstKey =
    candidate.firstPending &&
    selected.momentKey === candidate.deadlineKey &&
    !receipts.some(({ momentKey }) => momentKey === candidate.firstKey)
      ? candidate.firstKey
      : undefined;
  return withInvitationResponseChannel(
    selected,
    evidence.signal,
    evidence.source,
    evidence.text,
    earlyFirstKey,
  );
}

export const INVITATION_REMINDER_LIMIT = 5;
