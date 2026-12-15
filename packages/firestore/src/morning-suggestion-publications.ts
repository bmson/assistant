import {
  briefingMessageKey,
  isMorningSuggestionKind,
  isScheduledMorningStackActivityTask,
  type MorningSuggestionKind,
  type PulseCardVerdict,
  type Records,
  type SuggestionRecord,
  suggestionUuid,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { decodeRecord, type InstallationStore } from './store.js';
import { suggestionIdFor } from './suggestions.js';

export const maxSuggestions = 64;

interface SuggestionPart {
  type: 'suggestion';
  suggestionId: string;
  summary: string;
  proposedAction: string;
}

export type MorningSuggestionRecord = SuggestionRecord & {
  morningPublication?: { version: 1; kind: MorningSuggestionKind; messageId: string };
};

function suggestionPart(part: unknown): part is SuggestionPart {
  if (!part || typeof part !== 'object') return false;
  const value = part as Partial<SuggestionPart>;
  return (
    value.type === 'suggestion' &&
    typeof value.suggestionId === 'string' &&
    suggestionUuid.test(value.suggestionId) &&
    typeof value.summary === 'string' &&
    typeof value.proposedAction === 'string'
  );
}

function ordinaryKind(row: SuggestionRecord): MorningSuggestionKind | null {
  if (row.origin !== 'briefing' || typeof row.sourceRef !== 'string') return null;
  if (row.bookingKey != null || row.bookingVersion != null || row.bookingCancellation != null) {
    if (!/^[a-f0-9]{64}$/u.test(row.bookingKey ?? '') || !Number.isSafeInteger(row.bookingVersion))
      return null;
    const prefix = `booking:${row.bookingKey}:${row.bookingVersion}:`;
    if (row.bookingCancellation)
      return row.sourceRef.startsWith(`${prefix}cancel:`) &&
        typeof row.bookingCancellation.calendarEventId === 'string' &&
        row.bookingCancellation.calendarEventId &&
        typeof row.bookingCancellation.bookingIdentity === 'string' &&
        row.bookingCancellation.bookingIdentity
        ? 'morning-cancellation-suggestion'
        : null;
    return row.sourceRef.startsWith(`${prefix}event_start:`) ? 'morning-booking-suggestion' : null;
  }
  return /^gmail:[A-Za-z0-9_-]{1,180}:payment_due:\d{4}-\d{2}-\d{2}/u.test(row.sourceRef)
    ? 'morning-payment-suggestion'
    : null;
}

function matchingKind(
  part: SuggestionPart,
  row: SuggestionRecord | undefined,
  target: { agentId: string; conversationId: string; at: Date },
) {
  if (
    !row ||
    row.id !== part.suggestionId ||
    row.agentId !== target.agentId ||
    (row.conversationId != null && row.conversationId !== target.conversationId) ||
    row.summary !== part.summary ||
    row.proposedAction !== part.proposedAction ||
    !(row.createdAt instanceof Date) ||
    !(row.expiresAt instanceof Date) ||
    !(row.createdAt <= target.at && target.at < row.expiresAt)
  )
    return null;
  const kind = ordinaryKind(row);
  return kind && row.id === suggestionIdFor(target.agentId, row.sourceRef) ? kind : null;
}

function countsBySuggestion(parts: readonly unknown[]) {
  const counts = new Map<string, number>();
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const candidate = part as Partial<SuggestionPart>;
    if (candidate.type === 'suggestion' && typeof candidate.suggestionId === 'string')
      counts.set(candidate.suggestionId, (counts.get(candidate.suggestionId) ?? 0) + 1);
  }
  return counts;
}

/** Called with the suggestions already locked and checked by the ordinary publication fence. */
export function morningSuggestionPublicationBindings(
  parts: readonly unknown[],
  suggestions: ReadonlyMap<string, MorningSuggestionRecord>,
  target: {
    agentId: string;
    conversationId: string;
    messageId: string;
    at: Date;
  },
) {
  const counts = countsBySuggestion(parts);
  if (counts.size > maxSuggestions || !suggestions.size) return [];
  return parts.flatMap((part) => {
    if (!suggestionPart(part) || counts.get(part.suggestionId) !== 1) return [];
    const row = suggestions.get(part.suggestionId);
    if (row?.status !== 'pending' || row.morningPublication !== undefined) return [];
    const kind = matchingKind(part, row, target);
    return kind
      ? [
          {
            suggestionId: part.suggestionId,
            morningPublication: { version: 1 as const, kind, messageId: target.messageId },
          },
        ]
      : [];
  });
}

export type SavedMorningSuggestion = {
  suggestionId: string;
  key: string;
  kind: MorningSuggestionKind;
  dismissed: boolean | null;
};

// The publication binding above requires a pending suggestion. A ledger-only
// suggestion created in the dismissed state can never establish feedback here.
function dismissal(row: SuggestionRecord, publishedAt: Date, asOf: Date) {
  if (row.status !== 'dismissed') return false;
  return row.acceptedTaskId == null &&
    row.updatedAt instanceof Date &&
    row.updatedAt >= publishedAt &&
    row.updatedAt < asOf &&
    row.updatedAt < row.expiresAt
    ? true
    : null;
}

export type MorningSuggestionFeedback = SavedMorningSuggestion & {
  vote: PulseCardVerdict | null | 'unknown';
};

