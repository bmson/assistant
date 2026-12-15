import {
  briefingCostMessageReadLimit,
  briefingCostPublication,
  briefingCostReadLimit,
  briefingMessageKey,
  eveningNoModelDispatchEvidence,
  eveningWeatherMomentKey,
  nextCivilDay,
  ownerLocalDay,
  type ProactiveCostPublication,
  pulseDeliveryWindowStart,
  type ReadBriefingCostPublications,
  type Records,
  sameEveningWeatherTask,
  savedEveningWeatherOccurrences,
  savedWeeklyReviewEvidence,
  type WeeklySchoolCapacityKind,
  weeklyLogisticsKindForKey,
  weeklyRenewalReceiptName,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import {
  readMorningBriefingPhoneOutcomes,
  type SavedMorningMessage,
} from './morning-briefing-phone-outcomes.js';
import {
  type SavedMorningSuggestion,
  savedMorningSuggestions,
  summarizeMorningSuggestionFeedback,
} from './morning-suggestion-publications.js';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { verifiedMorningCostKeys } from './ranked-morning-deliveries.js';
import {
  savedEveningConferenceKeys,
  savedWeeklyLogisticsKeys,
  savedWeeklyVehicleServiceKeys,
} from './saved-scheduled-card-receipts.js';
import {
  savedSchoolPublicationClaims,
  savedWeeklySchoolRatingRows,
} from './school-lead-ratings.js';
import {
  decodeRecord,
  documentKey,
  type InstallationStore,
  proactiveMomentDocumentId,
} from './store.js';
import { savedWeeklyRenewalRatingCards } from './weekly-renewal-ratings.js';

type WeeklyCandidateCounts = { produced: number; capacityHeld: number };

function sumWeeklyCandidates(
  countsByPublication: ReadonlyMap<string, WeeklyCandidateCounts | null>,
) {
  const counts = [...countsByPublication.values()];
  return counts.length && counts.every((entry) => entry !== null)
    ? counts.reduce(
        (sum, row) => ({
          produced: sum.produced + row.produced,
          capacityHeld: sum.capacityHeld + row.capacityHeld,
        }),
        { produced: 0, capacityHeld: 0 },
      )
    : null;
}

async function savedEveningWeatherKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  taskId: string,
  day: string,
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
      (receipt.messageId == null || receipt.messageId === message.id) &&
      receipt.deliveredAt instanceof Date &&
      +receipt.deliveredAt === +message.createdAt
    );
  });
}

