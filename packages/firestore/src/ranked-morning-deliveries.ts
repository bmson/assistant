import {
  briefingMessageKey,
  commitmentDigestMomentKey,
  commitmentDueMomentKey,
  EVENING_SCHOOL_DEADLINE_LIMIT,
  INVITATION_REMINDER_LIMIT,
  isCombinedEveningRatingMessageId,
  isEveningSchoolDeadlineKey,
  isMorningCalendarChangeKey,
  isMorningCalendarFindingKey,
  isScheduledMorningStackActivityTask,
  momentReceiptId,
  morningBirthdayKey,
  morningGiftIdeaKey,
  morningGiftThanksKey,
  ownerLocalDay,
  type PulseDeliveryClaim,
  pulseDeliveryReadLimit,
  type Records,
  readDeliveryNoticeCard,
  SCHOOL_DEADLINE_DAY_LIMIT,
  savedCommitmentCardBinding,
  savedMorningStackParts,
  scheduledBriefingIdentity,
  storedBirthdayGiftReference,
  storedGiftThankYouReference,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import {
  markedMorningRows,
  morningSourceRatingEnvelope,
  verifiedBirthdayRows,
} from './morning-source-ratings.js';
import { ordinaryRatingRows, verifiedOrdinaryCommitments } from './ordinary-morning-commitments.js';
import {
  decodeRecord,
  documentKey,
  type InstallationStore,
  proactiveMomentDocumentId,
} from './store.js';

export type RankedMorningMessage = Pick<
  Records['messages'],
  'id' | 'conversationId' | 'taskId' | 'parts' | 'createdAt'
>;

export function hasMorningBriefingMessageKey(
  message: Pick<Records['messages'], 'id' | 'taskId' | 'channelMessageId'>,
) {
  if (!message.taskId) return false;
  const key = briefingMessageKey(message.taskId);
  return message.id === key || message.channelMessageId === key;
}

// These two publication writers stored the encoded document reference ID in the row.
export function matchesEncodedBriefingMomentId(
  moment: Records['proactiveMoments'],
  storedId: string,
): boolean {
  return (
    ((moment.kind === 'bill-due' && /^bill-due:[a-f0-9]{64}$/.test(moment.momentKey)) ||
      (moment.kind === 'weather-impact' &&
        /^weather-impact:evening:\d{4}-\d{2}-\d{2}:[a-f0-9]{64}$/.test(moment.momentKey))) &&
    moment.id === storedId &&
    storedId === documentKey(proactiveMomentDocumentId(moment.agentId, moment.momentKey))
  );
}

type Child = NonNullable<ReturnType<typeof savedMorningStackParts>>['cards'][number];

function attentionOccurrenceKeys(sections: unknown, title: string): string[] {
  if (!Array.isArray(sections)) return [];
  return sections.flatMap((section) =>
    section?.type === 'attention' && section.title === title && Array.isArray(section.items)
      ? section.items.flatMap((item: { publishedMomentKey?: unknown } | null) =>
          typeof item?.publishedMomentKey === 'string' ? [item.publishedMomentKey] : [],
        )
      : [],
  );
}

function uniqueMorningKey(parts: unknown) {
  if (!Array.isArray(parts)) return () => false;
  const counts = new Map<string, number>();
  const count = (key: unknown) => {
    if (typeof key === 'string') counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  for (const part of parts) {
    if (part?.type !== 'data-card') continue;
    count(part.data?.id);
    if (part.data?.kind !== 'briefing' || !Array.isArray(part.data.sections)) continue;
    for (const section of part.data.sections) {
      if (Array.isArray(section?.items))
        for (const item of section.items) count(item?.publishedMomentKey);
    }
  }
  return (key: string) => counts.get(key) === 1;
}

export function rankedMorningStack(message: RankedMorningMessage) {
  if (!message.taskId || message.id !== briefingMessageKey(message.taskId)) return null;
  const stack = savedMorningStackParts(message.parts, message.taskId);
  if (!stack || !Array.isArray(message.parts)) return null;
  const { cards, timeZone, sections } = stack;
  const envelope = morningSourceRatingEnvelope(message.parts, message.taskId);
  const birthdays = markedMorningRows(envelope).filter(
    // Ranked cards are already counted below from their own mention.
    ({ kind, standalone }) => !standalone && (kind === 'gift-ship-by' || kind === 'occasion-lead'),
  );
  // Only the saved shape supplies a delivery candidate. The receipt must
  // independently bind it to this exact scheduled publication below.
  const unique = uniqueMorningKey(message.parts);
  const shipmentKeys = message.parts.flatMap((part) => {
    if (part?.type !== 'data-card') return [];
    const id = part.data?.id;
    return typeof id === 'string' &&
      unique(id) &&
      id.startsWith('delivery-today:') &&
      readDeliveryNoticeCard([part], id)
      ? [id]
      : [];
  });
  // The seven-card display and rating limits do not cap the saved
  // publication. Check section occurrences against the same exact receipt.
  const shipmentSections = Array.isArray(sections)
    ? sections.filter(
        (section) => section?.type === 'upcoming' && section.title === 'Other deliveries today',
      )
    : [];
  const items = shipmentSections.length === 1 ? shipmentSections[0]?.items : null;
  if (Array.isArray(items)) {
    for (const item of items) {
      const key = item?.publishedMomentKey;
      if (
        typeof key === 'string' &&
        /^delivery-today:gmail:[^\s/]{1,180}$/.test(key) &&
        unique(key) &&
        typeof item.title === 'string' &&
        item.title.trim()
      )
        shipmentKeys.push(key);
    }
  }
  const schoolKeys = [
    ...attentionOccurrenceKeys(sections, 'School deadlines'),
    ...cards.filter(({ category }) => category === 'school').map(({ id }) => id),
  ].filter((key) => unique(key) && /^school-form-deadline:[a-f0-9]{64}$/.test(key));
  const invitationKeys = [
    ...new Set([
      ...cards.filter(({ category }) => category === 'invitation').map(({ id }) => id),
      ...attentionOccurrenceKeys(sections, 'RSVP reminders'),
    ]),
  ].filter((key) =>
    /^rsvp-pending:(?:first:[a-f0-9]{64}|deadline:[a-f0-9]{64}:\d{4}-\d{2}-\d{2})$/.test(key),
  );
  return {
    cards,
    timeZone,
    unique,
    shipmentKeys: shipmentKeys.length <= pulseDeliveryReadLimit ? shipmentKeys : [],
    birthdays,
    commitments: ordinaryRatingRows(message.parts, message.taskId),
    invitationKeys: invitationKeys.length <= INVITATION_REMINDER_LIMIT ? invitationKeys : [],
    schoolKeys: schoolKeys.length <= SCHOOL_DEADLINE_DAY_LIMIT ? schoolKeys : [],
  };
}

export type RankedMorningStack = NonNullable<ReturnType<typeof rankedMorningStack>>;

export function hasMorningDeliveryCandidates(stack: RankedMorningStack) {
  return Boolean(
    stack.cards.length ||
      stack.invitationKeys.length ||
      stack.shipmentKeys.length ||
      stack.schoolKeys.length ||
      stack.birthdays.length ||
      stack.commitments.length,
  );
}

// Only a unique, visible school deadline can supply an occurrence key.
// Its display ID contains the ingest ID and never leaves this projection.
export function eveningSchoolDeadlineKeys(
  message: RankedMorningMessage,
  agentId: string,
): string[] {
  const { id, parts } = message;
  const prefix = `evening-look-ahead:combined:${agentId}:`;
  if (
    !message.taskId ||
    !id.startsWith(prefix) ||
    !isCombinedEveningRatingMessageId(id) ||
    !Array.isArray(parts)
  )
    return [];
  const day = id.slice(prefix.length);
  const date = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== day) return [];

  const cards = parts.filter((part) => part?.type === 'data-card');
  const deadlines = cards.filter(
    (part) =>
      typeof part.data?.id === 'string' && part.data.id.startsWith('evening-school-deadline:'),
  );
  if (deadlines.length > EVENING_SCHOOL_DEADLINE_LIMIT) return [];
  return deadlines.flatMap(({ data }) => {
    const key = data.publishedMomentKey;
    return data.kind === 'proactive-alert' &&
      data.category === 'event' &&
      data.id.length > 'evening-school-deadline:'.length &&
      typeof data.title === 'string' &&
      data.title.trim() &&
      Array.isArray(data.details) &&
      data.details.length === 1 &&
      data.details[0]?.label === 'Due date' &&
      data.details[0].value === day &&
      isEveningSchoolDeadlineKey(key) &&
      cards.filter((part) => part.data?.id === data.id).length === 1 &&
      cards.filter((part) => part.data?.publishedMomentKey === key || part.data?.id === key)
        .length === 1
      ? [key]
      : [];
  });
}

export function matchesEveningSchoolReceipt(
  receipt: Records['proactiveMoments'] | undefined,
  agentId: string,
  message: RankedMorningMessage,
  key: string,
) {
  return (
    receipt?.id === proactiveMomentDocumentId(agentId, key) &&
    receipt.agentId === agentId &&
    receipt.kind === 'school-form-deadline' &&
    receipt.momentKey === key &&
    receipt.messageId === message.id &&
    receipt.deliveredAt instanceof Date &&
    message.createdAt instanceof Date &&
    +receipt.deliveredAt === +message.createdAt
  );
}

export async function verifiedEveningSchoolDeadlineKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: RankedMorningMessage,
) {
  const keys = eveningSchoolDeadlineKeys(message, agentId);
  if (!keys.length) return [];
  const snapshots = await tx.getAll(
    ...keys.map((key) => store.doc('proactiveMoments', proactiveMomentDocumentId(agentId, key))),
  );
  return keys.filter((key, index) =>
    matchesEveningSchoolReceipt(
      decodeRecord<Records['proactiveMoments'] | undefined>(snapshots[index]?.data()),
      agentId,
      message,
      key,
    ),
  );
}

