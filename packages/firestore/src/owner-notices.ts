import { randomUUID } from 'node:crypto';
import type {
  ApplicationConfirmationNoticeFence,
  BirthdayGiftTarget,
  EmailObserverEffectFence,
  GiftThankYouReference,
  NotificationsConversationRepository,
  OwnerNoticeDecisionFenceInput,
  OwnerNoticeDecisionFenceResult,
  OwnerNoticeRepository,
  Records,
} from '@assistant/persistence';
import {
  alreadyPublishedEveningFindings,
  alreadyPublishedShippingToday,
  birthdayGiftOrderTarget,
  birthdayGiftPart,
  birthdayGiftPlanProposal,
  birthdayGiftPlanSuggestionPart,
  birthdayGiftReceipt,
  birthdayReminderIsCurrent,
  birthdayReminderReceiptField,
  birthdayStackLeadMomentKey,
  briefingDeliveryFromSource,
  briefingMessageKey,
  briefingSchoolCareIsCurrent,
  briefingSchoolPickupIsCurrent,
  commitmentDigestMomentKey,
  commitmentDueMomentKey,
  EVENING_OPTIONAL_FINDINGS_LIMIT,
  EVENING_WEATHER_RECEIPT_TASK_LIMIT,
  earlyBriefingGrant,
  eveningActivityEvidence,
  eveningDelivery,
  eveningPublicationIsCurrent,
  eveningPublicationKey,
  eveningScheduleIsCurrent,
  eveningSourceIds,
  eveningWeatherMomentKey,
  eveningWeatherScheduleIsCurrent,
  eveningWeatherTaskRange,
  expiredBirthdayPreparations,
  giftLocalDay,
  giftThankYouIsDue,
  giftThankYouPart,
  giftThankYouReceiptKeys,
  groundedBillMorning,
  hasEveningCommitmentCheck,
  householdHandoffAction,
  householdHandoffNoticePart,
  householdHandoffPublicationCurrent,
  INVITATION_REMINDER_LIMIT,
  inactiveMorningCalendarFindings,
  inactiveSchoolDeadlineIds,
  inactiveWeatherEvidence,
  inMomentHorizon,
  invitationReminderWindowOpen,
  isMorningCalendarChangeKey,
  isScheduledMorningStackActivityTask,
  MAX_MORNING_STACK_CARDS,
  matchesApplicationConfirmationNoticeLineage,
  matchesPreparedEmailObserverClaim,
  momentReceiptId,
  morningBirthdayKey,
  morningCalendarChangeIsAdvance,
  morningCalendarFindingHistoryKeys,
  morningCommitmentCardId,
  morningCommitmentIsCurrent,
  morningCommitmentSourceIds,
  morningGiftIdeaKey,
  morningGiftThanksKey,
  morningPromiseRevision,
  morningStackCandidateCounts,
  nextCivilDay,
  type OwnerSchoolAuditFact,
  onCallBindingCurrent,
  ordinaryBirthdayRatingKey,
  ownerLocalDay,
  parseSignal,
  priorEveningPublicationKeys,
  publishedShipmentCardId,
  ShipmentPublicationRolledBack,
  sameBirthdayGift,
  sameBriefingDelivery,
  sameEveningWeatherTask,
  sameNewsAuthority,
  savedEveningWeatherOccurrences,
  savedMorningStackActivity,
  savedMorningStackParts,
  schoolDeadlineMomentKey,
  securityIncidentId,
  validateMorningCalendarFindings,
  validateMorningCalendarLeadKeys,
} from '@assistant/persistence';
import {
  type DocumentReference,
  type DocumentSnapshot,
  FieldPath,
  Timestamp,
  type Transaction,
} from '@google-cloud/firestore';
import { readFirestoreBirthdayGift } from './birthday-gift-idea.js';
import { readFirestoreDeliveryText } from './briefing.js';
import { readFirestoreSavedBriefing } from './briefing-watchdog.js';
import { conversationDocument } from './conversation-document.js';
import { readFirestoreGiftThankYou } from './gift-thank-you.js';
import { readFirestoreHouseholdCalendarInTransaction } from './google-calendar-connections.js';
import { readFirestoreGroundedBillNomination } from './grounded-bill.js';
import { firestoreEveningTravelRatingCurrent } from './leave-trips.js';
import { linkedMorningPublication } from './linked-morning-suggestions.js';
import { messageRecord } from './messages.js';
import { readFirestoreMorningCalendarChanges } from './morning-calendar-changes.js';
import type { MorningSourceRatingProof } from './morning-source-ratings.js';
import {
  type MorningSuggestionRecord,
  morningSuggestionPublicationBindings,
} from './morning-suggestion-publications.js';
import { readFirestoreNewsClaim } from './news-briefing.js';
import { bindOrdinaryCommitments } from './ordinary-morning-commitments.js';
import { FirestoreOwnerAuthRepository } from './owner-auth.js';
import {
  appendSchoolRollback,
  type SchoolAuditPhase,
  saveSchoolAuditOutcome,
  schoolAuditOutcome,
  schoolAuditPhase,
} from './owner-school-audit-phase.js';
import { ownerSchoolAuditFact } from './owner-school-audit-source.js';
import {
  assertPrivacyErasureGenerationInTransaction,
  privacyErasureGeneration,
  privacyErasureIsActive,
  readPrivacyErasureFence,
} from './privacy-erasure.js';
import {
  type OrdinaryCommitmentRatingProof,
  prepareScheduledCardRatings,
  type ScheduledCardRatings,
} from './scheduled-card-ratings.js';
import { readFirestoreSchoolDeadlines } from './school-deadline-briefing.js';
import { readFirestoreSchoolDeadlinePreference } from './school-deadline-settings.js';
import {
  prepareSchoolLeadCardRatings,
  prepareWeeklySchoolCardRatings,
  type WeeklySchoolRatingCandidate,
} from './school-lead-ratings.js';
import { readFirestoreInvitationReminder } from './signals.js';
import {
  decodeRecord,
  documentKey,
  encodeRecord,
  type InstallationStore,
  proactiveMomentDocumentId,
} from './store.js';
import { newSuggestionRecord, suggestionIdFor } from './suggestions.js';
import { prepareWeeklyBirthdayShippingRatings } from './weekly-birthday-shipping-ratings.js';
import {
  firestoreCaregiverCoverageCurrent,
  firestoreSchoolPickupCurrent,
  firestoreWeeklyCareCurrent,
} from './weekly-care-plans.js';
import {
  prepareWeeklyConflictRatings,
  type WeeklyConflictRatingPublication,
} from './weekly-conflict-ratings.js';
import {
  prepareWeeklyHolidayShippingRatings,
  type WeeklyHolidayShippingRatingPublication,
} from './weekly-holiday-shipping-ratings.js';
import {
  prepareWeeklyOnCallRatings,
  type WeeklyOnCallRatingPublication,
} from './weekly-on-call-ratings.js';
import {
  prepareWeeklyRenewalCardRatings,
  type WeeklyRenewalRatingPublication,
} from './weekly-renewal-ratings.js';

import {
  prepareWeeklyVehicleRatings,
  type WeeklyVehicleRatingPublication,
} from './weekly-vehicle-ratings.js';

// This only crosses attempts of the current in-process publication. A copied
// count, an unrelated task, or a stale privacy generation cannot create holds.
class WeatherRetry {
  constructor(
    readonly taskId: string,
    readonly agentId: string,
    readonly day: string,
    readonly generation: string | null,
    readonly occurrences: readonly string[],
  ) {
    Object.freeze(occurrences);
    Object.freeze(this);
  }
}

// For large overflow cohorts, avoid reading
// every missing document. Query deterministic keys in up to 16 groups of 30.
// Cap the total results at the same 96 reads. A saturated group cannot prove
// how many candidates were new, so suppress its entire observation.
const WEATHER_KEY_BATCH = 30;
const WEATHER_QUERY_LIMIT = 16;
async function claimedWeatherExtras(
  tx: Transaction,
  store: InstallationStore,
  refs: DocumentReference[],
): Promise<Set<string> | undefined> {
  const groups = Math.ceil(refs.length / WEATHER_KEY_BATCH);
  if (groups > WEATHER_QUERY_LIMIT) return undefined;
  const limit = Math.floor(EVENING_WEATHER_RECEIPT_TASK_LIMIT / groups);
  const results = await Promise.allSettled(
    Array.from({ length: groups }, (_, i) =>
      tx.get(
        store
          .collection('proactiveMoments')
          .where(
            FieldPath.documentId(),
            'in',
            refs.slice(i * WEATHER_KEY_BATCH, (i + 1) * WEATHER_KEY_BATCH),
          )
          .select()
          .limit(limit),
      ),
    ),
  );
  const claimed = new Set<string>();
  for (const [index, result] of results.entries()) {
    const groupSize = Math.min(WEATHER_KEY_BATCH, refs.length - index * WEATHER_KEY_BATCH);
    if (result.status !== 'fulfilled' || (groupSize > limit && result.value.size === limit))
      return undefined;
    for (const doc of result.value.docs) claimed.add(doc.id);
  }
  return claimed;
}

type Conversation = Records['conversations'];

/** Resolved without writes so a producer can finish all transaction reads first. */
interface OwnerNoticeDestination {
  row: Conversation;
  created: boolean;
  createNotificationsMarker: boolean;
}

function additionalRankedReceiptKeys(input: OwnerNoticeDecisionFenceInput): string[] {
  if (!input.taskId || !input.deduplicateBriefing) return [];
  const stack = savedMorningStackParts(input.extraParts, input.taskId);
  if (!stack?.cards.length) return [];

  const schoolKeys = new Set(
    [...(input.schoolPickups ?? []), ...(input.schoolCare ?? [])].flatMap(({ rankedMomentKey }) =>
      rankedMomentKey && /^morning-school-(?:pickup|care):[a-f0-9]{64}$/.test(rankedMomentKey)
        ? [rankedMomentKey]
        : [],
    ),
  );
  const occasionKeys = new Set(
    (input.birthdayReminders ?? [])
      .filter((source) => !birthdayStackLeadMomentKey(source))
      .map(morningBirthdayKey),
  );
  if (input.birthdayGift) occasionKeys.add(morningGiftIdeaKey(input.birthdayGift));
  if (input.giftThankYou) occasionKeys.add(morningGiftThanksKey(input.giftThankYou));
  const calendarKeys = new Set([
    ...(input.morningCalendarFindings?.map(({ key }) => key) ?? []),
    ...(input.morningCalendarChangeKeys ?? []),
  ]);
  return [
    ...new Set(
      stack.cards.flatMap(({ id, category }) =>
        (category === 'school' && schoolKeys.has(id)) ||
        (category === 'occasion' && occasionKeys.has(id)) ||
        (category === 'event' && calendarKeys.has(id))
          ? [id]
          : [],
      ),
    ),
  ];
}

// These proposals are created by the transaction, outside the ranked stack.
// Replace only this attempt's envelope so a transaction retry starts clean.
function recordLinkedProposalActivity(
  parts: unknown[],
  taskId: string,
  createdHandoff: boolean,
  createdGift: boolean,
) {
  const stack = savedMorningStackParts(parts, taskId);
  const existing = savedMorningStackActivity(parts, taskId);
  if (!stack || !existing) return;
  const counts = morningStackCandidateCounts.safeParse([
    ...existing.filter(({ kind }) => kind !== 'household-handoff' && kind !== 'birthday-gift-plan'),
    ...(createdHandoff ? [{ kind: 'household-handoff', produced: 1 }] : []),
    ...(createdGift ? [{ kind: 'birthday-gift-plan', produced: 1 }] : []),
  ]);
  if (!counts.success) return;
  const index = stack.firstCardIndex - 1;
  const envelope = parts[index] as { type: string; data: Record<string, unknown> };
  parts[index] = { ...envelope, data: { ...envelope.data, morningStackActivity: counts.data } };
  return counts.data;
}

function ownedConversation(snapshot: DocumentSnapshot, agentId: string): Conversation {
  const row = decodeRecord<Conversation>(snapshot.data());
  if (
    !snapshot.exists ||
    row.agentId !== agentId ||
    documentKey(row.id) !== snapshot.id ||
    row.channel !== 'chat'
  )
    throw new Error('Owner notice conversation identity mismatch');
  return row;
}

/** Durable dashboard sink for background work in a customer-owned installation. */
export class FirestoreOwnerNoticeRepository implements NotificationsConversationRepository {
  readonly kind = 'notifications-conversation-repository' as const;

