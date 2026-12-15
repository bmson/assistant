import {
  isWeeklyReviewSchedule,
  type Records,
  savedWeeklyReviewEvidence,
  shippingLeadRevision,
  upcomingBirthdayShipping,
  weeklyBirthdayShippingItem,
  weeklyBirthdayShippingReceipt,
  weeklyLogisticsRows,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { privacyErasureIsActive } from './privacy-erasure.js';
import { savedWeeklyLogisticsKeys } from './saved-scheduled-card-receipts.js';
import type { ScheduledCardRatings } from './scheduled-card-ratings.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

const shippingTitle = 'Birthday shipping';
type ShippingRow = {
  title?: string;
  weeklyBirthdayShippingRatingId?: unknown;
  source?: {
    kind?: unknown;
    key?: unknown;
    occasionId?: unknown;
    occurrence?: unknown;
    due?: unknown;
  };
};
type ShippingSection = { title?: unknown; type?: unknown; items?: ShippingRow[] };
type ShippingPart = {
  type?: unknown;
  data?: { kind?: unknown; id?: unknown; sections?: ShippingSection[] };
};

function shippingSection(parts: readonly unknown[], task: Records['tasks']) {
  if (task.parentTaskId || task.conversationId) return null;
  const evidence = savedWeeklyReviewEvidence(parts, task);
  if (evidence?.kind !== 'weekly-review') return null;
  const partIndex = (parts as (ShippingPart | null)[]).findIndex(
    (part) =>
      part?.type === 'data-card' &&
      part.data?.kind === 'briefing' &&
      part.data.id === evidence.publicationKey,
  );
  const part = (parts as (ShippingPart | null)[])[partIndex];
  const sections = part?.data?.sections;
  if (!Array.isArray(sections)) return null;
  const sectionIndex = sections.findIndex(
    (section) => section?.type === 'upcoming' && section.title === shippingTitle,
  );
  const items = sections[sectionIndex]?.items;
  if (!Array.isArray(items)) return null;
  const keys = weeklyLogisticsRows(parts, task.id).filter(
    ({ kind }) => kind === 'weekly-birthday-shipping',
  );
  return keys.length > 0 && keys.length === items.length
    ? { evidence, part, partIndex, sections, sectionIndex, items, keys }
    : null;
}

export function prepareWeeklyBirthdayShippingRatings(
  agentId: string,
  messageId: string,
  parts: readonly unknown[],
  deliveredAt: Date,
  {
    task,
    sourceRevisions,
  }: {
    task: Records['tasks'];
    sourceRevisions: ReadonlyMap<string, string>;
  },
) {
  if (task.agentId !== agentId) return null;
  const section = shippingSection(parts, task);
  if (!section) return null;
  const cards: ScheduledCardRatings['cards'] = section.keys.flatMap(({ momentKey, index }) => {
    const occasionId = section.items[index]?.source?.occasionId;
    const revision = typeof occasionId === 'string' ? sourceRevisions.get(occasionId) : undefined;
    return revision
      ? [
          {
            cardId: momentKey,
            verdict: null,
            revision: 0,
            operationId: null,
            ratedAt: null,
            weeklyBirthdayShippingRevision: revision,
          },
        ]
      : [];
  });
  if (cards.length !== section.keys.length) return null;
  const items = section.items.map((row, index) => ({
    ...row,
    weeklyBirthdayShippingRatingId: cards[index]?.cardId,
  }));
  const sections = section.sections.map((row, index) =>
    index === section.sectionIndex ? { ...row, items } : row,
  );
  return {
    binding: {
      source: 'weekly-review',
      agentId,
      messageId,
      taskId: task.id,
      deliveredAt,
      cards,
    } satisfies ScheduledCardRatings,
    parts: parts.map((part, index) =>
      index === section.partIndex
        ? { ...section.part, data: { ...section.part?.data, sections } }
        : part,
    ),
  };
}

export function savedWeeklyBirthdayShippingRatingRows(parts: unknown, task: Records['tasks']) {
  if (!Array.isArray(parts)) return null;
  const section = shippingSection(parts, task);
  if (!section) return null;
  const markers = section.sections.flatMap((row) =>
    Array.isArray(row?.items)
      ? row.items.filter((item) => item?.weeklyBirthdayShippingRatingId != null)
      : [],
  );
  if (
    markers.length !== section.keys.length ||
    section.keys.some(
      ({ index, momentKey }) => section.items[index]?.weeklyBirthdayShippingRatingId !== momentKey,
    )
  )
    return null;
  return {
    scheduleId: section.evidence.scheduleId,
    rows: section.keys.map(({ kind, index, momentKey }) => ({
      cardId: momentKey,
      kind,
      title: section.items[index]?.title,
      source: section.items[index]?.source,
    })),
  };
}

export async function liveWeeklyBirthdayShippingRatings(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  task: Records['tasks'],
  publication: NonNullable<ReturnType<typeof savedWeeklyBirthdayShippingRatingRows>>,
  binding: ScheduledCardRatings,
) {
  const [scheduleDoc, privacy] = await tx.getAll(
    store.doc('schedules', publication.scheduleId),
    store.doc('privacyErasureJobs', agentId),
  );
  const schedule = decodeRecord<Records['schedules'] | undefined>(scheduleDoc?.data());
  if (
    schedule?.id !== publication.scheduleId ||
    schedule.agentId !== agentId ||
    schedule.enabled !== true ||
    !isWeeklyReviewSchedule(schedule) ||
    (privacy?.exists &&
      (privacy.get('agentId') !== agentId || privacyErasureIsActive(privacy.get('status'))))
  )
    return new Set<string>();
  const delivered = new Set(await savedWeeklyLogisticsKeys(tx, store, agentId, message, task.id));
  const current = await Promise.all(
    publication.rows.map(async ({ cardId, title, source }) => {
      const revision = binding.cards.find(
        (card) => card?.cardId === cardId,
      )?.weeklyBirthdayShippingRevision;
      if (
        !delivered.has(cardId) ||
        !revision ||
        source?.kind !== 'gift-ship-by' ||
        typeof source.occasionId !== 'string' ||
        typeof source.due !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/u.test(source.due) ||
        typeof source.key !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(source.key)
      )
        return null;
      const receiptName = weeklyBirthdayShippingReceipt(agentId, source.key);
      const [occasion, receipt] = await tx.getAll(
        store.doc('occasions', source.occasionId),
        store.doc('maintenanceCursors', receiptName),
      );
      const receiptAt = decodeRecord<Date | undefined>(receipt?.get('updatedAt'));
      const contactId = occasion?.get('contactId');
      if (
        occasion?.get('id') !== source.occasionId ||
        occasion.get('agentId') !== agentId ||
        typeof contactId !== 'string' ||
        !contactId ||
        receipt?.get('name') !== receiptName ||
        receipt.get('cursor') !== message.id ||
        !(receiptAt instanceof Date) ||
        +receiptAt !== +message.createdAt
      )
        return null;
      const [contact, birthdays] = await Promise.all([
        tx.get(store.doc('contacts', contactId)),
        tx.get(
          store
            .collection('occasions')
            .where('agentId', '==', agentId)
            .where('contactId', '==', contactId)
            .where('kind', '==', 'birthday')
            .where('quarantined', '==', false)
            .limit(65),
        ),
      ]);
      const name = contact.get('name');
      if (
        contact.get('id') !== contactId ||
        (contact.get('agentId') !== undefined && contact.get('agentId') !== agentId) ||
        typeof name !== 'string' ||
        !name.trim() ||
        birthdays.size > 64
      )
        return null;
      const candidates = birthdays.docs.flatMap((doc) => {
        const row = decodeRecord<Records['occasions']>(doc.data());
        return typeof row.id === 'string' && doc.id === documentKey(row.id) ? [row] : [];
      });
      const exact = candidates.find(({ id }) => id === source.occasionId);
      if (!exact || shippingLeadRevision(exact) !== revision) return null;
      const match = upcomingBirthdayShipping(candidates, source.due, source.due).find(
        (row) => row.occasionId === source.occasionId && row.occurrence === source.occurrence,
      );
      if (!match) return null;
      const expected = weeklyBirthdayShippingItem(name, match);
      return expected.key === source.key && expected.title === title ? cardId : null;
    }),
  );
  return new Set(current.filter((key) => key !== null));
}