export function summarizeMorningSuggestionFeedback(
  publications: Iterable<readonly MorningSuggestionFeedback[] | null>,
) {
  const counts = new Map<
    MorningSuggestionKind,
    {
      kind: MorningSuggestionKind;
      saved: number;
      dismissed: number;
      unknown: number;
      useful: number;
      notUseful: number;
      voteUnknown: number;
    }
  >();
  for (const suggestions of publications) {
    for (const { kind, dismissed, vote } of suggestions ?? []) {
      const row = counts.get(kind) ?? {
        kind,
        saved: 0,
        dismissed: 0,
        unknown: 0,
        useful: 0,
        notUseful: 0,
        voteUnknown: 0,
      };
      if (vote === 'useful') row.useful++;
      if (vote === 'not_useful') row.notUseful++;
      if (vote === 'unknown') row.voteUnknown++;
      row.saved++;
      if (dismissed === null) row.unknown++;
      else if (dismissed) row.dismissed++;
      counts.set(kind, row);
    }
  }
  return [...counts.values()].sort((a, b) => a.kind.localeCompare(b.kind));
}

// A suggestion saved to Notifications without a destination can later open
// its task in primary Chat. Verify that handoff before allowing different IDs.
async function acceptedDestinations(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  rows: readonly (MorningSuggestionRecord | undefined)[],
) {
  const moved = rows.flatMap((row) =>
    row?.status === 'accepted' &&
    row.agentId === agentId &&
    row.morningPublication?.messageId === message.id &&
    typeof row.conversationId === 'string' &&
    row.conversationId !== message.conversationId &&
    suggestionUuid.test(row.conversationId) &&
    typeof row.acceptedTaskId === 'string' &&
    suggestionUuid.test(row.acceptedTaskId)
      ? [{ row, taskId: row.acceptedTaskId, destination: row.conversationId }]
      : [],
  );
  const verified = new Map<string, string>();
  if (!moved.length) return verified;

  const refs = moved.flatMap(({ taskId, destination }) => [
    store.doc('tasks', taskId),
    store.doc('conversations', destination),
  ]);
  const [notice, ...documents] = await tx.getAll(
    store.doc('notificationConversations', agentId),
    ...new Map(refs.map((ref) => [ref.path, ref])).values(),
  );
  if (notice?.get('agentId') !== agentId || notice.get('conversationId') !== message.conversationId)
    return verified;
  const byPath = new Map(documents.map((doc) => [doc.ref.path, doc]));
  for (const { row, taskId, destination } of moved) {
    const task = byPath.get(store.doc('tasks', taskId).path);
    const chat = byPath.get(store.doc('conversations', destination).path);
    if (
      chat?.get('id') === destination &&
      chat.get('agentId') === agentId &&
      chat.get('channel') === 'chat' &&
      chat.get('isPrimary') === true &&
      task?.get('id') === taskId &&
      task.get('agentId') === agentId &&
      task.get('conversationId') === destination &&
      task.get('externalEventId') === `suggestion:${row.id}` &&
      task.get('trigger.payload.suggestionId') === row.id &&
      row.updatedAt instanceof Date &&
      row.updatedAt >= message.createdAt &&
      row.updatedAt < row.expiresAt &&
      task.get('createdAt')?.toMillis?.() === row.updatedAt.getTime()
    )
      verified.set(row.id, destination);
  }
  return verified;
}

/** The caller already verified visibility and ownership of the canonical Morning publication. */
export async function savedMorningSuggestions(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  task: Records['tasks'],
  asOf: Date,
): Promise<SavedMorningSuggestion[]> {
  if (
    !isScheduledMorningStackActivityTask(task) ||
    message.id !== briefingMessageKey(task.id) ||
    !Array.isArray(message.parts) ||
    !(message.createdAt instanceof Date)
  )
    return [];
  const counts = countsBySuggestion(message.parts);
  if (counts.size > maxSuggestions) return [];
  const matches = message.parts.filter(
    (part): part is SuggestionPart => suggestionPart(part) && counts.get(part.suggestionId) === 1,
  );
  if (!matches.length) return [];
  const snapshots = await tx.getAll(
    ...matches.map(({ suggestionId }) => store.doc('suggestions', suggestionId)),
  );
  const rows = snapshots.map((snapshot) =>
    decodeRecord<MorningSuggestionRecord | undefined>(snapshot.data()),
  );
  const destinations = await acceptedDestinations(tx, store, agentId, message, rows);
  return matches.flatMap((part, index) => {
    const row = rows[index];
    const binding = row?.morningPublication;
    return binding?.version === 1 &&
      binding.messageId === message.id &&
      isMorningSuggestionKind(binding.kind) &&
      row &&
      ['pending', 'snoozed', 'accepted', 'dismissed', 'expired'].includes(row.status) &&
      matchingKind(part, row, {
        agentId,
        conversationId: destinations.get(part.suggestionId) ?? message.conversationId,
        at: message.createdAt,
      }) === binding.kind
      ? [
          {
            suggestionId: part.suggestionId,
            key: `${binding.kind}:${part.suggestionId}`,
            kind: binding.kind,
            dismissed: dismissal(row, message.createdAt, asOf),
          },
        ]
      : [];
  });
}
