import {
  briefingCostReadLimit,
  briefingMessageKey,
  eveningWeatherMomentKey,
  isWeeklyVehicleServiceKey,
  nextCivilDay,
  ownerLocalDay,
  type Records,
  sameEveningWeatherTask,
  savedEveningWeatherOccurrences,
  scheduledRatingCards,
  vehicleServiceKind,
  weeklyLogisticsRows,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import {
  decodeRecord,
  documentKey,
  type InstallationStore,
  proactiveMomentDocumentId,
} from './store.js';

/** Use the same canonical dedicated task and local day for delivery and feedback. */
export function standaloneWeatherDay(
  message: Pick<Records['messages'], 'id' | 'parts' | 'createdAt'>,
  task: Records['tasks'],
  agentId: string,
): string | null {
  if (message.id !== briefingMessageKey(task.id) || !(message.createdAt instanceof Date))
    return null;
  const scheduleId = (task.trigger as { payload?: { scheduleId?: unknown } } | null)?.payload
    ?.scheduleId;
  if (typeof scheduleId !== 'string' || !scheduleId) return null;

  // The dedicated writer appends just the weather envelope after optional plain text.
  const parts = message.parts;
  if (!Array.isArray(parts)) return null;
  const offset = parts[0]?.type === 'text' ? 1 : 0;
  const envelope = parts[offset];
  if (
    parts.length !== offset + 1 ||
    envelope?.type !== 'data-card' ||
    envelope.data?.kind !== 'briefing' ||
    envelope.data.id !== `briefing-${task.id}` ||
    typeof envelope.data.timeZone !== 'string' ||
    envelope.data.sections?.length !== 1
  )
    return null;
  const timeZone = envelope.data.timeZone;
  try {
    const tomorrow = nextCivilDay(ownerLocalDay(timeZone, message.createdAt));
    return sameEveningWeatherTask(
      task,
      agentId,
      { weatherScheduleId: scheduleId, timeZone, tomorrow },
      message.createdAt,
    )
      ? tomorrow
      : null;
  } catch {
    return null;
  }
}

export async function savedEveningWeatherKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  taskId: string,
  day: string,
  binding: 'allow-legacy' | 'exact',
) {
  if (!(message.createdAt instanceof Date)) return [];
  const keys = savedEveningWeatherOccurrences(taskId, message)
    .filter((occurrence) => /^[a-f0-9]{64}$/.test(occurrence))
    .map((occurrence) => eveningWeatherMomentKey(day, occurrence));
  if (keys.length > briefingCostReadLimit)
    throw new Error('Evening weather receipt read exceeded its bound');
  if (!keys.length) return [];

  const refs = keys.map((key) =>
    store.doc('proactiveMoments', proactiveMomentDocumentId(agentId, key)),
  );
  const snapshots = await tx.getAll(...refs);
  return keys.filter((key, index) => {
    const snapshot = snapshots[index];
    const receipt = decodeRecord<Records['proactiveMoments'] | undefined>(snapshot?.data());
    if (!snapshot?.exists || !receipt) return false;
    const id = proactiveMomentDocumentId(agentId, key);
    return (
      snapshot.id === documentKey(id) &&
      (receipt.id === snapshot.id || receipt.id === id) &&
      receipt.agentId === agentId &&
      receipt.kind === 'weather-impact' &&
      receipt.momentKey === key &&
      (receipt.messageId === message.id ||
        (binding === 'allow-legacy' && receipt.messageId == null)) &&
      receipt.deliveredAt instanceof Date &&
      +receipt.deliveredAt === +message.createdAt
    );
  });
}

type WeeklyConflictCounts = { produced: number; section: string; keys: readonly string[] };

function matchesWeeklyDecision(
  value: unknown,
  week: string,
  messageId: string,
  conflicts?: WeeklyConflictCounts,
): boolean {
  if (typeof value !== 'string') return false;
  try {
    const decision = JSON.parse(value) as {
      week?: unknown;
      messageId?: unknown;
      conflictCounts?: { produced?: unknown; section?: unknown; keys?: unknown };
    } | null;
    const keys = decision?.conflictCounts?.keys;
    return (
      decision?.week === week &&
      decision.messageId === messageId &&
      (!conflicts ||
        (decision.conflictCounts?.produced === conflicts.produced &&
          decision.conflictCounts.section === conflicts.section &&
          Array.isArray(keys) &&
          keys.length === conflicts.keys.length &&
          conflicts.keys.every((key, index) => keys[index] === key)))
    );
  } catch {
    return false;
  }
}

export async function matchesSavedWeeklyDecision(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  publicationKey: string,
  conflicts?: WeeklyConflictCounts,
) {
  const name = `weekly-review-v1:${agentId}`;
  const cursor = await tx.get(store.doc('maintenanceCursors', name));
  const decision = decodeRecord<Records['maintenanceCursors'] | undefined>(cursor.data());
  return (
    decision?.name === name &&
    decision.updatedAt instanceof Date &&
    +decision.updatedAt === +message.createdAt &&
    matchesWeeklyDecision(decision.cursor, publicationKey.slice(-10), message.id, conflicts)
  );
}