function weatherClaim(card: Child, key: string, at: Date, timeZone: string) {
  const match = /^weather-impact:morning:(\d{4}-\d{2}-\d{2}):([a-f0-9]{64})$/.exec(key);
  if (!match || card.category !== 'weather') return null;
  let hasSavedNotice = false;
  if (
    typeof card.startsAt === 'string' &&
    card.weatherImpact?.phase === 'morning' &&
    card.weatherImpact.occurrence === match[2]
  ) {
    const startsAt = new Date(card.startsAt);
    try {
      hasSavedNotice =
        Number.isFinite(startsAt.getTime()) &&
        ownerLocalDay(timeZone, at) === match[1] &&
        ownerLocalDay(timeZone, startsAt) === match[1];
    } catch {
      // An invalid legacy zone cannot establish the owner-day occurrence.
    }
  }
  return { kind: 'weather-impact', momentKey: key, hasSavedNotice };
}

function birthdayReminderKind(card: Child, key: string) {
  if (card.category !== 'occasion') return null;
  const { stage, occasionId, occurrence } = card.occasionReminder ?? {};
  if (
    (stage !== 'order' &&
      stage !== 'ship-ahead' &&
      stage !== 'ship' &&
      stage !== 'prepare' &&
      stage !== 'wish') ||
    typeof occasionId !== 'string' ||
    !occasionId ||
    typeof occurrence !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(occurrence) ||
    key !== morningBirthdayKey({ stage, occasionId, occurrence })
  )
    return null;
  return stage === 'ship' || stage === 'ship-ahead' ? 'gift-ship-by' : 'occasion-lead';
}

