import {
  postgresPulseCardRatingsView,
  postgresPulsePhoneHoldsView,
  pulseCardRatingsView,
  pulsePhoneHoldsView,
} from '@assistant/application/proactive-health';
import {
  type ActivityFilter,
  type ActivityStatus,
  archiveActivity,
  archiveActivityWithRepository,
  archiveOldActivity,
  archiveOldActivityWithRepository,
  cancelActivity,
  cancelActivityWithRepository,
  cancelPendingChecklistActivity,
  cancelPendingChecklistWithRepository,
  discoverActivityWithRepository,
  getActivityStatusWithRepository,
  getActivityStatus as getPostgresActivityStatus,
  getPostgresPlanReviewDismissalReader,
  getPostgresProactivePublicationReaders,
  getTaskDetail,
  getTaskDetailWithRepository,
  listActivity,
  listActivityWithRepository,
  proactivePublishingCostsView,
  raiseTaskBudget,
  raiseTaskBudgetWithRepository,
  restoreActivity,
  restoreActivityWithRepository,
  retryActivity,
  retryActivityWithRepository,
  revisePendingChecklistWithRepository,
  revokeTaskAutonomy,
  revokeTaskAutonomyWithRepository,
  savedPulseDeliveriesView,
  type TaskDetail,
  taskActivityChecklistCancellationPolicy,
  taskActivityChecklistCorrectionPolicy,
} from '@assistant/application/tasks';
import { loadConfig } from '@assistant/config';
import {
  FirestoreTaskActivityCommandRepository,
  FirestoreTaskActivityRepository,
  firestorePlanReviewDismissals,
  firestorePulseCardRatings,
  firestorePulsePhoneHoldClaims,
  firestoreSavedPulseDeliveryClaims,
} from '@assistant/firestore';
import { firestoreWatchActivity } from '@assistant/firestore/watch-activity';
import type {
  ActivityArchiveScope,
  PendingChecklistCancellationInput,
  PendingChecklistCancellationOutcome,
  PendingChecklistCorrectionInput,
  PendingChecklistCorrectionOutcome,
  TaskActivityCommandOutcome,
  TaskDiscoveryInput,
} from '@assistant/persistence';
import { planningSuggestions, savedScheduledPublicationClaims } from '@assistant/persistence';
import { readFirestoreProactivePublicationEvidence } from '@/lib/proactive-publication-evidence';
import {
  getAgentIdentity,
  getDb,
  getFirestoreInstallationStore,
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
  if (loadConfig().PERSISTENCE_DRIVER === 'firestore') {
    const { repository, agentId } = firestoreActivity();
    return listActivityWithRepository(repository, agentId, input);
  }
  return listActivity(getDb(), input);
}

export function getTaskActivityDetail(
  taskId: string,
  options: { pageSize?: number; before?: Date; cursor?: string } = {},
): Promise<TaskDetail | null> {
  if (loadConfig().PERSISTENCE_DRIVER === 'firestore') {
    const { repository, agentId } = firestoreActivity();
    return getTaskDetailWithRepository(repository, agentId, taskId, options);
  }
  return getTaskDetail(getDb(), taskId, options);
}

/** Compact owner-scoped status read for refreshing rows already shown in Activity. */
export async function getTaskActivityStatus(taskId: string): Promise<ActivityStatus | null> {
  if (loadConfig().PERSISTENCE_DRIVER === 'firestore') {
    const { repository, agentId } = firestoreActivity();
    return getActivityStatusWithRepository(repository, agentId, taskId);
  }
  return getPostgresActivityStatus(getDb(), taskId);
}

/** Owner-scoped task commands for the configured driver; null outside Firestore mode. */
function firestoreActivityCommands() {
  if (loadConfig().PERSISTENCE_DRIVER !== 'firestore') return null;
  const { agentId } = firestoreActivity();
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
  const firestore = firestoreActivityCommands();
  if (firestore)
    return cancelPendingChecklistWithRepository(firestore.repository, firestore.agentId, input);
  return cancelPendingChecklistActivity(getDb(), input);
}

export function archiveTaskActivity(taskId: string): Promise<TaskActivityCommandOutcome> {
  const firestore = firestoreActivityCommands();
  if (firestore)
    return archiveActivityWithRepository(firestore.repository, firestore.agentId, taskId);
  return archiveActivity(getDb(), taskId);
}

export function restoreTaskActivity(taskId: string): Promise<TaskActivityCommandOutcome> {
  const firestore = firestoreActivityCommands();
  if (firestore)
    return restoreActivityWithRepository(firestore.repository, firestore.agentId, taskId);
  return restoreActivity(getDb(), taskId);
}

export function archiveOldTaskActivity(operationId?: string, scope?: ActivityArchiveScope) {
  const firestore = firestoreActivityCommands();
  if (firestore) {
    return operationId || scope
      ? archiveOldActivityWithRepository(
          firestore.repository,
          firestore.agentId,
          30,
          operationId,
          scope,
        )
      : archiveOldActivityWithRepository(firestore.repository, firestore.agentId);
  }
  return scope ? archiveOldActivity(getDb(), 30, scope) : archiveOldActivity(getDb());
}

/** Re-queue a stalled task (needs_attention → pending). */
export async function retryTaskActivity(taskId: string): Promise<TaskActivityCommandOutcome> {
  const firestore = firestoreActivityCommands();
  if (firestore)
    return retryActivityWithRepository(firestore.repository, firestore.agentId, taskId);
  return retryActivity(getDb(), taskId);
}

