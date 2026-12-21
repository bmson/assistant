import { billNoticeCardId, billNoticeSnoozeMs, billNoticeSnoozeReceipt } from './bill-notice.js';
import { morningGiftIdeaKey, storedBirthdayGiftReference } from './birthday-gift-idea.js';
import { isMorningCalendarChangeKey } from './calendar-change-digest.js';
import {
  MORNING_COMMITMENT_SECTION,
  morningCommitmentRowAction,
} from './commitment-card-actions.js';
import { type CommitmentReminderDecision, commitmentCardBinding } from './commitment-resolution.js';
import {
  COMMITMENT_NOTIFICATION_SNOOZE_MS,
  commitmentSnoozeOperationId,
  sameCommitmentSnooze,
} from './commitment-snooze.js';
import { morningGiftThanksKey, storedGiftThankYouReference } from './gift-thank-you.js';
import { newsDigestKind, savedMorningNewsSection } from './news-briefing.js';
import { isWatchdogOutageDeliveryKey, WATCHDOG_OUTAGE_TEXT } from './notification-delivery.js';
import { isMorningCalendarFindingKey, savedMorningStackParts } from './notifications.js';
import { commitmentDueMomentKey } from './pulse.js';
import { pulseNoticeMessageId } from './pulse-deliveries.js';
import type { PulseMailFeedbackReason, PulseMailFeedbackReceipt } from './pulse-mail-feedback.js';
import { savedPulseMailSnoozedAt } from './pulse-mail-resolution.js';
import type { Records } from './records.js';
import { monthlyRenewalRatingKind } from './renewal-schedule.js';
import { vehicleServiceKind, weeklyRenewalRatingKind } from './weekly-review.js';

const ratingCardCategories = {
  'sweep-recovery': 'activity',
  'watchdog-outage': 'activity',
  'event-lead': 'event',
  'leave-by': 'event',
  'conflict-proposal': 'event',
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
/** One explicit dismissal per saved card. It neither edits the vote nor resolves the source. */
export type PulseCardDismissal = PulseCardRatingTarget & {
  operationId: string;
  dismissedAt: Date;
};
export type PulseDismissalReceipt = Pick<PulseCardDismissal, 'operationId' | 'dismissedAt'>;
export function validDismissalOperation(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}
/** An invalid receipt cannot be attributed to a sibling, or overwritten on retry. */
export function savedPulseDismissal(
  value: PulseCardDismissal | undefined,
  target: PulseCardRatingTarget,
  deliveredAt: Date,
): PulseDismissalReceipt | undefined {
  if (
    !value ||
    !validDismissalOperation(value.operationId) ||
    value.agentId !== target.agentId ||
    value.conversationId !== target.conversationId ||
    value.messageId !== target.messageId ||
    value.cardId !== target.cardId ||
    !(value.dismissedAt instanceof Date) ||
    !Number.isFinite(+value.dismissedAt) ||
    !(deliveredAt instanceof Date) ||
    !(+value.dismissedAt >= +deliveredAt)
  )
    return;
  return { operationId: value.operationId, dismissedAt: value.dismissedAt };
}
export type PulseCardRatingState = Pick<
  PulseCardRating,
  'verdict' | 'revision' | 'operationId' | 'ratedAt'
>;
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
  dismissal?: PulseDismissalReceipt;
  receipt: PulseCardRatingReceipt;
  conflict: boolean;
  feedback?: PulseMailFeedbackReceipt;
};

export interface PulseCardRatingRepository {
  readonly supportsRankedBriefings?: true;
  dismiss?(
    target: PulseCardRatingTarget,
    operationId: string,
  ): Promise<PulseDismissalReceipt | null>;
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
  /** Ranking uses explicit votes from its own surface, saved before the decision. */
  source?: 'pulse' | 'morning-stack';
}) => Promise<PulseRankingFeedback[]>;

type PulseRankingFeedback = {
  /** Present only on Activity reads. Null means invalid evidence. */
  dismissed?: true | null;
  kind: string;
  verdict: PulseCardVerdict | null;
  snoozed?: true;
};

/** Only the latest vote is stored. An out-of-window vote supplies no known verdict. */
export function pulseCardVerdictAt(
  { verdict, ratedAt }: Pick<PulseCardRatingState, 'verdict' | 'ratedAt'>,
  deliveredAt: Date,
  until: Date,
): PulseCardVerdict | null {
  return isPulseCardVerdict(verdict) &&
    ratedAt instanceof Date &&
    +ratedAt >= +deliveredAt &&
    +ratedAt < +until
    ? verdict
    : null;
}