  constructor(
    readonly store: InstallationStore,
    readonly agentId: string,
  ) {}

  private async owner(tx: Transaction): Promise<Records['agents']> {
    const owners = await tx.get(this.store.collection('agents').limit(2));
    const owner = owners.docs[0];
    if (
      !this.agentId ||
      owners.size !== 1 ||
      !owner ||
      owner.get('id') !== this.agentId ||
      owner.id !== documentKey(this.agentId)
    )
      throw new Error('Owner notices require exactly one configured owner');
    return decodeRecord<Records['agents']>(owner.data());
  }

  private async primary(tx: Transaction): Promise<Conversation | null> {
    const marker = await tx.get(this.store.doc('primaryConversations', this.agentId));
    if (marker.exists) {
      const id = marker.get('conversationId');
      if (marker.get('agentId') !== this.agentId || typeof id !== 'string' || !id)
        throw new Error('Primary conversation marker is malformed');
      const snapshot = await tx.get(this.store.doc('conversations', id));
      if (!snapshot.exists) throw new Error('Primary conversation marker is stale');
      const row = ownedConversation(snapshot, this.agentId);
      if (!row.isPrimary) throw new Error('Primary conversation marker is stale');
      return row.archivedAt ? null : row;
    }
    // Migrated installations may have a primary chat but no derived marker yet.
    const matches = await tx.get(
      this.store
        .collection('conversations')
        .where('agentId', '==', this.agentId)
        .where('isPrimary', '==', true)
        .limit(2),
    );
    if (matches.size > 1) throw new Error('Ambiguous primary conversation');
    const snapshot = matches.docs[0];
    if (!snapshot) return null;
    const row = ownedConversation(snapshot, this.agentId);
    return row.archivedAt ? null : row;
  }

  async primaryConversationId(): Promise<string | null> {
    const fence = await readPrivacyErasureFence(this.store, this.agentId);
    const result = await this.store.db.runTransaction(async (tx) => {
      await this.owner(tx);
      const primary = await this.primary(tx);
      return primary?.id ?? null;
    });
    const after = await readPrivacyErasureFence(this.store, this.agentId);
    if (fence === null ? after !== null : !after?.isEqual(fence))
      throw new Error('Privacy erasure changed during owner notice read');
    return result;
  }

  async observationFence(agentId: string): Promise<string | null> {
    if (agentId !== this.agentId)
      throw new Error('Owner notice is outside the configured installation');
    const snapshot = await this.store.doc('privacyErasureJobs', agentId).get();
    if (!snapshot.exists) return null;
    const generation = snapshot.get('generation');
    if (
      snapshot.get('agentId') !== agentId ||
      privacyErasureIsActive(snapshot.get('status')) ||
      typeof generation !== 'string' ||
      !generation ||
      generation.length > 100
    )
      throw new Error('Privacy erasure generation is malformed or in progress');
    return generation;
  }

  private async resolveNotifications(tx: Transaction): Promise<OwnerNoticeDestination> {
    const markerRef = this.store.doc('notificationConversations', this.agentId);
    const marker = await tx.get(markerRef);
    if (marker.exists) {
      const id = marker.get('conversationId');
      if (marker.get('agentId') !== this.agentId || typeof id !== 'string' || !id)
        throw new Error('Notifications conversation marker is malformed');
      const snapshot = await tx.get(this.store.doc('conversations', id));
      if (!snapshot.exists) throw new Error('Notifications conversation marker is stale');
      const row = ownedConversation(snapshot, this.agentId);
      if (row.title !== 'Notifications' || row.isPrimary)
        throw new Error('Notifications conversation marker is stale');
      return { row, created: false, createNotificationsMarker: false };
    }
    const matches = await tx.get(
      this.store
        .collection('conversations')
        .where('agentId', '==', this.agentId)
        .where('title', '==', 'Notifications')
        .limit(2),
    );
    if (matches.size > 1) throw new Error('Ambiguous Notifications conversation');
    const snapshot = matches.docs[0];
    if (snapshot) {
      const row = ownedConversation(snapshot, this.agentId);
      if (row.isPrimary) throw new Error('Notifications conversation is primary');
      return { row, created: false, createNotificationsMarker: true };
    }
    const now = this.store.now();
    const row: Conversation = {
      id: randomUUID(),
      agentId: this.agentId,
      channel: 'chat',
      trust: 'assistant',
      title: 'Notifications',
      isPrimary: false,
      metadata: {},
      archivedAt: null,
      modelOverride: null,
      lastReadAt: null,
      messageSequence: 0,
      createdAt: now,
      updatedAt: now,
    };
    return { row, created: true, createNotificationsMarker: true };
  }

  private async notifications(tx: Transaction): Promise<OwnerNoticeDestination> {
    const destination = await this.resolveNotifications(tx);
    if (destination.createNotificationsMarker)
      tx.create(this.store.doc('notificationConversations', this.agentId), {
        agentId: this.agentId,
        conversationId: destination.row.id,
        createdAt: this.store.now(),
      });
    return destination;
  }

  /** Read-only routing/ownership half of a producer's atomic notice admission. */
  async prepareNoticeInTransaction(
    tx: Transaction,
    taskId?: string,
    destination: 'default' | 'notifications' = 'default',
  ): Promise<OwnerNoticeDestination> {
    await this.owner(tx);
    if (taskId) {
      const task = await tx.get(this.store.doc('tasks', taskId));
      if (!task.exists || task.get('id') !== taskId || task.get('agentId') !== this.agentId)
        throw new Error('Owner notice task is outside the configured installation');
    }
    if (destination === 'notifications') return this.resolveNotifications(tx);
    const primary = await this.primary(tx);
    return primary
      ? { row: primary, created: false, createNotificationsMarker: false }
      : this.resolveNotifications(tx);
  }

  /** Write-only half; its caller has already checked the observation's privacy fence. */
  appendNoticeInTransaction(
    tx: Transaction,
    destination: OwnerNoticeDestination,
    input: {
      id: string;
      text: string;
      textPart?: string;
      taskId?: string;
      extraParts: readonly unknown[];
      now: Date;
      weeklyRenewalRating?: WeeklyRenewalRatingPublication;
      weeklyVehicleRating?: WeeklyVehicleRatingPublication;
      weeklyOnCallRating?: WeeklyOnCallRatingPublication;
      weeklyConflictRating?: WeeklyConflictRatingPublication;
      weeklyHolidayShippingRating?: WeeklyHolidayShippingRatingPublication;
      weeklyBirthdayShippingRating?: {
        task: Records['tasks'];
        sourceRevisions: ReadonlyMap<string, string>;
      };
      schoolLeadRating?: {
        task: Records['tasks'];
        candidates: readonly WeeklySchoolRatingCandidate[];
        combined: boolean;
        noModelLeadDays?: 14 | 3;
      };
    },
  ) {
    const renewals = input.weeklyRenewalRating
      ? prepareWeeklyRenewalCardRatings(
          this.agentId,
          input.id,
          input.extraParts,
          input.now,
          input.weeklyRenewalRating,
        )
      : null;
    const school = input.schoolLeadRating
      ? input.schoolLeadRating.combined
        ? prepareWeeklySchoolCardRatings(
            this.agentId,
            input.id,
            input.schoolLeadRating.task,
            renewals?.parts ?? input.extraParts,
            input.now,
            input.schoolLeadRating.candidates,
          )
        : prepareSchoolLeadCardRatings(
            this.agentId,
            input.id,
            input.schoolLeadRating.task,
            input.extraParts,
            input.now,
            input.schoolLeadRating.candidates,
            input.schoolLeadRating.noModelLeadDays
              ? {
                  conversationId: destination.row.id,
                  leadDays: input.schoolLeadRating.noModelLeadDays,
                }
              : undefined,
          )
      : null;
    const weeklyRatings =
      school && renewals && school.binding.source === 'weekly-review'
        ? {
            parts: school.parts,
            binding: {
              ...school.binding,
              weeklyRenewalGrant: renewals.binding.weeklyRenewalGrant,
              cards: [...renewals.binding.cards, ...school.binding.cards],
            },
          }
        : (renewals ?? school);
    const shipping = input.weeklyBirthdayShippingRating
      ? prepareWeeklyBirthdayShippingRatings(
          this.agentId,
          input.id,
          weeklyRatings?.parts ?? input.extraParts,
          input.now,
          input.weeklyBirthdayShippingRating,
        )
      : null;
    const onCall = input.weeklyOnCallRating
      ? prepareWeeklyOnCallRatings(
          this.agentId,
          input.id,
          shipping?.parts ?? weeklyRatings?.parts ?? input.extraParts,
          input.now,
          input.weeklyOnCallRating,
        )
      : null;
    const holiday = input.weeklyHolidayShippingRating
      ? prepareWeeklyHolidayShippingRatings(
          this.agentId,
          input.id,
          onCall?.parts ?? shipping?.parts ?? weeklyRatings?.parts ?? input.extraParts,
          input.now,
          input.weeklyHolidayShippingRating,
        )
      : null;
    let ratings: { binding: ScheduledCardRatings; parts: unknown[] } | null = weeklyRatings;
    const vehicles = input.weeklyVehicleRating
      ? prepareWeeklyVehicleRatings(
          this.agentId,
          destination.row.id,
          input.id,
          holiday?.parts ??
            onCall?.parts ??
            shipping?.parts ??
            weeklyRatings?.parts ??
            input.extraParts,
          input.now,
          input.weeklyVehicleRating,
        )
      : null;
    const conflicts = input.weeklyConflictRating
      ? prepareWeeklyConflictRatings(
          this.agentId,
          destination.row.id,
          input.id,
          vehicles?.parts ??
            holiday?.parts ??
            onCall?.parts ??
            shipping?.parts ??
            weeklyRatings?.parts ??
            input.extraParts,
          input.now,
          input.weeklyConflictRating,
        )
      : null;
    for (const group of [shipping, onCall, holiday, vehicles, conflicts]) {
      if (!group) continue;
      if (!ratings) ratings = group;
      else if (ratings.binding.source === 'weekly-review')
        ratings = {
          parts: group.parts,
          binding: {
            ...ratings.binding,
            cards: [...ratings.binding.cards, ...group.binding.cards],
          },
        };
    }
    if (ratings)
      tx.create(this.store.doc('pulseCardRatings', input.id), encodeRecord(ratings.binding));
    const textPart = input.textPart ?? input.text;
    const message = messageRecord(
      {
        conversationId: destination.row.id,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        role: 'assistant',
        origin: 'assistant',
        parts: [
          ...(textPart ? [{ type: 'text', text: textPart }] : []),
          ...(ratings?.parts ?? input.extraParts),
        ],
        text: input.text,
      },
      input.id,
      input.now,
    );
    if (destination.createNotificationsMarker)
      tx.create(this.store.doc('notificationConversations', this.agentId), {
        agentId: this.agentId,
        conversationId: destination.row.id,
        createdAt: input.now,
      });
    const conversationRef = this.store.doc('conversations', destination.row.id);
    if (destination.created)
      tx.create(
        conversationRef,
        conversationDocument({ ...destination.row, updatedAt: input.now }),
      );
    else
      tx.update(conversationRef, {
        updatedAt: input.now,
        ...(destination.row.archivedAt ? { archivedAt: null, archived: false } : {}),
      });
    tx.create(this.store.doc('messages', input.id), encodeRecord(message));
    return message;
  }

