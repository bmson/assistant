import { createHash } from 'node:crypto';
import {
  briefingCostReadLimit,
  briefingMessageKey,
  type EveningWeatherEvidence,
  type EveningWeatherFence,
  eveningWeatherMomentKey,
  inactiveWeatherEvidence,
  type Records,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { readFirestoreHouseholdCalendarInTransaction } from './google-calendar-connections.js';
import { privacyErasureIsActive } from './privacy-erasure.js';
import { standaloneWeatherDay } from './saved-scheduled-card-receipts.js';
import { decodeRecord, type InstallationStore, proactiveMomentDocumentId } from './store.js';

export type EveningWeatherRatingProof = EveningWeatherEvidence & { rowRevision: string };
export type EveningWeatherRatingFence = EveningWeatherFence & { standaloneTask?: Records['tasks'] };

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function eveningWeatherRatingEnvelope(
  parts: readonly unknown[],
  taskId: string,
  messageId: string,
  agentId: string,
  deliveredAt: Date,
  standaloneTask?: Records['tasks'],
) {
  const prefix = `evening-look-ahead:combined:${agentId}:`;
  const day = standaloneTask
    ? standaloneWeatherDay(
        { id: messageId, parts, createdAt: deliveredAt },
        standaloneTask,
        agentId,
      )
    : messageId.startsWith(prefix) && messageId.slice(prefix.length);
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;

  const envelopes = parts.flatMap((part, index) => {
    const entry = object(part);
    const data = object(entry?.data);
    return entry?.type === 'data-card' &&
      data?.kind === 'briefing' &&
      data.id === `briefing-${taskId}`
      ? [{ index, data }]
      : [];
  });
  const [envelope] = envelopes;
  if (!envelope || envelopes.length !== 1 || !Array.isArray(envelope.data.sections)) return null;
  if (standaloneTask && (envelope.data.review != null || envelope.data.presentation != null))
    return null;
  // Bind dedicated rows to the exact task occurrence and envelope. Keep existing
  // combined review digests unchanged so their saved feedback remains readable.
  const context = standaloneTask
    ? [
        agentId,
        messageId,
        +deliveredAt,
        standaloneTask.externalEventId,
        envelope.data.timeZone,
        envelope.data.date,
      ]
    : [];
  const sections = envelope.data.sections.filter(
    (section) => section?.type === 'attention' && section.title === 'Weather impact tomorrow',
  );
  const items = sections[0]?.items;
  if (sections.length !== 1 || !Array.isArray(items) || items.length > briefingCostReadLimit)
    return null;

  const rows = items.flatMap((item: unknown) => {
    const row = object(item);
    const weather = object(row?.weatherImpact);
    const occurrence = weather?.occurrence;
    if (
      !row ||
      weather?.phase !== 'evening' ||
      typeof occurrence !== 'string' ||
      !/^[a-f0-9]{64}$/.test(occurrence) ||
      typeof row.title !== 'string' ||
      !row.title.trim()
    )
      return [];
    const rowRevision = createHash('sha256')
      .update(
        JSON.stringify([
          ...context,
          row.title,
          row.detail,
          row.meta,
          occurrence,
          weather.model,
          weather.timeZone,
          weather.intervalStart,
          weather.intervalEnd,
          weather.rainyMembers,
          weather.memberCount,
          weather.measurableRainMm,
          weather.thresholdPercent,
        ]),
      )
      .digest('hex');
    return [{ cardId: eveningWeatherMomentKey(day, occurrence), occurrence, rowRevision }];
  });
  if (
    rows.length !== items.length ||
    new Set(rows.map(({ occurrence }) => occurrence)).size !== rows.length
  )
    return null;
  return {
    index: envelope.index,
    day,
    timeZone: envelope.data.timeZone,
    marker: envelope.data.eveningWeatherRatingIds,
    rows,
  };
}

export function prepareEveningWeatherRatingCards(
  parts: readonly unknown[],
  taskId: string,
  messageId: string,
  agentId: string,
  fence: EveningWeatherRatingFence,
  deliveredAt: Date,
) {
  const envelope = eveningWeatherRatingEnvelope(
    parts,
    taskId,
    messageId,
    agentId,
    deliveredAt,
    fence.standaloneTask,
  );
  if (
    !envelope ||
    envelope.day !== fence.tomorrow ||
    (fence.standaloneTask && envelope.timeZone !== fence.timeZone)
  )
    return null;
  const cards = envelope.rows.flatMap(({ cardId, occurrence, rowRevision }) => {
    const matching = fence.evidence.filter((evidence) => evidence.occurrence === occurrence);
    const [proof] = matching;
    return proof &&
      matching.length === 1 &&
      fence.occurrences.includes(occurrence) &&
      +deliveredAt <= proof.forecastExpiresAt &&
      +deliveredAt < proof.eventStartsAt
      ? [{ cardId, eveningWeatherProof: { ...proof, rowRevision } }]
      : [];
  });
  if (
    fence.standaloneTask &&
    (cards.length !== envelope.rows.length || cards.length !== fence.occurrences.length)
  )
    return null;
  return { index: envelope.index, cards };
}

export function savedEveningWeatherRatingRows(
  message: Records['messages'],
  agentId: string,
  task: Records['tasks'],
  requireEveryRow = false,
) {
  if (!Array.isArray(message.parts) || !message.taskId) return [];
  const standaloneTask = message.id === briefingMessageKey(task.id) ? task : undefined;
  const envelope = eveningWeatherRatingEnvelope(
    message.parts,
    message.taskId,
    message.id,
    agentId,
    message.createdAt,
    standaloneTask,
  );
  if (!envelope) return [];
  const ids = envelope.marker;
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    (requireEveryRow && ids.length !== envelope.rows.length) ||
    ids.length > briefingCostReadLimit ||
    new Set(ids).size !== ids.length
  )
    return [];
  const rows = envelope.rows.filter(({ cardId }) => ids.includes(cardId));
  return rows.length === ids.length ? rows : [];
}

export async function liveEveningWeatherRatingKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  entries: readonly {
    row: ReturnType<typeof savedEveningWeatherRatingRows>[number];
    proof?: EveningWeatherRatingProof;
  }[],
) {
  const live = new Set<string>();
  const candidates = entries.flatMap(({ row, proof }) =>
    proof?.occurrence === row.occurrence &&
    proof.rowRevision === row.rowRevision &&
    typeof proof.venueId === 'string' &&
    proof.venueId &&
    typeof proof.venueRevision === 'string' &&
    Number.isFinite(proof.eventStartsAt) &&
    Number.isFinite(proof.forecastExpiresAt)
      ? [{ row, proof }]
      : [],
  );
  if (!candidates.length) return live;
  const erasure = await tx.get(store.doc('privacyErasureJobs', agentId));
  if (
    erasure.exists &&
    (erasure.get('agentId') !== agentId || privacyErasureIsActive(erasure.get('status')))
  )
    return live;

  const venueIds = [...new Set(candidates.map(({ proof }) => proof.venueId))];
  const receiptRefs = candidates.map(({ row }) =>
    store.doc('proactiveMoments', proactiveMomentDocumentId(agentId, row.cardId)),
  );
  const [{ base: calendar }, docs] = await Promise.all([
    readFirestoreHouseholdCalendarInTransaction(tx, store, agentId),
    tx.getAll(...venueIds.map((id) => store.doc('savedPlaces', id)), ...receiptRefs),
  ]);
  const activeVenues = new Map<string, string>();
  for (const [index, id] of venueIds.entries()) {
    const venue = docs[index];
    const revision = venue?.get('revision');
    if (
      venue?.get('id') === id &&
      venue.get('agentId') === agentId &&
      venue.get('details') != null &&
      typeof revision === 'string'
    )
      activeVenues.set(id, revision);
  }
  const inactive = new Set(
    inactiveWeatherEvidence(
      {
        occurrences: candidates.map(({ row }) => row.occurrence),
        evidence: candidates.map(({ proof }) => proof),
      },
      agentId,
      calendar,
      activeVenues,
      store.now(),
    ),
  );
  for (const [index, { row }] of candidates.entries()) {
    const receipt = decodeRecord<Records['proactiveMoments'] | undefined>(
      docs[venueIds.length + index]?.data(),
    );
    if (
      !inactive.has(row.occurrence) &&
      receipt &&
      receipt.id === receiptRefs[index]?.id &&
      receipt.agentId === agentId &&
      receipt.kind === 'weather-impact' &&
      receipt.momentKey === row.cardId &&
      receipt.messageId === message.id &&
      receipt.deliveredAt instanceof Date &&
      +receipt.deliveredAt === +message.createdAt
    )
      live.add(row.cardId);
  }
  return live;
}
