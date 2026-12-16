import { createHash } from 'node:crypto';
import {
  isMonthlyRenewalRatingCardId,
  monthlyRenewalActivityEvidence,
  monthlyRenewalRatingKind,
  monthlyRenewalTaskDueAt,
  pulseNoticeMessageId,
  RENEWAL_DIGEST_MESSAGE_PART,
  RENEWAL_DIGEST_SCHEDULE,
  type Records,
  type RenewalDigestItem,
  renewalDigestLedgerKeys,
  renewalDigestMomentKey,
  renewalFact,
  renewalFactRevision,
  renewalMomentKey,
  renewalScheduleGrant,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { z } from 'zod';
import { monthlyPublicationHash } from './monthly-renewal-activity.js';
import { privacyErasureIsActive } from './privacy-erasure.js';
import type { ScheduledCardRatings } from './scheduled-card-ratings.js';
import { readFirestoreRenewalSource } from './signals.js';
import { decodeRecord, type InstallationStore, proactiveMomentDocumentId } from './store.js';

const maxRatingItems = 64;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const monthlyRatingCardId = (messageId: string, key: string) =>
  `renewal:monthly-rating:${hash([messageId, key])}`;
const monthlyCard = z.strictObject({
  id: z.string().refine(isMonthlyRenewalRatingCardId),
  kind: z.literal('proactive-alert'),
  category: z.literal('email'),
  title: z.string().min(1),
  summary: z.string().min(1),
  urgencyLabel: z.enum(['Upcoming renewal', 'Price change']),
  source: z.strictObject({
    href: z
      .string()
      .regex(/^https:\/\/mail\.google\.com\/mail\/u\/0\/#all\/[A-Za-z0-9_-]{1,256}$/u),
  }),
  pulseRatingAvailable: z.literal(true),
});
const renewalItemWitness = z.object({
  signalId: z.string().regex(/^[a-f0-9]{64}$/u),
  sourceId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/u),
  revision: z.string().regex(/^[a-f0-9]{64}$/u),
  renewalDate: z.iso.date().nullable(),
});

function monthlyOccurrence(task: Records['tasks']) {
  const trigger = task.trigger as {
    source?: unknown;
    externalEventId?: unknown;
    payload?: { job?: unknown; scheduleId?: unknown; occurrenceId?: unknown };
  } | null;
  const { job, scheduleId, occurrenceId } = trigger?.payload ?? {};
  if (
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    task.parentTaskId ||
    task.conversationId ||
    trigger?.source !== 'schedule' ||
    job !== RENEWAL_DIGEST_SCHEDULE.taskTemplate.job ||
    typeof scheduleId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,256}$/u.test(scheduleId) ||
    !task.externalEventId?.startsWith(`schedule:${scheduleId}:`) ||
    occurrenceId !== task.externalEventId ||
    occurrenceId !== trigger.externalEventId
  )
    return null;
  const dueAt = new Date(task.externalEventId.slice(`schedule:${scheduleId}:`.length));
  return Number.isFinite(+dueAt) ? { scheduleId, dueAt } : null;
}

export function prepareMonthlyRenewalRatings(
  task: Records['tasks'],
  messageId: string,
  deliveredAt: Date,
  items: readonly RenewalDigestItem[],
) {
  if (!monthlyOccurrence(task) || !items.length || items.length > maxRatingItems) return null;
  const projected = items.map(({ fence, card }) => {
    const key = renewalMomentKey(task.agentId, fence);
    const parsed = monthlyCard.safeParse({
      ...card,
      id: monthlyRatingCardId(messageId, key),
      kind: 'proactive-alert',
      category: 'email',
      source: { href: `https://mail.google.com/mail/u/0/#all/${fence.providerMessageId}` },
      pulseRatingAvailable: true,
    });
    const proof = renewalItemWitness.safeParse(fence);
    return parsed.success && proof.success ? { card: parsed.data, proof: proof.data } : null;
  });
  if (
    !projected.every((card) => card !== null) ||
    new Set(projected.map(({ card }) => card.id)).size !== projected.length
  )
    return null;
  const binding: ScheduledCardRatings = {
    source: 'monthly-renewal',
    agentId: task.agentId,
    messageId,
    taskId: task.id,
    deliveredAt,
    cards: projected.map(({ card, proof }) => ({
      cardId: card.id,
      monthlyRenewalRevision: hash([card, proof]),
      verdict: null,
      revision: 0,
      operationId: null,
      ratedAt: null,
    })),
  };
  return { binding, parts: projected.map(({ card }) => ({ type: 'data-card', data: card })) };
}

