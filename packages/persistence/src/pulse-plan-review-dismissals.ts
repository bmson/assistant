import {
  birthdayGiftPlanOrigin,
  birthdayGiftReceipt,
  storedBirthdayGiftReference,
} from './birthday-gift-idea.js';
import { briefingMessageKey, isScheduledMorningStackActivityTask } from './briefing.js';
import { savedMorningStackParts } from './notifications.js';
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

export const scheduledSuggestionKinds = {
  'household-handoff': 'Household driving handoffs',
  'birthday-gift-plan': 'Birthday gift plans',
} as const;

export type ScheduledSuggestionKind = keyof typeof scheduledSuggestionKinds;
export interface ScheduledSuggestionRatings {
  useful: number;
  notUseful: number;
  unverifiedRatings: number;
}
export type ReadScheduledSuggestionDismissals<
  Counts extends PlanReviewDismissals = PlanReviewDismissals,
> = (agentId: string, asOf: Date) => Promise<(Counts & { kind: ScheduledSuggestionKind })[]>;

export interface ScheduledSuggestionTarget {
  kind: ScheduledSuggestionKind;
  suggestionId: string;
  sourceRef: string;
}

const suggestionIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The publisher attaches freshly created proposals alongside the saved briefing. */
export function scheduledSuggestionTargets(parts: unknown, taskId: string, agentId: string) {
  if (!Array.isArray(parts) || !savedMorningStackParts(parts, taskId)) return [];
  const gift = storedBirthdayGiftReference(parts);
  const proposals = parts.flatMap((part): ScheduledSuggestionTarget[] => {
    const id = part?.suggestionId;
    if (part?.type !== 'suggestion' || typeof id !== 'string' || !suggestionIdPattern.test(id))
      return [];
    if (part.birthdayGiftPlan === true)
      return gift
        ? [
            {
              kind: 'birthday-gift-plan',
              suggestionId: id,
              sourceRef: birthdayGiftReceipt(agentId, gift),
            },
          ]
        : [];
    const card = part.contextCard;
    return card?.kind === 'proactive-alert' &&
      typeof card.id === 'string' &&
      /^household-handoff:[a-f0-9]{64}$/.test(card.id)
      ? [{ kind: 'household-handoff', suggestionId: id, sourceRef: card.id }]
      : [];
  });
  return proposals.filter(
    (target) =>
      proposals.filter(
        (other) => other.kind === target.kind || other.suggestionId === target.suggestionId,
      ).length === 1,
  );
}

type ScheduledSuggestionMessage = Pick<
  Records['messages'],
  | 'id'
  | 'taskId'
  | 'channelMessageId'
  | 'conversationId'
  | 'role'
  | 'origin'
  | 'hiddenAt'
  | 'createdAt'
>;

export function isScheduledSuggestionMessage(
  message: ScheduledSuggestionMessage,
  task: Parameters<typeof isScheduledMorningStackActivityTask>[0],
  agentId: string,
) {
  const key = briefingMessageKey(task.id);
  return (
    message.taskId === task.id &&
    task.agentId === agentId &&
    isScheduledMorningStackActivityTask(task) &&
    (message.id === key || message.channelMessageId === key) &&
    message.role === 'assistant' &&
    message.origin === 'assistant' &&
    message.hiddenAt == null &&
    message.createdAt instanceof Date
  );
}

export function scheduledSuggestionDisposition(
  target: ScheduledSuggestionTarget,
  message: ScheduledSuggestionMessage,
  agentId: string,
  suggestion: Pick<
    Records['suggestions'],
    | 'id'
    | 'agentId'
    | 'conversationId'
    | 'status'
    | 'origin'
    | 'sourceRef'
    | 'createdAt'
    | 'updatedAt'
  >,
  asOf: Date,
  giftReceipt?: Pick<Records['maintenanceCursors'], 'name' | 'cursor'>,
) {
  const gift = target.kind === 'birthday-gift-plan';
  if (
    suggestion.id !== target.suggestionId ||
    suggestion.agentId !== agentId ||
    suggestion.conversationId !== message.conversationId ||
    suggestion.origin !== (gift ? birthdayGiftPlanOrigin : 'household_handoff') ||
    suggestion.sourceRef !== target.sourceRef ||
    !(suggestion.createdAt instanceof Date) ||
    +suggestion.createdAt > +message.createdAt ||
    (message.taskId &&
      message.id === briefingMessageKey(message.taskId) &&
      +suggestion.createdAt !== +message.createdAt) ||
    (gift && (giftReceipt?.name !== target.sourceRef || giftReceipt.cursor !== message.id))
  )
    return [];
  const dismissed =
    suggestion.status === 'dismissed' &&
    suggestion.updatedAt instanceof Date &&
    suggestion.updatedAt >= message.createdAt &&
    suggestion.updatedAt < asOf;
  return [
    {
      kind: target.kind,
      momentKey: target.sourceRef,
      messageId: message.id,
      status: dismissed ? 'dismissed' : 'other',
    },
  ];
}

export function countScheduledSuggestionDismissals(
  links: ReturnType<typeof scheduledSuggestionDisposition>,
) {
  return (Object.keys(scheduledSuggestionKinds) as ScheduledSuggestionKind[]).map((kind) => ({
    kind,
    ...countPlanReviewDismissals(links.filter((link) => link.kind === kind)),
  }));
}