/** Read feedback for visible, owner-bound Pulse deliveries. Explicit ratings take precedence. */
export async function readPulseRankingFeedback(
  deliveries: readonly { rating: PulseCardRating; kind: string; message: Records['messages'] }[],
  until: Date,
  readCommitmentReceipts: (
    targets: CommitmentReminderDecision[],
  ) => Promise<ReadonlyMap<string, unknown>>,
): Promise<PulseRankingFeedback[]> {
  const feedback: PulseRankingFeedback[] = [];
  const commitmentCards: { target: CommitmentReminderDecision; deliveredAt: Date }[] = [];
  const inWindow = (at: number, deliveredAt: Date) => at >= +deliveredAt && at < +until;
  for (const { rating, kind, message } of deliveries) {
    const verdict = pulseCardVerdictAt(rating, rating.deliveredAt, until);
    if (verdict !== null) {
      feedback.push({ kind, verdict });
    } else if (kind === 'mail-action') {
      const at = savedPulseMailSnoozedAt(message, rating.agentId);
      if (at !== undefined && inWindow(at, rating.deliveredAt))
        feedback.push({ kind, verdict: null, snoozed: true });
    } else if (kind === 'bill-due' && billNoticeCardId.safeParse(rating.cardId).success) {
      const bill = billNoticeSnoozeReceipt.safeParse(
        pulseRatingCardData(message.parts, rating.cardId)?.billNoticeSnooze,
      );
      if (
        bill.success &&
        inWindow(Date.parse(bill.data.snoozedUntil) - billNoticeSnoozeMs, rating.deliveredAt)
      )
        feedback.push({ kind, verdict: null, snoozed: true });
    } else if (kind === 'commitment-due') {
      const card = pulseRatingCardData(message.parts, rating.cardId);
      const binding = commitmentCardBinding.safeParse(card?.commitmentAction);
      if (
        !binding.success ||
        card?.dueAt !== binding.data.dueAt ||
        rating.cardId !== commitmentDueMomentKey(binding.data.id, new Date(binding.data.dueAt))
      )
        continue;
      commitmentCards.push({
        target: {
          ...binding.data,
          operationId: commitmentSnoozeOperationId(rating.agentId, binding.data),
        },
        deliveredAt: rating.deliveredAt,
      });
    }
  }
  if (!commitmentCards.length) return feedback;
  const receipts = await readCommitmentReceipts(commitmentCards.map(({ target }) => target));
  for (const { target, deliveredAt } of commitmentCards) {
    const receipt = sameCommitmentSnooze(receipts.get(target.operationId), target);
    if (!receipt) continue;
    const wake = Date.parse(receipt.snoozedUntil);
    if (
      wake < Date.parse(target.dueAt) &&
      inWindow(wake - COMMITMENT_NOTIFICATION_SNOOZE_MS, deliveredAt)
    )
      feedback.push({ kind: 'commitment-due', verdict: null, snoozed: true });
  }
  return feedback;
}

function pulseRatingCardData(parts: unknown, cardId: string) {
  return Array.isArray(parts)
    ? parts.find((part) => part?.type === 'data-card' && part.data?.id === cardId)?.data
    : undefined;
}

const rankedCards = {
  'morning-calendar': ['calendar', 'morning-calendar'],
  'morning-calendar-conflict': ['event', 'conflict-proposal'],
  'conflict-proposal': ['event', 'conflict-proposal'],
  'change-digest': ['event', 'change-digest'],
  'morning-calendar-birthday': ['occasion', 'morning-calendar-birthday'],
  'delivery-today': ['email', 'delivery-today'],
  'bill-due': ['email', 'bill-due'],
  'morning-commitment': ['commitment', 'commitment-due'],
  'morning-school-pickup': ['school', 'morning-school-pickup'],
  'morning-school-care': ['school', 'morning-school-care'],
  'school-form-deadline': ['school', 'school-form-deadline'],
  'weather-impact': ['weather', 'weather-impact'],
  'rsvp-pending': ['invitation', 'rsvp-pending'],
  'morning-birthday': ['occasion', 'occasion-lead'],
  'morning-gift-idea': ['occasion', 'occasion-lead'],
  'morning-gift-thanks': ['occasion', 'thank-you'],
} as const;
export const rankedMorningRatingKinds: ReadonlySet<string> = new Set([
  ...Object.values(rankedCards).map(([, kind]) => kind),
  'gift-ship-by',
]);