export async function readRankedMorningDeliveryClaims(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  stack: RankedMorningStack,
): Promise<PulseDeliveryClaim[]> {
  if (
    !message.taskId ||
    !(message.createdAt instanceof Date) ||
    !hasMorningDeliveryCandidates(stack)
  )
    return [];
  const taskDoc = await tx.get(store.doc('tasks', message.taskId));
  const task = decodeRecord<Records['tasks'] | undefined>(taskDoc.data());
  if (
    !task ||
    task.id !== message.taskId ||
    task.agentId !== agentId ||
    task.type !== 'scheduled' ||
    !scheduledBriefingIdentity(task)
  )
    return [];

  const at = message.createdAt;
  const giftIdea = storedBirthdayGiftReference(message.parts);
  const giftThanks = storedGiftThankYouReference(message.parts);
  const giftIdeaKey = giftIdea && morningGiftIdeaKey(giftIdea);
  const giftThanksKey = giftThanks && morningGiftThanksKey(giftThanks);
  const matchesSavedReceipt = (key: string) =>
    matchesMorningMention(tx, store, agentId, message, key);

  // Both Activity and Costs need the same unique, saved occurrence.
  // A receipt for the original deadline cannot verify an edited card.
  const cards = stack.cards.filter(
    ({ id, category }) =>
      stack.unique(id) &&
      (category !== 'commitment' || savedCommitmentCardBinding(message.parts, id) !== null),
  );
  const claims = await Promise.all(
    cards.map(async (card) => {
      const key = card.id;
      if (key.startsWith('weather-impact:morning:'))
        return weatherClaim(card, key, at, stack.timeZone);

      const birthdayKind = birthdayReminderKind(card, key);
      if (birthdayKind)
        return {
          kind: birthdayKind,
          momentKey: key,
          hasSavedNotice: await matchesSavedReceipt(key),
        };

      if (card.category === 'occasion' && (key === giftIdeaKey || key === giftThanksKey))
        return {
          kind: key === giftIdeaKey ? 'occasion-lead' : 'thank-you',
          momentKey: key,
          hasSavedNotice: await matchesSavedReceipt(key),
        };

      if (card.category === 'event' && isMorningCalendarChangeKey(key))
        return {
          kind: 'change-digest',
          momentKey: key,
          hasSavedNotice: await matchesSavedReceipt(key),
        };
      if (card.category === 'event' && isMorningCalendarFindingKey(key))
        return {
          kind: 'conflict-proposal',
          momentKey: key,
          hasSavedNotice: await matchesSavedReceipt(key),
        };
      if (card.category === 'school' && /^morning-school-(?:pickup|care):[a-f0-9]{64}$/.test(key)) {
        const kind = key.startsWith('morning-school-pickup:')
          ? 'morning-school-pickup'
          : 'morning-school-care';
        return { kind, momentKey: key, hasSavedNotice: await matchesSavedReceipt(key) };
      }

      const commitment =
        card.category === 'commitment'
          ? /^morning-commitment:([0-9a-f-]{36}):(\d{1,15})$/.exec(key)
          : null;
      const sourceId = commitment?.[1];
      const dueAt = sourceId ? new Date(Number(commitment?.[2])) : null;
      if (!dueAt && !(card.category === 'email' && /^bill-due:[a-f0-9]{64}$/.test(key)))
        return null;
      const kind = dueAt ? 'commitment-due' : 'bill-due';
      const momentKey = sourceId && dueAt ? commitmentDueMomentKey(sourceId, dueAt) : key;
      const id = proactiveMomentDocumentId(agentId, momentKey);
      const moment = decodeRecord<Records['proactiveMoments'] | undefined>(
        (await tx.get(store.doc('proactiveMoments', id))).data(),
      );
      let hasSavedNotice =
        !!moment &&
        (moment.id === id || matchesEncodedBriefingMomentId(moment, documentKey(id))) &&
        moment.agentId === agentId &&
        moment.kind === kind &&
        moment.momentKey === momentKey &&
        (moment.messageId == null || moment.messageId === message.id) &&
        moment.deliveredAt instanceof Date &&
        +moment.deliveredAt === +at;
      if (!hasSavedNotice && sourceId && dueAt) {
        hasSavedNotice = await matchesSavedReceipt(commitmentDigestMomentKey(sourceId, dueAt));
      }
      return { kind, momentKey, hasSavedNotice };
    }),
  );
  const invitations = await Promise.all(
    stack.invitationKeys.filter(stack.unique).map(async (momentKey) => ({
      kind: 'rsvp-pending',
      momentKey,
      hasSavedNotice: await matchesSavedReceipt(momentKey),
    })),
  );
  const boundCards = await Promise.all(
    [
      ...stack.shipmentKeys.map((momentKey) => ({ momentKey, kind: 'delivery-today' as const })),
      ...stack.schoolKeys.map((momentKey) => ({
        momentKey,
        kind: 'school-form-deadline' as const,
      })),
    ].map(async ({ momentKey, kind }) =>
      (await boundMorningMoment(tx, store, agentId, message, momentKey, kind))
        ? { kind, momentKey, hasSavedNotice: true }
        : null,
    ),
  );
  const birthdays =
    stack.birthdays.length && isScheduledMorningStackActivityTask(task)
      ? await verifiedBirthdayRows(
          tx,
          store,
          agentId,
          message,
          stack.birthdays.filter(({ cardId }) => stack.unique(cardId)),
          new Set(cards.map(({ id }) => id)),
        )
      : [];
  const ordinary = stack.commitments.length
    ? await verifiedOrdinaryCommitments(tx, store, agentId, message, task, stack.commitments).catch(
        () => [],
      )
    : [];
  return [...claims, ...invitations, ...boundCards, ...birthdays, ...ordinary].filter(
    (claim) => claim !== null,
  );
}

