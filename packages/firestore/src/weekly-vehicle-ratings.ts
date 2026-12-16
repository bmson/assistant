import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { vehicleServicePreviewEnabled } from '@assistant/config';
import {
  isWeeklyReviewSchedule,
  isWeeklyVehicleServiceKey,
  type Records,
  savedWeeklyReviewEvidence,
  vehicleServiceCard,
  vehicleServiceKind,
  type WeeklyVehicleCandidate,
  weeklyVehicleCandidateLimit,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { privacyErasureIsActive } from './privacy-erasure.js';
import type { ScheduledCardRatings } from './scheduled-card-ratings.js';
import { decodeRecord, type InstallationStore, proactiveMomentDocumentId } from './store.js';
import {
  parseFirestoreVehicleCycles,
  readFirestoreVehicleSource,
} from './weekly-vehicle-sources.js';

export type WeeklyVehicleRatingPublication = {
  task: Records['tasks'];
  candidates: readonly WeeklyVehicleCandidate[];
};

// Recompute from the same eligible cycle at read time. Never store dealer
// links, mail identifiers or vehicle details in the feedback document.
function proof(
  task: Records['tasks'],
  conversationId: string,
  messageId: string,
  candidate: WeeklyVehicleCandidate,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        task.agentId,
        task.id,
        task.externalEventId,
        conversationId,
        messageId,
        vehicleServiceCard(candidate),
        candidate.key,
        candidate.sources.map(({ id, revision, validFrom }) => [id, revision, validFrom]),
      ]),
    )
    .digest('hex');
}

function markedCard(candidate: WeeklyVehicleCandidate) {
  const card = vehicleServiceCard(candidate);
  return { ...card, data: { ...card.data, pulseRatingAvailable: true } };
}

export function prepareWeeklyVehicleRatings(
  agentId: string,
  conversationId: string,
  messageId: string,
  parts: readonly unknown[],
  deliveredAt: Date,
  { task, candidates }: WeeklyVehicleRatingPublication,
) {
  const counts = savedWeeklyReviewEvidence(parts, task)?.vehicleCandidates;
  if (
    task.agentId !== agentId ||
    !counts ||
    counts.messageId !== messageId ||
    !candidates.length ||
    candidates.length !== counts.produced - counts.capacityHeld
  )
    return null;
  const marked = new Map<number, WeeklyVehicleCandidate>();
  const cards = candidates.map((candidate) => {
    const index = parts.findIndex((part) => isDeepStrictEqual(part, vehicleServiceCard(candidate)));
    if (index >= 0) marked.set(index, candidate);
    return {
      cardId: candidate.key,
      weeklyVehicleProof: proof(task, conversationId, messageId, candidate),
      verdict: null,
      revision: 0,
      operationId: null,
      ratedAt: null,
    };
  });
  if (marked.size !== cards.length) return null;
  return {
    binding: {
      source: 'weekly-review',
      agentId,
      taskId: task.id,
      messageId,
      deliveredAt,
      cards,
    } satisfies ScheduledCardRatings,
    parts: parts.map((part, index) => {
      const candidate = marked.get(index);
      return candidate ? markedCard(candidate) : part;
    }),
  };
}

// Use the private list for alignment even when one saved vehicle card has
// changed. A missing vehicle source cannot disable unrelated weekly controls.
export function weeklyVehicleRatingRows(binding: ScheduledCardRatings) {
  if (binding.source !== 'weekly-review') return [];
  return binding.cards.flatMap((row) =>
    isWeeklyVehicleServiceKey(row?.cardId)
      ? [{ cardId: row.cardId, kind: vehicleServiceKind, weeklyVehicle: true as const }]
      : [],
  );
}

export async function liveWeeklyVehicleRatingKeys(
  tx: Transaction,
  store: InstallationStore,
  binding: ScheduledCardRatings,
  message: Records['messages'],
  task: Records['tasks'],
  requestedCardId?: string,
) {
  const live = new Set<string>();
  if (
    !vehicleServicePreviewEnabled() ||
    task.status !== 'done' ||
    task.archivedAt ||
    task.parentTaskId ||
    !Array.isArray(message.parts)
  )
    return live;
  const evidence = savedWeeklyReviewEvidence(message.parts, task);
  const counts = evidence?.vehicleCandidates;
  if (!evidence || !counts || counts.messageId !== message.id) return live;
  const cards = binding.cards.filter((card) => isWeeklyVehicleServiceKey(card?.cardId));
  if (
    cards.length !== counts.produced - counts.capacityHeld ||
    new Set(cards.map((card) => card.cardId)).size !== cards.length
  )
    return live;
  const agentId = task.agentId;
  const [scheduleDoc, privacy] = await tx.getAll(
    store.doc('schedules', evidence.scheduleId),
    store.doc('privacyErasureJobs', agentId),
  );
  const schedule = decodeRecord<Records['schedules'] | undefined>(scheduleDoc?.data());
  if (
    schedule?.id !== evidence.scheduleId ||
    schedule.agentId !== agentId ||
    schedule.enabled !== true ||
    !isWeeklyReviewSchedule(schedule) ||
    (privacy?.exists &&
      (privacy.get('agentId') !== agentId || privacyErasureIsActive(privacy.get('status'))))
  )
    return live;
  const signals = await tx.get(
    store
      .collection('signals')
      .where('agentId', '==', agentId)
      .where('kind', '==', vehicleServiceKind)
      .where('at', '<=', store.now().toISOString())
      .limit(weeklyVehicleCandidateLimit + 1),
  );
  if (signals.size > weeklyVehicleCandidateLimit) return live;
  const current = parseFirestoreVehicleCycles(signals.docs);
  if (!current) return live;
  const parts = message.parts;
  await Promise.all(
    cards.map(async ({ cardId, weeklyVehicleProof }) => {
      if (requestedCardId && requestedCardId !== cardId) return;
      const candidate = current.candidates.find((row) => row.key === cardId);
      if (
        !candidate ||
        proof(task, message.conversationId, message.id, candidate) !== weeklyVehicleProof ||
        !parts.some((part) => isDeepStrictEqual(part, markedCard(candidate)))
      )
        return;
      const id = proactiveMomentDocumentId(agentId, cardId);
      const receipt = decodeRecord<Records['proactiveMoments'] | undefined>(
        (await tx.get(store.doc('proactiveMoments', id))).data(),
      );
      if (
        receipt?.id !== id ||
        receipt.agentId !== agentId ||
        receipt.momentKey !== cardId ||
        receipt.kind !== vehicleServiceKind ||
        receipt.messageId !== message.id ||
        !(receipt.deliveredAt instanceof Date) ||
        +receipt.deliveredAt !== +message.createdAt
      )
        return;
      if (
        (
          await Promise.all(
            candidate.sources.map((source) => readFirestoreVehicleSource(store, tx, source)),
          )
        ).every(Boolean)
      )
        live.add(cardId);
    }),
  );
  return live;
}