export function rankedMorningRatingCards(parts: unknown, taskId: string) {
  const stack = savedMorningStackParts(parts, taskId);
  if (!stack) return [];
  const gift = storedBirthdayGiftReference(parts);
  const thanks = storedGiftThankYouReference(parts);
  const giftKey = gift && morningGiftIdeaKey(gift);
  const thanksKey = thanks && morningGiftThanksKey(thanks);
  const counts = new Map<string, number>();
  for (const card of stack.cards) counts.set(card.id, (counts.get(card.id) ?? 0) + 1);
  return stack.cards.flatMap((card, index) => {
    const prefix = card.id.split(':', 1)[0] as keyof typeof rankedCards;
    if (!Object.hasOwn(rankedCards, prefix)) return [];
    const [category, kind] = rankedCards[prefix];
    if (
      counts.get(card.id) !== 1 ||
      card.category !== category ||
      typeof card.title !== 'string' ||
      !card.title.trim() ||
      card.id.length <= prefix.length + 1 ||
      (kind === 'conflict-proposal' && !isMorningCalendarFindingKey(card.id)) ||
      (kind === 'change-digest' && !isMorningCalendarChangeKey(card.id)) ||
      (prefix === 'morning-gift-idea' && giftKey !== card.id) ||
      (prefix === 'morning-gift-thanks' && thanksKey !== card.id)
    )
      return [];
    const stage = card.occasionReminder?.stage;
    return [
      {
        cardId: card.id,
        kind:
          prefix === 'morning-birthday' && (stage === 'ship' || stage === 'ship-ahead')
            ? 'gift-ship-by'
            : kind,
        index: index + stack.firstCardIndex,
        available: card.pulseRatingAvailable === true,
      },
    ];
  });
}

/** Ordinary rows live in the briefing envelope and never enter the ranked stack. */
export function savedOrdinaryMorningCommitmentRatingRows(
  parts: readonly unknown[],
  taskId: string,
) {
  const stack = savedMorningStackParts(parts, taskId);
  if (!stack || !Array.isArray(stack.sections)) return null;
  const index = stack.firstCardIndex - 1;
  const { data } = parts[index] as { data: Record<string, unknown> };
  if (data.review === 'weekly' || data.presentation != null) return null;
  const sections = stack.sections.filter(
    (section) => section?.type === 'attention' && section.title === MORNING_COMMITMENT_SECTION,
  );
  const [section] = sections;
  if (sections.length !== 1 || !Array.isArray(section.items) || section.items.length > 5)
    return null;
  const counts = new Map<string, number>();
  const count = (id: unknown) => {
    if (typeof id === 'string') counts.set(id, (counts.get(id) ?? 0) + 1);
  };
  for (const part of parts as ({ type?: unknown; data?: { id?: unknown } } | null)[]) {
    if (part?.type === 'data-card') count(part.data?.id);
  }
  for (const section of stack.sections) {
    if (!Array.isArray(section?.items)) continue;
    for (const item of section.items) count(item?.commitmentAction?.cardId);
  }
  const items: readonly ({ title?: unknown; commitmentAction?: unknown } | null)[] = section.items;
  const rows = items.flatMap((item) => {
    if (typeof item?.title !== 'string' || !item.title.trim()) return [];
    const parsed = morningCommitmentRowAction.safeParse(item.commitmentAction);
    return parsed.success && counts.get(parsed.data.cardId) === 1 ? [parsed.data] : [];
  });
  return { rows, index, marker: data.ordinaryCommitmentRatingIds };
}

const eveningCards = {
  'evening-calendar': ['event', 'evening-calendar'],
  'evening-calendar-conflict': ['event', 'evening-calendar-conflict'],
  'evening-care': ['event', 'evening-care'],
  'conference-heads-up': ['event', 'conference-heads-up'],
  'evening-commitment': ['commitment', 'evening-commitment'],
  'evening-delivery': ['event', 'evening-delivery'],
  'evening-school-closure': ['event', 'evening-school-closure'],
  'evening-school-deadline': ['event', 'school-form-deadline'],
} as const;

