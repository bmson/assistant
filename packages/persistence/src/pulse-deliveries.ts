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