/** Vehicle-only reviews still carry the ordinary Weekly Review publication witness. */
export async function savedWeeklyVehicleServiceReceipts(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  publicationKey: string,
) {
  const empty = { keys: [], exact: false };
  if (!Array.isArray(message.parts) || !(message.createdAt instanceof Date)) return empty;
  const cards = message.parts.filter(
    (part) => part?.type === 'data-card' && isWeeklyVehicleServiceKey(part.data?.id),
  );
  if (!cards.length || cards.length > briefingCostReadLimit) return empty;
  const keys = cards.flatMap(({ data }) =>
    data.kind === 'status' &&
    typeof data.title === 'string' &&
    data.title.trim() &&
    cards.filter((part) => part.data.id === data.id).length === 1
      ? [data.id as string]
      : [],
  );
  if (!keys.length) return empty;
  const ids = keys.map((key) => proactiveMomentDocumentId(agentId, key));
  const snapshots = await tx.getAll(...ids.map((id) => store.doc('proactiveMoments', id)));
  const receipts = snapshots.map((snapshot) =>
    decodeRecord<Records['proactiveMoments'] | undefined>(snapshot.data()),
  );
  const legacy = receipts.some((receipt) => receipt && receipt.messageId === undefined);
  const legacyCursorMatches =
    legacy && (await matchesSavedWeeklyDecision(tx, store, agentId, message, publicationKey));
  const delivered = keys.filter((key, index) => {
    const receipt = receipts[index];
    return (
      !!receipt &&
      receipt.id === ids[index] &&
      receipt.agentId === agentId &&
      receipt.kind === vehicleServiceKind &&
      receipt.momentKey === key &&
      receipt.deliveredAt instanceof Date &&
      +receipt.deliveredAt === +message.createdAt &&
      (receipt.messageId === message.id || (receipt.messageId === undefined && legacyCursorMatches))
    );
  });
  // The cursor fallback preserves historical delivery and cost attribution.
  // A new capacity count requires an exact receipt for every selected card.
  return { keys: delivered, exact: !legacy && delivered.length === cards.length };
}

/** Each published logistics row has a separate, opaque receipt tied to this message. */
export async function savedWeeklyLogisticsKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  taskId: string,
) {
  if (!(message.createdAt instanceof Date)) return [];
  const rows = weeklyLogisticsRows(message.parts, taskId);
  if (!rows.length) return [];
  const ids = rows.map(({ momentKey }) => proactiveMomentDocumentId(agentId, momentKey));
  const receipts = await tx.getAll(...ids.map((id) => store.doc('proactiveMoments', id)));
  return rows.flatMap(({ kind, momentKey }, index) => {
    const receipt = decodeRecord<Records['proactiveMoments'] | undefined>(receipts[index]?.data());
    return receipt?.id === ids[index] &&
      receipt?.agentId === agentId &&
      receipt.kind === kind &&
      receipt.momentKey === momentKey &&
      receipt.messageId === message.id &&
      receipt.deliveredAt instanceof Date &&
      +receipt.deliveredAt === +message.createdAt
      ? [momentKey]
      : [];
  });
}

/** Travel feedback is attached to one confirmed combined Evening publication. */
export async function savedEveningConferenceKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  task: Records['tasks'],
  publicationKey: string,
) {
  if (message.id !== publicationKey || !(message.createdAt instanceof Date)) return [];
  const selected = scheduledRatingCards('evening-look-ahead', message.parts, task.id).filter(
    ({ kind }) => kind === 'conference-heads-up',
  );
  const card = selected[0];
  if (!card?.available || selected.length !== 1) return [];
  const snapshot = await tx.get(store.doc('pulseCardRatings', message.id));
  const binding = decodeRecord<
    | {
        source?: string;
        agentId?: string;
        taskId?: string;
        messageId?: string;
        deliveredAt?: Date;
        cards?: { cardId?: unknown; eveningTravelGrantId?: unknown }[];
      }
    | undefined
  >(snapshot.data());
  if (
    binding?.source !== 'evening-look-ahead' ||
    binding.agentId !== agentId ||
    binding.taskId !== task.id ||
    binding.messageId !== message.id ||
    !(binding.deliveredAt instanceof Date) ||
    +binding.deliveredAt !== +message.createdAt ||
    !Array.isArray(binding.cards)
  )
    return [];
  const rows = binding.cards.filter((row) => row?.cardId === card.cardId);
  const grant = rows[0]?.eveningTravelGrantId;
  return rows.length === 1 && typeof grant === 'string' && grant.trim() ? [card.cardId] : [];
}
