import type { BirthdayGiftReference, BirthdayGiftTarget } from './birthday-gift-idea.js';
import type {
  BriefingSchoolCarePublication,
  BriefingSchoolPickupPublication,
  MorningCommitment,
} from './briefing.js';
import type { BriefingDelivery } from './briefing-delivery.js';
import type { GiftThankYouReference } from './gift-thank-you.js';
import type { GroundedBill, GroundedBillWindow } from './grounded-bill.js';
import type { HouseholdHandoffPublication } from './household-handoff.js';
import type { InvitationReminder, InvitationReminderSlot } from './invitation-reminder.js';
import type { MorningStackCandidateCounts } from './morning-stack-activity.js';
import type { NewsBriefingFence } from './news-briefing.js';
import type { BirthdayReminder } from './occasion-reminders.js';
import type { SchoolDeadlinePublication } from './school-deadline-reminder.js';
/**
 * The owner's Notifications chat: where background work without a chat of its
 * own reports. It is created on first use, and concurrent first uses converge
 * on one conversation.
 */
export interface NotificationsConversationRepository {
  readonly kind: 'notifications-conversation-repository';
  getOrCreate(
    agentId: string,
    emailObserverEffectFence?: import('./generated-cards.js').EmailObserverEffectFence,
    applicationConfirmationNoticeFence?: import('./application-confirmation-notice.js').ApplicationConfirmationNoticeFence,
  ): Promise<string>;
}

/**
 * A background producer can explicitly select the owner's Notifications chat.
 * By default, notices use the primary chat when available and Notifications otherwise.
 */
export interface OwnerNoticeRepository {
  readonly kind: 'owner-notice-repository';
  readMorningCalendarChanges?(
    agentId: string,
    at: Date,
  ): Promise<import('./calendar-change-digest.js').MorningCalendarChange[]>;
  /** Capture the erasure generation before a producer reads private sources. */
  observationFence?(agentId: string): Promise<string | null>;
  readBriefingPublication?(
    agentId: string,
    taskId: string,
  ): Promise<{
    conversationId: string;
    messageId: string;
    morningStackCount?: number;
    morningStackActivity?: MorningStackCandidateCounts;
  } | null>;
  readBirthdayGift?(
    agentId: string,
    target: BirthdayGiftTarget,
    now: Date,
  ): Promise<BirthdayGiftReference | null>;
  readGiftThankYou?(agentId: string, now: Date): Promise<GiftThankYouReference | null>;
  post(input: {
    agentId: string;
    text: string;
    taskId?: string;
    extraParts?: readonly unknown[];
    destination?: 'primary' | 'notifications';
  }): Promise<{ conversationId: string }>;
  /**
   * Append only if the exact source decisions still match at publication time.
   * A stale result contains identities to remove and never writes a message.
   */
  postWithDecisionFence?(
    input: OwnerNoticeDecisionFenceInput,
  ): Promise<OwnerNoticeDecisionFenceResult>;
}

export const MAX_MORNING_STACK_CARDS = 7;

export type MorningCalendarFinding = { key: string; endsAt: string };

export function isMorningCalendarFindingKey(key: string) {
  return /^(?:morning-calendar-conflict|conflict-proposal):[a-f0-9]{64}$/.test(key);
}

type MorningStackPart = {
  type?: unknown;
  data?: {
    id?: unknown;
    kind?: unknown;
    category?: unknown;
    title?: unknown;
    pulseRatingAvailable?: unknown;
    startsAt?: unknown;
    birthdaySource?: { calendarId?: unknown; eventId?: unknown; start?: unknown };
    weatherImpact?: { phase?: unknown; occurrence?: unknown };
    occasionReminder?: { stage?: unknown; occasionId?: unknown; occurrence?: unknown };
    morningStackCount?: unknown;
    timeZone?: unknown;
    sections?: unknown;
  };
};

/** Read only the selected children, before any supporting cards outside the ranked stack. */
export function savedMorningStackParts(parts: unknown, taskId: string) {
  if (!Array.isArray(parts)) return null;
  const input = parts as (MorningStackPart | null)[];
  const offset = input[0]?.type === 'text' ? 1 : 0;
  const envelope = input[offset];
  const storedCount = envelope?.data?.morningStackCount;
  const count = storedCount === undefined ? 0 : storedCount;
  const timeZone = envelope?.data?.timeZone;
  if (
    envelope?.type !== 'data-card' ||
    envelope.data?.kind !== 'briefing' ||
    envelope.data.id !== `briefing-${taskId}` ||
    typeof count !== 'number' ||
    !Number.isInteger(count) ||
    count < 0 ||
    count > MAX_MORNING_STACK_CARDS ||
    typeof timeZone !== 'string' ||
    !timeZone ||
    input.some(
      (part, index) =>
        index !== offset && part?.type === 'data-card' && part.data?.kind === 'briefing',
    )
  )
    return null;
  const cards = input.slice(offset + 1, offset + 1 + count).flatMap((part) => {
    const card = part?.data;
    return part?.type === 'data-card' &&
      card?.kind === 'proactive-alert' &&
      typeof card.id === 'string' &&
      card.id
      ? [{ ...card, id: card.id }]
      : [];
  });
  return cards.length === count
    ? { cards, timeZone, sections: envelope.data.sections, firstCardIndex: offset + 1 }
    : null;
}

