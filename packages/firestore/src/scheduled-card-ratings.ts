import {
  briefingCostPublication,
  briefingMessageKey,
  isPulseCardVerdict,
  isPulseMailFeedbackReason,
  isScheduledMorningStackActivityTask,
  type MorningCommitmentRowAction,
  momentReceiptId,
  monthlyRenewalRatingKind,
  morningCommitmentSourceIds,
  morningCommitmentSourceIsVisible,
  morningGiftIdeaKey,
  morningGiftThanksKey,
  morningPromiseRevision,
  newsDigestKind,
  type PulseCardDismissal,
  type PulseCardRatingState,
  type PulseMailFeedbackReceipt,
  type Records,
  reminderDeliveryReceiptKey,
  type ScheduledCardRatingSource,
  sameBirthdayGift,
  savedDeliveryNotice,
  savedDeliverySnoozedAt,
  savedOrdinaryMorningCommitmentRatingRows,
  scheduledBriefingIdentity,
  scheduledRatingCards,
  storedBirthdayGiftReference,
  storedGiftThankYouReference,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { readFirestoreBirthdayGift } from './birthday-gift-idea.js';
import {
  type EveningWeatherRatingFence,
  type EveningWeatherRatingProof,
  liveEveningWeatherRatingKeys,
  prepareEveningWeatherRatingCards,
  savedEveningWeatherRatingRows,
} from './evening-weather-card-ratings.js';
import { readFirestoreGiftThankYou } from './gift-thank-you.js';
import { firestoreEveningTravelRatingCurrent } from './leave-trips.js';
import { liveMonthlyRenewalRatings } from './monthly-renewal-ratings.js';
import { resolveFirestoreMorningCalendarChanges } from './morning-calendar-changes.js';
import {
  birthdayRowRevision,
  liveMorningSourceRatingKeys,
  MAX_MORNING_SOURCE_RATING_IDS,
  type MorningSourceRatingProof,
  morningSourceRatingEnvelope,
  savedMorningSourceRatingRows,
} from './morning-source-ratings.js';
import { privacyErasureIsActive } from './privacy-erasure.js';
import { unverifiedRankedMorningRatings } from './ranked-morning-deliveries.js';
import {
  liveSchoolLeadRatingKeys,
  liveSchoolRatingKeys,
  type SchoolLeadRatingProof,
  savedWeeklySchoolRatingRows,
} from './school-lead-ratings.js';
import { decodeRecord, type InstallationStore } from './store.js';
import {
  liveWeeklyBirthdayShippingRatings,
  savedWeeklyBirthdayShippingRatingRows,
} from './weekly-birthday-shipping-ratings.js';
import {
  liveWeeklyHolidayShippingRatingKeys,
  savedWeeklyHolidayShippingRatingRows,
} from './weekly-holiday-shipping-ratings.js';
import {
  liveWeeklyOnCallRatingKeys,
  savedWeeklyOnCallRatingRows,
} from './weekly-on-call-ratings.js';
import {
  liveWeeklyRenewalRatingKeys,
  savedWeeklyRenewalRatingCards,
  type WeeklyRenewalRatingSource,
} from './weekly-renewal-ratings.js';

type ScheduledRating = PulseCardRatingState & {
  dismissal?: PulseCardDismissal;
  cardId: string;
  feedback?: PulseMailFeedbackReceipt;
  ordinaryCommitmentRevision?: string;
  monthlyRenewalRevision?: string;
  morningSourceProof?: MorningSourceRatingProof;
  weeklyRenewalSource?: WeeklyRenewalRatingSource;
  weeklyBirthdayShippingRevision?: string;
  weeklyOnCallProof?: string;
  weeklyHolidayShippingProof?: string;
  eveningWeatherProof?: EveningWeatherRatingProof;
  eveningTravelGrantId?: string;
  schoolLeadProof?: SchoolLeadRatingProof;
};

export type ScheduledCardRatings = {
  source: ScheduledCardRatingSource;
  agentId: string;
  messageId: string;
  taskId: string;
  deliveredAt: Date;
  cards: ScheduledRating[];
  schoolCarePublicationDigest?: string;
  weeklyRenewalGrant?: { scheduleId: string; revision: string };
};

export type OrdinaryCommitmentRatingProof = {
  expectedUpdatedAt: string;
  sourceRevision: string;
};

export function prepareScheduledCardRatings(
  source: ScheduledCardRatings['source'],
  agentId: string,
  messageId: string,
  taskId: string,
  parts: readonly unknown[],
  deliveredAt: Date,
  ordinaryProofs?: ReadonlyMap<string, OrdinaryCommitmentRatingProof>,
  sourceProofs?: ReadonlyMap<string, MorningSourceRatingProof>,
  eveningWeather?: EveningWeatherRatingFence,
  eveningTravel?: { cardId: string; grantId: string },
) {
  const selected = scheduledRatingCards(source, parts, taskId).filter(
    ({ cardId, kind }) => kind !== 'conference-heads-up' || cardId === eveningTravel?.cardId,
  );
  const envelope =
    source === 'morning-stack' ? savedOrdinaryMorningCommitmentRatingRows(parts, taskId) : null;
  const ordinary = (envelope?.rows ?? []).flatMap(({ cardId, expectedUpdatedAt }) => {
    const proof = ordinaryProofs?.get(cardId);
    return proof?.expectedUpdatedAt === expectedUpdatedAt
      ? [{ cardId, ordinaryCommitmentRevision: proof.sourceRevision }]
      : [];
  });
  const sourceEnvelope =
    source === 'morning-stack' ? morningSourceRatingEnvelope(parts, taskId) : null;
  const sourceMarkers = new Set<number>();
  const embeddedSourceIds: string[] = [];
  const sources = (sourceEnvelope?.rows ?? []).flatMap(({ cardId, kind, standalone, row }) => {
    if (!standalone && embeddedSourceIds.length >= MAX_MORNING_SOURCE_RATING_IDS) return [];
    let proof = sourceProofs?.get(cardId);
    if (proof?.kind !== kind) return [];
    if (proof.kind === 'gift-ship-by' || proof.kind === 'occasion-lead') {
      const rowRevision = birthdayRowRevision(row);
      if (!rowRevision) return [];
      proof = { ...proof, rowRevision };
    }
    if (standalone) sourceMarkers.add(standalone.index);
    else embeddedSourceIds.push(cardId);
    return [{ cardId, morningSourceProof: proof }];
  });
  const weatherEnvelope =
    source === 'evening-look-ahead' && eveningWeather
      ? prepareEveningWeatherRatingCards(
          parts,
          taskId,
          messageId,
          agentId,
          eveningWeather,
          deliveredAt,
        )
      : null;
  const weather = weatherEnvelope?.cards ?? [];
  if (eveningWeather?.standaloneTask && (!weather.length || selected.length)) return null;
  if (!selected.length && !ordinary.length && !sources.length && !weather.length) return null;
  const targets = new Map(selected.map((card) => [card.index, card]));
  const binding: ScheduledCardRatings = {
    source,
    agentId,
    messageId,
    taskId,
    deliveredAt,
    cards: [
      ...selected.map(({ cardId }) => ({
        cardId,
        ...(eveningTravel?.cardId === cardId && { eveningTravelGrantId: eveningTravel.grantId }),
      })),
      ...ordinary,
      ...sources,
      ...weather,
    ].map((card) => ({
      ...card,
      verdict: null,
      revision: 0,
      operationId: null,
      ratedAt: null,
    })),
  };
  return {
    binding,
    parts: parts.map((part, index) => {
      const target = targets.get(index);
      if (
        !target &&
        !sourceMarkers.has(index) &&
        envelope?.index !== index &&
        sourceEnvelope?.index !== index &&
        weatherEnvelope?.index !== index
      )
        return part;
      const cardPart = part as { type: string; data: Record<string, unknown> };
      const data = { ...cardPart.data };
      if (target?.kind === newsDigestKind) data.newsDigestRatingId = target.cardId;
      else if (target || sourceMarkers.has(index)) data.pulseRatingAvailable = true;
      if (envelope?.index === index) {
        delete data.ordinaryCommitmentRatingIds;
        if (ordinary.length)
          data.ordinaryCommitmentRatingIds = ordinary.map(({ cardId }) => cardId);
      }
      if (sourceEnvelope?.index === index) {
        delete data.morningSourceRatingIds;
        if (embeddedSourceIds.length) data.morningSourceRatingIds = embeddedSourceIds;
      }
      if (weatherEnvelope?.index === index) {
        delete data.eveningWeatherRatingIds;
        if (weather.length) data.eveningWeatherRatingIds = weather.map(({ cardId }) => cardId);
      }
      return { ...cardPart, data };
    }),
  };
}

function ordinaryRatingRows(parts: unknown, taskId: string): MorningCommitmentRowAction[] {
  if (!Array.isArray(parts)) return [];
  const envelope = savedOrdinaryMorningCommitmentRatingRows(parts, taskId);
  if (!envelope) return [];
  const ids = envelope.marker;
  if (!Array.isArray(ids) || !ids.length || ids.length > 5 || new Set(ids).size !== ids.length)
    return [];
  const rows = envelope.rows.filter(({ cardId }) => ids.includes(cardId));
  return rows.length === ids.length ? rows : [];
}

async function liveOrdinaryCommitmentRatings(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  entries: readonly { row: MorningCommitmentRowAction; revision?: string }[],
) {
  const live = new Set<string>();
  if (!entries.length) return live;
  const erasure = await tx.get(store.doc('privacyErasureJobs', agentId));
  if (
    erasure.exists &&
    (erasure.get('agentId') !== agentId || privacyErasureIsActive(erasure.get('status')))
  )
    return live;

  const commitments = await tx.getAll(
    ...entries.map(({ row }) => store.doc('commitments', row.id)),
  );
  const current = entries.flatMap(({ row, revision }, index) => {
    const commitment = decodeRecord<Records['commitments'] | undefined>(commitments[index]?.data());
    if (
      !revision ||
      commitment?.id !== row.id ||
      commitment.agentId !== agentId ||
      commitment.kind !== 'promise' ||
      !(commitment.dueAt instanceof Date) ||
      !Number.isFinite(+commitment.dueAt) ||
      commitment.dueAt.toISOString() !== row.dueAt ||
      !['open', 'stale', 'snoozed', 'resolved'].includes(commitment.status) ||
      morningPromiseRevision(commitment) !== revision
    )
      return [];
    const sourceIds = morningCommitmentSourceIds(commitment);
    return sourceIds.length ? [{ cardId: row.cardId, commitment, sourceIds }] : [];
  });
  if (!current.length) return live;

  const conversationIds = [...new Set(current.map(({ commitment }) => commitment.conversationId))];
  const sourceIds = [...new Set(current.flatMap(({ sourceIds }) => sourceIds))];
  const docs = await tx.getAll(
    ...conversationIds.map((id) => store.doc('conversations', id)),
    ...sourceIds.map((id) => store.doc('messages', id)),
  );
  const conversations = new Map(
    conversationIds.map(
      (id, index) =>
        [id, decodeRecord<Records['conversations'] | undefined>(docs[index]?.data())] as const,
    ),
  );
  const sources = docs
    .slice(conversationIds.length)
    .flatMap((doc) => (doc.exists ? [decodeRecord<Records['messages']>(doc.data())] : []));
  for (const { cardId, commitment } of current) {
    if (
      morningCommitmentSourceIsVisible(
        commitment,
        agentId,
        conversations.get(commitment.conversationId),
        sources,
      )
    )
      live.add(cardId);
  }
  return live;
}

async function liveGiftRatingKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  keys: readonly string[],
) {
  const idea = storedBirthdayGiftReference(message.parts);
  const thanks = storedGiftThankYouReference(message.parts);
  const ideaKey = idea && morningGiftIdeaKey(idea);
  const thanksKey = thanks && morningGiftThanksKey(thanks);
  const readIdea = idea && ideaKey && keys.includes(ideaKey);
  const readThanks = thanks && thanksKey && keys.includes(thanksKey);
  const live = new Set<string>();
  if (!readIdea && !readThanks) return live;

  const erasure = await tx.get(store.doc('privacyErasureJobs', agentId));
  if (
    erasure.exists &&
    (erasure.get('agentId') !== agentId || privacyErasureIsActive(erasure.get('status')))
  )
    return live;

  const now = store.now();
  const [currentIdea, currentThanks] = await Promise.all([
    readIdea ? readFirestoreBirthdayGift(store, tx, agentId, idea, now, message.id) : null,
    readThanks ? readFirestoreGiftThankYou(store, tx, agentId, now, thanks, message.id) : null,
  ]);
  if (idea && ideaKey && currentIdea && sameBirthdayGift(currentIdea.reference, idea))
    live.add(ideaKey);
  if (thanksKey && currentThanks) live.add(thanksKey);
  return live;
}