  /**
   * The owner's Notifications chat for background work without its own chat,
   * created on first use. The `notificationConversations` marker is the
   * uniqueness record: concurrent first uses contend on it and converge on the
   * one conversation it names.
   */
  async notificationsConversationId(
    fence?: EmailObserverEffectFence,
    noticeFence?: ApplicationConfirmationNoticeFence,
  ): Promise<string> {
    return this.store.db.runTransaction(async (tx) => {
      await this.owner(tx);
      if (fence && noticeFence)
        throw new Error('Notifications conversation accepts one producer fence');
      if (fence) {
        if (fence.agentId !== this.agentId)
          throw new Error('Email observer notification conversation is outside the owner');
        await assertPrivacyErasureGenerationInTransaction(
          tx,
          this.store,
          this.agentId,
          fence.expectedPrivacyGeneration,
        );
        const workRef = this.store.doc('emailObserverWork', fence.id);
        const workSnapshot = await tx.get(workRef);
        const work = workSnapshot.exists
          ? decodeRecord<Records['emailObserverWork']>(workSnapshot.data())
          : null;
        if (!matchesPreparedEmailObserverClaim(work, fence, this.store.now()))
          throw new Error('Email observer notification conversation claim is stale');
      }
      if (noticeFence) {
        if (noticeFence.agentId !== this.agentId)
          throw new Error('Application confirmation conversation is outside the owner');
        await assertPrivacyErasureGenerationInTransaction(
          tx,
          this.store,
          this.agentId,
          noticeFence.producerPrivacyGeneration,
        );
        const [taskSnapshot, applicationSnapshot] = await tx.getAll(
          this.store.doc('tasks', noticeFence.taskId),
          this.store.doc('applicationConfirmations', noticeFence.applicationId),
        );
        if (
          !matchesApplicationConfirmationNoticeLineage(
            taskSnapshot?.exists ? decodeRecord<Records['tasks']>(taskSnapshot.data()) : null,
            applicationSnapshot?.exists
              ? decodeRecord<Records['applicationConfirmations']>(applicationSnapshot.data())
              : null,
            noticeFence,
            { now: this.store.now(), requireLiveTaskLease: true },
          )
        )
          throw new Error('Application confirmation conversation fence is stale');
      }
      const destination = await this.resolveNotifications(tx);
      if (fence) {
        // Resolve marker/conversation reads before writing anything, then
        // refresh the lease immediately before the transaction's first write.
        const workSnapshot = await tx.get(this.store.doc('emailObserverWork', fence.id));
        const work = workSnapshot.exists
          ? decodeRecord<Records['emailObserverWork']>(workSnapshot.data())
          : null;
        if (!matchesPreparedEmailObserverClaim(work, fence, this.store.now()))
          throw new Error('Email observer notification conversation claim expired');
      }
      if (noticeFence) {
        const [taskSnapshot, applicationSnapshot] = await tx.getAll(
          this.store.doc('tasks', noticeFence.taskId),
          this.store.doc('applicationConfirmations', noticeFence.applicationId),
        );
        if (
          !matchesApplicationConfirmationNoticeLineage(
            taskSnapshot?.exists ? decodeRecord<Records['tasks']>(taskSnapshot.data()) : null,
            applicationSnapshot?.exists
              ? decodeRecord<Records['applicationConfirmations']>(applicationSnapshot.data())
              : null,
            noticeFence,
            { now: this.store.now(), requireLiveTaskLease: true },
          )
        )
          throw new Error('Application confirmation conversation claim expired');
      }
      const now = this.store.now();
      if (destination.createNotificationsMarker)
        tx.create(this.store.doc('notificationConversations', this.agentId), {
          agentId: this.agentId,
          conversationId: destination.row.id,
          createdAt: now,
        });
      const ref = this.store.doc('conversations', destination.row.id);
      if (destination.created)
        tx.create(ref, conversationDocument({ ...destination.row, updatedAt: now }));
      else if (destination.row.archivedAt)
        tx.update(ref, { archivedAt: null, archived: false, updatedAt: now });
      return destination.row.id;
    });
  }

  async getOrCreate(
    agentId: string,
    fence?: EmailObserverEffectFence,
    noticeFence?: ApplicationConfirmationNoticeFence,
  ): Promise<string> {
    if (!this.agentId || agentId !== this.agentId)
      throw new Error('Notifications conversation is outside the configured owner');
    return this.notificationsConversationId(fence, noticeFence);
  }

  async post(input: {
    text: string;
    taskId?: string;
    sourceConversationId?: string | null;
    extraParts?: readonly unknown[];
    destination?: 'primary' | 'notifications';
  }): Promise<{ conversationId: string } | null> {
    const fence = await readPrivacyErasureFence(this.store, this.agentId);
    return this.store.db.runTransaction(async (tx) => {
      await this.owner(tx);
      const erasure = await tx.get(this.store.doc('privacyErasureJobs', this.agentId));
      if (erasure.exists) {
        if (
          erasure.get('agentId') !== this.agentId ||
          privacyErasureIsActive(erasure.get('status')) ||
          !erasure.updateTime ||
          !fence?.isEqual(erasure.updateTime)
        )
          throw new Error('Privacy erasure changed during owner notice');
      } else if (fence) {
        throw new Error('Privacy erasure changed during owner notice');
      }
      if (input.taskId) {
        const task = await tx.get(this.store.doc('tasks', input.taskId));
        if (!task.exists || task.get('id') !== input.taskId || task.get('agentId') !== this.agentId)
          throw new Error('Owner notice task is outside the configured installation');
      }
      const primary = input.destination === 'notifications' ? null : await this.primary(tx);
      const destination = primary ? { row: primary, created: false } : await this.notifications(tx);
      if (input.sourceConversationId === destination.row.id) return null;
      const now = this.store.now();
      const message = messageRecord(
        {
          conversationId: destination.row.id,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          role: 'assistant',
          origin: 'assistant',
          parts: [{ type: 'text', text: input.text }, ...(input.extraParts ?? [])],
          text: input.text,
        },
        randomUUID(),
        now,
      );
      const conversationRef = this.store.doc('conversations', destination.row.id);
      if (destination.created)
        tx.create(conversationRef, conversationDocument({ ...destination.row, updatedAt: now }));
      else
        tx.update(conversationRef, {
          updatedAt: now,
          ...(destination.row.archivedAt ? { archivedAt: null, archived: false } : {}),
        });
      tx.create(this.store.doc('messages', message.id), encodeRecord(message));
      return { conversationId: destination.row.id };
    });
  }

  async readBriefingPublication(agentId: string, taskId: string) {
    if (agentId !== this.agentId) return null;
    return readFirestoreSavedBriefing(this.store, agentId, taskId);
  }

  async readGiftThankYou(agentId: string, now: Date): Promise<GiftThankYouReference | null> {
    if (agentId !== this.agentId) return null;
    return this.store.db.runTransaction(
      async (tx) =>
        (await readFirestoreGiftThankYou(this.store, tx, agentId, now))?.reference ?? null,
    );
  }

  async readBirthdayGift(agentId: string, target: BirthdayGiftTarget, now: Date) {
    if (agentId !== this.agentId) return null;
    const idea = await this.store.db.runTransaction((tx) =>
      readFirestoreBirthdayGift(this.store, tx, agentId, target, now),
    );
    return idea?.reference ?? null;
  }

