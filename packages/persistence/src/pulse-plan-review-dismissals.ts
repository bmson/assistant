import type { Records } from './records.js';

export const planReviewMomentKind = 'situation-change';
export const planningSuggestions = {
  'mail-action': 'Mail actions',
  'trip-pack': 'Trip plans',
  'thanksgiving-pack': 'Thanksgiving plans',
} as const;
export type DismissiblePulseKind = typeof planReviewMomentKind | keyof typeof planningSuggestions;

export function planningSuggestionOrigin(kind: string) {
  return kind === 'trip-pack' ? 'trip-pack' : 'pulse';
}
export const mailActionKeyPrefix = 'mail-action:';

export function planningSuggestionCategory(kind: string) {
  return kind === 'mail-action' ? 'email' : 'commitment';
}

function planningSuggestionSource(kind: string, key: string) {
  if (kind !== 'mail-action') return key;
  return key.startsWith(mailActionKeyPrefix) && key.length > mailActionKeyPrefix.length
    ? `pulse:${key.slice(mailActionKeyPrefix.length)}`
    : null;
}

export const planReviewReadLimit = 500;

export function planReviewDeliveryStart(asOf: Date): Date {
  return new Date(asOf.getTime() - 24 * 60 * 60_000);
}

export interface PlanReviewDismissals {
  eligible: number;
  dismissed: number;
}

export type ReadPlanReviewDismissals = (
  agentId: string,
  asOf: Date,
  kind?: DismissiblePulseKind,
) => Promise<PlanReviewDismissals>;

export function attachedPlanReviewSuggestion(
  parts: unknown,
  cardId: string,
  kind: string = planReviewMomentKind,
): string | null {
  if (!Array.isArray(parts)) return null;
  let cardCount = 0;
  const suggestions: unknown[] = [];
  for (const part of parts) {
    if (part?.type === 'data-card' && part.data?.id === cardId) {
      if (
        part.data.kind !== 'proactive-alert' ||
        part.data.category !== planningSuggestionCategory(kind)
      )
        return null;
      cardCount++;
    }
    if (part?.type === 'suggestion') suggestions.push(part.suggestionId);
  }
  const [suggestionId] = suggestions;
  return cardCount === 1 &&
    suggestions.length === 1 &&
    typeof suggestionId === 'string' &&
    suggestionId.length > 0
    ? suggestionId
    : null;
}

export function matchesPlanReviewSuggestion(
  moment: Pick<Records['proactiveMoments'], 'agentId' | 'momentKey' | 'deliveredAt' | 'kind'>,
  message: Pick<
    Records['messages'],
    'conversationId' | 'role' | 'origin' | 'createdAt' | 'parts' | 'hiddenAt'
  >,
  suggestion: Pick<
    Records['suggestions'],
    'id' | 'agentId' | 'conversationId' | 'origin' | 'sourceRef' | 'createdAt'
  >,
): boolean {
  return (
    suggestion.agentId === moment.agentId &&
    suggestion.sourceRef != null &&
    suggestion.sourceRef === planningSuggestionSource(moment.kind, moment.momentKey) &&
    suggestion.origin === planningSuggestionOrigin(moment.kind) &&
    suggestion.conversationId === message.conversationId &&
    message.hiddenAt == null &&
    message.role === 'assistant' &&
    message.origin === 'assistant' &&
    message.createdAt.getTime() === moment.deliveredAt.getTime() &&
    suggestion.createdAt.getTime() === moment.deliveredAt.getTime() &&
    attachedPlanReviewSuggestion(message.parts, moment.momentKey, moment.kind) === suggestion.id
  );
}

export function countPlanReviewDismissals(
  links: readonly { momentKey: string; messageId: string; status: string }[],
): PlanReviewDismissals {
  const byMoment = new Map<string, Map<string, string>>();
  for (const { momentKey, messageId, status } of links) {
    const notices = byMoment.get(momentKey) ?? new Map<string, string>();
    notices.set(messageId, status);
    byMoment.set(momentKey, notices);
  }
  let eligible = 0;
  let dismissed = 0;
  for (const notices of byMoment.values()) {
    if (notices.size !== 1) continue;
    eligible++;
    if (notices.values().next().value === 'dismissed') dismissed++;
  }
  return { eligible, dismissed };
}