export function validateMorningCalendarLeadKeys(input: OwnerNoticeDecisionFenceInput): string[] {
  const keys = [...new Set(input.morningCalendarLeadKeys)];
  if (
    keys.length > MAX_MORNING_STACK_CARDS ||
    keys.some((key) => !/^event-lead:v2:[a-f0-9]{64}$/.test(key)) ||
    (keys.length > 0 && (!input.taskId || !input.deduplicateBriefing))
  )
    throw new Error('Invalid morning Calendar lead fence');
  return keys;
}

export interface OwnerNoticeDecisionFenceInput {
  schoolAuditAttempt?: string;
  agentId: string;
  text: string;
  taskId?: string;
  /** Bind one dashboard publication to this briefing task across retries. */
  deduplicateBriefing?: boolean;
  privateEarlyBriefing?: {
    timeZone: string;
    occurrenceId: string;
    revision: string;
    scope: string;
  };
  evening?: import('./evening-look-ahead.js').EveningPublicationFence;
  eveningWeather?: import('./evening-look-ahead.js').EveningWeatherFence;
  morningWeather?: import('./evening-look-ahead.js').MorningWeatherFence;
  extraParts?: readonly unknown[];
  now: Date;
  observationFence: string | null;
  suggestionSourceRefs: readonly string[];
  /** Missing rows are stale only for sources known to have an existing card. */
  requiredSuggestionSourceRefs: readonly string[];
  schoolDeadlines?: SchoolDeadlinePublication;
  deliveries?: readonly BriefingDelivery[];
  birthdayReminders?: readonly BirthdayReminder[];
  securityIncidents: readonly { incidentId: string; revision: number }[];
  newsBriefing?: NewsBriefingFence;
  morningCommitments?: readonly MorningCommitment[];
  /** Rows with action authority that do not claim a ranked or interrupt receipt. */
  ordinaryMorningCommitments?: readonly (MorningCommitment & { updatedAt: Date })[];
  /** Exact fixed Pulse lead keys from the selected morning Calendar cards. */
  morningCalendarLeadKeys?: readonly string[];
  /** Bounded window of each selected Calendar conflict card. */
  morningCalendarFindings?: readonly MorningCalendarFinding[];
  morningCalendarChangeKeys?: readonly string[];
  /** Future stack cards use their own receipt and do not consume the interrupt. */
  commitmentDigestIds?: readonly string[];
  birthdayGift?: BirthdayGiftReference;
  giftThankYou?: GiftThankYouReference;
  groundedBill?: { bill: GroundedBill; window: GroundedBillWindow };
  invitationReminders?: { slot: InvitationReminderSlot; items: readonly InvitationReminder[] };
  schoolPickups?: readonly (BriefingSchoolPickupPublication & { rankedMomentKey?: string })[];
  schoolCare?: readonly (BriefingSchoolCarePublication & { rankedMomentKey?: string })[];
  householdHandoff?: HouseholdHandoffPublication;
}

export type OwnerNoticeDecisionFenceResult =
  | {
      status: 'posted';
      conversationId: string;
      messageId?: string;
      replayed?: boolean;
      shipmentCardId?: string;
      morningStackCount?: number;
      morningStackActivity?: MorningStackCandidateCounts;
      householdHandoffPublished?: boolean;
    }
  | {
      status: 'stale';
      inactiveEarlyBriefing?: true;
      inactiveBirthdayGift?: true;
      inactiveInvitationReminderKeys?: string[];
      inactiveNewsBriefing?: boolean;
      inactiveBirthdayReminderKeys?: string[];
      inactiveGiftThankYou?: true;
      inactiveSuggestionSourceRefs: string[];
      inactiveSchoolDeadlineIds?: string[];
      inactiveDeliveryKeys?: string[];
      inactiveMorningCommitmentIds?: string[];
      inactiveMorningCalendarLeadKeys?: string[];
      inactiveMorningCalendarFindingKeys?: string[];
      inactiveMorningCalendarChangeKeys?: string[];
      inactiveEveningCommitment?: true;
      inactiveEveningCalendar?: true;
      eveningSourceChanges?: {
        commitment?: true;
        deliveryKeys?: string[];
        schoolDeadlineIds?: string[];
        weatherOccurrences?: string[];
      };
      inactiveWeatherOccurrences?: string[];
      inactiveGroundedBill?: true;
      inactiveSchoolChildIds?: string[];
      inactiveSchoolCareChildIds?: string[];
      inactiveSecurityIncidents: Array<{ incidentId: string; revision: number }>;
    };
