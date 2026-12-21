import { createHash } from 'node:crypto';
import {
  isWeeklyReviewSchedule,
  type Records,
  weeklyLogisticsKindForKey,
} from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { validNoticeVote } from './curiosity-rating.js';
import { readFirestoreHouseholdCalendarInTransaction } from './google-calendar-connections.js';
import { privacyErasureGeneration } from './privacy-erasure.js';
import type { ScheduledCardRatings } from './scheduled-card-ratings.js';
import { weeklyLogisticsSection } from './school-lead-ratings.js';
import { decodeRecord, type InstallationStore } from './store.js';

export type WeeklyConflictRatingPublication = {
  task: Records['tasks'];
  connectionId: string;
  revision: string;
  privacy: DocumentSnapshot;
};

function conflictSection(
  parts: readonly unknown[],
  task: Records['tasks'],
  messageId: string,
  saved: boolean,
) {
  const section = weeklyLogisticsSection(parts, task);
  const counts = section?.evidence.conflictCandidates;
  if (!section || !counts || counts.messageId !== messageId || !counts.keys.length) return null;
  const marked = section.sections.flatMap((entry) =>
    Array.isArray(entry?.items)
      ? entry.items.filter((row) => row?.weeklyConflictRatingId != null)
      : [],
  );
  if (marked.length !== (saved ? counts.keys.length : 0)) return null;
  for (const [position, index] of counts.indices.entries()) {
    const row = section.rows[index];
    if (
      !row ||
      typeof row.detail !== 'string' ||
      !row.detail.trim() ||
      Object.keys(row).some(
        (field) => field !== 'title' && field !== 'detail' && field !== 'weeklyConflictRatingId',
      ) ||
      (saved && row.weeklyConflictRatingId !== counts.keys[position])
    )
      return null;
  }
  return { ...section, counts };
}

// The next Sunday replaces the capacity cursor. Bind feedback to the original
// saved rows and selection at publication, so the later review cannot relabel it.
function proof(
  section: NonNullable<ReturnType<typeof conflictSection>>,
  task: Records['tasks'],
  conversationId: string,
  at: Date,
  connectionId: string,
  revision: string,
  generation: string | null,
  key: string,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        task.agentId,
        task.id,
        task.externalEventId,
        conversationId,
        section.counts.messageId,
        +at,
        section.evidence.scheduleId,
        section.part.data?.timeZone,
        section.part.data?.date,
        section.counts.section,
        section.counts.keys,
        section.counts.produced,
        connectionId,
        revision,
        generation,
        key,
      ]),
    )
    .digest('hex');
}

export function prepareWeeklyConflictRatings(
  agentId: string,
  conversationId: string,
  messageId: string,
  parts: readonly unknown[],
  deliveredAt: Date,
  { task, connectionId, revision, privacy }: WeeklyConflictRatingPublication,
) {
  if (task.agentId !== agentId || !connectionId || !revision) return null;
  const section = conflictSection(parts, task, messageId, false);
  if (!section) return null;
  const generation = privacyErasureGeneration(privacy, agentId);
  const ids = new Map(section.counts.indices.map((index, i) => [index, section.counts.keys[i]]));
  const items = section.rows.map((row, index) =>
    ids.has(index) ? { ...row, weeklyConflictRatingId: ids.get(index) } : row,
  );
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
      cards: section.counts.keys.map((cardId) => ({
        cardId,
        weeklyConflictProof: proof(
          section,
          task,
          conversationId,
          deliveredAt,
          connectionId,
          revision,
          generation,
          cardId,
        ),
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

export function weeklyConflictRatingRows(binding: ScheduledCardRatings) {
  if (binding.source !== 'weekly-review') return [];
  return binding.cards.flatMap((card) =>
    typeof card?.cardId === 'string' &&
    weeklyLogisticsKindForKey(card.cardId) === 'weekly-calendar-conflict'
      ? [
          {
            cardId: card.cardId,
            kind: 'weekly-calendar-conflict' as const,
            weeklyConflict: true as const,
          },
        ]
      : [],
  );
}

export async function liveWeeklyConflictRatingKeys(
  tx: Transaction,
  store: InstallationStore,
  binding: ScheduledCardRatings,
  message: Records['messages'],
  task: Records['tasks'],
) {
  const live = new Set<string>();
  if (task.status !== 'done' || task.archivedAt || !Array.isArray(message.parts)) return live;
  const section = conflictSection(message.parts, task, message.id, true);
  if (!section) return live;
  const keys = weeklyConflictRatingRows(binding);
  if (
    keys.length !== section.counts.keys.length ||
    keys.some(({ cardId }, i) => cardId !== section.counts.keys[i])
  )
    return live;
  const agentId = task.agentId;
  const [scheduleDoc, privacy, chat] = await tx.getAll(
    store.doc('schedules', section.evidence.scheduleId),
    store.doc('privacyErasureJobs', agentId),
    store.doc('conversations', message.conversationId),
  );
  const schedule = decodeRecord<Records['schedules'] | undefined>(scheduleDoc?.data());
  if (
    !privacy ||
    schedule?.id !== section.evidence.scheduleId ||
    schedule.agentId !== agentId ||
    schedule.enabled !== true ||
    !isWeeklyReviewSchedule(schedule) ||
    chat?.get('agentId') !== agentId ||
    chat.get('id') !== message.conversationId ||
    chat.get('channel') !== 'chat' ||
    chat.get('archivedAt')
  )
    return live;
  const generation = privacyErasureGeneration(privacy, agentId);
  const { base } = await readFirestoreHouseholdCalendarInTransaction(tx, store, agentId);
  if (base?.ownerId !== agentId || base.connection?.status !== 'connected' || !base.household)
    return live;
  for (const { cardId } of keys) {
    const card = binding.cards.find((entry) => entry?.cardId === cardId);
    if (
      card?.weeklyConflictProof ===
        proof(
          section,
          task,
          message.conversationId,
          message.createdAt,
          base.connection.id,
          base.household.revision,
          generation,
          cardId,
        ) &&
      validNoticeVote({ ...card, deliveredAt: message.createdAt })
    )
      live.add(cardId);
  }
  return live;
}