async function matchesMorningMention(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: RankedMorningMessage,
  momentKey: string,
) {
  const id = momentReceiptId(agentId, momentKey);
  const receipt = decodeRecord<Records['commitmentDigestMentions'] | undefined>(
    (await tx.get(store.doc('commitmentDigestMentions', id))).data(),
  );
  return (
    receipt?.id === id &&
    receipt.agentId === agentId &&
    receipt.momentKey === momentKey &&
    receipt.messageId === message.id &&
    receipt.deliveredAt instanceof Date &&
    +receipt.deliveredAt === +message.createdAt
  );
}

/** A feedback marker alone cannot establish delivery. Keep an invalid row
 * out of ratings without discarding any independently verified sibling. */
export async function unverifiedRankedMorningRatings(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: RankedMorningMessage,
  cards: readonly { cardId: string; kind: string }[],
  requestedCardId?: string,
) {
  const candidates = cards.filter(
    ({ cardId, kind }) =>
      (requestedCardId === undefined || requestedCardId === cardId) &&
      (kind === 'delivery-today' ||
        kind === 'school-form-deadline' ||
        kind === 'rsvp-pending' ||
        cardId.startsWith('morning-birthday:')),
  );
  const invalid = new Set<string>();
  if (!candidates.length) return invalid;
  const stack = rankedMorningStack(message);
  await Promise.all(
    candidates.map(async ({ cardId, kind }) => {
      if (stack?.unique(cardId)) {
        if (cardId.startsWith('morning-birthday:')) {
          const card = stack.cards.find(({ id }) => id === cardId);
          if (
            card &&
            birthdayReminderKind(card, cardId) === kind &&
            (await matchesMorningMention(tx, store, agentId, message, cardId))
          )
            return;
        } else if (kind === 'rsvp-pending') {
          if (
            stack.invitationKeys.includes(cardId) &&
            (await matchesMorningMention(tx, store, agentId, message, cardId))
          )
            return;
        } else if (kind === 'delivery-today' || kind === 'school-form-deadline') {
          const keys = kind === 'delivery-today' ? stack.shipmentKeys : stack.schoolKeys;
          if (
            keys.includes(cardId) &&
            (await boundMorningMoment(tx, store, agentId, message, cardId, kind))
          )
            return;
        }
      }
      invalid.add(cardId);
    }),
  );
  return invalid;
}