  async postWithDecisionFence(
    input: OwnerNoticeDecisionFenceInput,
  ): Promise<OwnerNoticeDecisionFenceResult> {
    if (input.agentId !== this.agentId)
      throw new Error('Owner notice is outside the configured installation');
    const calendarLeadKeys = validateMorningCalendarLeadKeys(input);
    const rankedReceiptKeys = additionalRankedReceiptKeys(input);
    const calendarFindings = validateMorningCalendarFindings(input);
    const calendarChanges = input.morningCalendarChangeKeys ?? [];
    if (
      calendarChanges.length > MAX_MORNING_STACK_CARDS ||
      new Set(calendarChanges).size !== calendarChanges.length ||
      calendarChanges.some(
        (key) => !isMorningCalendarChangeKey(key) || !rankedReceiptKeys.includes(key),
      )
    )
      throw new Error('Invalid ranked Calendar change');
    if (
      input.morningWeather &&
      (!input.taskId || !input.deduplicateBriefing || input.eveningWeather)
    )
      throw new Error('Invalid morning weather publication');
    const invitations = input.invitationReminders;
    if (
      invitations &&
      (invitations.items.length > INVITATION_REMINDER_LIMIT ||
        new Set(invitations.items.map(({ momentKey }) => momentKey)).size !==
          invitations.items.length)
    )
      throw new Error('Invalid briefing invitation batch');
    const refs = [...new Set(input.suggestionSourceRefs)];
    const requiredRefs = [...new Set(input.requiredSuggestionSourceRefs)];
    const incidents = [
      ...new Map(
        input.securityIncidents.map((entry) => [`${entry.incidentId}:r${entry.revision}`, entry]),
      ).values(),
    ];
    if (
      refs.length > 64 ||
      refs.some((ref) => !ref || ref.length > 2048) ||
      requiredRefs.length > 64 ||
      requiredRefs.some((ref) => !refs.includes(ref)) ||
      incidents.length > 32 ||
      incidents.some(
        (entry) => !entry.incidentId || !Number.isSafeInteger(entry.revision) || entry.revision < 0,
      )
    )
      throw new Error('Invalid owner notice decision fence');
    const fence = await readPrivacyErasureFence(this.store, this.agentId);
    let checkedShipment = false;
    const attemptedSchool: { value?: { phase: SchoolAuditPhase; facts: OwnerSchoolAuditFact[] } } =
      {};
    const publication = this.store.db.runTransaction<OwnerNoticeDecisionFenceResult>(async (tx) => {
      checkedShipment = false;
      attemptedSchool.value = undefined;
      const owner = await this.owner(tx);
      const erasure = await tx.get(this.store.doc('privacyErasureJobs', this.agentId));
      let currentGeneration: string | null = null;
      if (erasure.exists) {
        currentGeneration = erasure.get('generation');
        if (
          erasure.get('agentId') !== this.agentId ||
          privacyErasureIsActive(erasure.get('status')) ||
          typeof currentGeneration !== 'string' ||
          !currentGeneration ||
          currentGeneration.length > 100
        )
          throw new Error('Privacy erasure generation is malformed or in progress');
      }
      if (currentGeneration !== input.observationFence)
        throw new Error('Privacy erasure changed during owner notice composition');
      await this.assertErasureUnchanged(tx, fence);
      if (input.deduplicateBriefing && input.taskId) {
        const saved = await readFirestoreSavedBriefing(
          this.store,
          this.agentId,
          input.taskId,
          undefined,
          tx,
        );
        if (saved) return { status: 'posted', ...saved, replayed: true };
      }
      // Preserve the first saved message when different tasks reselect the same occurrence.
      const rankedHistoryKeys = [
        ...new Set([
          ...rankedReceiptKeys,
          ...calendarFindings.flatMap(morningCalendarFindingHistoryKeys),
        ]),
      ];
      const earlierRanked = rankedHistoryKeys.length
        ? await tx.getAll(
            ...rankedHistoryKeys.map((key) =>
              this.store.doc('commitmentDigestMentions', momentReceiptId(this.agentId, key)),
            ),
          )
        : [];
      const priorRankedKeys = new Set(
        rankedHistoryKeys.filter((_, index) => earlierRanked[index]?.exists),
      );
      const rankedReceipts = rankedReceiptKeys.flatMap((momentKey) =>
        priorRankedKeys.has(momentKey) ? [] : [{ momentKey }],
      );
      // Point reads include absent receipts. A concurrent Pulse admission
      // writes these same documents, so the briefing cannot commit a stale read.
      const calendarLeadReceipts = calendarLeadKeys.length
        ? await tx.getAll(
            ...calendarLeadKeys.map((key) =>
              this.store.doc('proactiveMoments', proactiveMomentDocumentId(this.agentId, key)),
            ),
          )
        : [];
      const inactiveMorningCalendarLeadKeys = calendarLeadKeys.filter((key, index) => {
        const receipt = calendarLeadReceipts[index];
        if (!receipt?.exists) return false;
        if (
          receipt.get('agentId') !== this.agentId ||
          receipt.get('momentKey') !== key ||
          receipt.get('kind') !== 'event-lead'
        )
          throw new Error('Calendar lead receipt identity mismatch');
        return true;
      });
      const early = input.privateEarlyBriefing;
      if (early) {
        const health = await tx.get(this.store.doc('derivedHealth', this.agentId));
        const grant =
          health.get('agentId') === this.agentId
            ? earlyBriefingGrant(health.get('state'), early.occurrenceId, this.store.now())
            : null;
        const deviceId = /^device:([a-f0-9]{24})$/.exec(grant?.publisher ?? '')?.[1];
        const device = deviceId
          ? await new FirestoreOwnerAuthRepository(this.store).getDevice(deviceId, tx)
          : null;
        if (
          owner.timezone !== early.timeZone ||
          grant?.revision !== early.revision ||
          grant.scope !== early.scope ||
          (grant.publisher !== 'signed-in-owner' && device?.revokedAt !== null)
        )
          return {
            status: 'stale',
            inactiveEarlyBriefing: true,
            inactiveSuggestionSourceRefs: [],
            inactiveSecurityIncidents: [],
          };
      }

      const morningSourceRatings = new Map<string, MorningSourceRatingProof>();
      const reminders = input.birthdayReminders ?? [];
      const inactiveBirthdayReminderKeys: string[] = [];
      const birthdayLeadReceipts: Array<{ momentKey: string }> = [];
      for (const source of reminders) {
        const [contact, page] = await Promise.all([
          tx.get(this.store.doc('contacts', source.contactId)),
          tx.get(
            this.store
              .collection('occasions')
              .where('agentId', '==', this.agentId)
              .where('contactId', '==', source.contactId)
              .where('kind', '==', 'birthday')
              .where('quarantined', '==', false)
              .limit(2),
          ),
        ]);
        const name = contact.get('name');
        const timeZone = owner.timezone;
        const rows = page.docs.map((doc) => decodeRecord<Records['occasions']>(doc.data()));
        if (
          contact.get('id') !== source.contactId ||
          (contact.get('agentId') !== undefined && contact.get('agentId') !== this.agentId) ||
          typeof name !== 'string' ||
          typeof timeZone !== 'string' ||
          !birthdayReminderIsCurrent(source, rows, name, input.now, timeZone)
        ) {
          inactiveBirthdayReminderKeys.push(source.key);
          continue;
        }
        const orderGift =
          source.stage === 'order'
            ? await readFirestoreBirthdayGift(
                this.store,
                tx,
                this.agentId,
                birthdayGiftOrderTarget(source),
                input.now,
              )
            : null;
        if (source.stage === 'order' && !orderGift) {
          inactiveBirthdayReminderKeys.push(source.key);
          continue;
        }
        if (
          await alreadyPublishedShippingToday(
            this.agentId,
            source,
            timeZone,
            async (name) =>
              decodeRecord<Records['maintenanceCursors'] | undefined>(
                (await tx.get(this.store.doc('maintenanceCursors', name))).data(),
              ),
            async (id) => {
              const saved = decodeRecord<Records['messages'] | undefined>(
                (await tx.get(this.store.doc('messages', id))).data(),
              );
              if (saved?.id !== id || !saved.conversationId) return undefined;
              const ownerChat = await tx.get(this.store.doc('conversations', saved.conversationId));
              return ownerChat.get('agentId') === this.agentId &&
                ownerChat.get('id') === saved.conversationId &&
                ownerChat.get('channel') === 'chat'
                ? saved
                : undefined;
            },
          )
        ) {
          inactiveBirthdayReminderKeys.push(source.key);
          continue;
        }
        const momentKey = birthdayStackLeadMomentKey(source);
        if (momentKey) {
          const prior = await tx.get(
            this.store.doc('commitmentDigestMentions', momentReceiptId(this.agentId, momentKey)),
          );
          if (prior.exists) inactiveBirthdayReminderKeys.push(source.key);
          else {
            birthdayLeadReceipts.push({ momentKey });
            if (source.stage === 'ship-ahead')
              morningSourceRatings.set(momentKey, {
                kind: 'gift-ship-by',
                reminder: source,
                timeZone,
              });
            else if (orderGift)
              morningSourceRatings.set(momentKey, {
                kind: 'occasion-lead',
                reminder: source,
                timeZone,
                gift: orderGift.reference,
              });
          }
        } else if (
          source.stage === 'ship' ||
          source.stage === 'prepare' ||
          source.stage === 'wish'
        ) {
          const cardId = ordinaryBirthdayRatingKey(source);
          if (cardId)
            morningSourceRatings.set(cardId, {
              kind: source.stage === 'ship' ? 'gift-ship-by' : 'occasion-lead',
              birthdayStage: source.stage,
              contactId: source.contactId,
              timeZone,
            });
        }
      }

      const eveningKey = input.evening && eveningPublicationKey(this.agentId, input.evening);
      if (input.evening && eveningKey) {
        const saved = await tx.get(this.store.doc('messages', eveningKey));
        if (saved.exists) {
          const conversationId = saved.get('conversationId');
          ownedConversation(
            await tx.get(this.store.doc('conversations', conversationId)),
            this.agentId,
          );
          if (saved.get('id') !== eveningKey)
            throw new Error('Evening publication identity mismatch');
          return { status: 'posted', conversationId, messageId: eveningKey, replayed: true };
        }
        const expected = input.evening.commitment;
        const stale = {
          status: 'stale',
          inactiveSuggestionSourceRefs: [],
          inactiveSecurityIncidents: [],
          inactiveDeliveryKeys: [],
        } satisfies OwnerNoticeDecisionFenceResult;
        const priorKeys = priorEveningPublicationKeys(this.agentId, input.evening);
        const keys = Object.values(priorKeys).filter((key) => key !== undefined);
        if (keys.length) {
          const published = await tx.getAll(...keys.map((key) => this.store.doc('messages', key)));
          const seen = new Set(
            keys.filter(
              (key, index) => published[index]?.exists && published[index]?.get('id') === key,
            ),
          );
          if (seen.size)
            return { ...stale, ...alreadyPublishedEveningFindings(priorKeys, seen, input.evening) };
        }
        if (!expected) {
          const schedule = await tx.get(this.store.doc('schedules', input.evening.scheduleId));
          if (
            !eveningScheduleIsCurrent(
              input.evening,
              this.agentId,
              owner.timezone,
              this.store.now(),
              decodeRecord<Records['schedules'] | undefined>(schedule.data()),
            )
          )
            return stale;
        } else {
          const [schedule, commitment, conversation, ...sourceMessages] = await tx.getAll(
            this.store.doc('schedules', input.evening.scheduleId),
            this.store.doc('commitments', expected.id),
            this.store.doc('conversations', expected.conversationId),
            ...eveningSourceIds(expected).map((id) => this.store.doc('messages', id)),
          );
          const currentSchedule = decodeRecord<Records['schedules'] | undefined>(schedule?.data());
          const checkedAt = this.store.now();
          if (
            !eveningPublicationIsCurrent({
              fence: input.evening,
              agentId: this.agentId,
              timeZone: owner.timezone,
              now: checkedAt,
              schedule: currentSchedule,
              commitment: decodeRecord<Records['commitments'] | undefined>(commitment?.data()),
              conversation: decodeRecord<Records['conversations'] | undefined>(
                conversation?.data(),
              ),
              messages: sourceMessages
                .filter((message) => message.exists)
                .map((message) => decodeRecord<Records['messages']>(message.data())),
            })
          )
            return {
              ...stale,
              inactiveEveningCommitment: true,
              ...(input.evening.combined &&
              eveningScheduleIsCurrent(
                input.evening,
                this.agentId,
                owner.timezone,
                checkedAt,
                currentSchedule,
              )
                ? { eveningSourceChanges: { commitment: true as const } }
                : {}),
            };
        }
      }
      const weather = input.eveningWeather;
      const weatherEvidence = weather ?? input.morningWeather;
      const combinedWeather =
        weather &&
        input.evening?.combined &&
        input.evening.scheduleId === weather.scheduleId &&
        input.evening.tomorrow === weather.tomorrow &&
        input.evening.timeZone === weather.timeZone &&
        weather.occurrences.length
          ? weather
          : undefined;
      const travelRating = input.evening?.combined ? input.eveningTravelRating : undefined;
      const eveningRatingTask =
        (combinedWeather || travelRating) && input.taskId
          ? decodeRecord<Records['tasks'] | undefined>(
              (await tx.get(this.store.doc('tasks', input.taskId))).data(),
            )
          : undefined;
      const eveningRatingTaskMatches =
        eveningRatingTask?.id === input.taskId &&
        eveningRatingTask?.agentId === this.agentId &&
        hasEveningCommitmentCheck(eveningRatingTask);
      const liveTravelRating =
        travelRating &&
        eveningRatingTaskMatches &&
        (await firestoreEveningTravelRatingCurrent(
          this.store,
          tx,
          this.agentId,
          travelRating.grantId,
        ))
          ? travelRating
          : undefined;
      const weatherKeys =
        weather?.occurrences.map((id) => eveningWeatherMomentKey(weather.tomorrow, id)) ?? [];
      const weatherClaims = weatherKeys.map((key) => ({
        key,
        ref: this.store.doc('proactiveMoments', proactiveMomentDocumentId(this.agentId, key)),
      }));
      let inactiveWeatherAt: ((at: Date) => string[]) | undefined;
      let standaloneWeatherTask: Records['tasks'] | undefined;
      let standaloneWeatherProduced: number | undefined;
      let earlierChanges: string[] = [];
      if (weatherEvidence?.occurrences.length) {
        const { base: calendar } = await readFirestoreHouseholdCalendarInTransaction(
          tx,
          this.store,
          this.agentId,
        );
        const venueIds = [...new Set(weatherEvidence.evidence.map(({ venueId }) => venueId))];
        const venues = venueIds.length
          ? await tx.getAll(...venueIds.map((id) => this.store.doc('savedPlaces', id)))
          : [];
        const activeVenues = new Map<string, string>();
        for (const [index, venue] of venues.entries()) {
          const id = venueIds[index];
          const revision = venue.get('revision');
          if (
            id &&
            venue.get('id') === id &&
            venue.get('agentId') === this.agentId &&
            venue.get('details') != null &&
            typeof revision === 'string'
          )
            activeVenues.set(id, revision);
        }
        const morning = input.morningWeather;
        inactiveWeatherAt = (at) =>
          morning &&
          (owner.timezone !== morning.timeZone ||
            ownerLocalDay(morning.timeZone, at) !== morning.day)
            ? [...morning.occurrences]
            : inactiveWeatherEvidence(weatherEvidence, this.agentId, calendar, activeVenues, at);
      }
      if (weather && weatherClaims.length) {
        const checkedAt = this.store.now();
        const range = eveningWeatherTaskRange(weather, checkedAt);
        const priorTasks = await tx.get(
          this.store
            .collection('tasks')
            .where('externalEventId', '>=', range.first)
            .where('externalEventId', '<=', range.last)
            .limit(EVENING_WEATHER_RECEIPT_TASK_LIMIT + 1),
        );
        const matchingTasks = priorTasks.docs
          .map((doc) => ({ id: doc.id, task: decodeRecord<Records['tasks']>(doc.data()) }))
          .filter(({ task }) => sameEveningWeatherTask(task, this.agentId, weather, checkedAt));
        // The deduplication query already reads this occurrence in the same transaction.
        if (
          !input.evening &&
          input.deduplicateBriefing &&
          input.taskId &&
          weather.scheduleId === weather.weatherScheduleId
        )
          standaloneWeatherTask = matchingTasks.find(
            ({ id, task }) => task.id === input.taskId && id === documentKey(task.id),
          )?.task;
        const priorIds = matchingTasks.map(({ task }) => task.id);
        const priorMessages =
          priorIds.length && priorTasks.size <= EVENING_WEATHER_RECEIPT_TASK_LIMIT
            ? await tx.getAll(
                ...priorIds.map((id) => this.store.doc('messages', briefingMessageKey(id))),
              )
            : [];
        const owned = new Set<string>();
        const messages = priorMessages.flatMap((doc, index) => {
          if (!doc.exists) return [];
          const taskId = priorIds[index];
          const message = decodeRecord<Records['messages']>(doc.data());
          return taskId &&
            message.id === briefingMessageKey(taskId) &&
            typeof message.conversationId === 'string'
            ? [{ taskId, message }]
            : [];
        });
        const conversationIds = [...new Set(messages.map(({ message }) => message.conversationId))];
        if (conversationIds.length) {
          const conversations = await tx.getAll(
            ...conversationIds.map((id) => this.store.doc('conversations', id)),
          );
          for (const conversation of conversations) {
            if (conversation.exists && conversation.get('agentId') === this.agentId)
              owned.add(conversation.get('id'));
          }
        }
        const priorOccurrences = new Set(
          messages.flatMap(({ taskId, message }) =>
            owned.has(message.conversationId)
              ? savedEveningWeatherOccurrences(taskId, message)
              : [],
          ),
        );

        // An earlier publication can now rank below the cut. Check those hashes too
        // without creating claims for held rows or persisting their identities.
        const overflow = standaloneWeatherTask && weather.standaloneOverflow;
        const retry = weather.standaloneRetry;
        const changed =
          retry === undefined
            ? []
            : retry instanceof WeatherRetry &&
                retry.taskId === standaloneWeatherTask?.id &&
                retry.agentId === this.agentId &&
                retry.day === weather.tomorrow &&
                retry.generation === privacyErasureGeneration(erasure, this.agentId)
              ? retry.occurrences
              : undefined;
        // Earlier changes and the final overflow share one bounded receipt read.
        // Neither a repeated projection nor an intervening publication adds a hold.
        const extras = overflow && changed ? [...overflow, ...changed] : undefined;
        const checked =
          extras &&
          extras.length <= WEATHER_KEY_BATCH * WEATHER_QUERY_LIMIT + priorOccurrences.size &&
          new Set(extras).size === extras.length &&
          extras.every((id) => /^[a-f0-9]{64}$/.test(id) && !weather.occurrences.includes(id))
            ? extras.filter((id) => !priorOccurrences.has(id))
            : undefined;
        const extraRefs = (checked ?? []).map((id) =>
          this.store.doc(
            'proactiveMoments',
            proactiveMomentDocumentId(this.agentId, eveningWeatherMomentKey(weather.tomorrow, id)),
          ),
        );
        const queryExtras = extraRefs.length > EVENING_WEATHER_RECEIPT_TASK_LIMIT;
        const [weatherSchedule, lookAhead, existing, queriedClaims] = await Promise.all([
          tx.get(this.store.doc('schedules', weather.weatherScheduleId)),
          weather.scheduleId === weather.weatherScheduleId
            ? null
            : tx.get(this.store.doc('schedules', weather.scheduleId)),
          tx.getAll(...weatherClaims.map(({ ref }) => ref), ...(queryExtras ? [] : extraRefs)),
          queryExtras ? claimedWeatherExtras(tx, this.store, extraRefs) : undefined,
        ]);
        const claims = queryExtras
          ? queriedClaims
          : new Set(
              existing
                .slice(weatherClaims.length)
                .filter((doc) => doc.exists)
                .map((doc) => doc.id),
            );
        if (checked && claims && changed) {
          const unclaimed = extraRefs.flatMap((ref, i) => {
            const id = checked[i];
            return id && !claims.has(ref.id) ? [id] : [];
          });
          const held = new Set(changed);
          earlierChanges = unclaimed.filter((id) => held.has(id));
          standaloneWeatherProduced =
            weatherClaims.length + unclaimed.length - earlierChanges.length;
        }
        const inactiveWeatherOccurrences =
          priorTasks.size <= EVENING_WEATHER_RECEIPT_TASK_LIMIT &&
          eveningWeatherScheduleIsCurrent(
            weather,
            this.agentId,
            owner.timezone,
            this.store.now(),
            decodeRecord<Records['schedules'] | undefined>(weatherSchedule?.data()),
            decodeRecord<Records['schedules'] | undefined>(lookAhead?.data()),
          )
            ? weather.occurrences.filter(
                (id, index) => existing[index]?.exists || priorOccurrences.has(id),
              )
            : [...weather.occurrences];
        if (inactiveWeatherOccurrences.length)
          return {
            status: 'stale',
            inactiveSuggestionSourceRefs: [],
            inactiveSecurityIncidents: [],
            inactiveWeatherOccurrences,
          };
      }
      const inactiveSuggestionSourceRefs: string[] = [];
      const ordinarySuggestions = new Map<string, MorningSuggestionRecord>();
      const pendingSuggestionWindows: Array<{
        sourceRef: string;
        expiresAt: Date;
        snoozedUntil: Date | null;
      }> = [];
      for (const sourceRef of refs) {
        const matches = await tx.get(
          this.store
            .collection('suggestions')
            .where('agentId', '==', this.agentId)
            .where('sourceRef', '==', sourceRef)
            .limit(2),
        );
        if (matches.size > 1) throw new Error('Ambiguous owner suggestion source');
        const snapshot = matches.docs[0];
        if (!snapshot) {
          if (requiredRefs.includes(sourceRef)) inactiveSuggestionSourceRefs.push(sourceRef);
          continue;
        }
        const suggestion = decodeRecord<MorningSuggestionRecord>(snapshot.data());
        if (
          suggestion.agentId !== this.agentId ||
          documentKey(suggestion.id) !== snapshot.id ||
          suggestion.sourceRef !== sourceRef
        )
          throw new Error('Owner suggestion source identity mismatch');
        const expiresAt = snapshot.get('expiresAt');
        const snoozedUntil = snapshot.get('snoozedUntil');
        const expiresAtDate = expiresAt instanceof Timestamp ? expiresAt.toDate() : null;
        const snoozedUntilDate = snoozedUntil instanceof Timestamp ? snoozedUntil.toDate() : null;
        if (suggestion.status !== 'pending' || !expiresAtDate) {
          inactiveSuggestionSourceRefs.push(sourceRef);
        } else {
          pendingSuggestionWindows.push({
            sourceRef,
            expiresAt: expiresAtDate,
            snoozedUntil: snoozedUntilDate,
          });
          if (suggestion.origin === 'briefing' && requiredRefs.includes(sourceRef))
            ordinarySuggestions.set(suggestion.id, suggestion);
        }
      }

      const inactiveSecurityIncidents: Array<{ incidentId: string; revision: number }> = [];
      const attentionToAccept: Array<{
        ref: ReturnType<InstallationStore['doc']>;
        snapshot: DocumentSnapshot;
      }> = [];
      for (const expected of incidents) {
        const attentionId = securityIncidentId(
          this.agentId,
          `attention:${expected.incidentId}:${expected.revision}`,
        );
        const [snapshot, attentionSnapshot] = await Promise.all([
          tx.get(this.store.doc('securityIncidents', expected.incidentId)),
          tx.get(this.store.doc('securityIncidentAttention', attentionId)),
        ]);
        if (!snapshot.exists) {
          inactiveSecurityIncidents.push(expected);
          continue;
        }
        const incident = decodeRecord<Records['securityIncidents']>(snapshot.data());
        if (
          incident.id !== expected.incidentId ||
          incident.agentId !== this.agentId ||
          incident.revision !== expected.revision ||
          (incident.decisionRevision === incident.revision &&
            (incident.disposition === 'dismissed' || incident.disposition === 'expected'))
        )
          inactiveSecurityIncidents.push(expected);
        else if (!attentionSnapshot.exists) {
          throw new Error('Claimed briefing attention receipt is missing');
        } else {
          const attention = decodeRecord<Records['securityIncidentAttention']>(
            attentionSnapshot.data(),
          );
          if (
            attention.id !== attentionId ||
            attention.agentId !== this.agentId ||
            attention.incidentId !== expected.incidentId ||
            attention.revision !== expected.revision ||
            attention.producer !== 'briefing' ||
            attention.deliveryStatus !== 'claimed'
          )
            throw new Error('Claimed briefing attention receipt changed');
          attentionToAccept.push({
            ref: this.store.doc('securityIncidentAttention', attentionId),
            snapshot: attentionSnapshot,
          });
        }
      }
      const inactiveDeliveryKeys: string[] = [];
      const changedEveningDeliveryKeys: string[] = [];
      const deliveryMoments: Records['proactiveMoments'][] = [];
      // Imported PostgreSQL receipts can retain UUIDs. Query the exact owner/key
      // identity and keep the canonical point read for concurrent native writes.
      const morningDeliveryKeys = [...new Set(input.deliveries?.map(({ momentKey }) => momentKey))];
      const priorDeliveryKeys = new Set<string>();
      for (let index = 0; index < morningDeliveryKeys.length; index += 30) {
        const receipts = await tx.get(
          this.store
            .collection('proactiveMoments')
            .where('agentId', '==', this.agentId)
            .where('momentKey', 'in', morningDeliveryKeys.slice(index, index + 30))
            .select('momentKey'),
        );
        for (const receipt of receipts.docs) priorDeliveryKeys.add(receipt.get('momentKey'));
      }
      const deliveries = (input.deliveries ?? []).map((delivery) => ({
        delivery,
        isEvening: false,
      }));
      if (input.evening?.delivery)
        deliveries.push({ delivery: input.evening.delivery, isEvening: true });
      for (const { delivery, isEvening } of deliveries) {
        const { momentKey } = delivery;
        const id = proactiveMomentDocumentId(this.agentId, momentKey);
        const [signal, source, existing] = await Promise.all([
          tx.get(this.store.doc('signals', delivery.signalId)),
          tx.get(this.store.doc('emailIngest', delivery.ingestId)),
          isEvening ? null : tx.get(this.store.doc('proactiveMoments', id)),
        ]);
        if (
          existing?.exists &&
          (existing.get('agentId') !== this.agentId ||
            existing.get('momentKey') !== momentKey ||
            existing.get('kind') !== 'delivery-today')
        )
          throw new Error('Shipment receipt identity mismatch');
        const currentSignal = signal.exists ? parseSignal(decodeRecord(signal.data())) : null;
        const ingest = source.exists ? decodeRecord<Records['emailIngest']>(source.data()) : null;
        if (
          existing?.exists ||
          (!isEvening && priorDeliveryKeys.has(momentKey)) ||
          !currentSignal ||
          !ingest ||
          (isEvening && !eveningDelivery(delivery, input.evening?.tomorrow ?? ''))
        ) {
          if (isEvening && (!currentSignal || !ingest)) changedEveningDeliveryKeys.push(momentKey);
          inactiveDeliveryKeys.push(momentKey);
          continue;
        }
        const text = await readFirestoreDeliveryText(
          this.store,
          this.agentId,
          ingest,
          tx,
          isEvening,
        );
        if (
          text === null ||
          !sameBriefingDelivery(
            briefingDeliveryFromSource(
              currentSignal,
              ingest,
              text,
              this.agentId,
              delivery.deliveryDate,
              isEvening ? this.store.now() : input.now,
              isEvening ? 'evening' : 'morning',
            ),
            delivery,
          )
        ) {
          if (isEvening) changedEveningDeliveryKeys.push(momentKey);
          inactiveDeliveryKeys.push(momentKey);
          continue;
        }
        if (!isEvening) {
          morningSourceRatings.set(momentKey, { kind: 'delivery-today', delivery });
          deliveryMoments.push({
            id,
            agentId: this.agentId,
            kind: 'delivery-today',
            momentKey,
            summary: 'Delivery expected today',
            pinged: false,
            deliveredAt: input.now,
          });
        }
      }
      const school = input.schoolDeadlines;
      const schoolPref = school
        ? await readFirestoreSchoolDeadlinePreference(this.store, this.agentId, tx)
        : null;
      const eligible =
        school &&
        schoolPref?.revision === school.preference.revision &&
        schoolPref.scheduleId === school.preference.scheduleId &&
        schoolPref.scheduleEnabled;
      const schoolEvidence =
        school && eligible
          ? await readFirestoreSchoolDeadlines(
              this.store,
              this.agentId,
              school.cutoffDate,
              this.store.now(),
              school.since,
              tx,
            )
          : null;
      const auditPhase =
        input.schoolAuditAttempt && input.taskId && school && eligible
          ? await schoolAuditPhase(
              this.store,
              tx,
              this.agentId,
              input.taskId,
              school.slot === 'evening' ? 'evening' : 'morning',
              input.schoolAuditAttempt,
            )
          : null;
      const auditFacts =
        auditPhase?.cutoffDate === school?.cutoffDate
          ? (school?.items ?? []).flatMap((item) =>
              item.ownerAuditSource && item.sender === auditPhase?.email
                ? [
                    ownerSchoolAuditFact(
                      this.agentId,
                      item.ownerAuditSource,
                      item.messageId,
                      item.cutoff.iso,
                    ),
                  ]
                : [],
            )
          : [];
      const schoolMoments = (school?.items ?? []).map((item) => {
        const momentKey = schoolDeadlineMomentKey(item, school?.slot);
        const id = proactiveMomentDocumentId(this.agentId, momentKey);
        if (!school?.slot && school?.preference && eligible) {
          const { ingestId, messageId, providerMessageId, revision, bodyHash } = item;
          morningSourceRatings.set(momentKey, {
            kind: 'school-form-deadline',
            deadline: { ingestId, messageId, providerMessageId, revision, bodyHash },
            cutoff: school.cutoffDate,
            scheduleId: school.preference.scheduleId,
            revision: school.preference.revision,
            ...(school.since ? { since: school.since } : {}),
          });
        }
        return { item, momentKey, id, ref: this.store.doc('proactiveMoments', id) };
      });
      const already = schoolMoments.length
        ? await tx.getAll(...schoolMoments.map(({ ref }) => ref))
        : [];
      const inactiveMorningCommitmentIds: string[] = [];
      const commitmentMomentKeys: string[] = [];
      const commitmentDigestIds = new Set(input.commitmentDigestIds);
      const commitmentDigests: Array<{ id: string; dueAt: Date; momentKey: string }> = [];
      const ordinaryCommitmentRatings = new Map<string, OrdinaryCommitmentRatingProof>();
      const morningCandidates = [
        ...(input.morningCommitments ?? []).map((expected) => ({ expected, revision: null })),
        ...(input.ordinaryMorningCommitments ?? []).map((expected) => ({
          expected,
          revision: expected.updatedAt,
        })),
      ];
      for (const { expected, revision } of morningCandidates) {
        if (!expected.dueAt) {
          inactiveMorningCommitmentIds.push(expected.id);
          continue;
        }
        const momentKey = commitmentDueMomentKey(expected.id, expected.dueAt);
        const prior = revision
          ? null
          : await tx.get(
              this.store
                .collection('proactiveMoments')
                .where('agentId', '==', this.agentId)
                .where('momentKey', '==', momentKey)
                .limit(1),
            );
        const digestKey =
          !revision && commitmentDigestIds.has(expected.id)
            ? commitmentDigestMomentKey(expected.id, expected.dueAt)
            : null;
        const previousDigest = digestKey
          ? await tx.get(
              this.store.doc('commitmentDigestMentions', momentReceiptId(this.agentId, digestKey)),
            )
          : null;
        if (digestKey ? previousDigest?.exists : prior && !prior.empty) {
          inactiveMorningCommitmentIds.push(expected.id);
          continue;
        }
        const [current, conversation, ...sources] = await tx.getAll(
          this.store.doc('commitments', expected.id),
          this.store.doc('conversations', expected.conversationId),
          ...morningCommitmentSourceIds(expected).map((id) => this.store.doc('messages', id)),
        );
        const row = current?.exists
          ? decodeRecord<Records['commitments']>(current.data())
          : undefined;
        if (
          (revision && row?.updatedAt?.getTime() !== revision.getTime()) ||
          !morningCommitmentIsCurrent({
            expected,
            current: row,
            conversation: conversation?.exists
              ? decodeRecord<Records['conversations']>(conversation.data())
              : undefined,
            messages: sources
              .filter((snapshot) => snapshot.exists)
              .map((snapshot) => decodeRecord<Records['messages']>(snapshot.data())),
            agentId: this.agentId,
            now: this.store.now(),
          })
        ) {
          inactiveMorningCommitmentIds.push(expected.id);
        } else if (digestKey) {
          commitmentDigests.push({ id: expected.id, dueAt: expected.dueAt, momentKey: digestKey });
        } else if (!revision) {
          commitmentMomentKeys.push(momentKey);
        } else if (row) {
          ordinaryCommitmentRatings.set(
            morningCommitmentCardId({ id: row.id, dueAt: expected.dueAt.toISOString() }),
            {
              expectedUpdatedAt: revision.toISOString(),
              sourceRevision: morningPromiseRevision(row),
            },
          );
        }
      }
      const grounded = input.groundedBill;
      const groundedMoment = grounded
        ? this.store.doc(
            'proactiveMoments',
            proactiveMomentDocumentId(this.agentId, grounded.bill.momentKey),
          )
        : null;
      // Imported moments can have historical document IDs. The new claim still
      // uses the same document ID as Pulse to serialize concurrent publication.
      const priorGroundedMoments = grounded
        ? await tx.get(
            this.store
              .collection('proactiveMoments')
              .where('agentId', '==', this.agentId)
              .where('momentKey', '==', grounded.bill.momentKey)
              .limit(1),
          )
        : null;
      const currentBill =
        grounded && priorGroundedMoments?.empty
          ? await readFirestoreGroundedBillNomination(
              this.store,
              this.agentId,
              {
                ...grounded.window,
                now: this.store.now(),
              },
              tx,
            )
          : null;
      const destination = await this.prepareNoticeInTransaction(tx, input.taskId);
      const handoff = input.householdHandoff;
      const handoffRef = handoff
        ? this.store.doc('suggestions', suggestionIdFor(this.agentId, handoff.sourceRef))
        : null;
      const [handoffPlan, handoffById, handoffBySource] =
        handoff && handoffRef
          ? await Promise.all([
              tx.get(this.store.doc('householdHandoffs', this.agentId)),
              tx.get(handoffRef),
              tx.get(
                this.store
                  .collection('suggestions')
                  .where('agentId', '==', this.agentId)
                  .where('sourceRef', '==', handoff.sourceRef)
                  .limit(1),
              ),
            ])
          : [];
      const inactiveInvitationReminderKeys = new Set<string>();
      for (const item of invitations?.items ?? []) {
        const current =
          invitations && typeof owner.email === 'string' && typeof owner.timezone === 'string'
            ? await readFirestoreInvitationReminder(
                tx,
                this.store,
                owner,
                invitations.slot,
                this.store.now(),
                item.signalId,
              )
            : null;
        if (JSON.stringify(current) !== JSON.stringify(item))
          inactiveInvitationReminderKeys.add(item.momentKey);
        else if (invitations)
          morningSourceRatings.set(item.momentKey, {
            kind: 'rsvp-pending',
            signalId: item.signalId,
            slot: invitations.slot,
          });
      }
      const ordinaryTask =
        (ordinaryCommitmentRatings.size ||
          morningSourceRatings.size ||
          ordinarySuggestions.size ||
          handoff ||
          input.birthdayGift) &&
        input.deduplicateBriefing &&
        !input.evening &&
        input.taskId
          ? decodeRecord<Records['tasks'] | undefined>(
              (await tx.get(this.store.doc('tasks', input.taskId))).data(),
            )
          : undefined;
      const ordinaryTaskMatches =
        ordinaryTask?.id === input.taskId &&
        ordinaryTask?.agentId === this.agentId &&
        isScheduledMorningStackActivityTask(ordinaryTask);

      const gift = input.birthdayGift;
      const verifiedGift = gift
        ? await readFirestoreBirthdayGift(this.store, tx, this.agentId, gift, this.store.now())
        : null;
      const schoolPickups = input.schoolPickups ?? [];
      const inactiveSchoolChildIds: string[] = [];
      for (const source of schoolPickups) {
        if (!(await firestoreSchoolPickupCurrent(tx, this.store, this.agentId, source)))
          inactiveSchoolChildIds.push(source.childId);
      }
      const schoolCare = input.schoolCare ?? [];
      const inactiveSchoolCareChildIds: string[] = [];
      for (const source of schoolCare) {
        if (
          source.plan.ownerId !== this.agentId ||
          !(await firestoreWeeklyCareCurrent(tx, this.store, source.plan, this.store.now())) ||
          (source.caregiver &&
            !(await firestoreCaregiverCoverageCurrent(
              tx,
              this.store,
              this.agentId,
              source.caregiver,
              this.store.now(),
            ))) ||
          (source.onCall &&
            (source.onCall.binding.ownerId !== this.agentId ||
              !onCallBindingCurrent(
                (await readFirestoreHouseholdCalendarInTransaction(tx, this.store, this.agentId))
                  .household,
                source.onCall.binding,
              )))
        )
          inactiveSchoolCareChildIds.push(source.plan.childId);
      }
      const giftProposal = gift
        ? birthdayGiftPlanProposal(this.agentId, gift, this.store.now())
        : null;
      const giftRef = giftProposal
        ? this.store.doc('suggestions', suggestionIdFor(this.agentId, giftProposal.sourceRef))
        : null;
      const [existingGiftProposal, importedGiftProposals] =
        giftRef && giftProposal
          ? await Promise.all([
              tx.get(giftRef),
              tx.get(
                this.store
                  .collection('suggestions')
                  .where('agentId', '==', this.agentId)
                  .where('sourceRef', '==', giftProposal.sourceRef)
                  .limit(1),
              ),
            ])
          : [];
      const thanks = input.giftThankYou;
      const verifiedThanks = thanks
        ? await readFirestoreGiftThankYou(this.store, tx, this.agentId, this.store.now(), thanks)
        : null;
      let newsLeaseExpiry: Date | null | undefined;
      if (input.newsBriefing) {
        const fence = input.newsBriefing;
        const current =
          input.deduplicateBriefing &&
          fence.taskId === input.taskId &&
          fence.agentId === this.agentId
            ? await readFirestoreNewsClaim(this.store, fence, !!fence.passkey, tx)
            : null;
        if (!current || !sameNewsAuthority(fence, current.fence))
          return {
            status: 'stale',
            inactiveNewsBriefing: true,
            inactiveSuggestionSourceRefs: [],
            inactiveSecurityIncidents: [],
          };
        newsLeaseExpiry = current.lockedUntil;
      }
      // Recheck the clock after the last source and destination read, before any writes.
      const currentCalendarChanges = calendarChanges.length
        ? await readFirestoreMorningCalendarChanges(
            tx,
            this.store,
            this.agentId,
            this.store.now(),
            new Set(calendarChanges),
          )
        : [];
      const conflictCalendar = calendarFindings.some(({ conflict }) => conflict?.selection)
        ? (await readFirestoreHouseholdCalendarInTransaction(tx, this.store, this.agentId)).base
        : null;
      const publicationNow = this.store.now();
      const currentCalendarChangeKeys = new Set(
        currentCalendarChanges
          .filter((change) => morningCalendarChangeIsAdvance(change, publicationNow))
          .map(({ key }) => key),
      );
      const inactiveMorningCalendarChangeKeys = calendarChanges.filter(
        (key) => priorRankedKeys.has(key) || !currentCalendarChangeKeys.has(key),
      );
      const inactiveMorningCalendarFindingKeys = inactiveMorningCalendarFindings(
        calendarFindings,
        priorRankedKeys,
        publicationNow,
        owner.timezone,
        conflictCalendar
          ? {
              connectionId: conflictCalendar.connection?.id ?? null,
              revision: conflictCalendar.household?.revision ?? null,
            }
          : { connectionId: null, revision: null },
      );
      const inactiveWeatherOccurrences = inactiveWeatherAt?.(publicationNow) ?? [];
      for (const { id, dueAt } of commitmentDigests) {
        if (!inMomentHorizon(dueAt, publicationNow, 'digest'))
          inactiveMorningCommitmentIds.push(id);
      }
      inactiveBirthdayReminderKeys.push(
        ...expiredBirthdayPreparations(reminders, publicationNow, owner.timezone),
      );
      const eveningWindow = input.evening?.combined ? input.evening : input.eveningWeather;
      if (
        eveningWindow &&
        nextCivilDay(ownerLocalDay(eveningWindow.timeZone, publicationNow)) !==
          eveningWindow.tomorrow
      )
        return { status: 'stale', inactiveSuggestionSourceRefs: [], inactiveSecurityIncidents: [] };
      const changedSchool =
        school && schoolEvidence
          ? inactiveSchoolDeadlineIds(school, schoolEvidence, owner.timezone, publicationNow)
          : [];
      const inactiveSchool = schoolEvidence
        ? [...changedSchool]
        : (school?.items.map(({ ingestId }) => ingestId) ?? []);
      for (const [index, moment] of schoolMoments.entries()) {
        if (already[index]?.exists) inactiveSchool.push(moment.item.ingestId);
      }
      const changedEveningSchoolIds = input.evening?.combined
        ? changedSchool.filter(
            (id) =>
              !schoolMoments.some(
                ({ item }, index) => item.ingestId === id && already[index]?.exists,
              ),
          )
        : [];
      const inactiveGiftThankYou =
        thanks &&
        (!verifiedThanks ||
          priorRankedKeys.has(morningGiftThanksKey(thanks)) ||
          !giftThankYouIsDue(thanks, publicationNow, verifiedThanks.timeZone));
      const inactiveBirthdayGift =
        gift &&
        (!verifiedGift ||
          priorRankedKeys.has(morningGiftIdeaKey(gift)) ||
          !sameBirthdayGift(verifiedGift.reference, gift) ||
          giftLocalDay(publicationNow, verifiedGift.timeZone) !== gift.due);
      for (const source of schoolPickups) {
        if (!briefingSchoolPickupIsCurrent(source, owner.timezone, publicationNow))
          inactiveSchoolChildIds.push(source.childId);
      }
      for (const source of schoolCare) {
        if (!briefingSchoolCareIsCurrent(source, owner.timezone, publicationNow))
          inactiveSchoolCareChildIds.push(source.plan.childId);
      }
      if (
        handoff &&
        !householdHandoffPublicationCurrent(
          handoffPlan?.data(),
          this.agentId,
          handoff,
          publicationNow,
        )
      )
        inactiveSuggestionSourceRefs.push(handoff.sourceRef);
      for (const item of invitations?.items ?? []) {
        if (invitations && !invitationReminderWindowOpen(invitations.slot, item, publicationNow))
          inactiveInvitationReminderKeys.add(item.momentKey);
      }
      if (
        input.evening?.delivery &&
        nextCivilDay(ownerLocalDay(input.evening.timeZone, publicationNow)) !==
          input.evening.tomorrow
      )
        inactiveDeliveryKeys.push(input.evening.delivery.momentKey);
      for (const row of pendingSuggestionWindows) {
        if (
          row.expiresAt <= publicationNow ||
          (row.snoozedUntil !== null && row.snoozedUntil > publicationNow)
        )
          inactiveSuggestionSourceRefs.push(row.sourceRef);
      }
      const inactiveGroundedBill =
        grounded &&
        (currentBill?.revision !== grounded.bill.revision ||
          currentBill?.momentKey !== grounded.bill.momentKey ||
          !groundedBillMorning({ ...grounded.window, now: publicationNow }));
      if (
        inactiveSuggestionSourceRefs.length ||
        inactiveSecurityIncidents.length ||
        inactiveDeliveryKeys.length ||
        inactiveBirthdayReminderKeys.length ||
        inactiveMorningCommitmentIds.length ||
        inactiveMorningCalendarLeadKeys.length ||
        inactiveMorningCalendarChangeKeys.length ||
        inactiveMorningCalendarFindingKeys.length ||
        inactiveSchool.length ||
        inactiveSchoolChildIds.length ||
        inactiveSchoolCareChildIds.length ||
        inactiveGroundedBill ||
        inactiveBirthdayGift ||
        inactiveInvitationReminderKeys.size ||
        inactiveGiftThankYou ||
        inactiveWeatherOccurrences.length
      ) {
        // Only this branch has witnessed the individual source changes after
        // checking the schedule and prior claims. Carry partial changes once.
        const task = standaloneWeatherTask;
        const produced = standaloneWeatherProduced;
        const witnessedSelection =
          weather &&
          task &&
          !task.parentTaskId &&
          !task.conversationId &&
          !task.archivedAt &&
          produced !== undefined &&
          weatherClaims.length > 0 &&
          weatherClaims.length === Math.min(EVENING_OPTIONAL_FINDINGS_LIMIT, produced) &&
          inactiveWeatherOccurrences.length > 0 &&
          new Set(weather.occurrences).size === weatherClaims.length &&
          weather.evidence.length === weatherClaims.length &&
          weather.occurrences.every((key) => weather.evidence.some((e) => e.occurrence === key));
        const standaloneWeatherRetry =
          witnessedSelection && inactiveWeatherOccurrences.length < weatherClaims.length
            ? new WeatherRetry(
                task.id,
                this.agentId,
                weather.tomorrow,
                privacyErasureGeneration(erasure, this.agentId),
                [...earlierChanges, ...inactiveWeatherOccurrences],
              )
            : undefined;
        const standaloneWeatherHold =
          witnessedSelection && inactiveWeatherOccurrences.length === weatherClaims.length
            ? {
                outcome: 'held-only' as const,
                ...(earlierChanges.length ? { priorWeatherHolds: earlierChanges.length } : {}),
                targetDay: weather.tomorrow,
                privacyGeneration: privacyErasureGeneration(erasure, this.agentId),
                counts: [
                  {
                    kind: 'weather-impact' as const,
                    produced: produced + earlierChanges.length,
                    sectionLimitHeld: produced - weatherClaims.length,
                    sourceChangedHeld: weatherClaims.length + earlierChanges.length,
                  },
                ],
              }
            : undefined;
        return {
          ...(standaloneWeatherTask &&
          inactiveWeatherOccurrences.length > 0 &&
          inactiveWeatherOccurrences.length < weatherClaims.length
            ? { standaloneWeatherRetry: standaloneWeatherRetry ?? null }
            : {}),
          ...(standaloneWeatherHold ? { standaloneWeatherHold } : {}),
          ...(inactiveBirthdayReminderKeys.length
            ? { inactiveBirthdayReminderKeys: [...new Set(inactiveBirthdayReminderKeys)] }
            : {}),
          ...(inactiveGroundedBill ? { inactiveGroundedBill: true } : {}),
          ...(inactiveDeliveryKeys.length ? { inactiveDeliveryKeys } : {}),
          ...(inactiveMorningCommitmentIds.length ? { inactiveMorningCommitmentIds } : {}),
          ...(inactiveMorningCalendarLeadKeys.length ? { inactiveMorningCalendarLeadKeys } : {}),
          ...(inactiveMorningCalendarChangeKeys.length
            ? { inactiveMorningCalendarChangeKeys }
            : {}),
          ...(inactiveMorningCalendarFindingKeys.length
            ? { inactiveMorningCalendarFindingKeys }
            : {}),
          status: 'stale',
          ...(inactiveBirthdayGift ? { inactiveBirthdayGift: true } : {}),
          ...(inactiveInvitationReminderKeys.size
            ? { inactiveInvitationReminderKeys: [...inactiveInvitationReminderKeys] }
            : {}),
          ...(inactiveSchoolChildIds.length ? { inactiveSchoolChildIds } : {}),
          ...(inactiveSchoolCareChildIds.length ? { inactiveSchoolCareChildIds } : {}),
          ...(inactiveGiftThankYou ? { inactiveGiftThankYou: true } : {}),
          ...(inactiveWeatherOccurrences.length ? { inactiveWeatherOccurrences } : {}),
          ...(input.evening?.combined &&
          (changedEveningDeliveryKeys.length ||
            changedEveningSchoolIds.length ||
            inactiveWeatherOccurrences.length)
            ? {
                eveningSourceChanges: {
                  deliveryKeys: changedEveningDeliveryKeys,
                  schoolDeadlineIds: changedEveningSchoolIds,
                  weatherOccurrences: inactiveWeatherOccurrences,
                },
              }
            : {}),
          inactiveSuggestionSourceRefs,
          inactiveSchoolDeadlineIds: inactiveSchool,
          inactiveSecurityIncidents,
        };
      }
      if (newsLeaseExpiry && !(newsLeaseExpiry > this.store.now()))
        return {
          status: 'stale',
          inactiveNewsBriefing: true,
          inactiveSuggestionSourceRefs: [],
          inactiveSecurityIncidents: [],
        };
      const conversationId = destination.row.id;
      const createdHandoff =
        handoff && handoffRef && handoffById && !handoffById.exists && handoffBySource?.empty
          ? newSuggestionRecord(
              {
                agentId: this.agentId,
                conversationId,
                sourceRef: handoff.sourceRef,
                summary: 'Household driving',
                proposedAction: householdHandoffAction,
                origin: 'household_handoff',
                expiresAt: handoff.deadline,
              },
              suggestionIdFor(this.agentId, handoff.sourceRef),
              publicationNow,
            )
          : null;
      const createdGiftProposal =
        giftProposal && giftRef && !existingGiftProposal?.exists && importedGiftProposals?.empty
          ? newSuggestionRecord(
              { agentId: this.agentId, conversationId, ...giftProposal },
              suggestionIdFor(this.agentId, giftProposal.sourceRef),
              publicationNow,
            )
          : null;
      const messageId =
        eveningKey ??
        (input.deduplicateBriefing && input.taskId
          ? briefingMessageKey(input.taskId)
          : randomUUID());
      checkedShipment = deliveryMoments.length > 0;
      if (auditPhase && auditFacts.length)
        attemptedSchool.value = { phase: auditPhase, facts: auditFacts };
      const ratingSource =
        input.evening?.combined || standaloneWeatherTask
          ? 'evening-look-ahead'
          : !weather && !eveningKey && input.deduplicateBriefing
            ? 'morning-stack'
            : null;
      const noticeParts = [
        ...(input.extraParts ?? []),
        ...(gift ? [birthdayGiftPart(gift)] : []),
        ...(giftProposal && createdGiftProposal
          ? [birthdayGiftPlanSuggestionPart(createdGiftProposal.id, giftProposal)]
          : []),
        ...(thanks ? [giftThankYouPart(thanks)] : []),
        ...(handoff && createdHandoff
          ? [householdHandoffNoticePart(handoff, createdHandoff.id)]
          : []),
      ];
      const morningStackActivity =
        ordinaryTaskMatches && ordinaryTask && (handoff || gift)
          ? recordLinkedProposalActivity(
              noticeParts,
              ordinaryTask.id,
              !!createdHandoff,
              !!createdGiftProposal,
            )
          : undefined;
      const scheduledRatings =
        ratingSource && input.taskId
          ? prepareScheduledCardRatings(
              ratingSource,
              this.agentId,
              messageId,
              input.taskId,
              noticeParts,
              publicationNow,
              ordinaryTaskMatches ? ordinaryCommitmentRatings : undefined,
              ordinaryTaskMatches ? morningSourceRatings : undefined,
              standaloneWeatherTask && weather
                ? { ...weather, standaloneTask: standaloneWeatherTask }
                : eveningRatingTaskMatches
                  ? combinedWeather
                  : undefined,
              liveTravelRating,
            )
          : null;
      const message = this.appendNoticeInTransaction(tx, destination, {
        id: messageId,
        text: input.text,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        extraParts: scheduledRatings?.parts ?? noticeParts,
        now: publicationNow,
      });
      for (const [proposal, ref, kind, source] of [
        [createdHandoff, handoffRef, 'household-handoff', handoffPlan?.data()],
        [createdGiftProposal, giftRef, 'birthday-gift-plan', gift],
      ] as const) {
        if (!proposal || !ref) continue;
        const binding =
          ordinaryTaskMatches && ordinaryTask
            ? linkedMorningPublication(
                message,
                ordinaryTask,
                proposal,
                kind,
                source,
                currentGeneration,
              )
            : undefined;
        tx.create(ref, encodeRecord({ ...proposal, linkedMorningPublication: binding }));
      }
      if (ordinaryTaskMatches) {
        const bindings = morningSuggestionPublicationBindings(noticeParts, ordinarySuggestions, {
          agentId: this.agentId,
          conversationId,
          messageId: message.id,
          at: publicationNow,
        });
        for (const { suggestionId, morningPublication } of bindings)
          tx.update(this.store.doc('suggestions', suggestionId), { morningPublication });
      }
      if (scheduledRatings && ordinaryTaskMatches && ordinaryTask && ordinaryCommitmentRatings.size)
        bindOrdinaryCommitments(scheduledRatings.binding, message, ordinaryTask, currentGeneration);
      if (scheduledRatings)
        tx.create(
          this.store.doc('pulseCardRatings', messageId),
          encodeRecord(scheduledRatings.binding),
        );
      for (const source of reminders) {
        if (source.stage === 'ship-ahead' || source.stage === 'order') continue;
        tx.update(this.store.doc('occasions', source.occasionId), {
          [birthdayReminderReceiptField(source.stage)]: source.occurrence,
        });
      }
      if (gift) {
        const name = birthdayGiftReceipt(this.agentId, gift);
        tx.create(this.store.doc('maintenanceCursors', name), {
          name,
          cursor: messageId,
          updatedAt: publicationNow,
        });
      }
      for (const { momentKey } of [
        ...(invitations?.items ?? []),
        ...commitmentDigests,
        ...birthdayLeadReceipts,
        ...rankedReceipts,
      ]) {
        const id = momentReceiptId(this.agentId, momentKey);
        const row: Records['commitmentDigestMentions'] = {
          id,
          agentId: this.agentId,
          momentKey,
          messageId,
          deliveredAt: publicationNow,
        };
        tx.create(this.store.doc('commitmentDigestMentions', id), encodeRecord(row));
      }
      if (thanks) {
        for (const name of giftThankYouReceiptKeys(this.agentId, thanks))
          tx.create(this.store.doc('maintenanceCursors', name), {
            name,
            cursor: messageId,
            updatedAt: publicationNow,
          });
      }
      for (const attention of attentionToAccept)
        tx.update(attention.ref, { deliveryStatus: 'accepted', updatedAt: publicationNow });
      if (auditPhase && auditFacts.length)
        saveSchoolAuditOutcome(
          this.store,
          tx,
          auditPhase,
          schoolAuditOutcome(auditPhase, auditFacts, 'saved', publicationNow, message.id),
        );
      for (const { ref, id, momentKey } of schoolMoments)
        tx.create(
          ref,
          encodeRecord({
            id,
            momentKey,
            agentId: this.agentId,
            kind: 'school-form-deadline',
            messageId,
            summary:
              school?.slot === 'evening'
                ? 'School form due tomorrow'
                : 'School form due in two days',
            pinged: false,
            deliveredAt: publicationNow,
          }),
        );
      for (const moment of deliveryMoments)
        tx.create(
          this.store.doc('proactiveMoments', moment.id),
          encodeRecord({ ...moment, messageId }),
        );
      if (grounded && groundedMoment) {
        tx.create(
          groundedMoment,
          encodeRecord({
            id: groundedMoment.id,
            agentId: this.agentId,
            kind: 'bill-due',
            momentKey: grounded.bill.momentKey,
            summary: 'Invoice due this morning',
            pinged: false,
            deliveredAt: publicationNow,
          } satisfies Records['proactiveMoments']),
        );
      }
      for (const momentKey of commitmentMomentKeys) {
        const id = proactiveMomentDocumentId(this.agentId, momentKey);
        tx.create(
          this.store.doc('proactiveMoments', id),
          encodeRecord({
            id,
            agentId: this.agentId,
            kind: 'commitment-due',
            momentKey,
            summary: 'Commitment due today',
            pinged: false,
            deliveredAt: publicationNow,
          } satisfies Records['proactiveMoments']),
        );
      }
      const weatherRatingIds = new Set(
        scheduledRatings?.binding.cards.flatMap(({ cardId, eveningWeatherProof }) =>
          eveningWeatherProof ? [cardId] : [],
        ),
      );
      const produced = standaloneWeatherProduced;
      if (
        standaloneWeatherTask &&
        !standaloneWeatherTask.parentTaskId &&
        !standaloneWeatherTask.conversationId &&
        !standaloneWeatherTask.archivedAt &&
        weather &&
        produced !== undefined &&
        weatherClaims.length > 0 &&
        weatherClaims.length === Math.min(EVENING_OPTIONAL_FINDINGS_LIMIT, produced) &&
        weatherRatingIds.size === weatherClaims.length &&
        weatherClaims.every(({ key }) => weatherRatingIds.has(key))
      ) {
        // Save the final selection totals with the same occurrence claims, never on a retry alone.
        const activity = eveningActivityEvidence.safeParse({
          version: 1,
          recordedAt: publicationNow,
          targetDay: weather.tomorrow,
          ...(earlierChanges.length ? { priorWeatherHolds: earlierChanges.length } : {}),
          outcome: 'saved',
          privacyGeneration: privacyErasureGeneration(erasure, this.agentId),
          counts: [
            {
              kind: 'weather-impact',
              produced: produced + earlierChanges.length,
              sectionLimitHeld: produced - weatherClaims.length,
              sourceChangedHeld: earlierChanges.length,
            },
          ],
        });
        if (activity.success)
          tx.update(
            this.store.doc('tasks', standaloneWeatherTask.id),
            encodeRecord({ eveningActivity: activity.data }),
          );
      }
      for (const { key: momentKey, ref } of weatherClaims) {
        tx.create(
          ref,
          encodeRecord({
            id: ref.id,
            agentId: this.agentId,
            kind: 'weather-impact',
            momentKey,
            summary: 'Evening weather impact',
            ...(weatherRatingIds.has(momentKey) ? { messageId } : {}),
            pinged: false,
            deliveredAt: publicationNow,
          }),
        );
      }
      const shipmentCardId = publishedShipmentCardId(message.parts, input.deliveries);
      return {
        status: 'posted',
        conversationId,
        messageId,
        ...(shipmentCardId ? { shipmentCardId } : {}),
        ...(createdHandoff ? { householdHandoffPublished: true } : {}),
        ...(morningStackActivity ? { morningStackActivity } : {}),
      };
    });
    return publication.catch(async (error: unknown) => {
      const code = (error as { code?: unknown } | null)?.code;
      if (attemptedSchool.value && (code === 3 || code === 9))
        await Promise.resolve(
          appendSchoolRollback(
            this.store,
            attemptedSchool.value.phase,
            attemptedSchool.value.facts,
          ),
        ).catch(() => undefined);
      if (checkedShipment && (code === 3 || code === 9))
        throw new ShipmentPublicationRolledBack('Atomic shipment publication was rejected', {
          cause: error,
        });
      throw error;
    });
  }

