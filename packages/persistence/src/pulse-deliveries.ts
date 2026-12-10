import { createHash } from 'node:crypto';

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