/** Cancel owner work; the executor observes the terminal state at its next checkpoint. */
export async function cancelTaskActivity(taskId: string): Promise<TaskActivityCommandOutcome> {
  const firestore = firestoreActivityCommands();
  if (firestore) {
    return cancelActivityWithRepository(firestore.repository, firestore.agentId, taskId);
  }
  return cancelActivity(getDb(), taskId);
}

/** Revoke a task's autonomy grant so its next gated call parks for approval. */
export function revokeTaskActivityAutonomy(taskId: string): Promise<TaskActivityCommandOutcome> {
  const firestore = firestoreActivityCommands();
  if (firestore)
    return revokeTaskAutonomyWithRepository(firestore.repository, firestore.agentId, taskId);
  return revokeTaskAutonomy(getDb(), taskId);
}

/** Raise a stalled task's hard cap and re-queue it in the same state change. */
export function raiseTaskActivityBudget(
  taskId: string,
  limit: number,
): Promise<TaskActivityCommandOutcome> {
  const firestore = firestoreActivityCommands();
  if (firestore)
    return raiseTaskBudgetWithRepository(firestore.repository, firestore.agentId, taskId, limit);
  return raiseTaskBudget(getDb(), taskId, limit);
}

/** Persist the Activity-selected private lookup correction for the configured owner. */
export async function reviseTaskActivityChecklistItem(
  input: PendingChecklistCorrectionInput,
): Promise<PendingChecklistCorrectionOutcome> {
  const firestore = firestoreActivityCommands();
  if (!firestore) throw new Error('Firestore mode is not enabled');
  return revisePendingChecklistWithRepository(firestore.repository, firestore.agentId, input);
}

export async function discoverTaskActivity(input: TaskDiscoveryInput) {
  const { repository, agentId } = await getTaskDiscoveryPorts();
  return discoverActivityWithRepository(repository, agentId, input);
}

/** Counts only delivered cards with an owned, attached suggestion. */
export async function getActivityPlanReviewDismissals(asOf: Date) {
  try {
    const { id, read } =
      loadConfig().PERSISTENCE_DRIVER === 'firestore'
        ? {
            id: (await getAgentIdentity()).id,
            read: firestorePlanReviewDismissals(getFirestoreInstallationStore()),
          }
        : await getPostgresPlanReviewDismissalReader(getDb());
    const [base, otherKinds] = await Promise.all([
      read(id, asOf),
      Promise.all(
        (Object.keys(planningSuggestions) as (keyof typeof planningSuggestions)[]).map(
          async (kind) => ({ label: planningSuggestions[kind], ...(await read(id, asOf, kind)) }),
        ),
      ),
    ]);
    return { ...base, otherKinds };
  } catch {
    return null;
  }
}

export async function getActivityProactivePublications(asOf: Date) {
  try {
    const firestore = loadConfig().PERSISTENCE_DRIVER === 'firestore';
    const store = firestore ? getFirestoreInstallationStore() : null;
    const {
      id,
      claims: readClaims,
      publications: readPublications,
    } = store
      ? {
          id: (await getAgentIdentity()).id,
          claims: firestoreSavedPulseDeliveryClaims(store),
          publications: (agentId: string, at: Date) =>
            readFirestoreProactivePublicationEvidence(store, agentId, at),
        }
      : await getPostgresProactivePublicationReaders(getDb()).then(({ id, claims, briefings }) => ({
          id,
          claims,
          publications: async (agentId: string, at: Date) => ({
            publications: await briefings(agentId, at),
            missingKinds: [],
          }),
        }));
    const [claims, evidence] = await Promise.allSettled([
      readClaims(id, asOf),
      readPublications(id, asOf),
    ]);
    if (claims.status !== 'fulfilled') return { deliveries: null, publishingCosts: null };
    const publications = evidence.status === 'fulfilled' ? evidence.value.publications : null;
    const missingKinds = evidence.status === 'fulfilled' ? evidence.value.missingKinds : [];
    const scheduled = savedScheduledPublicationClaims(
      publications?.filter(({ kind }) => kind !== 'pulse-execution') ?? [],
    );
    const deliveries = await savedPulseDeliveriesView(
      async () => [...claims.value, ...scheduled],
      id,
      asOf,
    );
    let publishingCosts: ReturnType<typeof proactivePublishingCostsView> | null = null;
    try {
      if (publications) publishingCosts = proactivePublishingCostsView(claims.value, publications);
    } catch {
      // An invalid amount leaves the cost panel unavailable. Delivery is independently verified.
    }
    return {
      deliveries,
      publishingCosts,
      scheduledCoverageUnavailable: publications === null || missingKinds.length > 0,
      missingPublicationKinds: missingKinds,
    };
  } catch {
    return { deliveries: null, publishingCosts: null };
  }
}

export async function getActivityPulsePhoneHolds(asOf: Date) {
  try {
    if (loadConfig().PERSISTENCE_DRIVER === 'postgres')
      return await postgresPulsePhoneHoldsView(getDb(), asOf);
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
    if (loadConfig().PERSISTENCE_DRIVER === 'postgres')
      return await postgresPulseCardRatingsView(getDb(), asOf);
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
    return id ? await firestoreWatchActivity(getFirestoreInstallationStore(), id, asOf) : null;
  } catch {
    return null;
  }
}
