import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Records } from './records.js';

export const PULSE_MAIL_RESOLUTION_CATEGORY = 'ASSISTANT_MAIL_OBLIGATION';
export const PULSE_MAIL_RESOLUTION_PART = 'data-pulse-mail-resolution';

export const pulseMailResolutionTarget = z.object({
  agentId: z.uuid(),
  conversationId: z.uuid(),
  messageId: z.uuid(),
  expectedVersion: z.number().int().min(1).max(2_147_483_646),
});
export type PulseMailResolutionTarget = z.infer<typeof pulseMailResolutionTarget>;

const resolutionReceipt = z.object({
  operationId: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.literal('resolved'),
  version: z.number().int().positive(),
  resolvedAt: z.iso.datetime(),
});
export type PulseMailResolutionReceipt = z.infer<typeof resolutionReceipt>;
const snoozeReceipt = resolutionReceipt.omit({ status: true, resolvedAt: true }).extend({
  status: z.literal('snoozed'),
  snoozedUntil: z.iso.datetime(),
});
export type PulseMailNotificationDecision = 'resolve' | 'snooze';
export type PulseMailNotificationReceipt =
  | PulseMailResolutionReceipt
  | z.infer<typeof snoozeReceipt>;

const MAIL_NOTIFICATION_SNOOZE_MS = 24 * 3600_000;

export function pulseMailNotificationWakeAt(now: Date): Date {
  return new Date(now.getTime() + MAIL_NOTIFICATION_SNOOZE_MS);
}

const resolutionPart = z.object({
  type: z.literal(PULSE_MAIL_RESOLUTION_PART),
  data: z.object({
    expectedVersion: pulseMailResolutionTarget.shape.expectedVersion,
    source: z.string().regex(/^[a-f0-9]{64}$/),
    receipt: resolutionReceipt.optional(),
    snoozeReceipt: snoozeReceipt.optional(),
  }),
});
const mailCard = z.object({
  type: z.literal('data-card'),
  data: z.object({
    kind: z.literal('proactive-alert'),
    category: z.literal('email'),
    id: z.string().startsWith('mail-action:'),
  }),
});

export function pulseMailResolutionSource(
  channelMessageId: string,
  thread: string,
  message: string,
) {
  return createHash('sha256')
    .update(JSON.stringify([channelMessageId, thread, message]))
    .digest('hex');
}

export function savedPulseMailResolution(
  message: Pick<
    Records['messages'],
    'id' | 'conversationId' | 'role' | 'origin' | 'hiddenAt' | 'parts'
  >,
  target: PulseMailResolutionTarget,
  decision: PulseMailNotificationDecision = 'resolve',
) {
  if (
    message.id !== target.messageId ||
    message.conversationId !== target.conversationId ||
    message.role !== 'assistant' ||
    message.origin !== 'assistant' ||
    message.hiddenAt ||
    !Array.isArray(message.parts)
  )
    return null;
  const parts: unknown[] = message.parts;
  const markers = parts.flatMap((part, index) => {
    const parsed = resolutionPart.safeParse(part);
    return parsed.success ? [{ index, part: parsed.data }] : [];
  });
  const cards = parts.flatMap((part) => {
    const parsed = mailCard.safeParse(part);
    return parsed.success ? [parsed.data.data.id.slice('mail-action:'.length)] : [];
  });
  const marker = markers[0];
  const channelMessageId = cards[0];
  if (
    markers.length !== 1 ||
    cards.length !== 1 ||
    !marker ||
    !channelMessageId ||
    marker.part.data.expectedVersion !== target.expectedVersion
  )
    return null;
  const operationId = createHash('sha256')
    .update(
      JSON.stringify([
        decision === 'resolve' ? 'pulse-mail-resolve' : 'pulse-mail-snooze',
        target.agentId,
        target.conversationId,
        target.messageId,
      ]),
    )
    .digest('hex');
  const version = target.expectedVersion + 1;
  const { source } = marker.part.data;
  const receiptField = decision === 'resolve' ? 'receipt' : 'snoozeReceipt';
  const receipt = marker.part.data[receiptField];
  if (receipt && (receipt.operationId !== operationId || receipt.version !== version)) return null;
  return {
    channelMessageId,
    source,
    receipt,
    decide(now: Date) {
      const result: PulseMailNotificationReceipt =
        decision === 'resolve'
          ? { operationId, status: 'resolved', version, resolvedAt: now.toISOString() }
          : {
              operationId,
              status: 'snoozed',
              version,
              snoozedUntil: pulseMailNotificationWakeAt(now).toISOString(),
            };
      return {
        receipt: result,
        parts: parts.map((part, index) =>
          index === marker.index
            ? { ...marker.part, data: { ...marker.part.data, [receiptField]: result } }
            : part,
        ),
      };
    },
  };
}

/** Derive when the exact saved Snooze occurred from its fixed-duration receipt. */
export function savedPulseMailSnoozedAt(
  message: Parameters<typeof savedPulseMailResolution>[0],
  agentId: string,
): number | undefined {
  if (!Array.isArray(message.parts)) return;
  const marker = resolutionPart.safeParse(
    message.parts.find((part) => part?.type === PULSE_MAIL_RESOLUTION_PART),
  );
  if (!marker.success || !marker.data.data.snoozeReceipt) return;
  const receipt = savedPulseMailResolution(
    message,
    {
      agentId,
      conversationId: message.conversationId,
      messageId: message.id,
      expectedVersion: marker.data.data.expectedVersion,
    },
    'snooze',
  )?.receipt;
  if (receipt?.status === 'snoozed')
    return Date.parse(receipt.snoozedUntil) - MAIL_NOTIFICATION_SNOOZE_MS;
}

export function isConfirmedOpenEmailObligation(
  row: Pick<
    Records['emailIngest'],
    'obligationStatus' | 'obligationDecision' | 'obligationDecisionAt' | 'securityIncidentId'
  >,
) {
  return (
    row.obligationStatus === 'open' &&
    (row.obligationDecision === 'confirm_open' || row.obligationDecision === 'reopen') &&
    row.obligationDecisionAt != null &&
    row.securityIncidentId == null
  );
}

export function pulseMailResolutionPart(
  moment: { kind: string; key: string },
  source: {
    channelMessageId: string;
    threadId: string;
    providerMessageId: string;
    obligationVersion: number;
  },
  row: Parameters<typeof isConfirmedOpenEmailObligation>[0],
) {
  if (
    moment.kind !== 'mail-action' ||
    moment.key !== `mail-action:${source.channelMessageId}` ||
    !isConfirmedOpenEmailObligation(row) ||
    !pulseMailResolutionTarget.shape.expectedVersion.safeParse(source.obligationVersion).success
  )
    return null;
  return {
    type: PULSE_MAIL_RESOLUTION_PART,
    data: {
      expectedVersion: source.obligationVersion,
      source: pulseMailResolutionSource(
        source.channelMessageId,
        source.threadId,
        source.providerMessageId,
      ),
    },
  };
}
