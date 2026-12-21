import { pulseCardRatingsView, pulsePhoneHoldsView } from '@assistant/application/proactive-health';
import {
  type ActivityFilter,
  type ActivityStatus,
  archiveActivityWithRepository,
  archiveOldActivityWithRepository,
  cancelActivityWithRepository,
  cancelPendingChecklistWithRepository,
  discoverActivityWithRepository,
  eveningCandidateActivityView,
  getActivityStatusWithRepository,
  getTaskDetailWithRepository,
  listActivityWithRepository,
  morningStackCandidateActivityView,
  proactiveKindLabel,
  proactivePublishingCostsView,
  pulseCandidateActivityView,
  raiseTaskBudgetWithRepository,
  restoreActivityWithRepository,
  retryActivityWithRepository,
  revisePendingChecklistWithRepository,
  revokeTaskAutonomyWithRepository,
  savedPulseDeliveriesView,
  type TaskDetail,
  taskActivityChecklistCancellationPolicy,
  taskActivityChecklistCorrectionPolicy,
  watchSuggestionActivityView,
} from '@assistant/application/tasks';
import { loadConfig } from '@assistant/config';
import {
  FirestoreTaskActivityCommandRepository,
  FirestoreTaskActivityRepository,
  firestoreGeneratedMailCardActivity,
  firestorePlanReviewDismissals,
  firestorePulseCardRatings,
  firestorePulsePhoneHoldClaims,
  firestoreSavedPulseDeliveryClaims,
  firestoreScheduledSuggestionDismissals,
  readFirestoreCalendarReconnectCandidates,
  readFirestoreEveningActivity,
  readFirestoreLeaveTripActivity,
  readFirestoreMonthlyRenewalActivity,
  readFirestoreMorningStackActivity,
  readFirestorePulseActivity,
  readFirestoreWatchSuggestionActivity,
  readFirestoreWeeklyReconnectCandidates,
} from '@assistant/firestore';
import { firestoreReminderPhoneOutcomes } from '@assistant/firestore/reminder-cost-publications';
import { firestoreWatchActivity } from '@assistant/firestore/watch-activity';
import type {
  ActivityArchiveScope,
  CatchUpCandidateCounts,
  PendingChecklistCancellationInput,
  PendingChecklistCancellationOutcome,
  PendingChecklistCorrectionInput,
  PendingChecklistCorrectionOutcome,
  TaskActivityCommandOutcome,
  TaskDiscoveryInput,
} from '@assistant/persistence';
import {
  planningSuggestions,
  savedScheduledPublicationClaims,
  scheduledSuggestionKinds,
} from '@assistant/persistence';
import { readFirestoreProactivePublicationEvidence } from '@/lib/proactive-publication-evidence';
import {
  getAgentIdentity,
  getFirestoreInstallationStore,
  getRelationshipCadence,
  getTaskDiscoveryPorts,
} from '@/lib/server';

function firestoreActivity() {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER !== 'firestore') throw new Error('Firestore mode is not enabled');
  const repository = new FirestoreTaskActivityRepository(getFirestoreInstallationStore());
  return { repository, agentId: config.FIRESTORE_AGENT_ID };
}

export function listTaskActivity(input: {
  archived: boolean;
  filter: ActivityFilter;
  limit?: number;
}) {
  const { repository, agentId } = firestoreActivity();
  return listActivityWithRepository(repository, agentId, input);
}

export function getTaskActivityDetail(
  taskId: string,
  options: { pageSize?: number; before?: Date; cursor?: string } = {},
): Promise<TaskDetail | null> {
  const { repository, agentId } = firestoreActivity();
  return getTaskDetailWithRepository(repository, agentId, taskId, options);
}

/** Compact owner-scoped status read for refreshing rows already shown in Activity. */
export async function getTaskActivityStatus(taskId: string): Promise<ActivityStatus | null> {
  const { repository, agentId } = firestoreActivity();
  return getActivityStatusWithRepository(repository, agentId, taskId);
}

/** Owner-scoped commands for the configured Firestore installation. */
function firestoreActivityCommands() {
  const { FIRESTORE_AGENT_ID: agentId } = loadConfig();
  return {
    repository: new FirestoreTaskActivityCommandRepository(
      getFirestoreInstallationStore(),
      taskActivityChecklistCorrectionPolicy,
      taskActivityChecklistCancellationPolicy,
    ),
    agentId,
  };
}

/** Cancel one currently pending checklist item selected directly in Activity. */
export async function cancelTaskChecklistItemActivity(
  input: Omit<PendingChecklistCancellationInput, 'taskId'> & { taskId: string },
): Promise<PendingChecklistCancellationOutcome> {
  const { repository, agentId } = firestoreActivityCommands();
  return cancelPendingChecklistWithRepository(repository, agentId, input);
}

