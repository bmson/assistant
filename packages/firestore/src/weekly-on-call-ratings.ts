import { createHash } from 'node:crypto';
import {
  isWeeklyReviewSchedule,
  type OnCallBinding,
  onCallBindingCurrent,
  type Records,
  weeklyLogisticsRows,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { readFirestoreHouseholdCalendarInTransaction } from './google-calendar-connections.js';
import { privacyErasureIsActive } from './privacy-erasure.js';
import { savedWeeklyLogisticsKeys } from './saved-scheduled-card-receipts.js';
import type { ScheduledCardRatings } from './scheduled-card-ratings.js';
import { weeklyLogisticsSection } from './school-lead-ratings.js';
import { decodeRecord, type InstallationStore } from './store.js';

export type WeeklyOnCallRatingPublication = {
  task: Records['tasks'];
  cardIds: readonly string[];
  binding: OnCallBinding;
  expiresAt: string;
};

function dutySection(parts: readonly unknown[], task: Records['tasks'], messageId: string) {
  const section = weeklyLogisticsSection(parts, task);
  const counts = section?.evidence.onCallCandidates;
  if (
    !section ||
    section.part.data?.presentation != null ||
    !counts ||
    counts.messageId !== messageId
  )
    return null;
  const selected = counts.produced - counts.capacityHeld;
  if (selected < 1) return null;
  // Every logistics item has a possible key. Only the publisher selects duty
  // rows, and only those rows get a corresponding on-call delivery receipt.
  const keys = weeklyLogisticsRows(parts, task.id).filter(({ kind, index }) => {
    const row = section.rows[index];
    return kind === 'weekly-on-call' && row?.weeklySchoolRatingId == null && row?.source == null;
  });
  const markers = section.sections.reduce(
    (total, entry) =>
      total +
      (Array.isArray(entry?.items)
        ? entry.items.filter((row) => row?.weeklyOnCallRatingId != null).length
        : 0),
    0,
  );
  const context = [
    messageId,
    section.evidence.scheduleId,
    section.part.data?.date,
    section.part.data?.timeZone,
    counts.produced,
    selected,
  ];
  return { ...section, keys, selected, markers, context };
}

// Retain no provider account, calendar identifier or shift contents in ratings.
// The opaque key already binds the task, section, position and displayed row.
function proof(binding: OnCallBinding, context: readonly unknown[], cardId: string) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        binding.ownerId,
        binding.connectionId,
        binding.accountSubject,
        binding.revision,
        binding.calendarId,
        ...context,
        cardId,
      ]),
    )
    .digest('hex');
}

export function prepareWeeklyOnCallRatings(
  agentId: string,
  messageId: string,
  parts: readonly unknown[],
  deliveredAt: Date,
  { task, binding, cardIds, expiresAt }: WeeklyOnCallRatingPublication,
) {
  if (
    task.agentId !== agentId ||
    binding.ownerId !== agentId ||
    !(Date.parse(expiresAt) > +deliveredAt)
  )
    return null;
  const section = dutySection(parts, task, messageId);
  if (!section || section.markers || !cardIds.length || cardIds.length > section.selected)
    return null;
  const designated = section.keys.filter(({ momentKey }) => cardIds.includes(momentKey));
  if (designated.length !== cardIds.length) return null;
  const byIndex = new Map(designated.map(({ index, momentKey }) => [index, momentKey]));
  const items = section.rows.map((item, index) => {
    const cardId = byIndex.get(index);
    return cardId ? { ...item, weeklyOnCallRatingId: cardId } : item;
  });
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
      cards: designated.map(({ momentKey: cardId }) => ({
        cardId,
        weeklyOnCallProof: proof(binding, section.context, cardId),
        verdict: null,
        revision: 0,
        operationId: null,
        ratedAt: null,
      })),
    } satisfies ScheduledCardRatings,
    parts: parts.map((part, index) =>
      index === section.partIndex
        ? { ...section.part, data: { ...section.part.data, sections } }
        : part,
    ),
  };
}

export function savedWeeklyOnCallRatingRows(
  parts: unknown,
  task: Records['tasks'],
  messageId: string,
) {
  if (!Array.isArray(parts)) return null;
  const section = dutySection(parts, task, messageId);
  if (!section?.markers || section.markers > section.selected) return null;
  const rows = section.keys.flatMap(({ index, momentKey, kind }) =>
    section.rows[index]?.weeklyOnCallRatingId === momentKey ? [{ cardId: momentKey, kind }] : [],
  );
  return rows.length === section.markers
    ? { rows, scheduleId: section.evidence.scheduleId, context: section.context }
    : null;
}

export async function liveWeeklyOnCallRatingKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  task: Records['tasks'],
  publication: NonNullable<ReturnType<typeof savedWeeklyOnCallRatingRows>>,
  ratings: ScheduledCardRatings,
) {
  const live = new Set<string>();
  if (task.status !== 'done') return live;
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
  // The short provider preview lifetime governs publication. Feedback on a
  // saved review needs the same current grant, not a new read of the rota.
  const { household: state } = await readFirestoreHouseholdCalendarInTransaction(
    tx,
    store,
    agentId,
  );
  const rota = state?.household?.choices.find(({ purpose }) => purpose === 'on_call');
  if (!state?.connection || !state.household || !rota) return live;
  const binding = {
    ownerId: agentId,
    connectionId: state.connection.id,
    accountSubject: state.connection.account.subject,
    revision: state.household.revision,
    calendarId: rota.id,
  };
  if (!onCallBindingCurrent(state, binding)) return live;
  const delivered = new Set(await savedWeeklyLogisticsKeys(tx, store, agentId, message, task.id));
  for (const { cardId } of publication.rows) {
    const card = ratings.cards.find((entry) => entry?.cardId === cardId);
    if (
      delivered.has(cardId) &&
      card?.weeklyOnCallProof === proof(binding, publication.context, cardId)
    )
      live.add(cardId);
  }
  return live;
}