async function boundMorningMoment(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: RankedMorningMessage,
  key: string,
  kind: 'delivery-today' | 'school-form-deadline',
) {
  const id = proactiveMomentDocumentId(agentId, key);
  const moment = decodeRecord<Records['proactiveMoments'] | undefined>(
    (await tx.get(store.doc('proactiveMoments', id))).data(),
  );
  // Shipments use the earlier admission clock. Their exact saved message
  // binds the occurrence even if admission fell outside the Activity window.
  return (
    moment?.id === id &&
    moment.agentId === agentId &&
    moment.kind === kind &&
    moment.momentKey === key &&
    moment.messageId === message.id &&
    moment.deliveredAt instanceof Date &&
    Number.isFinite(+moment.deliveredAt) &&
    (kind === 'delivery-today'
      ? +moment.deliveredAt <= +message.createdAt
      : +moment.deliveredAt === +message.createdAt)
  );
}

export async function verifiedMorningCostKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
) {
  const stack = rankedMorningStack(message);
  if (!stack || !Array.isArray(message.parts) || !(message.createdAt instanceof Date)) return [];
  const claims = await readRankedMorningDeliveryClaims(tx, store, agentId, message, stack);
  const verified = claims.flatMap(({ hasSavedNotice, momentKey }) =>
    hasSavedNotice ? [momentKey] : [],
  );
  return [...new Set(verified)];
}