export function archiveTaskActivity(taskId: string): Promise<TaskActivityCommandOutcome> {
  const { repository, agentId } = firestoreActivityCommands();
  return archiveActivityWithRepository(repository, agentId, taskId);
}

export function restoreTaskActivity(taskId: string): Promise<TaskActivityCommandOutcome> {
  const { repository, agentId } = firestoreActivityCommands();
  return restoreActivityWithRepository(repository, agentId, taskId);
}

export function archiveOldTaskActivity(operationId?: string, scope?: ActivityArchiveScope) {
  const { repository, agentId } = firestoreActivityCommands();
  return archiveOldActivityWithRepository(repository, agentId, 30, operationId, scope);
}

/** Re-queue a stalled task (needs_attention → pending). */
export async function retryTaskActivity(taskId: string): Promise<TaskActivityCommandOutcome> {
  const { repository, agentId } = firestoreActivityCommands();
  return retryActivityWithRepository(repository, agentId, taskId);
}

/** Cancel owner work; the executor observes the terminal state at its next checkpoint. */
export async function cancelTaskActivity(taskId: string): Promise<TaskActivityCommandOutcome> {
  const { repository, agentId } = firestoreActivityCommands();
  return cancelActivityWithRepository(repository, agentId, taskId);
}

/** Revoke a task's autonomy grant so its next gated call parks for approval. */
export function revokeTaskActivityAutonomy(taskId: string): Promise<TaskActivityCommandOutcome> {
  const { repository, agentId } = firestoreActivityCommands();
  return revokeTaskAutonomyWithRepository(repository, agentId, taskId);
}

/** Raise a stalled task's hard cap and re-queue it in the same state change. */
export function raiseTaskActivityBudget(
  taskId: string,
  limit: number,
): Promise<TaskActivityCommandOutcome> {
  const { repository, agentId } = firestoreActivityCommands();
  return raiseTaskBudgetWithRepository(repository, agentId, taskId, limit);
}

/** Persist the Activity-selected private lookup correction for the configured owner. */
export async function reviseTaskActivityChecklistItem(
  input: PendingChecklistCorrectionInput,
): Promise<PendingChecklistCorrectionOutcome> {
  const { repository, agentId } = firestoreActivityCommands();
  return revisePendingChecklistWithRepository(repository, agentId, input);
}

export async function discoverTaskActivity(input: TaskDiscoveryInput) {
  const { repository, agentId } = await getTaskDiscoveryPorts();
  return discoverActivityWithRepository(repository, agentId, input);
}

/** Counts only delivered cards with an owned, attached suggestion. */
export async function getActivityPlanReviewDismissals(asOf: Date) {
  try {
    const { id } = await getAgentIdentity();
    const store = getFirestoreInstallationStore();
    const read = firestorePlanReviewDismissals(store);
    const [base, otherKinds, scheduled, mailCards] = await Promise.all([
      read(id, asOf),
      Promise.all(
        (Object.keys(planningSuggestions) as (keyof typeof planningSuggestions)[]).map(
          async (kind) => ({ label: planningSuggestions[kind], ...(await read(id, asOf, kind)) }),
        ),
      ),
      firestoreScheduledSuggestionDismissals(store)(id, asOf).catch(() => null),
      firestoreGeneratedMailCardActivity(store, id, asOf).catch(() => null),
    ]);
    const scheduledKinds =
      scheduled?.map(({ kind, ...counts }) => ({
        label: scheduledSuggestionKinds[kind],
        ...counts,
      })) ?? null;
    return {
      ...base,
      otherKinds,
      scheduledKinds,
      mailCards: mailCards && { label: 'Saved email cards', ...mailCards },
    };
  } catch {
    return null;
  }
}

function catchUpCandidateActivity(
  evidence: Awaited<ReturnType<typeof readFirestoreProactivePublicationEvidence>> | null,
): CatchUpCandidateCounts | null {
  let totals: CatchUpCandidateCounts | null = null;
  for (const publication of evidence?.publications ?? []) {
    if (publication.kind !== 'sweep-recovery' || !('catchUpCounts' in publication)) continue;
    const counts = publication.catchUpCounts;
    if (!counts) continue;
    if (!totals) {
      totals = { ...counts };
      continue;
    }
    totals.candidates += counts.candidates;
    totals.saved += counts.saved;
    totals.alreadyReported += counts.alreadyReported;
    totals.calendarOverlap += counts.calendarOverlap;
    totals.sameMailThread += counts.sameMailThread;
    totals.digestLimit += counts.digestLimit;
  }
  return totals;
}