export const scheduledRatingKinds: ReadonlySet<string> = new Set([
  ...rankedMorningRatingKinds,
  newsDigestKind,
  ...Object.values(eveningCards).map(([, kind]) => kind),
  'scheduled-reminder',
  'school-day-change',
  'break-coverage',
  weeklyRenewalRatingKind,
  vehicleServiceKind,
  monthlyRenewalRatingKind,
  'weekly-birthday-shipping',
  'weekly-holiday-shipping',
  'weekly-on-call',
  'weekly-calendar-conflict',
]);

const scheduledRatingSources = [
  'morning-stack',
  'evening-look-ahead',
  'scheduled-reminder',
  'school-care-lead',
  'weekly-review',
  'weekly-renewal',
  'monthly-renewal',
] as const;
export type ScheduledCardRatingSource = (typeof scheduledRatingSources)[number];

export function isScheduledCardRatingSource(source: unknown): source is ScheduledCardRatingSource {
  return scheduledRatingSources.some((candidate) => candidate === source);
}

export function isCombinedEveningRatingMessageId(id: string) {
  return /^evening-look-ahead:combined:[A-Za-z0-9_-]{1,128}:\d{4}-\d{2}-\d{2}$/.test(id);
}

export function schoolCareRatingKind(id: string) {
  if (/^school-closure:[a-f0-9]{64}$/.test(id)) return 'school-day-change';
  if (/^break-coverage:[a-f0-9]{64}$/.test(id)) return 'break-coverage';
  return null;
}