  private async assertErasureUnchanged(tx: Transaction, fence: Timestamp | null): Promise<void> {
    const erasure = await tx.get(this.store.doc('privacyErasureJobs', this.agentId));
    if (erasure.exists) {
      if (
        erasure.get('agentId') !== this.agentId ||
        privacyErasureIsActive(erasure.get('status')) ||
        !erasure.updateTime ||
        !fence?.isEqual(erasure.updateTime)
      )
        throw new Error('Privacy erasure changed during owner notice');
    } else if (fence) {
      throw new Error('Privacy erasure changed during owner notice');
    }
  }

  private appendIn(
    tx: Transaction,
    destination: { row: Conversation; created: boolean },
    input: { text: string; taskId?: string; parts: readonly unknown[] },
  ): void {
    const now = this.store.now();
    const message = messageRecord(
      {
        conversationId: destination.row.id,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        role: 'assistant',
        origin: 'assistant',
        parts: [...input.parts],
        text: input.text,
      },
      randomUUID(),
      now,
    );
    const conversationRef = this.store.doc('conversations', destination.row.id);
    if (destination.created)
      tx.create(conversationRef, conversationDocument({ ...destination.row, updatedAt: now }));
    else tx.update(conversationRef, { updatedAt: now });
    tx.create(this.store.doc('messages', message.id), encodeRecord(message));
  }