export async function getActivityProactivePublications(asOf: Date) {
  try {
    const store = getFirestoreInstallationStore();
    const { id } = await getAgentIdentity();
    const [claims, evidence, reconnect, monthlyRenewals] = await Promise.allSettled([
      firestoreSavedPulseDeliveryClaims(store)(id, asOf),
      readFirestoreProactivePublicationEvidence(store, id, asOf, 'activity'),
      getRelationshipCadence(id)
        .then((repository) => repository.readWeeklyActivity(asOf))
        .catch(() => readFirestoreWeeklyReconnectCandidates(store, id, asOf)),
      readFirestoreMonthlyRenewalActivity(store, id, asOf),
    ]);
    const monthlyRenewalCandidates =
      monthlyRenewals.status === 'fulfilled' ? monthlyRenewals.value : null;
    const pulsePhoneOutcomes =
      evidence.status === 'fulfilled'
        ? (evidence.value.pulsePhoneOutcomes?.map(({ kind, ...counts }) => ({
            label: proactiveKindLabel(kind),
            ...counts,
          })) ?? null)
        : null;
    const morningSuggestionFeedback =
      evidence.status === 'fulfilled'
        ? (evidence.value.morningSuggestionFeedback?.map(({ kind, ...counts }) => ({
            label: proactiveKindLabel(kind),
            ...counts,
          })) ?? null)
        : null;
    const morningPhoneOutcomes =
      evidence.status === 'fulfilled' ? evidence.value.morningPhoneOutcomes : null;
    const weeklyRenewalCandidates =
      evidence.status === 'fulfilled' ? evidence.value.weeklyRenewalCandidates : null;
    const weekdayRenewalCandidates =
      evidence.status === 'fulfilled' ? evidence.value.weekdayRenewalCandidates : null;
    const weeklyBirthdayShippingCandidates =
      evidence.status === 'fulfilled' ? evidence.value.weeklyBirthdayShippingCandidates : null;
    const weeklyHolidayShippingCandidates =
      evidence.status === 'fulfilled' ? evidence.value.weeklyHolidayShippingCandidates : null;
    const weeklyOnCallCandidates =
      evidence.status === 'fulfilled' ? evidence.value.weeklyOnCallCandidates : null;
    const weeklyConflictCandidates =
      evidence.status === 'fulfilled' ? evidence.value.weeklyConflictCandidates : null;
    const weeklyVehicleCandidates =
      evidence.status === 'fulfilled' ? evidence.value.weeklyVehicleCandidates : null;
    const weeklySchoolCandidates =
      evidence.status === 'fulfilled' ? evidence.value.weeklySchoolCandidates : null;
    const calendarReconnectCandidates =
      claims.status === 'fulfilled'
        ? await readFirestoreCalendarReconnectCandidates(store, id, asOf, claims.value).catch(
            () => null,
          )
        : null;
    const weeklyReconnectCandidates = reconnect.status === 'fulfilled' ? reconnect.value : null;
    const commitmentClosureCandidates =
      evidence.status === 'fulfilled' ? evidence.value.commitmentClosureCandidates : null;
    const catchUpCandidates = catchUpCandidateActivity(
      evidence.status === 'fulfilled' ? evidence.value : null,
    );
    if (claims.status !== 'fulfilled')
      return {
        deliveries: null,
        publishingCosts: null,
        pulsePhoneOutcomes,
        morningSuggestionFeedback,
        morningPhoneOutcomes,
        weeklyRenewalCandidates,
        weekdayRenewalCandidates,
        monthlyRenewalCandidates,
        weeklyBirthdayShippingCandidates,
        weeklyHolidayShippingCandidates,
        weeklyOnCallCandidates,
        weeklyConflictCandidates,
        weeklyVehicleCandidates,
        weeklySchoolCandidates,
        calendarReconnectCandidates,
        weeklyReconnectCandidates,
        commitmentClosureCandidates,
        catchUpCandidates,
      };
    const publications = evidence.status === 'fulfilled' ? evidence.value.publications : null;
    const missingKinds = evidence.status === 'fulfilled' ? evidence.value.missingKinds : [];
    let deliveries: Awaited<ReturnType<typeof savedPulseDeliveriesView>> | null = null;
    try {
      const scheduled = savedScheduledPublicationClaims(
        publications?.filter(({ kind }) => kind !== 'pulse-execution') ?? [],
      );
      deliveries = await savedPulseDeliveriesView(async () => claims.value, id, asOf, scheduled);
    } catch {
      // A delivery overflow or conflicting receipt does not invalidate independently read panels.
    }
    let publishingCosts: ReturnType<typeof proactivePublishingCostsView> | null = null;
    try {
      if (publications) publishingCosts = proactivePublishingCostsView(claims.value, publications);
    } catch {
      // An invalid amount leaves the cost panel unavailable. Delivery is independently verified.
    }
    return {
      deliveries,
      publishingCosts,
      pulsePhoneOutcomes,
      morningSuggestionFeedback,
      morningPhoneOutcomes,
      weeklyRenewalCandidates,
      weekdayRenewalCandidates,
      monthlyRenewalCandidates,
      weeklyBirthdayShippingCandidates,
      weeklyHolidayShippingCandidates,
      weeklyOnCallCandidates,
      weeklyConflictCandidates,
      weeklyVehicleCandidates,
      weeklySchoolCandidates,
      calendarReconnectCandidates,
      weeklyReconnectCandidates,
      commitmentClosureCandidates,
      catchUpCandidates,
      scheduledCoverageUnavailable: publications === null || missingKinds.length > 0,
      missingPublicationKinds: missingKinds,
    };
  } catch {
    return {
      deliveries: null,
      publishingCosts: null,
      pulsePhoneOutcomes: null,
      morningSuggestionFeedback: null,
      morningPhoneOutcomes: null,
      weeklyRenewalCandidates: null,
      monthlyRenewalCandidates: null,
      weekdayRenewalCandidates: null,
      weeklyBirthdayShippingCandidates: null,
      weeklyHolidayShippingCandidates: null,
      weeklyOnCallCandidates: null,
      weeklyConflictCandidates: null,
      weeklyVehicleCandidates: null,
      weeklySchoolCandidates: null,
      calendarReconnectCandidates: null,
      weeklyReconnectCandidates: null,
      commitmentClosureCandidates: null,
      catchUpCandidates: null,
    };
  }
}

