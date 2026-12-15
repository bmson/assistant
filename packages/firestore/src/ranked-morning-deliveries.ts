import {
  briefingMessageKey,
  commitmentDigestMomentKey,
  commitmentDueMomentKey,
  INVITATION_REMINDER_LIMIT,
  isMorningCalendarChangeKey,
  isMorningCalendarFindingKey,
  isScheduledMorningStackActivityTask,
  momentReceiptId,
  morningBirthdayKey,
  morningGiftIdeaKey,
  morningGiftThanksKey,
  ownerLocalDay,
  type PulseDeliveryClaim,
  type Records,
  readDeliveryNoticeCard,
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

export function rankedMorningStack(message: RankedMorningMessage) {
  if (!message.taskId || message.id !== briefingMessageKey(message.taskId)) return null;
  const stack = savedMorningStackParts(message.parts, message.taskId);
  if (!stack) return null;
  const { cards, timeZone, sections } = stack;
  const envelope = Array.isArray(message.parts)
    ? morningSourceRatingEnvelope(message.parts, message.taskId)
    : null;
  const birthdays = markedMorningRows(envelope).filter(
    ({ kind }) => kind === 'gift-ship-by' || kind === 'occasion-lead',
  );
  const overflowShipments = (envelope?.rows ?? []).flatMap(({ cardId, kind, standalone }) =>
    kind === 'delivery-today' && !standalone ? [cardId] : [],
  );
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
    overflowShipments,
    birthdays,
    invitationKeys: invitationKeys.length <= INVITATION_REMINDER_LIMIT ? invitationKeys : [],
    schoolKeys: attentionOccurrenceKeys(sections, 'School deadlines'),
  };
}

export type RankedMorningStack = NonNullable<ReturnType<typeof rankedMorningStack>>;

export function hasMorningDeliveryCandidates(stack: RankedMorningStack) {
  return Boolean(
    stack.cards.length ||
      stack.invitationKeys.length ||
      stack.overflowShipments.length ||
      stack.birthdays.length,
  );
}

export function savedSchoolDeadlineMatches(
  message: RankedMorningMessage,
  agentId: string,
  momentKey: string,
): boolean {
  if (!message.taskId) return false;
  if (/^school-form-deadline:[a-f0-9]{64}$/.test(momentKey)) {
    const briefing = rankedMorningStack(message);
    return (
      !!briefing &&
      (briefing.schoolKeys.includes(momentKey) ||
        briefing.cards.some(({ id, category }) => id === momentKey && category === 'school'))
    );
  }
  const eveningPrefix = `evening-look-ahead:combined:${agentId}:`;
  return (
    /^school-form-deadline:evening:[a-f0-9]{64}$/.test(momentKey) &&
    message.id.startsWith(eveningPrefix) &&
    /^\d{4}-\d{2}-\d{2}$/.test(message.id.slice(eveningPrefix.length)) &&
    Array.isArray(message.parts) &&
    message.parts.some(
      (part) =>
        part?.type === 'data-card' &&
        part.data?.kind === 'proactive-alert' &&
        part.data.category === 'event' &&
        typeof part.data.id === 'string' &&
        part.data.id.startsWith('evening-school-deadline:') &&
        part.data.publishedMomentKey === momentKey,
    )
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
  message: RankedMorningMessage,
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
  async function matchesSavedReceipt(momentKey: string) {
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
      +receipt.deliveredAt === +at
    );
  }

  const claims = await Promise.all(
    stack.cards.map(async (card) => {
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
    stack.invitationKeys.map(async (momentKey) => ({
      kind: 'rsvp-pending',
      momentKey,
      hasSavedNotice: await matchesSavedReceipt(momentKey),
    })),
  );
  const shipments = await Promise.all(
    stack.overflowShipments.map(async (momentKey) =>
      (await boundMorningMoment(tx, store, agentId, message, momentKey, 'delivery-today'))
        ? { kind: 'delivery-today', momentKey, hasSavedNotice: true }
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
          stack.birthdays,
          new Set(stack.cards.map(({ id }) => id)),
        )
      : [];
  return [...claims, ...invitations, ...shipments, ...birthdays].filter((claim) => claim !== null);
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
  message: RankedMorningMessage,
) {
  const stack = rankedMorningStack(message);
  if (!stack || !Array.isArray(message.parts) || !(message.createdAt instanceof Date)) return [];
  const counts = new Map<string, number>();
  const count = (key: unknown) => {
    if (typeof key === 'string') counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  for (const part of message.parts) {
    if (part?.type !== 'data-card') continue;
    count(part.data?.id);
    if (part.data?.kind !== 'briefing' || !Array.isArray(part.data.sections)) continue;
    for (const section of part.data.sections) {
      if (Array.isArray(section?.items))
        for (const item of section.items) count(item?.publishedMomentKey);
    }
  }
  const unique = (key: string) => counts.get(key) === 1;
  const cards = stack.cards.filter(
    ({ id, category }) =>
      unique(id) &&
      (category !== 'commitment' || savedCommitmentCardBinding(message.parts, id) !== null),
  );
  const claims = await readRankedMorningDeliveryClaims(tx, store, agentId, message, {
    ...stack,
    cards,
    invitationKeys: stack.invitationKeys.filter(unique),
    birthdays: stack.birthdays.filter(({ cardId }) => unique(cardId)),
  });
  const verified = claims.flatMap(({ hasSavedNotice, momentKey }) =>
    hasSavedNotice ? [momentKey] : [],
  );
  const schoolKeys = [
    ...stack.schoolKeys,
    ...cards.filter(({ category }) => category === 'school').map(({ id }) => id),
  ].filter((key) => unique(key) && /^school-form-deadline:[a-f0-9]{64}$/.test(key));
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
  const candidates = [
    ...(schoolKeys.length <= 7 ? schoolKeys : []).map((key) => ({
      key,
      kind: 'school-form-deadline' as const,
    })),
    ...(shipmentKeys.length <= 7 ? shipmentKeys : []).map((key) => ({
      key,
      kind: 'delivery-today' as const,
    })),
  ];
  const bound = await Promise.all(
    candidates.map(async ({ key, kind }) =>
      (await boundMorningMoment(tx, store, agentId, message, key, kind)) ? [key] : [],
    ),
  );
  verified.push(...bound.flat());
  return [...new Set(verified)];
}