  /**
   * A waiting-on-owner task notice: into the task's own conversation (any
   * channel), or into Notifications for conversation-less assistant work.
   * Null when the task has neither, matching the PostgreSQL sweep.
   */
  async postTaskNotice(input: {
    taskId: string;
    text: string;
    parts: readonly unknown[];
  }): Promise<{ conversationId: string } | null> {
    if (!input.text || !input.taskId) throw new Error('Task notice requires text and task');
    const fence = await readPrivacyErasureFence(this.store, this.agentId);
    return this.store.db.runTransaction(async (tx) => {
      await this.owner(tx);
      await this.assertErasureUnchanged(tx, fence);
      const task = await tx.get(this.store.doc('tasks', input.taskId));
      if (!task.exists || task.get('id') !== input.taskId || task.get('agentId') !== this.agentId)
        throw new Error('Task notice task is outside the configured installation');
      const conversationId = task.get('conversationId');
      let destination: { row: Conversation; created: boolean } | null = null;
      if (typeof conversationId === 'string' && conversationId) {
        const snapshot = await tx.get(this.store.doc('conversations', conversationId));
        const row = snapshot.exists ? decodeRecord<Conversation>(snapshot.data()) : null;
        if (!row || row.agentId !== this.agentId || documentKey(row.id) !== snapshot.id)
          throw new Error('Task notice conversation identity mismatch');
        destination = { row, created: false };
      } else if (task.get('trust') === 'assistant') {
        destination = await this.notifications(tx);
      }
      if (!destination) return null;
      this.appendIn(tx, destination, { ...input });
      return { conversationId: destination.row.id };
    });
  }

