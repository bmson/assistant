import {
  type BriefingCostPublication,
  briefingCostMessageReadLimit,
  briefingCostPublication,
  briefingCostReadLimit,
  eveningNoModelDispatchEvidence,
  type ProactiveCostPublication,
  pulseDeliveryWindowStart,
  type ReadBriefingCostPublications,
  type Records,
  savedWeeklyReviewEvidence,
  scheduledSuggestionTargets,
  type WeeklySchoolCapacityKind,
  weeklyLogisticsKindForKey,
  weeklyRenewalReceiptName,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import {
  linkedMorningSuggestions,
  linkedSuggestionGeneration,
} from './linked-morning-suggestions.js';
import {
  readMorningBriefingPhoneOutcomes,
  type SavedMorningMessage,
} from './morning-briefing-phone-outcomes.js';
import {
  type MorningSuggestionFeedback,
  maxSuggestions,
  savedMorningSuggestions,
  summarizeMorningSuggestionFeedback,
} from './morning-suggestion-publications.js';
import {
  morningSuggestionEnvelope,
  readMorningSuggestionVotes,
  uniqueMorningPublication,
} from './morning-suggestion-ratings.js';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import {
  calendarReconnectCandidate,
  type ReconnectCandidate,
  verifiedCalendarReconnectPublications,
} from './pulse-deliveries.js';
import {
  verifiedEveningSchoolDeadlineKeys,
  verifiedMorningCostKeys,
} from './ranked-morning-deliveries.js';
import {
  matchesSavedWeeklyDecision,
  savedEveningConferenceKeys,
  savedEveningWeatherKeys,
  savedWeeklyLogisticsKeys,
  savedWeeklyVehicleServiceReceipts,
  standaloneWeatherDay,
} from './saved-scheduled-card-receipts.js';
import {
  leadScheduleId,
  savedSchoolLeadCostEvidence,
  savedSchoolPublicationClaims,
  savedWeeklySchoolRatingRows,
} from './school-lead-ratings.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';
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

type SchoolLead = NonNullable<Awaited<ReturnType<typeof savedSchoolLeadCostEvidence>>>;

// One schedule execution can save a two-week lead and a separate three-day
// reminder. Verify them independently and read the task ledger only once.
async function schoolCareCosts(
  tx: Transaction,
  store: InstallationStore,
  leads: readonly SchoolLead[],
): Promise<BriefingCostPublication[]> {
  const byTask = new Map<string, SchoolLead[]>();
  for (const lead of leads) {
    const group = byTask.get(lead.taskId) ?? [];
    group.push(lead);
    byTask.set(lead.taskId, group);
  }
  const publications = await Promise.all(
    [...byTask.values()].map(async (group) => {
      group.sort((a, b) => b.leadDays - a.leadDays);
      const [first] = group;
      if (!first || new Set(group.map(({ leadDays }) => leadDays)).size !== group.length)
        return null;
      const cardKeys = group.flatMap((lead) => lead.cardKeys);
      if (new Set(cardKeys).size !== cardKeys.length) return null;
      const publication = {
        kind: 'school-care-lead' as const,
        publicationKey: `school-care-lead:${first.occurrenceId}`,
        messageId: first.messageId,
        taskId: first.taskId,
        verifiedSchoolLeadDays: group.map(({ leadDays }) => leadDays),
        cardKeys,
        canonicalPublication: true,
        noModelDispatch: true,
        taskDone: true,
      };
      const costs = await readFirestorePublicationCosts(tx, store, publication).catch(() => ({
        ...publication,
        costEvidenceUnavailable: true as const,
        events: [],
        attempts: [],
      }));
      // A deterministic writer never reserves a model call, even one released
      // before dispatch. A contradictory ledger leaves the amount unknown.
      return costs.attempts.length ? { ...costs, costEvidenceUnavailable: true as const } : costs;
    }),
  );
  return publications.filter((publication) => publication !== null);
}

// Only the two source-linked proposals need the extra authority reads. A
// missing or ambiguous witness withholds that child, never its parent's cost.
async function linkedProposalKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Records['messages'],
  task: Records['tasks'],
  asOf: Date,
) {
  if (
    !Array.isArray(message.parts) ||
    !message.parts.some((part) => part?.type === 'suggestion') ||
    message.parts.filter((part) => part?.type === 'suggestion').length > maxSuggestions ||
    !(message.createdAt instanceof Date) ||
    !(message.createdAt <= store.now()) ||
    !morningSuggestionEnvelope(message, task)
  )
    return [];
  const targets = scheduledSuggestionTargets(message.parts, task.id, agentId);
  if (!targets.length) return [];
  const generation = linkedSuggestionGeneration(
    await tx.get(store.doc('privacyErasureJobs', agentId)),
    agentId,
  );
  if (generation === undefined || !(await uniqueMorningPublication(tx, store, task.id, message.id)))
    return [];
  const rows = await linkedMorningSuggestions(
    tx,
    store,
    agentId,
    message,
    task,
    targets,
    asOf,
    generation,
    'publication',
  );
  return rows.flatMap(({ verifiedPublication, kind, suggestionId }) =>
    verifiedPublication ? [`${kind}:${suggestionId}`] : [],
  );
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

        const reconnect: ReconnectCandidate[] = [];
        const candidates = snapshot.docs.flatMap((doc) => {
          const row = decodeRecord<Records['messages']>(doc.data());
          const candidate = calendarReconnectCandidate(agentId, row);
          if (candidate && doc.id === documentKey(candidate.id)) reconnect.push(candidate);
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
        const morningSuggestions = new Map<string, MorningSuggestionFeedback[] | null>();
        const weeklyCounts = new Map<string, WeeklyCandidateCounts | null>();
        const weekdayRenewalCounts = new Map<string, WeeklyCandidateCounts | null>();
        const vehicleCounts = new Map<string, WeeklyCandidateCounts | null>();
        const conflictCounts = new Map<string, WeeklyCandidateCounts | null>();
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
        const schoolLeads: SchoolLead[] = [];
        let privacy: Promise<boolean> | undefined;
        const privacyAllowsRead = () =>
          (privacy ??= assertPrivacyErasureInactiveInTransaction(tx, store, agentId)
            .then(() => true)
            .catch(() => false));
        const result = await Promise.all(
          candidates.map(async (message) => {
            const [chat, taskDoc] = await tx.getAll(
              store.doc('conversations', message.conversationId),
              store.doc('tasks', message.taskId),
            );
            if (
              chat?.get('agentId') !== agentId ||
              chat?.get('channel') !== 'chat' ||
              chat?.get('id') !== message.conversationId
            )
              return null;
            // At most one Sunday review can belong to a 24-hour window. Include
            // visible copies even if their task or publication witness is invalid.
            if (
              includeActivityEvidence &&
              Array.isArray(message.parts) &&
              message.parts.some(
                (part) =>
                  part?.type === 'data-card' &&
                  part.data?.kind === 'briefing' &&
                  typeof part.data.id === 'string' &&
                  part.data.id.startsWith(`weekly-review-v1:${agentId}:`),
              )
            ) {
              vehicleCounts.set(message.id, null);
              conflictCounts.set(message.id, null);
            }
            if (!taskDoc?.exists) return null;
            const task = decodeRecord<Records['tasks']>(taskDoc.data());
            if (task.id !== message.taskId || task.agentId !== agentId) return null;
            if (leadScheduleId(task)) {
              if (await privacyAllowsRead()) {
                const lead = await savedSchoolLeadCostEvidence(tx, store, agentId, message, task);
                if (lead) schoolLeads.push(lead);
              }
              return null;
            }
            const weekly = savedWeeklyReviewEvidence(message.parts, task, message.createdAt);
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
                  // A full Monday review can hold every candidate. Bind those
                  // counts to the saved review decision even without a row receipt.
                  (!candidates.catchUp ||
                    (!task.archivedAt &&
                      (await matchesSavedWeeklyDecision(
                        tx,
                        store,
                        agentId,
                        message,
                        weekly.publicationKey,
                      ).catch(() => false)))) &&
                  (!weekdayRenewal || savedWeeklyRenewalRatingCards(message.parts, task) !== null)
                    ? { produced: candidates.produced, capacityHeld: candidates.capacityHeld }
                    : null;
                // Every saved weekday renewal lead belongs to this cohort, even
                // while its task is still running or its capacity witness is absent.
                if (weekdayRenewal || verified || candidates?.catchUp) {
                  const counts = weekdayRenewal ? weekdayRenewalCounts : weeklyCounts;
                  counts.set(
                    weekly.publicationKey,
                    counts.has(weekly.publicationKey) ? null : verified,
                  );
                }
              }
              const vehicleReceipts =
                weekly.kind === 'weekly-review' && !task.parentTaskId && !task.conversationId
                  ? await savedWeeklyVehicleServiceReceipts(
                      tx,
                      store,
                      agentId,
                      message,
                      weekly.publicationKey,
                    )
                  : null;
              const vehicleKeys = vehicleReceipts?.keys ?? [];
              const vehicle = weekly.vehicleCandidates;
              if (
                includeActivityEvidence &&
                vehicleReceipts &&
                task.status === 'done' &&
                !task.archivedAt &&
                vehicle?.messageId === message.id &&
                vehicle.produced - vehicle.capacityHeld === vehicleKeys.length &&
                renewalKeys.length === weekly.renewalKeys.length &&
                (vehicleKeys.length
                  ? vehicleReceipts.exact
                  : await matchesSavedWeeklyDecision(
                      tx,
                      store,
                      agentId,
                      message,
                      weekly.publicationKey,
                    ).catch(() => false))
              ) {
                vehicleCounts.set(message.id, {
                  produced: vehicle.produced,
                  capacityHeld: vehicle.capacityHeld,
                });
              }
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
              // The saved decision proves the exact selection even if every
              // conflict lost its slot. Never use the rendered wording as evidence.
              const conflicts = weekly.conflictCandidates;
              if (
                weekly.kind === 'weekly-review' &&
                task.status === 'done' &&
                !task.parentTaskId &&
                !task.conversationId &&
                !task.archivedAt &&
                !chat.get('archivedAt') &&
                conflicts?.messageId === message.id &&
                (await privacyAllowsRead()) &&
                (await matchesSavedWeeklyDecision(
                  tx,
                  store,
                  agentId,
                  message,
                  weekly.publicationKey,
                  conflicts,
                ).catch(() => false))
              ) {
                logisticsKeys.push(...conflicts.keys);
                if (includeActivityEvidence)
                  conflictCounts.set(message.id, {
                    produced: conflicts.produced,
                    capacityHeld: conflicts.capacityHeld,
                  });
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
                'allow-legacy',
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
                    'allow-legacy',
                  )
                : [];
            const eveningSchoolKeys =
              publication.kind === 'evening-look-ahead' && message.id === publication.publicationKey
                ? await verifiedEveningSchoolDeadlineKeys(tx, store, agentId, message)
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
            const linked =
              publication.kind === 'morning-briefing' &&
              publication.canonicalPublication &&
              chat?.get('archivedAt') == null
                ? await linkedProposalKeys(tx, store, agentId, message, task, asOf).catch(() => [])
                : [];
            const verifiedMorningProposals = [...suggestions.map(({ key }) => key), ...linked];
            if (
              includeActivityEvidence &&
              publication.kind === 'morning-briefing' &&
              task.externalEventId
            ) {
              // A duplicate visible briefing for the occurrence, including a
              // legacy copy, makes the attribution ambiguous. Keep costs separate.
              const feedback =
                publication.canonicalPublication &&
                chat?.get('archivedAt') == null &&
                morningSuggestionEnvelope(message, task) &&
                suggestions.length > 0 &&
                (await privacyAllowsRead())
                  ? await readMorningSuggestionVotes(tx, store, agentId, message, suggestions, asOf)
                      .then(({ rows }) => rows)
                      .catch(() => suggestions.map((row) => ({ ...row, vote: 'unknown' as const })))
                  : null;
              morningSuggestions.set(
                task.externalEventId,
                morningSuggestions.has(task.externalEventId) ? null : feedback,
              );
            }
            const eveningEvidence =
              publication.kind === 'evening-look-ahead'
                ? eveningNoModelDispatchEvidence(message.parts, task.id, task.externalEventId)
                : 'missing';
            const costPublication = {
              ...publication,
              ...(publication.kind === 'morning-briefing' ? { verifiedMorningKeys } : {}),
              ...(verifiedMorningProposals.length ? { verifiedMorningProposals } : {}),
              cardKeys: [
                ...publication.cardKeys.filter((key) => !key.startsWith('conference-heads-up:')),
                ...eveningWeatherKeys,
                ...eveningSchoolKeys,
                ...conferenceKeys,
                ...verifiedMorningProposals,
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
        // One bounded message snapshot serves both reports. Missing, historical
        // or ambiguous proof leaves the independent saved claim unpriced.
        const bindings =
          reconnect.length <= briefingCostReadLimit
            ? await verifiedCalendarReconnectPublications(tx, store, agentId, reconnect).catch(
                () => [],
              )
            : [];
        const reconnectCosts = await Promise.all(
          bindings.map((publication) =>
            readFirestorePublicationCosts(tx, store, publication, {
              requireEmptyLedger: true,
            }).catch(() => ({
              ...publication,
              costEvidenceUnavailable: true as const,
              events: [],
              attempts: [],
            })),
          ),
        );
        const activityAllowed = includeActivityEvidence && (await privacyAllowsRead());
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
          ...(reconnectCosts.length ? { reconnectCosts } : {}),
          publications: [
            ...result.filter((entry) => entry !== null),
            ...(await schoolCareCosts(tx, store, schoolLeads)),
          ],
          morningPhoneOutcomes,
          morningSuggestionFeedback: activityAllowed
            ? summarizeMorningSuggestionFeedback(morningSuggestions.values())
            : null,
          weeklyRenewalCandidates: sumWeeklyCandidates(weeklyCounts),
          weekdayRenewalCandidates: sumWeeklyCandidates(weekdayRenewalCounts),
          weeklyBirthdayShippingCandidates: sumWeeklyCandidates(shippingCounts),
          weeklyHolidayShippingCandidates:
            holidayCounts.size === 1 ? sumWeeklyCandidates(holidayCounts) : null,
          weeklyConflictCandidates:
            activityAllowed && conflictCounts.size === 1
              ? sumWeeklyCandidates(conflictCounts)
              : null,
          weeklyOnCallCandidates: sumWeeklyCandidates(onCallCounts),
          weeklyVehicleCandidates:
            activityAllowed && vehicleCounts.size === 1 ? sumWeeklyCandidates(vehicleCounts) : null,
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
>(
  tx: Transaction,
  store: InstallationStore,
  publication: T,
  options?: { requireEmptyLedger: boolean },
) {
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
  if (
    events.size > briefingCostReadLimit ||
    attempts.size > briefingCostReadLimit ||
    (options?.requireEmptyLedger && (!events.empty || !attempts.empty))
  )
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