export async function getActivityMorningStackCandidates(asOf: Date) {
  try {
    const { id } = await getAgentIdentity();
    if (!id) return null;
    return morningStackCandidateActivityView(
      (await readFirestoreMorningStackActivity(getFirestoreInstallationStore(), id, asOf)).map(
        ({ counts }) => counts,
      ),
    );
  } catch {
    return null;
  }
}

export async function getActivityReminderPhoneOutcomes(asOf: Date) {
  try {
    const { id } = await getAgentIdentity();
    return await firestoreReminderPhoneOutcomes(getFirestoreInstallationStore(), id, asOf);
  } catch {
    return null;
  }
}

export async function getActivityEveningCandidates(asOf: Date) {
  try {
    const { id } = await getAgentIdentity();
    if (!id) return null;
    return eveningCandidateActivityView(
      await readFirestoreEveningActivity(getFirestoreInstallationStore(), id, asOf),
    );
  } catch {
    return null;
  }
}

// Keep malformed or over-capacity route history local to the leave-by read.
export async function getActivityLeaveByCandidates(asOf: Date) {
  try {
    const { id } = await getAgentIdentity();
    if (!id) return null;
    const rows = await readFirestoreLeaveTripActivity(getFirestoreInstallationStore(), id, asOf);
    return pulseCandidateActivityView(rows);
  } catch {
    return null;
  }
}

export async function getActivityPulseCandidates(asOf: Date) {
  try {
    const { id } = await getAgentIdentity();
    if (!id) return null;
    return pulseCandidateActivityView(
      await readFirestorePulseActivity(getFirestoreInstallationStore(), id, asOf),
    );
  } catch {
    return null;
  }
}

export async function getActivityPulsePhoneHolds(asOf: Date) {
  try {
    const { id } = await getAgentIdentity();
    if (!id) return null;
    return pulsePhoneHoldsView(
      firestorePulsePhoneHoldClaims(getFirestoreInstallationStore()),
      id,
      asOf,
    );
  } catch {
    return null;
  }
}

export async function getActivityPulseCardRatings(asOf: Date) {
  try {
    const { id } = await getAgentIdentity();
    if (!id) return null;
    return pulseCardRatingsView(
      firestorePulseCardRatings(getFirestoreInstallationStore()),
      id,
      asOf,
    );
  } catch {
    return null;
  }
}

/** Watch effects retain a latest disposition independently of the Pulse report. */
export async function getActivityWatchTelemetry(asOf: Date) {
  try {
    const { id } = await getAgentIdentity();
    if (!id) return null;
    const store = getFirestoreInstallationStore();
    const [matches, suggestions] = await Promise.allSettled([
      firestoreWatchActivity(store, id, asOf),
      readFirestoreWatchSuggestionActivity(store, id, asOf),
    ]);
    return {
      matches: matches.status === 'fulfilled' ? matches.value : null,
      suggestions:
        suggestions.status === 'fulfilled' ? watchSuggestionActivityView(suggestions.value) : null,
    };
  } catch {
    return null;
  }
}