function standaloneWeatherDay(
  message: Records['messages'],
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

export function firestoreBriefingCostPublications(
  store: InstallationStore,
): ReadBriefingCostPublications {
  const read = firestoreBriefingPublicationEvidence(store);
  return async (agentId, asOf) => (await read(agentId, asOf)).publications;
}

export function firestoreBriefingPublicationEvidence(
  store: InstallationStore,
  includeActivityEvidence = false,
) {
  return (agentId: string, asOf: Date) =>
    store.db.runTransaction(
      async (tx) => {
        const snapshot = await tx.get(
          store
            .collection('messages')
            .where('createdAt', '>=', pulseDeliveryWindowStart(asOf))
            .where('createdAt', '<', asOf)
            .select(
              'id',
              'conversationId',
              'taskId',
              'role',
              'origin',
              'parts',
              'hiddenAt',
              'channelMessageId',
              'createdAt',
            )
            .limit(briefingCostMessageReadLimit + 1),
        );
        if (snapshot.size > briefingCostMessageReadLimit)
          throw new Error('Briefing message read exceeded its bound');

        const candidates = snapshot.docs.flatMap((doc) => {
          const row = decodeRecord<Records['messages']>(doc.data());
          return typeof row.id === 'string' &&
            doc.id === documentKey(row.id) &&
            row.role === 'assistant' &&
            row.origin === 'assistant' &&
            !row.hiddenAt &&
            row.taskId &&
            row.conversationId &&
            Array.isArray(row.parts) &&
            (row.id.startsWith('evening-look-ahead:combined:') ||
              row.channelMessageId?.startsWith('evening-look-ahead:combined:') ||
              row.parts.some(
                (part) => part?.type === 'data-card' && part.data?.kind === 'briefing',
              ))
            ? [{ ...row, taskId: row.taskId }]
            : [];
        });
        if (candidates.length > briefingCostReadLimit)
          throw new Error('Briefing publication read exceeded its bound');

        const morningMessages = new Map<string, SavedMorningMessage | null>();
        const morningSuggestions = new Map<string, SavedMorningSuggestion[] | null>();
        const weeklyCounts = new Map<string, WeeklyCandidateCounts | null>();
        const weekdayRenewalCounts = new Map<string, WeeklyCandidateCounts | null>();
        const onCallCounts = new Map<string, WeeklyCandidateCounts | null>();
        const schoolCounts: Record<
          WeeklySchoolCapacityKind,
          Map<string, WeeklyCandidateCounts | null>
        > = {
          'school-day-change': new Map(),
          'break-coverage': new Map(),
        };
        const shippingCounts = new Map<string, WeeklyCandidateCounts | null>();
        const holidayCounts = new Map<string, WeeklyCandidateCounts | null>();
        const result = await Promise.all(
          candidates.map(async (message) => {
            const [chat, taskDoc] = await tx.getAll(
              store.doc('conversations', message.conversationId),
              store.doc('tasks', message.taskId),
            );
            if (
              chat?.get('agentId') !== agentId ||
              chat?.get('channel') !== 'chat' ||
              chat?.get('id') !== message.conversationId ||
              !taskDoc?.exists
            )
              return null;
            const task = decodeRecord<Records['tasks']>(taskDoc.data());
            if (task.id !== message.taskId || task.agentId !== agentId) return null;
            const weekly = savedWeeklyReviewEvidence(message.parts, task);
            if (weekly && message.createdAt instanceof Date) {
              const names = weekly.renewalKeys.map((key) => weeklyRenewalReceiptName(agentId, key));
              const receipts = names.length
                ? await tx.getAll(...names.map((name) => store.doc('maintenanceCursors', name)))
                : [];
              const renewalKeys = weekly.renewalKeys.filter((_, index) => {
                const receipt = receipts[index];
                const cursor = decodeRecord<Records['maintenanceCursors'] | undefined>(
                  receipt?.data(),
                );
                return (
                  cursor?.name === names[index] &&
                  cursor?.cursor === message.id &&
                  cursor.updatedAt instanceof Date &&
                  +cursor.updatedAt === +message.createdAt
                );
              });
              const candidates = weekly.renewalCandidates;
              const weekdayRenewal = weekly.kind === 'weekly-renewal-lead';
              if (includeActivityEvidence && !task.parentTaskId && !task.conversationId) {
                const verified =
                  task.status === 'done' &&
                  candidates?.messageId === message.id &&
                  renewalKeys.length === weekly.renewalKeys.length &&
                  (!weekdayRenewal || savedWeeklyRenewalRatingCards(message.parts, task) !== null)
                    ? { produced: candidates.produced, capacityHeld: candidates.capacityHeld }
                    : null;
                // Every saved weekday renewal lead belongs to this cohort, even
                // while its task is still running or its capacity witness is absent.
                if (weekdayRenewal || verified) {
                  const counts = weekdayRenewal ? weekdayRenewalCounts : weeklyCounts;
                  counts.set(
                    weekly.publicationKey,
                    counts.has(weekly.publicationKey) ? null : verified,
                  );
                }
              }
              const vehicleKeys =
                weekly.kind === 'weekly-review' && !task.parentTaskId && !task.conversationId
                  ? await savedWeeklyVehicleServiceKeys(
                      tx,
                      store,
                      agentId,
                      message,
                      weekly.publicationKey,
                    )
                  : [];
              const logisticsKeys =
                weekly.kind === 'weekly-review' && !task.parentTaskId && !task.conversationId
                  ? await savedWeeklyLogisticsKeys(tx, store, agentId, message, task.id)
                  : [];
              if (includeActivityEvidence && weekly.kind === 'weekly-review') {
                // Even a copy without the matching witness makes a publication
                // ambiguous. A historical receipt alone cannot establish eligibility.
                const holiday = weekly.holidayShippingCandidates;
                holidayCounts.set(
                  weekly.publicationKey,
                  !holidayCounts.has(weekly.publicationKey) &&
                    task.status === 'done' &&
                    !task.parentTaskId &&
                    !task.conversationId &&
                    holiday?.messageId === message.id &&
                    logisticsKeys.includes(holiday.momentKey)
                    ? { produced: 1, capacityHeld: 0 }
                    : null,
                );
              }
              const duty = weekly.onCallCandidates;
              const school = weekly.schoolCandidates;
              // Shared job costs follow the saved row receipts even on reviews
              // that predate the optional capacity counts.
              const visible =
                weekly.kind === 'weekly-review' &&
                task.status === 'done' &&
                !task.parentTaskId &&
                !task.conversationId
                  ? savedWeeklySchoolRatingRows(message.parts, task)
                  : null;
              const saved = visible?.rows.length
                ? await savedSchoolPublicationClaims(tx, store, agentId, message, [])
                : [];
              if (includeActivityEvidence && visible && school?.messageId === message.id) {
                for (const row of school.kinds) {
                  const selected = row.produced - row.capacityHeld;
                  if (
                    visible.rows.filter(({ kind }) => kind === row.kind).length !== selected ||
                    saved.filter(({ kind }) => kind === row.kind).length !== selected
                  )
                    continue;
                  const counts = schoolCounts[row.kind];
                  counts.set(
                    weekly.publicationKey,
                    counts.has(weekly.publicationKey)
                      ? null
                      : { produced: row.produced, capacityHeld: row.capacityHeld },
                  );
                }
              }
              if (
                includeActivityEvidence &&
                task.status === 'done' &&
                !task.parentTaskId &&
                !task.conversationId &&
                duty?.messageId === message.id &&
                logisticsKeys.filter((key) => weeklyLogisticsKindForKey(key) === 'weekly-on-call')
                  .length ===
                  duty.produced - duty.capacityHeld
              ) {
                onCallCounts.set(
                  weekly.publicationKey,
                  onCallCounts.has(weekly.publicationKey)
                    ? null
                    : { produced: duty.produced, capacityHeld: duty.capacityHeld },
                );
              }
              const shipping = weekly.birthdayShippingCandidates;
              if (
                includeActivityEvidence &&
                task.status === 'done' &&
                !task.parentTaskId &&
                !task.conversationId &&
                shipping?.messageId === message.id &&
                logisticsKeys.filter(
                  (key) => weeklyLogisticsKindForKey(key) === 'weekly-birthday-shipping',
                ).length ===
                  shipping.produced - shipping.capacityHeld
              ) {
                shippingCounts.set(
                  weekly.publicationKey,
                  shippingCounts.has(weekly.publicationKey)
                    ? null
                    : { produced: shipping.produced, capacityHeld: shipping.capacityHeld },
                );
              }
              return readFirestorePublicationCosts(tx, store, {
                kind: weekly.kind,
                publicationKey: weekly.publicationKey,
                messageId: message.id,
                taskId: task.id,
                cardKeys: [
                  ...renewalKeys,
                  ...vehicleKeys,
                  ...logisticsKeys,
                  ...saved.map(({ momentKey }) => momentKey),
                ],
                canonicalPublication: true,
                noModelDispatch: true,
                taskDone: task.status === 'done',
              });
            }
            const standaloneDay = standaloneWeatherDay(message, task, agentId);
            if (standaloneDay) {
              const cardKeys = await savedEveningWeatherKeys(
                tx,
                store,
                agentId,
                message,
                task.id,
                standaloneDay,
              );
              if (!cardKeys.length) return null;
              return readFirestorePublicationCosts(tx, store, {
                kind: 'evening-weather' as const,
                publicationKey: message.id,
                messageId: message.id,
                taskId: task.id,
                cardKeys,
                canonicalPublication: true,
                noModelDispatch: false,
                taskDone: task.status === 'done',
              });
            }
            const publication = briefingCostPublication(message, task, agentId);
            if (!publication) return null;
            if (
              includeActivityEvidence &&
              publication.kind === 'morning-briefing' &&
              publication.canonicalPublication &&
              message.createdAt instanceof Date
            )
              morningMessages.set(
                publication.publicationKey,
                morningMessages.has(publication.publicationKey) ? null : message,
              );
            const eveningWeatherKeys =
              publication.kind === 'evening-look-ahead' && message.id === publication.publicationKey
                ? await savedEveningWeatherKeys(
                    tx,
                    store,
                    agentId,
                    message,
                    task.id,
                    publication.publicationKey.slice(
                      `evening-look-ahead:combined:${agentId}:`.length,
                    ),
                  )
                : [];
            const conferenceKeys =
              publication.kind === 'evening-look-ahead'
                ? await savedEveningConferenceKeys(
                    tx,
                    store,
                    agentId,
                    message,
                    task,
                    publication.publicationKey,
                  )
                : [];
            const verifiedMorningKeys =
              publication.kind === 'morning-briefing' && publication.canonicalPublication
                ? await verifiedMorningCostKeys(tx, store, agentId, message)
                : [];
            const suggestions =
              publication.kind === 'morning-briefing' && publication.canonicalPublication
                ? await savedMorningSuggestions(tx, store, agentId, message, task, asOf)
                : [];
            if (
              includeActivityEvidence &&
              publication.kind === 'morning-briefing' &&
              task.externalEventId
            ) {
              // A duplicate visible briefing for the occurrence, including a
              // legacy copy, makes the attribution ambiguous. Keep costs separate.
              const envelopes = Array.isArray(message.parts)
                ? message.parts.filter(
                    (part) => part?.type === 'data-card' && part.data?.kind === 'briefing',
                  )
                : [];
              morningSuggestions.set(
                task.externalEventId,
                !morningSuggestions.has(task.externalEventId) &&
                  publication.taskDone &&
                  publication.canonicalPublication &&
                  message.hiddenAt == null &&
                  (message.channelMessageId == null || message.channelMessageId === message.id) &&
                  envelopes.length === 1 &&
                  envelopes[0]?.data?.review == null &&
                  envelopes[0]?.data?.presentation == null
                  ? suggestions
                  : null,
              );
            }
            const eveningEvidence =
              publication.kind === 'evening-look-ahead'
                ? eveningNoModelDispatchEvidence(message.parts, task.id, task.externalEventId)
                : 'missing';
            const costPublication = {
              ...publication,
              ...(publication.kind === 'morning-briefing' ? { verifiedMorningKeys } : {}),
              cardKeys: [
                ...publication.cardKeys.filter((key) => !key.startsWith('conference-heads-up:')),
                ...eveningWeatherKeys,
                ...conferenceKeys,
                ...suggestions.map(({ key }) => key),
              ],
              noModelDispatch: publication.noModelDispatch || eveningEvidence === 'verified',
            };
            return eveningEvidence === 'conflicting'
              ? {
                  ...costPublication,
                  costEvidenceUnavailable: true as const,
                  events: [],
                  attempts: [],
                }
              : readFirestorePublicationCosts(tx, store, costPublication);
          }),
        );
        if (includeActivityEvidence) {
          // A visible copy can share the Sunday publication key without matching
          // any row receipt. Check all reviews after the parallel reads so neither
          // arrival order nor a missing witness can make a hold look verified.
          const seen = new Set<string>();
          const sundayCounts = [
            weeklyCounts,
            shippingCounts,
            onCallCounts,
            ...Object.values(schoolCounts),
            holidayCounts,
          ];
          for (const publication of result) {
            if (publication?.kind !== 'weekly-review') continue;
            const key = publication.publicationKey;
            if (seen.has(key)) {
              for (const counts of sundayCounts) {
                if (counts.has(key)) counts.set(key, null);
              }
            }
            seen.add(key);
          }
        }
        const activityAllowed =
          includeActivityEvidence &&
          (await assertPrivacyErasureInactiveInTransaction(tx, store, agentId)
            .then(() => true)
            .catch(() => false));
        const morningPhoneOutcomes = activityAllowed
          ? await readMorningBriefingPhoneOutcomes(
              tx,
              store,
              agentId,
              morningMessages.values(),
              asOf,
            ).catch(() => null)
          : null;
        return {
          publications: result.filter((entry) => entry !== null),
          morningPhoneOutcomes,
          morningSuggestionFeedback: activityAllowed
            ? summarizeMorningSuggestionFeedback(morningSuggestions.values())
            : null,
          weeklyRenewalCandidates: sumWeeklyCandidates(weeklyCounts),
          weekdayRenewalCandidates: sumWeeklyCandidates(weekdayRenewalCounts),
          weeklyBirthdayShippingCandidates: sumWeeklyCandidates(shippingCounts),
          weeklyHolidayShippingCandidates:
            holidayCounts.size === 1 ? sumWeeklyCandidates(holidayCounts) : null,
          weeklyOnCallCandidates: sumWeeklyCandidates(onCallCounts),
          weeklySchoolCandidates: {
            'school-day-change': sumWeeklyCandidates(schoolCounts['school-day-change']),
            'break-coverage': sumWeeklyCandidates(schoolCounts['break-coverage']),
          },
        };
      },
      { readOnly: true },
    );
}

export async function readFirestorePublicationCosts<
  T extends Pick<ProactiveCostPublication, 'taskId' | 'taskDone' | 'noModelDispatch'>,
>(tx: Transaction, store: InstallationStore, publication: T) {
  const [events, attempts, calls] = await Promise.all([
    tx.get(
      store
        .collection('costEvents')
        .where('taskId', '==', publication.taskId)
        .limit(briefingCostReadLimit + 1),
    ),
    tx.get(
      store
        .collection('costReservations')
        .where('taskId', '==', publication.taskId)
        .limit(briefingCostReadLimit + 1),
    ),
    publication.noModelDispatch
      ? tx.get(
          store
            .collection('modelCalls')
            .where('taskId', '==', publication.taskId)
            .select('id')
            .limit(1),
        )
      : undefined,
  ]);
  const unavailable = {
    ...publication,
    costEvidenceUnavailable: true as const,
    events: [],
    attempts: [],
  };
  if (events.size > briefingCostReadLimit || attempts.size > briefingCostReadLimit)
    return unavailable;
  try {
    return {
      ...publication,
      ...(calls && !calls.empty ? { modelCallObserved: true as const } : {}),
      events: events.docs.flatMap((doc) => {
        const row = decodeRecord<Records['costEvents']>(doc.data());
        if (
          row.taskId !== publication.taskId ||
          typeof row.id !== 'string' ||
          doc.id !== documentKey(row.id)
        )
          throw new Error('Invalid publishing cost event identity');
        return row.source === 'model' ? [row] : [];
      }),
      attempts: attempts.docs.flatMap((doc) => {
        const row = decodeRecord<Records['costReservations']>(doc.data());
        if (
          row.taskId !== publication.taskId ||
          typeof row.id !== 'string' ||
          doc.id !== documentKey(row.id)
        )
          throw new Error('Invalid publishing cost reservation identity');
        return row.source === 'model' && row.reservationKind !== 'escrow' ? [row] : [];
      }),
    };
  } catch {
    return unavailable;
  }
}
