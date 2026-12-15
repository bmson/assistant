import { createHash } from 'node:crypto';
import {
  isWeeklyReviewSchedule,
  ownerLocalDay,
  type Records,
  savedWeeklyReviewEvidence,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { readFirestoreHouseholdCalendarInTransaction } from './google-calendar-connections.js';
import { privacyErasureIsActive } from './privacy-erasure.js';
import { savedWeeklyLogisticsKeys } from './saved-scheduled-card-receipts.js';
import type { ScheduledCardRatings } from './scheduled-card-ratings.js';
import { decodeRecord, type InstallationStore } from './store.js';

export type WeeklyHolidayShippingRatingPublication = {
  task: Records['tasks'];
  connection: string;
  revision: string;
  cardId: string;
};

type ShippingEvent = { calendarId: string; eventId: string; start: string };
type HolidayRow = {
  source?: { kind?: unknown; holiday?: unknown; cutoff?: unknown };
  weeklyHolidayShippingRatingId?: unknown;
  weeklyBirthdayShippingRatingId?: unknown;
  weeklyOnCallRatingId?: unknown;
  weeklySchoolRatingId?: unknown;
  weeklyRenewalRatingId?: unknown;
};
type HolidayPart = {
  type?: unknown;
  data?: {
    kind?: unknown;
    id?: unknown;
    date?: unknown;
    timeZone?: unknown;
    sections?: { type?: unknown; title?: unknown; items?: HolidayRow[] }[];
  };
};

function shippingEvent(value: unknown): value is ShippingEvent {
  const event = value as Partial<ShippingEvent> | null;
  return (
    typeof event?.calendarId === 'string' &&
    !!event.calendarId.trim() &&
    typeof event.eventId === 'string' &&
    !!event.eventId.trim() &&
    typeof event.start === 'string'
  );
}

function holidaySection(parts: readonly unknown[], task: Records['tasks'], messageId: string) {
  if (task.parentTaskId || task.conversationId) return null;
  // This witness recomputes the key from the sole Holiday shipping row, including
  // both event identities, their times, the rendered title and the detail.
  const evidence = savedWeeklyReviewEvidence(parts, task);
  const witness = evidence?.holidayShippingCandidates;
  if (evidence?.kind !== 'weekly-review' || !witness || witness.messageId !== messageId)
    return null;
  const cards = parts as readonly (HolidayPart | null)[];
  const partIndex = cards.findIndex(
    (part) =>
      part?.type === 'data-card' &&
      part.data?.kind === 'briefing' &&
      part.data.id === evidence.publicationKey,
  );
  const part = cards[partIndex];
  const sections = part?.data?.sections;
  const timeZone = part?.data?.timeZone;
  if (!part || !Array.isArray(sections) || typeof timeZone !== 'string') return null;
  const sectionIndex = sections.findIndex(
    (section) => section?.type === 'upcoming' && section.title === 'Holiday shipping',
  );
  const row = sections[sectionIndex]?.items?.[0];
  const source = row?.source;
  if (
    !row ||
    row.weeklyBirthdayShippingRatingId != null ||
    row.weeklyOnCallRatingId != null ||
    row.weeklySchoolRatingId != null ||
    row.weeklyRenewalRatingId != null ||
    source?.kind !== 'holiday-shipping' ||
    !shippingEvent(source.holiday) ||
    !shippingEvent(source.cutoff) ||
    source.holiday.calendarId === source.cutoff.calendarId
  )
    return null;
  const markers = sections.flatMap((section) =>
    Array.isArray(section?.items)
      ? section.items.filter((item) => item?.weeklyHolidayShippingRatingId != null)
      : [],
  );
  const context = [
    task.agentId,
    messageId,
    task.externalEventId,
    part.data?.date,
    timeZone,
    witness.momentKey,
  ];
  return {
    part,
    partIndex,
    sections,
    sectionIndex,
    row,
    markers,
    timeZone,
    context,
    scheduleId: evidence.scheduleId,
    cardId: witness.momentKey,
    holiday: source.holiday,
    cutoff: source.cutoff,
  };
}

// The rating retains no Calendar identifiers, event data or account details.
function proof(connection: string, revision: string, context: readonly unknown[], at: Date) {
  return createHash('sha256')
    .update(JSON.stringify([connection, revision, ...context, +at]))
    .digest('hex');
}

export function prepareWeeklyHolidayShippingRatings(
  agentId: string,
  messageId: string,
  parts: readonly unknown[],
  deliveredAt: Date,
  { task, connection, revision, cardId }: WeeklyHolidayShippingRatingPublication,
) {
  if (task.agentId !== agentId || !connection || !revision || !Number.isFinite(+deliveredAt))
    return null;
  const section = holidaySection(parts, task, messageId);
  if (!section || section.markers.length || section.cardId !== cardId) return null;
  const { timeZone, holiday, cutoff } = section;
  const leadDay = ownerLocalDay(timeZone, deliveredAt);
  const cutoffAt = new Date(cutoff.start);
  if (
    holiday.start !== new Date(Date.parse(leadDay) + 21 * 86_400_000).toISOString().slice(0, 10) ||
    !/(?:Z|[+-]\d{2}:\d{2})$/u.test(cutoff.start) ||
    !(cutoffAt > deliveredAt) ||
    ownerLocalDay(timeZone, cutoffAt) >= holiday.start
  )
    return null;
  const items = [{ ...section.row, weeklyHolidayShippingRatingId: cardId }];
  const sections = section.sections.map((entry, index) =>
    index === section.sectionIndex ? { ...entry, items } : entry,
  );
  return {
    binding: {
      source: 'weekly-review',
      agentId,
      messageId,
      taskId: task.id,
      deliveredAt,
      cards: [
        {
          cardId,
          weeklyHolidayShippingProof: proof(connection, revision, section.context, deliveredAt),
          verdict: null,
          revision: 0,
          operationId: null,
          ratedAt: null,
        },
      ],
    } satisfies ScheduledCardRatings,
    parts: parts.map((part, index) =>
      index === section.partIndex
        ? { ...section.part, data: { ...section.part.data, sections } }
        : part,
    ),
  };
}

export function savedWeeklyHolidayShippingRatingRows(
  parts: unknown,
  task: Records['tasks'],
  messageId: string,
) {
  if (!Array.isArray(parts)) return null;
  const section = holidaySection(parts, task, messageId);
  if (
    !section ||
    section.markers.length !== 1 ||
    section.row.weeklyHolidayShippingRatingId !== section.cardId
  )
    return null;
  return {
    scheduleId: section.scheduleId,
    rows: [{ cardId: section.cardId, kind: 'weekly-holiday-shipping' as const }],
    context: section.context,
    holidayCalendar: section.holiday.calendarId,
    cutoffCalendar: section.cutoff.calendarId,
  };
}

export async function liveWeeklyHolidayShippingRatingKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  task: Records['tasks'],
  publication: NonNullable<ReturnType<typeof savedWeeklyHolidayShippingRatingRows>>,
  ratings: ScheduledCardRatings,
) {
  const live = new Set<string>();
  const cardId = publication.rows[0]?.cardId;
  if (!cardId || task.status !== 'done' || task.agentId !== agentId) return live;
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
    return live;
  // Match the base selection used by the publisher. The cutoff governs delivery,
  // not when a reader can rate a previously delivered lead.
  const { base } = await readFirestoreHouseholdCalendarInTransaction(tx, store, agentId);
  const choices = base?.household?.choices;
  if (
    base?.ownerId !== agentId ||
    base.connection?.status !== 'connected' ||
    !base.household ||
    !choices?.some(
      ({ id, purpose }) => id === publication.holidayCalendar && purpose === 'holidays',
    ) ||
    !choices.some(({ id, purpose }) => id === publication.cutoffCalendar && purpose === 'household')
  )
    return live;
  const cards = ratings.cards.filter((card) => card?.cardId === cardId);
  if (
    cards.length === 1 &&
    cards[0]?.weeklyHolidayShippingProof ===
      proof(base.connection.id, base.household.revision, publication.context, message.createdAt) &&
    (await savedWeeklyLogisticsKeys(tx, store, agentId, message, task.id)).includes(cardId)
  )
    live.add(cardId);
  return live;
}