export async function readScheduledCardRatings(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  binding: ScheduledCardRatings,
  message: Records['messages'],
  includeOrdinary = true,
  requestedCardId?: string,
) {
  if (
    binding.agentId !== agentId ||
    binding.messageId !== message.id ||
    binding.taskId !== message.taskId ||
    !(binding.deliveredAt instanceof Date) ||
    !(message.createdAt instanceof Date) ||
    +binding.deliveredAt !== +message.createdAt ||
    message.origin !== 'assistant' ||
    message.role !== 'assistant' ||
    message.hiddenAt != null ||
    !Array.isArray(binding.cards)
  )
    return [];

  const primary = scheduledRatingCards(binding.source, message.parts, binding.taskId).filter(
    ({ available }) => available,
  );
  const ordinary =
    binding.source === 'morning-stack' ? ordinaryRatingRows(message.parts, binding.taskId) : [];
  const taskDoc = await tx.get(store.doc('tasks', binding.taskId));
  const task = decodeRecord<Records['tasks'] | undefined>(taskDoc.data());
  if (
    task?.id !== binding.taskId ||
    task.agentId !== agentId ||
    task.type !== 'scheduled' ||
    task.trust !== 'assistant'
  )
    return [];

  const sources =
    binding.source === 'morning-stack' ? savedMorningSourceRatingRows(message.parts, task.id) : [];
  const weekly =
    binding.source === 'weekly-renewal' ||
    (binding.source === 'weekly-review' && binding.weeklyRenewalGrant)
      ? savedWeeklyRenewalRatingCards(message.parts, task)
      : null;
  const monthly =
    binding.source === 'monthly-renewal'
      ? binding.cards.map((card) => ({
          cardId: card?.cardId ?? '',
          kind: monthlyRenewalRatingKind,
          monthlyRenewal: true as const,
        }))
      : [];
  const weeklySchool =
    binding.source === 'weekly-review' ? savedWeeklySchoolRatingRows(message.parts, task) : null;
  const weeklyShipping =
    binding.source === 'weekly-review'
      ? savedWeeklyBirthdayShippingRatingRows(message.parts, task)
      : null;
  const weeklyHoliday =
    binding.source === 'weekly-review'
      ? savedWeeklyHolidayShippingRatingRows(message.parts, task, message.id)
      : null;
  const weeklyOnCall =
    binding.source === 'weekly-review'
      ? savedWeeklyOnCallRatingRows(message.parts, task, message.id)
      : null;
  const weather =
    binding.source === 'evening-look-ahead'
      ? savedEveningWeatherRatingRows(message, agentId, task)
      : [];
  const selected = [
    ...primary,
    ...ordinary.map(({ cardId }) => ({ cardId, kind: 'commitment-due', ordinary: true as const })),
    ...sources.map(({ cardId, kind }) => ({ cardId, kind, ordinarySource: true as const })),
    ...(weekly?.cards ?? []).map((entry) => ({ ...entry, weeklyRenewal: true as const })),
    ...monthly,
    ...(weeklySchool?.rows ?? []).map((entry) => ({ ...entry, weeklySchool: true as const })),
    ...(weeklyShipping?.rows ?? []).map((entry) => ({ ...entry, weeklyShipping: true as const })),
    ...(weeklyOnCall?.rows ?? []).map((entry) => ({ ...entry, weeklyOnCall: true as const })),
    ...(weeklyHoliday?.rows ?? []).map((entry) => ({ ...entry, weeklyHoliday: true as const })),
    ...weather.map(({ cardId }) => ({
      cardId,
      kind: 'weather-impact',
      eveningWeather: true as const,
    })),
  ];
  if (binding.cards.length !== selected.length || !selected.length) return [];
  const liveWeekly = weekly ? await liveWeeklyRenewalRatingKeys(tx, store, binding, weekly) : null;
  const liveMonthly = monthly.length
    ? await liveMonthlyRenewalRatings(tx, store, binding, message, task, requestedCardId)
    : [];
  const liveSchoolLeads =
    binding.source === 'school-care-lead'
      ? await liveSchoolLeadRatingKeys(tx, store, agentId, task, message, binding, primary)
      : null;
  const liveWeeklySchool = weeklySchool
    ? await liveSchoolRatingKeys(
        tx,
        store,
        agentId,
        weeklySchool.scheduleId,
        message,
        binding,
        weeklySchool.rows,
        weekly?.cards.length ?? 0,
      )
    : null;
  const liveWeeklyShipping = weeklyShipping
    ? await liveWeeklyBirthdayShippingRatings(
        tx,
        store,
        agentId,
        message,
        task,
        weeklyShipping,
        binding,
      )
    : null;

  const liveWeeklyHoliday = weeklyHoliday
    ? await liveWeeklyHolidayShippingRatingKeys(
        tx,
        store,
        agentId,
        message,
        task,
        weeklyHoliday,
        binding,
      )
    : null;
  const liveWeeklyOnCall = weeklyOnCall
    ? await liveWeeklyOnCallRatingKeys(tx, store, agentId, message, task, weeklyOnCall, binding)
    : null;

  if (binding.source === 'morning-stack') {
    if (briefingMessageKey(binding.taskId) !== message.id || !scheduledBriefingIdentity(task))
      return [];
  } else if (binding.source === 'evening-look-ahead') {
    if (message.id === briefingMessageKey(task.id)) {
      // Only the single weather section of a verified dedicated job can use this identity.
      if (task.status !== 'done' || primary.length || !weather.length) return [];
    } else {
      const publication = briefingCostPublication(message, task, agentId);
      if (publication?.kind !== 'evening-look-ahead' || publication.publicationKey !== message.id)
        return [];
    }
  } else if (binding.source === 'scheduled-reminder') {
    const payload = (
      task.trigger as {
        payload?: { scheduleId?: string; occurrenceId?: string; job?: string };
      } | null
    )?.payload;
    if (
      payload?.job !== 'reminder.notify' ||
      !payload.scheduleId ||
      !payload.occurrenceId ||
      task.externalEventId !== payload.occurrenceId
    )
      return [];
    const receipt = await tx.get(
      store.doc(
        'reminderDeliveries',
        reminderDeliveryReceiptKey(payload.scheduleId, payload.occurrenceId),
      ),
    );
    const createdAt = decodeRecord<{ createdAt?: Date } | undefined>(receipt.data())?.createdAt;
    if (
      receipt.get('scheduleId') !== payload.scheduleId ||
      receipt.get('occurrenceId') !== payload.occurrenceId ||
      receipt.get('taskId') !== task.id ||
      receipt.get('messageId') !== message.id ||
      !(createdAt instanceof Date) ||
      +createdAt !== +binding.deliveredAt
    )
      return [];
  }

  const changes = selected.flatMap(({ cardId, kind }) =>
    kind === 'change-digest' ? [cardId] : [],
  );
  const liveChanges = new Set(
    changes.length
      ? (
          await resolveFirestoreMorningCalendarChanges(
            store,
            agentId,
            message.id,
            changes,
            store.now(),
            tx,
          )
        ).map(({ key }) => key)
      : [],
  );
  const conflicts = selected.flatMap(({ cardId, kind }) =>
    kind === 'conflict-proposal' ? [{ cardId, id: momentReceiptId(agentId, cardId) }] : [],
  );
  const receipts = conflicts.length
    ? await tx.getAll(...conflicts.map(({ id }) => store.doc('commitmentDigestMentions', id)))
    : [];
  const savedConflicts = new Set(
    conflicts.flatMap(({ cardId, id }, index) => {
      const row = decodeRecord<Records['commitmentDigestMentions'] | undefined>(
        receipts[index]?.data(),
      );
      return row?.id === id &&
        row.agentId === agentId &&
        row.momentKey === cardId &&
        row.messageId === message.id &&
        row.deliveredAt instanceof Date &&
        +row.deliveredAt === +binding.deliveredAt
        ? [cardId]
        : [];
    }),
  );

  const giftKeys = selected.flatMap(({ cardId }) =>
    cardId.startsWith('morning-gift-idea:') || cardId.startsWith('morning-gift-thanks:')
      ? [cardId]
      : [],
  );
  const liveGifts = giftKeys.length
    ? await liveGiftRatingKeys(tx, store, agentId, message, giftKeys)
    : null;

  const isCanonicalMorning = isScheduledMorningStackActivityTask(task);
  const invalidRanked =
    binding.source === 'morning-stack'
      ? await unverifiedRankedMorningRatings(tx, store, agentId, message, primary, requestedCardId)
      : null;
  const liveOrdinary =
    includeOrdinary && isCanonicalMorning && ordinary.length
      ? await liveOrdinaryCommitmentRatings(
          tx,
          store,
          agentId,
          ordinary.map((row, index) => ({
            row,
            revision: binding.cards[primary.length + index]?.ordinaryCommitmentRevision,
          })),
        )
      : null;

  // Preference reads exclude ordinary rows. Keep the original binding
  // index when selecting the ranked cards that share their source checks.
  const sourceEntries = sources.flatMap((row, index) =>
    includeOrdinary || row.standalone?.rankedBirthday
      ? [
          {
            row,
            proof: binding.cards[primary.length + ordinary.length + index]?.morningSourceProof,
          },
        ]
      : [],
  );
  const liveSources =
    isCanonicalMorning && sourceEntries.length
      ? await liveMorningSourceRatingKeys(tx, store, agentId, message, sourceEntries)
      : null;

  const liveWeather = weather.length
    ? await liveEveningWeatherRatingKeys(
        tx,
        store,
        agentId,
        message,
        weather.map((row, index) => ({
          row,
          proof: binding.cards[primary.length + index]?.eveningWeatherProof,
        })),
      )
    : null;

  const travelIndex = selected.findIndex(({ kind }) => kind === 'conference-heads-up');
  const travelGrant = binding.cards[travelIndex]?.eveningTravelGrantId;
  const liveTravel =
    typeof travelGrant === 'string' &&
    (await firestoreEveningTravelRatingCurrent(store, tx, agentId, travelGrant));
  return selected.flatMap((entry, index) => {
    const { cardId, kind } = entry;
    const isOrdinaryCommitment = 'ordinary' in entry;
    const card = binding.cards[index];
    if (!card || card.cardId !== cardId || invalidRanked?.has(cardId)) return [];
    if (
      (kind === newsDigestKind && !isCanonicalMorning) ||
      (isOrdinaryCommitment && !liveOrdinary?.has(cardId)) ||
      ('ordinarySource' in entry && !liveSources?.has(cardId)) ||
      ('eveningWeather' in entry && !liveWeather?.has(cardId)) ||
      ('weeklyRenewal' in entry && !liveWeekly?.has(cardId)) ||
      ('monthlyRenewal' in entry && liveMonthly[index]?.cardId !== cardId) ||
      ('weeklySchool' in entry && !liveWeeklySchool?.has(cardId)) ||
      ('weeklyShipping' in entry && !liveWeeklyShipping?.has(cardId)) ||
      ('weeklyOnCall' in entry && !liveWeeklyOnCall?.has(cardId)) ||
      ('weeklyHoliday' in entry && !liveWeeklyHoliday?.has(cardId)) ||
      (binding.source === 'school-care-lead' && !liveSchoolLeads?.has(cardId)) ||
      (kind === 'change-digest' && !liveChanges.has(cardId)) ||
      (kind === 'conflict-proposal' && !savedConflicts.has(cardId)) ||
      (kind === 'conference-heads-up' && (index !== travelIndex || !liveTravel)) ||
      (giftKeys.includes(cardId) && !liveGifts?.has(cardId)) ||
      (card.verdict !== null && !isPulseCardVerdict(card.verdict)) ||
      !Number.isSafeInteger(card.revision) ||
      card.revision < 0 ||
      (card.feedback &&
        (!isPulseMailFeedbackReason(card.feedback.reason) ||
          typeof card.feedback.operationId !== 'string' ||
          !(card.feedback.savedAt instanceof Date)))
    )
      return [];
    const snoozedAt =
      binding.source === 'morning-stack' && kind === 'delivery-today'
        ? savedDeliverySnoozedAt(
            savedDeliveryNotice(message, task, {
              agentId,
              conversationId: message.conversationId,
              messageId: message.id,
              cardId,
            }),
          )
        : undefined;
    return [{ card, kind, index, snoozedAt }];
  });
}
