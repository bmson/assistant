import { createHash } from 'node:crypto';
import { z } from 'zod';

export const invitationRsvpChoice = z.enum(['accepted', 'declined']);
export type InvitationRsvpChoice = z.infer<typeof invitationRsvpChoice>;

export const invitationRsvpAnchor = z
  .object({
    signalId: z.string().regex(/^[a-f0-9]{64}$/u),
    momentKey: z.string().regex(/^rsvp-pending:first:[a-f0-9]{64}$/u),
    threadId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
    providerMessageId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/u),
  })
  .strict();

const providerAnchor = invitationRsvpAnchor.extend({
  momentKey: z
    .string()
    .regex(/^rsvp-pending:(?:first:[a-f0-9]{64}|deadline:[a-f0-9]{64}:\d{4}-\d{2}-\d{2})$/u),
  providerRsvpURL: z
    .string()
    .regex(/^https:\/\/calendar\.google\.com\/calendar\/event\?eid=[A-Za-z0-9_-]{8,512}$/u),
});

export const invitationRsvpScope = z
  .object({
    messageId: z
      .string()
      .refine(
        (id) =>
          z.uuid().safeParse(id.startsWith('briefing:') ? id.slice('briefing:'.length) : id)
            .success,
      ),
    conversationId: z.uuid(),
    signalId: invitationRsvpAnchor.shape.signalId,
  })
  .strict();
export type InvitationRsvpScope = z.infer<typeof invitationRsvpScope>;

export const invitationRsvpRequest = z
  .object({
    scope: invitationRsvpScope,
    choice: invitationRsvpChoice,
  })
  .strict();

export type InvitationRsvpRequest = z.infer<typeof invitationRsvpRequest>;

export interface InvitationRsvpSendBinding {
  mailbox: string;
  organizer: string;
  providerMessageId: string;
  threadId: string;
  sourceReceivedAt: string;
  sourceInReplyTo: string | null;
  current(): Promise<{
    to: string[];
    subject: string;
    body: string;
    threadId: string;
    inReplyToRfcId: string;
  } | null>;
}

export function invitationRsvpEventId(agentId: string, scope: InvitationRsvpScope): string {
  return (
    'invitation-rsvp:' +
    createHash('sha256')
      .update(JSON.stringify([agentId, scope.messageId, scope.signalId]))
      .digest('hex')
  );
}

/** A rendered row is a hint. The caller separately verifies its saved delivery receipt. */
export function savedInvitationRsvpAnchor(parts: unknown, signalId: string) {
  if (!Array.isArray(parts)) return null;
  const matches = parts.flatMap((part) => {
    if (
      part?.type !== 'data-card' ||
      part.data?.kind !== 'briefing' ||
      !Array.isArray(part.data.sections)
    )
      return [];
    return part.data.sections.flatMap((section: unknown) => {
      const row = section as {
        type?: unknown;
        items?: Array<{ invitationEmailReply?: unknown; invitationProviderRsvp?: unknown }>;
      } | null;
      if (row?.type !== 'attention' || !Array.isArray(row.items)) return [];
      return row.items.flatMap((item) => {
        return (['email', 'provider'] as const).flatMap((channel) => {
          const raw =
            channel === 'email' ? item?.invitationEmailReply : item?.invitationProviderRsvp;
          const parsed = (channel === 'email' ? invitationRsvpAnchor : providerAnchor).safeParse(
            raw,
          );
          return parsed.success && parsed.data.signalId === signalId
            ? [{ ...parsed.data, channel }]
            : [];
        });
      });
    });
  });
  return matches.length === 1 ? (matches[0] ?? null) : null;
}
