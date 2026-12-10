export const pulseMailFeedbackReasons = [
  'already_knew',
  'wrong_or_outdated',
  'not_relevant',
] as const;

export type PulseMailFeedbackReason = (typeof pulseMailFeedbackReasons)[number];

export function isPulseMailFeedbackReason(value: unknown): value is PulseMailFeedbackReason {
  return pulseMailFeedbackReasons.some((reason) => reason === value);
}

export type PulseMailFeedbackChoice = { reason: PulseMailFeedbackReason; operationId: string };

export type PulseMailFeedbackReceipt = PulseMailFeedbackChoice & { savedAt: Date };

export type PulseMailFeedbackDelivery = {
  agentId: string;
  conversationId: string;
  messageId: string;
};

export interface PulseMailFeedbackRepository {
  feedback(
    delivery: PulseMailFeedbackDelivery,
    choice?: PulseMailFeedbackChoice,
  ): Promise<{ feedback: PulseMailFeedbackReceipt | null } | null>;
}

/** Only the producer's uniquely bound, visible mail alert is eligible. */
export function pulseMailSource(row: {
  role?: unknown;
  origin?: unknown;
  hiddenAt?: unknown;
  parts?: unknown;
}): string | undefined {
  if (
    row.role !== 'assistant' ||
    row.origin !== 'assistant' ||
    row.hiddenAt != null ||
    !Array.isArray(row.parts)
  )
    return undefined;
  const sources = row.parts.flatMap((part) => {
    const card = part?.type === 'data-card' ? part.data : undefined;
    return card?.kind === 'proactive-alert' &&
      card.category === 'email' &&
      typeof card.pulseMailSource === 'string' &&
      card.pulseMailSource &&
      card.id === `mail-action:${card.pulseMailSource}`
      ? [card.pulseMailSource as string]
      : [];
  });
  return sources.length === 1 ? sources[0] : undefined;
}