  /**
   * Post to Notifications at most once per dedupe key. The key is a tool-cache
   * entry that expires with its period, committed with the message.
   */
  async postNotificationOnce(input: {
    text: string;
    cacheKey: string;
    toolName: string;
    result: unknown;
    expiresAt: Date;
  }): Promise<boolean> {
    if (!input.text || !input.cacheKey) throw new Error('Notification requires text and key');
    const fence = await readPrivacyErasureFence(this.store, this.agentId);
    return this.store.db.runTransaction(async (tx) => {
      await this.owner(tx);
      await this.assertErasureUnchanged(tx, fence);
      const keyRef = this.store.doc('toolCache', input.cacheKey);
      if ((await tx.get(keyRef)).exists) return false;
      const destination = await this.notifications(tx);
      this.appendIn(tx, destination, {
        text: input.text,
        parts: [{ type: 'text', text: input.text }],
      });
      tx.create(
        keyRef,
        encodeRecord({
          cacheKey: input.cacheKey,
          toolName: input.toolName,
          result: input.result,
          expiresAt: input.expiresAt,
        }),
      );
      return true;
    });
  }

  /** The owner.notify tool writes to its task chat, or to Notifications without one. */
  async postToolNotice(input: {
    text: string;
    taskId: string;
    conversationId?: string | null;
  }): Promise<{ conversationId: string }> {
    if (!input.text || !input.taskId) throw new Error('Owner tool notice requires text and task');
    const fence = await readPrivacyErasureFence(this.store, this.agentId);
    return this.store.db.runTransaction(async (tx) => {
      await this.owner(tx);
      const [erasure, task] = await tx.getAll(
        this.store.doc('privacyErasureJobs', this.agentId),
        this.store.doc('tasks', input.taskId),
      );
      if (!erasure || !task) throw new Error('Owner tool notice state is unavailable');
      if (erasure.exists) {
        if (
          erasure.get('agentId') !== this.agentId ||
          privacyErasureIsActive(erasure.get('status')) ||
          !erasure.updateTime ||
          !fence?.isEqual(erasure.updateTime)
        )
          throw new Error('Privacy erasure changed during owner tool notice');
      } else if (fence) {
        throw new Error('Privacy erasure changed during owner tool notice');
      }
      if (!task.exists || task.get('id') !== input.taskId || task.get('agentId') !== this.agentId)
        throw new Error('Owner tool notice task is outside the configured installation');
      if (
        input.conversationId &&
        task.get('conversationId') &&
        task.get('conversationId') !== input.conversationId
      )
        throw new Error('Owner tool notice conversation does not match its task');
      const destination = input.conversationId
        ? {
            row: ownedConversation(
              await tx.get(this.store.doc('conversations', input.conversationId)),
              this.agentId,
            ),
            created: false,
          }
        : await this.notifications(tx);
      const now = this.store.now();
      const message = messageRecord(
        {
          conversationId: destination.row.id,
          taskId: input.taskId,
          role: 'assistant',
          origin: 'assistant',
          parts: [{ type: 'text', text: input.text }],
          text: input.text,
        },
        randomUUID(),
        now,
      );
      const conversationRef = this.store.doc('conversations', destination.row.id);
      if (destination.created)
        tx.create(conversationRef, conversationDocument({ ...destination.row, updatedAt: now }));
      else
        tx.update(conversationRef, {
          updatedAt: now,
          ...(destination.row.archivedAt ? { archivedAt: null, archived: false } : {}),
        });
      tx.create(this.store.doc('messages', message.id), encodeRecord(message));
      return { conversationId: destination.row.id };
    });
  }
}