export async function liveMonthlyRenewalRatings(
  tx: Transaction,
  store: InstallationStore,
  binding: ScheduledCardRatings,
  message: Records['messages'],
  task: Records['tasks'],
  requestedCardId?: string,
) {
  const { agentId, deliveredAt, messageId } = binding;
  const occurrence = monthlyOccurrence(task);
  if (!occurrence || !Array.isArray(message.parts) || binding.cards.length > maxRatingItems)
    return [];
  const owner = await tx.get(store.doc('agents', agentId));
  const timeZone = owner.get('timezone');
  if (owner.get('id') !== agentId || typeof timeZone !== 'string') return [];
  const publication = renewalDigestMomentKey(timeZone, occurrence.dueAt);
  if (pulseNoticeMessageId(agentId, publication) !== messageId) return [];
  const receiptId = proactiveMomentDocumentId(agentId, publication);
  const [erasure, scheduleDoc, receiptDoc] = await tx.getAll(
    store.doc('privacyErasureJobs', agentId),
    store.doc('schedules', occurrence.scheduleId),
    store.doc('proactiveMoments', receiptId),
  );
  const schedule = decodeRecord<Records['schedules'] | undefined>(scheduleDoc?.data());
  const receipt = decodeRecord<Records['proactiveMoments'] | undefined>(receiptDoc?.data());
  if (
    (erasure?.exists &&
      (erasure.get('agentId') !== agentId || privacyErasureIsActive(erasure.get('status')))) ||
    !schedule ||
    !renewalScheduleGrant(schedule, { ...occurrence, agentId, timeZone, now: store.now() }) ||
    !receipt ||
    receipt.id !== receiptId ||
    receipt.agentId !== agentId ||
    receipt.kind !== 'renewal' ||
    receipt.momentKey !== publication ||
    !(receipt.deliveredAt instanceof Date) ||
    +receipt.deliveredAt !== +deliveredAt
  )
    return [];
  const ledger = renewalDigestLedgerKeys(receipt.summary);
  const witnesses = message.parts.filter((part) => part?.type === RENEWAL_DIGEST_MESSAGE_PART);
  const rows = z.array(renewalItemWitness).max(maxRatingItems).safeParse(witnesses[0]?.data?.items);
  const cards = z
    .array(monthlyCard)
    .min(1)
    .max(maxRatingItems)
    .safeParse(message.parts.filter((part) => part?.type === 'data-card').map((part) => part.data));
  if (
    !ledger ||
    !rows.success ||
    witnesses.length !== 1 ||
    !cards.success ||
    cards.data.length !== binding.cards.length ||
    cards.data.length !== rows.data.length ||
    cards.data.length !== ledger.length ||
    new Set(cards.data.map(({ id }) => id)).size !== cards.data.length ||
    new Set(ledger).size !== ledger.length
  )
    return [];
  const selected = await Promise.all(
    rows.data.map(async (proof, index) => {
      const key = ledger[index];
      const card = cards.data[index];
      const bound = binding.cards[index];
      if (
        !key ||
        !card ||
        (requestedCardId !== undefined && requestedCardId !== card.id) ||
        monthlyRatingCardId(messageId, key) !== card.id ||
        bound?.cardId !== card.id ||
        bound.monthlyRenewalRevision !== hash([card, proof])
      )
        return null;
      const signal = await tx.get(store.doc('signals', proof.signalId));
      const fact = renewalFact.safeParse(decodeRecord(signal.data()));
      if (
        !fact.success ||
        fact.data.agentId !== agentId ||
        fact.data.id !== proof.signalId ||
        fact.data.sourceRefs[0].id !== proof.sourceId ||
        fact.data.renewalDate !== proof.renewalDate ||
        fact.data.validFrom > deliveredAt.toISOString() ||
        fact.data.validTo !== null ||
        fact.data.supersededBy !== null ||
        renewalFactRevision(fact.data) !== proof.revision
      )
        return null;
      const source = await readFirestoreRenewalSource(store, agentId, proof.sourceId, tx);
      return source?.issuer === fact.data.issuer &&
        card.source.href === `https://mail.google.com/mail/u/0/#all/${source.providerMessageId}`
        ? { cardId: card.id, kind: monthlyRenewalRatingKind }
        : null;
    }),
  );
  return selected;
}

/** Called for a visible digest in the owner's Chat. Bind the complete ordered
 * publication before checking each card's current source independently. */
export async function savedMonthlyRenewalCardKeys(
  tx: Transaction,
  store: InstallationStore,
  task: Records['tasks'] & { monthlyRenewalActivity?: unknown },
  message: Records['messages'],
  moment: Records['proactiveMoments'],
) {
  const due = monthlyRenewalTaskDueAt(task);
  const counts = monthlyRenewalActivityEvidence.safeParse(task.monthlyRenewalActivity);
  if (
    !due ||
    task.status !== 'done' ||
    task.archivedAt ||
    !counts.success ||
    counts.data.occurrenceId !== task.externalEventId ||
    counts.data.recordedAt < due ||
    +counts.data.recordedAt !== +message.createdAt ||
    counts.data.messageId !== message.id ||
    counts.data.momentKey !== moment.momentKey ||
    counts.data.saved > maxRatingItems ||
    !Array.isArray(message.parts)
  )
    return [];
  const items = message.parts.find((part) => part?.type === RENEWAL_DIGEST_MESSAGE_PART)?.data
    ?.items;
  if (
    !Array.isArray(items) ||
    items.length !== counts.data.saved ||
    monthlyPublicationHash(moment.summary, items) !== counts.data.publicationHash
  )
    return [];
  const binding = decodeRecord<ScheduledCardRatings | undefined>(
    (await tx.get(store.doc('pulseCardRatings', message.id))).data(),
  );
  const cards = message.parts.filter((part) => part?.type === 'data-card');
  if (
    binding?.source !== 'monthly-renewal' ||
    binding.agentId !== task.agentId ||
    binding.taskId !== task.id ||
    binding.messageId !== message.id ||
    !(binding.deliveredAt instanceof Date) ||
    +binding.deliveredAt !== +message.createdAt ||
    !Array.isArray(binding.cards) ||
    binding.cards.length !== items.length ||
    cards.length !== items.length ||
    cards.some((part, index) => part.data?.id !== binding.cards[index]?.cardId)
  )
    return [];
  const live = await liveMonthlyRenewalRatings(tx, store, binding, message, task);
  return live.flatMap((row) => (row ? [row.cardId] : []));
}