export function scheduledRatingCards(
  source: ScheduledCardRatingSource,
  parts: unknown,
  taskId: string,
) {
  if (source === 'morning-stack') {
    const ranked = rankedMorningRatingCards(parts, taskId);
    const news = savedMorningNewsSection(parts, taskId);
    return news ? [...ranked, { ...news, kind: newsDigestKind }] : ranked;
  }
  if (
    source === 'weekly-renewal' ||
    source === 'weekly-review' ||
    source === 'monthly-renewal' ||
    !Array.isArray(parts)
  )
    return [];
  const counts = new Map<string, number>();
  for (const part of parts) {
    if (part?.type === 'data-card' && typeof part.data?.id === 'string') {
      const id = part.data.id;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return parts.flatMap((part, index) => {
    const card = part?.data;
    if (source === 'school-care-lead') {
      if (part?.type !== 'data-card' || card?.kind !== 'briefing' || typeof card.id !== 'string')
        return [];
      const kind = schoolCareRatingKind(card.id);
      return kind && counts.get(card.id) === 1
        ? [
            {
              cardId: card.id as string,
              kind,
              index,
              available: card.pulseRatingAvailable === true,
            },
          ]
        : [];
    }
    if (
      part?.type !== 'data-card' ||
      card?.kind !== 'proactive-alert' ||
      typeof card.id !== 'string' ||
      counts.get(card.id) !== 1 ||
      typeof card.title !== 'string' ||
      !card.title.trim()
    )
      return [];
    let kind: string;
    if (source === 'scheduled-reminder') {
      if (card.id !== `reminder-fired:${taskId}` || card.category !== 'commitment') return [];
      kind = 'scheduled-reminder';
    } else {
      const prefix = card.id.split(':', 1)[0] as keyof typeof eveningCards;
      if (!Object.hasOwn(eveningCards, prefix)) return [];
      const [category, cardKind] = eveningCards[prefix];
      if (card.category !== category || card.id.length <= prefix.length + 1) return [];
      kind = cardKind;
    }
    if (kind === 'conference-heads-up' && !/^conference-heads-up:[a-f0-9]{64}$/.test(card.id))
      return [];
    return [
      { cardId: card.id as string, kind, index, available: card.pulseRatingAvailable === true },
    ];
  });
}

export function isPulseRatingKind(kind: unknown): kind is PulseRatingKind {
  return pulseRatingKinds.some((candidate) => candidate === kind);
}

export function isPulseCardVerdict(verdict: unknown): verdict is PulseCardVerdict {
  return verdict === 'useful' || verdict === 'not_useful';
}

/** These two direct Calendar notices have always used occurrence-specific identities. */
export function isReasonedCalendarPulseKind(kind: unknown) {
  return kind === 'leave-by' || kind === 'conflict-proposal';
}

function savedPulseAlert(
  parts: unknown,
  cardId: string,
  kind: PulseRatingKind,
): { pulseRatingAvailable?: unknown; accompaniesProse?: unknown; title: string } | null {
  if (!Array.isArray(parts)) return null;
  const matches = parts.filter((part) => part?.type === 'data-card' && part.data?.id === cardId);
  if (matches.length !== 1) return null;
  const card = matches[0].data;
  return card.kind === 'proactive-alert' &&
    card.category === ratingCardCategories[kind] &&
    typeof card.title === 'string' &&
    card.title.trim()
    ? card
    : null;
}

/** Direct Calendar conflicts predate the rating control. Delivery still requires the exact event card. */
export function hasCalendarConflictNotice(parts: unknown, cardId: string): boolean {
  return (
    /^calendar-conflict:[a-f0-9]{64}$/u.test(cardId) &&
    savedPulseAlert(parts, cardId, 'conflict-proposal') !== null
  );
}

const outageTitles = { sweep: 'Scheduled checks', briefing: 'Daily briefing' };

export function watchdogFeedbackCard(key: string, reason: keyof typeof WATCHDOG_OUTAGE_TEXT) {
  return {
    type: 'data-card',
    data: {
      kind: 'proactive-alert',
      category: 'activity',
      id: key,
      urgencyLabel: 'Service alert',
      title: outageTitles[reason],
      // Dismissing feedback must never hide the outage warning.
      accompaniesProse: true,
      pulseRatingAvailable: true,
    },
  };
}

/** Exactly one rendered card in the committed notice must carry this occurrence key. */
export function isPulseRatingCard(parts: unknown, cardId: string, kind: unknown): boolean {
  if (!isPulseRatingKind(kind)) return false;
  const card = savedPulseAlert(parts, cardId, kind);
  if (!card) return false;
  // Legacy notices without an explicit feedback offer remain ineligible.
  if (kind === 'watchdog-outage')
    return (
      card.pulseRatingAvailable === true &&
      card.accompaniesProse === true &&
      isWatchdogOutageDeliveryKey(cardId) &&
      Object.values(outageTitles).includes(card.title)
    );
  if (
    kind === 'sweep-recovery' &&
    (card.pulseRatingAvailable !== true || !/^sweep-recovery:[0-9]{1,16}$/.test(cardId))
  )
    return false;
  if (
    isReasonedCalendarPulseKind(kind) &&
    (card.pulseRatingAvailable !== true ||
      !(
        kind === 'leave-by'
          ? /^leave-by:[a-f0-9]{64}:[a-f0-9]{64}$/u
          : /^calendar-conflict:[a-f0-9]{64}$/u
      ).test(cardId))
  )
    return false;
  return true;
}

export function matchesPulseRatingDelivery(
  rating: PulseCardRating,
  moment: Pick<
    Records['proactiveMoments'],
    'agentId' | 'momentKey' | 'deliveredAt' | 'kind' | 'messageId' | 'summary'
  >,
  message: Pick<
    Records['messages'],
    'id' | 'role' | 'origin' | 'hiddenAt' | 'parts' | 'createdAt' | 'text' | 'taskId'
  >,
): boolean {
  if (moment.kind === 'watchdog-outage') {
    // A sweep with no prior heartbeat can also have a UUID key. Bind the reason
    // to the published warning, not the shape of the incident key.
    const reason =
      message.text === WATCHDOG_OUTAGE_TEXT.sweep
        ? 'sweep'
        : message.text === WATCHDOG_OUTAGE_TEXT.briefing
          ? 'briefing'
          : null;
    if (
      !reason ||
      moment.summary !== message.text ||
      message.taskId != null ||
      !(message.createdAt instanceof Date) ||
      +message.createdAt !== +rating.deliveredAt ||
      message.id !== rating.messageId ||
      message.id !== pulseNoticeMessageId(rating.agentId, rating.cardId) ||
      (moment.messageId !== undefined && moment.messageId !== message.id) ||
      !Array.isArray(message.parts) ||
      message.parts.filter((part) => part?.type === 'text').length !== 1 ||
      !message.parts.some((part) => part?.type === 'text' && part.text === message.text) ||
      savedPulseAlert(message.parts, rating.cardId, moment.kind)?.title !== outageTitles[reason]
    )
      return false;
  }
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
  current: PulseCardRatingState,
  choice: PulseCardRatingChoice | undefined,
  now: Date,
): { result: PulseCardRatingResult; update?: PulseCardRatingState } {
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
  current: PulseCardRatingState,
  choice: PulseCardRatingChoice | undefined,
  feedback: PulseMailFeedbackReceipt | undefined,
  now: Date,
): {
  result: PulseCardRatingResult;
  update?: PulseCardRatingState;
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
