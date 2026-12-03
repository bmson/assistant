import { z } from 'zod';
import { completeSenderLines } from './email-provenance-text.js';
import type { EmailContentProvenanceSnapshot } from './email-sync.js';

const reference = '[A-Za-z0-9][A-Za-z0-9._@-]{0,127}';
const rfcId = /^<[^<>\s]{1,254}>$/u;
const date = z.iso.date();

export const sentInvitationReply = z
  .object({
    messageId: z.string().min(1).max(256),
    rfcMessageId: z.string().regex(rfcId),
    inReplyTo: z.string().regex(rfcId),
    threadId: z.string().min(1).max(256),
    from: z.email(),
    to: z.email(),
    sentAt: z.iso.datetime({ precision: 3 }),
    quote: z.string().min(1).max(256),
    status: z.enum(['accepted', 'declined']),
  })
  .strict();

export interface InvitationAdmission {
  recipient: string;
  inReplyTo: string | null;
  /** Coverage is incomplete when the exact thread or the linked reply is ambiguous. */
  response: { complete: boolean; reply: z.infer<typeof sentInvitationReply> | null };
}

export function singleInvitationAddress(value: string): string | null {
  const trimmed = value.trim();
  const address = /^[^<>,:;]*<([^<>]+)>$/u.exec(trimmed)?.[1] ?? trimmed;
  return z.email().safeParse(address).success ? address.toLowerCase() : null;
}

export function invitationMessageId(value: string): string | null {
  const id = value.trim();
  return rfcId.test(id) ? id : null;
}

export function invitationReplyStatus(
  quote: string,
  eventReference: string,
): 'accepted' | 'declined' | null {
  const match = new RegExp(
    `^RSVP\\s+(?:for\\s+)?(${reference}):\\s*(accepted|declined)\\.?$`,
    'iu',
  ).exec(quote);
  if (match?.[1] !== eventReference) return null;
  const status = match[2]?.toLowerCase();
  return status === 'accepted' || status === 'declined' ? status : null;
}

const REFERENCE = new RegExp(
  `^(?:Invitation|Event) (?:ID|reference):\\s*(${reference})\\.?$`,
  'iu',
);
const INVITED =
  /^(?:You(?:'re|’re| are) invited to|We invite you to) (.{1,160}?)(?: on (\d{4}-\d{2}-\d{2}))?\.$/iu;
const EVENT_DATE = /^(?:Event date|Event day):\s*(\d{4}-\d{2}-\d{2})\.?$/iu;
const DEADLINE = /^(?:Please RSVP (?:by|on)|RSVP deadline:)\s*(\d{4}-\d{2}-\d{2})\.?$/iu;
const PENDING =
  /^(?:RSVP status:\s*(?:awaiting your response|pending)|We are still awaiting your RSVP)\.?$/iu;
const UPDATE = /^(?:Invitation update|This invitation (?:has been|was) updated)\.?$/iu;
const CANCEL =
  /^(?:(?:This|The) (?:event|invitation) (?:is|was|has been) cancel(?:l)?ed|Invitation cancel(?:l)?ed)\.?$/iu;

function selection<T>(items: readonly T[], value: (item: T) => string | undefined) {
  const first = items[0];
  if (!first) return undefined;
  return items.every((item) => value(item) === value(first)) ? first : null;
}

export function extractInvitationEvidence(
  text: string,
  provenance: EmailContentProvenanceSnapshot,
) {
  const lines = completeSenderLines(text, provenance);
  const identifiers = lines.flatMap((line) => {
    const match = REFERENCE.exec(line);
    // A full stop ends the sentence, while dots within a reference remain intact.
    const id = match?.[1]?.replace(/\.$/u, '');
    return id ? [{ value: id, quote: line }] : [];
  });
  const identifier = selection(identifiers, (item) => item.value);
  if (!identifier) return null;
  const invitations = lines.flatMap((line) => {
    const match = INVITED.exec(line);
    return match?.[1] ? [{ title: match[1], date: match[2], quote: line }] : [];
  });
  const invitation = selection(invitations, (item) => JSON.stringify([item.title, item.date]));
  const update = lines.find((line) => UPDATE.test(line));
  const cancel = lines.find((line) => CANCEL.test(line));
  const actions = [invitation?.quote, update, cancel].filter((line): line is string =>
    Boolean(line),
  );
  if (invitation === null || actions.length !== 1 || !actions[0]) return null;

  const dates = (pattern: RegExp) =>
    lines.flatMap((line) => {
      const day = pattern.exec(line)?.[1];
      return day ? [{ value: day, quote: line }] : [];
    });
  const statedDate = dates(EVENT_DATE);
  if (invitation?.date) statedDate.push({ value: invitation.date, quote: invitation.quote });
  const eventDate = selection(statedDate, (item) => item.value);
  const deadline = selection(dates(DEADLINE), (item) => item.value);
  if (
    eventDate === null ||
    deadline === null ||
    (eventDate && !date.safeParse(eventDate.value).success) ||
    (deadline && !date.safeParse(deadline.value).success) ||
    (invitation && !eventDate && !deadline)
  )
    return null;

  return {
    reference: identifier,
    action: cancel ? ('cancel' as const) : update ? ('update' as const) : ('invite' as const),
    actionQuote: actions[0],
    title: invitation?.title ?? null,
    eventDate: eventDate ?? null,
    deadline: deadline ?? null,
    pendingQuote: lines.find((line) => PENDING.test(line)) ?? null,
    requestsRsvp: Boolean(deadline || lines.some((line) => /^Please RSVP\.?$/iu.test(line))),
  };
}
