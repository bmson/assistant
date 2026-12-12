import type { PulseMailFeedbackReason, PulseMailFeedbackReceipt } from './pulse-mail-feedback.js';
import type { Records } from './records.js';

const ratingCardCategories = {
  'event-lead': 'event',
  'bill-due': 'email',
  'mail-action': 'email',
  'practice-change': 'event',
  'commitment-due': 'commitment',
  'situation-change': 'commitment',
  'thanksgiving-pack': 'commitment',
  'trip-pack': 'commitment',
  'calendar-unverified': 'event',
  'calendar-cancelled': 'event',
  'calendar-moved': 'event',
  'calendar-declined': 'event',
} as const;
export const pulseRatingKinds = Object.keys(ratingCardCategories) as PulseRatingKind[];
export type PulseRatingKind = keyof typeof ratingCardCategories;
export type PulseCardVerdict = 'useful' | 'not_useful';
export type PulseCardRating = Records['pulseCardRatings'];
export type PulseCardRatingChoice = {
  verdict: PulseCardVerdict;
  expectedRevision: number;
  operationId: string;
  reason?: PulseMailFeedbackReason;
};
export type PulseCardRatingTarget = {
  agentId: string;
  conversationId: string;
  messageId: string;
  cardId: string;
};
export type PulseCardRatingReceipt = Pick<PulseCardRating, 'revision' | 'verdict'>;
export type PulseCardRatingResult = {
  receipt: PulseCardRatingReceipt;
  conflict: boolean;
  feedback?: PulseMailFeedbackReceipt;
};

export interface PulseCardRatingRepository {
  rating(
    target: PulseCardRatingTarget,
    choice?: PulseCardRatingChoice,
  ): Promise<PulseCardRatingResult | null>;
}

export type ReadPulseCardRatings = (input: {
  agentId: string;
  since: Date;
  until: Date;
  limit: number;
}) => Promise<{ kind: string; verdict: PulseCardVerdict | null }[]>;

export function isPulseRatingKind(kind: unknown): kind is PulseRatingKind {
  return pulseRatingKinds.some((candidate) => candidate === kind);
}

export function isPulseCardVerdict(verdict: unknown): verdict is PulseCardVerdict {
  return verdict === 'useful' || verdict === 'not_useful';
}

/** Exactly one rendered card in the committed notice must carry this occurrence key. */
export function isPulseRatingCard(parts: unknown, cardId: string, kind: unknown): boolean {
  if (!isPulseRatingKind(kind) || !Array.isArray(parts)) return false;
  const matches = parts.filter((part) => part?.type === 'data-card' && part.data?.id === cardId);
  if (matches.length !== 1) return false;
  const card = matches[0].data;
  return (
    card.kind === 'proactive-alert' &&
    card.category === ratingCardCategories[kind] &&
    typeof card.title === 'string' &&
    Boolean(card.title.trim())
  );
}

export function matchesPulseRatingDelivery(
  rating: PulseCardRating,
  moment: { agentId: string; momentKey: string; deliveredAt: Date; kind: string },
  message: { role: unknown; origin?: unknown; hiddenAt?: unknown; parts: unknown },
): boolean {
  return (
    rating.agentId === moment.agentId &&
    rating.cardId === moment.momentKey &&
    rating.deliveredAt.getTime() === moment.deliveredAt.getTime() &&
    message.role === 'assistant' &&
    message.origin === 'assistant' &&
    message.hiddenAt == null &&
    isPulseRatingCard(message.parts, rating.cardId, moment.kind)
  );
}

export function planPulseCardRating(
  current: PulseCardRating,
  choice: PulseCardRatingChoice | undefined,
  now: Date,
): { result: PulseCardRatingResult; update?: Partial<PulseCardRating> } {
  const receipt = { verdict: current.verdict, revision: current.revision };
  if (!choice) return { result: { receipt, conflict: false } };
  if (choice.operationId === current.operationId)
    return {
      result: {
        receipt,
        conflict:
          current.verdict !== choice.verdict || current.revision !== choice.expectedRevision + 1,
      },
    };
  if (choice.expectedRevision !== current.revision) return { result: { receipt, conflict: true } };
  if (choice.verdict === current.verdict) return { result: { receipt, conflict: false } };

  const next = { verdict: choice.verdict, revision: current.revision + 1 };
  return {
    result: { receipt: next, conflict: false },
    update: { ...next, operationId: choice.operationId, ratedAt: now },
  };
}

/** One private reason per delivery. Save the verdict and reason in the same transaction. */
export function planPulseCardRatingWithReason(
  current: PulseCardRating,
  choice: PulseCardRatingChoice | undefined,
  feedback: PulseMailFeedbackReceipt | undefined,
  now: Date,
): {
  result: PulseCardRatingResult;
  update?: Partial<PulseCardRating>;
  newFeedback?: PulseMailFeedbackReceipt;
} {
  if (
    choice?.reason &&
    (choice.verdict !== 'not_useful' ||
      (!feedback && choice.operationId === current.operationId) ||
      (feedback &&
        (feedback.operationId !== choice.operationId || feedback.reason !== choice.reason)))
  )
    return {
      result: {
        receipt: { verdict: current.verdict, revision: current.revision },
        conflict: true,
        ...(feedback ? { feedback } : {}),
      },
    };
  const plan = planPulseCardRating(current, choice, now);
  const newFeedback =
    !plan.result.conflict && !feedback && choice?.reason
      ? { reason: choice.reason, operationId: choice.operationId, savedAt: now }
      : undefined;
  const saved = feedback ?? newFeedback;
  return {
    ...plan,
    result: { ...plan.result, ...(saved ? { feedback: saved } : {}) },
    newFeedback,
  };
}
