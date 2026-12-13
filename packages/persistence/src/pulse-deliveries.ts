import { createHash } from 'node:crypto';
import { momentReceiptId } from './moment-framework.js';
import type { Records } from './records.js';
import { RENEWAL_DIGEST_MESSAGE_PART } from './renewal-schedule.js';

export const pulseDeliveryReadLimit = 500;

export function pulseDeliveryWindowStart(asOf: Date): Date {
  return new Date(asOf.getTime() - 24 * 60 * 60_000);
}

export interface PulseDeliveryClaim {
  momentKey: string;
  kind: string;
  hasSavedNotice: boolean;
}

export type ReadSavedPulseDeliveryClaims = (
  agentId: string,
  asOf: Date,
) => Promise<PulseDeliveryClaim[]>;

/** Match the card identity written by Pulse, including planning notices with no phone leg. */
export function hasPulseNoticeCard(parts: unknown, momentKey: string): boolean {
  return (
    Array.isArray(parts) &&
    parts.some(
      (part) =>
        part?.type === 'data-card' &&
        part.data?.kind === 'proactive-alert' &&
        part.data.id === momentKey,
    )
  );
}

/** UUID-shaped notice identity remains fixed across transaction and task retries. */
export function pulseNoticeMessageId(agentId: string, momentKey: string): string {
  const hex = createHash('sha256')
    .update(JSON.stringify(['pulse-notice', agentId, momentKey]))
    .digest('hex');
  const variant = ((Number.parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function isTextOnlyProactiveNotice(kind: string): boolean {
  return kind === 'sweep-recovery' || kind === 'watchdog-outage';
}

export function hasRenewalDigestNotice(parts: unknown): boolean {
  if (!Array.isArray(parts)) return false;
  const digests = parts.filter((part) => part?.type === RENEWAL_DIGEST_MESSAGE_PART);
  const items: unknown = digests[0]?.data?.items;
  return digests.length === 1 && Array.isArray(items) && items.length > 0;
}

export function publishedPulseNoticeId(
  agentId: string,
  kind: string,
  momentKey: string,
): string | undefined {
  if (
    (isTextOnlyProactiveNotice(kind) && momentKey.startsWith(`${kind}:`)) ||
    (kind === 'renewal' && /^renewal:digest:[0-9]{4}-(?:0[1-9]|1[0-2])$/.test(momentKey)) ||
    (kind === 'conflict-proposal' && /^calendar-conflict:[a-f0-9]{64}$/u.test(momentKey))
  )
    return pulseNoticeMessageId(agentId, momentKey);
}

export const commitmentClosedKind = 'commitment-closed';

export function isCommitmentClosedGroup(key: string): boolean {
  return /^commitment-closed:[a-f0-9]{64}$/.test(key);
}

export function matchesCommitmentClosedReceipt(
  receipt: Records['commitmentDigestMentions'],
  notice: Pick<Records['messages'], 'id' | 'createdAt' | 'parts'>,
): boolean {
  return (
    receipt.id === momentReceiptId(receipt.agentId, receipt.momentKey) &&
    receipt.messageId === pulseNoticeMessageId(receipt.agentId, receipt.momentKey) &&
    notice.id === receipt.messageId &&
    notice.createdAt.getTime() === receipt.deliveredAt.getTime() &&
    hasPulseNoticeCard(notice.parts, receipt.momentKey)
  );
}

export const shipmentDeliveryKind = 'delivery-today';

export function shipmentNoticeKeys(parts: unknown): string[] {
  if (!Array.isArray(parts)) return [];
  return parts.flatMap((part) => {
    const id = part?.data?.id;
    return part?.type === 'data-card' &&
      part.data?.kind === 'proactive-alert' &&
      typeof id === 'string' &&
      id.startsWith(`${shipmentDeliveryKind}:`) &&
      id.length > shipmentDeliveryKind.length + 1
      ? [id]
      : [];
  });
}