/** Background producers' notices default to primary chat with a Notifications fallback. */
export function firestoreOwnerNotices(
  notices: FirestoreOwnerNoticeRepository,
  calendarDigestEnabled = false,
): OwnerNoticeRepository {
  return {
    kind: 'owner-notice-repository',
    observationFence(agentId) {
      if (agentId !== notices.agentId)
        throw new Error('Owner notice is outside the configured owner');
      return notices.observationFence(agentId);
    },
    async post(input) {
      if (input.agentId !== notices.agentId)
        throw new Error('Owner notice is outside the configured owner');
      const posted = await notices.post({
        text: input.text,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.extraParts ? { extraParts: input.extraParts } : {}),
        ...(input.destination ? { destination: input.destination } : {}),
      });
      // Only a notice mirrored from its own conversation is skipped, and a
      // producer's notice has no source conversation.
      if (!posted) throw new Error('Owner notice was not posted');
      return posted;
    },
    readBriefingPublication: (agentId, taskId) => notices.readBriefingPublication(agentId, taskId),
    ...(calendarDigestEnabled
      ? {
          readMorningCalendarChanges: (agentId: string, at: Date) => {
            if (agentId !== notices.agentId) return Promise.resolve([]);
            return notices.store.db.runTransaction((tx) =>
              readFirestoreMorningCalendarChanges(tx, notices.store, agentId, at),
            );
          },
        }
      : {}),
    readGiftThankYou: (agentId, now) => notices.readGiftThankYou(agentId, now),
    readBirthdayGift: (agentId, target, now) => notices.readBirthdayGift(agentId, target, now),
    async postWithDecisionFence(input) {
      if (input.agentId !== notices.agentId)
        throw new Error('Owner notice is outside the configured owner');
      if (!calendarDigestEnabled && input.morningCalendarChangeKeys?.length)
        throw new Error('Calendar change digest is disabled');
      return notices.postWithDecisionFence(input);
    },
  };
}
