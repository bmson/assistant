import {
  briefingMessageKey,
  commitmentDigestMomentKey,
  commitmentDueMomentKey,
  INVITATION_REMINDER_LIMIT,
  isMorningCalendarChangeKey,
  isMorningCalendarFindingKey,
  momentReceiptId,
  morningBirthdayKey,
  morningGiftIdeaKey,
  morningGiftThanksKey,
  ownerLocalDay,
  type PulseDeliveryClaim,
  type Records,
  savedCommitmentCardBinding,
  savedMorningStackParts,
  scheduledBriefingIdentity,
  storedBirthdayGiftReference,
  storedGiftThankYouReference,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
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
    invitationKeys: invitationKeys.length <= INVITATION_REMINDER_LIMIT ? invitationKeys : [],
    schoolKeys: attentionOccurrenceKeys(sections, 'School deadlines'),
  };
}

export type RankedMorningStack = NonNullable<ReturnType<typeof rankedMorningStack>>;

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
    (!stack.cards.length && !stack.invitationKeys.length)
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
  return [...claims.filter((claim) => claim !== null), ...invitations];
}

// A Morning card ID is a presentation key. Only the verified occurrence may
// join the independent delivery cohort to this briefing's publishing costs.
export async function rankedCommitmentCostKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: RankedMorningMessage,
) {
  const stack = rankedMorningStack(message);
  if (!stack) return [];
  const cards = stack.cards.filter(
    ({ id, category }) =>
      category === 'commitment' &&
      id.startsWith('morning-commitment:') &&
      savedCommitmentCardBinding(message.parts, id) !== null,
  );
  if (!cards.length) return [];
  const claims = await readRankedMorningDeliveryClaims(tx, store, agentId, message, {
    ...stack,
    cards,
    invitationKeys: [],
  });
  return claims.flatMap(({ kind, hasSavedNotice, momentKey }) =>
    kind === 'commitment-due' && hasSavedNotice ? [momentKey] : [],
  );
}
