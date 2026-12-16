import {
  hasCalendarConflictNotice,
  hasLeaveByNoModelDispatchWitness,
  hasRenewalDigestNotice,
  isPulseRatingCard,
  isPulseRatingKind,
  isRecoveryPublicationKind,
  isScheduledPulseActivityTask,
  type LeaveByCostPublication,
  type ProactiveCostPublication,
  type PulseDeliveryClaim,
  pulseActivityEvidence,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  pulseNoModelPublicationDigest,
  type Records,
  recoveryCostPublication,
  renewalNoModelDispatchEvidence,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { savedMonthlyRenewalCardKeys } from './monthly-renewal-ratings.js';
import {
  assertPrivacyErasureInactiveInTransaction,
  pulseObservationGeneration,
} from './privacy-erasure.js';
import { readFirestorePublicationCosts } from './proactive-publishing-costs.js';
import { savedDirectPulseNotice } from './pulse-deliveries.js';
import { pulsePhoneTarget, readPulsePhoneOutcomes } from './pulse-phone-outcomes.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

function scheduledExecution(task: Records['tasks'], agentId: string, renewal: boolean) {
  const trigger = task.trigger as {
    source?: unknown;
    externalEventId?: unknown;
    payload?: { job?: unknown; scheduleId?: unknown; occurrenceId?: unknown };
  } | null;
  const payload = trigger?.payload;
  const job = payload?.job;
  return (
    task.agentId === agentId &&
    task.type === 'scheduled' &&
    task.trust === 'assistant' &&
    !task.parentTaskId &&
    trigger?.source === 'schedule' &&
    typeof payload?.scheduleId === 'string' &&
    !!task.externalEventId &&
    task.externalEventId.startsWith(`schedule:${payload.scheduleId}:`) &&
    task.externalEventId === trigger.externalEventId &&
    task.externalEventId === payload.occurrenceId &&
    (renewal
      ? job === 'renewal.digest'
      : job === 'pulse.check' ||
        job === 'life-awareness.review' ||
        isScheduledPulseActivityTask(task))
  );
}

type Publication = Omit<ProactiveCostPublication, 'events' | 'attempts'>;

type PulseTask = Records['tasks'] & { pulseActivity?: unknown; pulsePublicationDigest?: unknown };

type PulseExecution = {
  publication: Publication;
  task: PulseTask;
  message: Records['messages'];
  moment: Records['proactiveMoments'];
};

async function verifiedPulsePublisher(
  tx: Transaction,
  store: InstallationStore,
  { publication, task, message, moment }: PulseExecution,
  observationFence: string | null | undefined,
) {
  if (
    observationFence === undefined ||
    typeof task.pulsePublicationDigest !== 'string' ||
    task.status !== 'done' ||
    task.archivedAt ||
    publication.cardKeys.length !== 1 ||
    !Array.isArray(message.parts) ||
    message.parts.filter((part) => part?.type === 'data-card').length !== 1
  )
    return false;
  const activity = pulseActivityEvidence.safeParse(task.pulseActivity);
  if (
    !activity.success ||
    activity.data.recordedAt < message.createdAt ||
    task.pulsePublicationDigest !==
      pulseNoModelPublicationDigest(task, activity.data.candidates, {
        kind: moment.kind,
        momentKey: moment.momentKey,
        messageId: message.id,
        conversationId: message.conversationId,
        deliveredAt: message.createdAt,
        observationFence,
      })
  )
    return false;

  // A second publication can be hidden or outside the reporting window.
  // A single visible card alone never establishes an exclusive operation.
  const messages = await tx.get(
    store.collection('messages').where('taskId', '==', task.id).select('id').limit(2),
  );
  return messages.size === 1 && messages.docs[0]?.id === documentKey(message.id);
}

async function readPulseExecutionCosts(
  tx: Transaction,
  store: InstallationStore,
  execution: PulseExecution,
  observationFence: string | null | undefined,
): Promise<ProactiveCostPublication> {
  const { publication, moment } = execution;
  try {
    const noModelDispatch = await verifiedPulsePublisher(tx, store, execution, observationFence);
    const costs = await readFirestorePublicationCosts(
      tx,
      store,
      { ...publication, noModelDispatch },
      {
        requireEmptyLedger: noModelDispatch,
      },
    );
    if (
      noModelDispatch &&
      !('costEvidenceUnavailable' in costs && costs.costEvidenceUnavailable) &&
      !('modelCallObserved' in costs && costs.modelCallObserved)
    )
      return { ...costs, verifiedPulseKind: moment.kind };
    return costs;
  } catch {
    // The independent saved claim survives a failed optional cost read.
    return { ...publication, costEvidenceUnavailable: true, events: [], attempts: [] };
  }
}

export async function firestorePulseCostPublications(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
  includePhoneOutcomes = false,
) {
  return store.db.runTransaction(
    async (tx) => {
      const moments = await tx.get(
        store
          .collection('proactiveMoments')
          .where('agentId', '==', agentId)
          .where('deliveredAt', '>=', pulseDeliveryWindowStart(asOf))
          .where('deliveredAt', '<', asOf)
          .limit(pulseDeliveryReadLimit + 1),
      );
      if (moments.size > pulseDeliveryReadLimit)
        throw new Error('Pulse cost publication read exceeded its bound');

      const bindings = await Promise.all(
        moments.docs.map(async (doc) => {
          const moment = decodeRecord<Records['proactiveMoments']>(doc.data());
          const renewal = moment.kind === 'renewal';
          if (
            moment.agentId !== agentId ||
            typeof moment.momentKey !== 'string' ||
            !moment.momentKey ||
            !(moment.deliveredAt instanceof Date) ||
            (renewal
              ? !/^renewal:digest:[0-9]{4}-(?:0[1-9]|1[0-2])$/u.test(moment.momentKey)
              : !isPulseRatingKind(moment.kind) && !isRecoveryPublicationKind(moment.kind))
          )
            return null;
          const message = await savedDirectPulseNotice(tx, store, moment, doc.id);
          if (message && isRecoveryPublicationKind(moment.kind))
            return {
              recovery: recoveryCostPublication(agentId, moment, message),
              recoveryMessage: message,
            };
          // Direct conflicts predate rating controls. Match Activity's delivery
          // evidence without treating the notice as a vote or a priced task.
          if (message && moment.kind === 'conflict-proposal')
            return hasCalendarConflictNotice(message.parts, moment.momentKey)
              ? { message, moment, renewal }
              : null;
          if (
            !message ||
            (renewal
              ? !hasRenewalDigestNotice(message.parts)
              : !isPulseRatingCard(message.parts, moment.momentKey, moment.kind))
          )
            return null;
          return { message, moment, renewal };
        }),
      );

      const tasks = new Map<string, PulseTask>();
      const taskIds = [
        ...new Set(
          bindings.flatMap((binding) => (binding?.message?.taskId ? [binding.message.taskId] : [])),
        ),
      ];
      if (taskIds.length > 0) {
        const docs = await tx.getAll(...taskIds.map((id) => store.doc('tasks', id)));
        for (const doc of docs) {
          if (!doc.exists) continue;
          const task = decodeRecord<PulseTask>(doc.data());
          if (typeof task.id === 'string' && doc.id === documentKey(task.id))
            tasks.set(task.id, task);
        }
      }
      const claims: PulseDeliveryClaim[] = [];
      const phoneTargets: NonNullable<ReturnType<typeof pulsePhoneTarget>>[] = [];
      const pulseExecutions = new Map<string, PulseExecution>();
      const renewalPublications: Publication[] = [];
      const recoveryPublications = [];
      const departures: LeaveByCostPublication[] = [];
      for (const binding of bindings) {
        if (!binding) continue;
        if (binding.recovery) {
          const { kind, publicationKey } = binding.recovery;
          claims.push({ kind, momentKey: publicationKey, hasSavedNotice: true });
          recoveryPublications.push(binding.recovery);
          if (includePhoneOutcomes) {
            const target = pulsePhoneTarget(
              { momentKey: publicationKey, kind },
              binding.recoveryMessage,
            );
            if (target) phoneTargets.push(target);
          }
          continue;
        }
        if (!binding.message) continue;
        const { message, moment, renewal } = binding;
        const task = message.taskId ? tasks.get(message.taskId) : undefined;
        if (!renewal || !task || !scheduledExecution(task, agentId, renewal))
          claims.push({ momentKey: moment.momentKey, kind: moment.kind, hasSavedNotice: true });
        if (moment.kind === 'leave-by') {
          if (message.taskId == null) {
            departures.push({
              kind: 'leave-by',
              publicationKey: moment.momentKey,
              messageId: message.id,
              taskId: null,
              cardKeys: [],
              taskDone: true,
              canonicalPublication: true,
              noModelDispatch: hasLeaveByNoModelDispatchWitness(
                message.parts,
                moment.momentKey,
                moment.deliveredAt,
              ),
              events: [],
              attempts: [],
            });
          }
          if (includePhoneOutcomes) {
            const target = pulsePhoneTarget(
              { momentKey: moment.momentKey, kind: moment.kind },
              message,
            );
            if (target) phoneTargets.push(target);
          }
          continue;
        }
        if (!task || !scheduledExecution(task, agentId, renewal) || !task.externalEventId) continue;
        if (renewal) {
          const witness = renewalNoModelDispatchEvidence(
            message.parts,
            task.id,
            task.externalEventId,
          );
          renewalPublications.push({
            kind: 'renewal',
            publicationKey: moment.momentKey,
            messageId: message.id,
            taskId: task.id,
            // A failed optional child read cannot invalidate the saved digest.
            cardKeys: await savedMonthlyRenewalCardKeys(tx, store, task, message, moment).catch(
              () => [],
            ),
            canonicalPublication: true,
            taskDone: task.status === 'done',
            noModelDispatch: witness === 'verified',
            ...(witness === 'conflicting' ? { costEvidenceUnavailable: true } : {}),
          });
        } else {
          if (
            includePhoneOutcomes &&
            isScheduledPulseActivityTask(task) &&
            isPulseRatingKind(moment.kind)
          ) {
            const target = pulsePhoneTarget(
              { momentKey: moment.momentKey, kind: moment.kind },
              message,
            );
            if (target) phoneTargets.push(target);
          }
          const publication: Publication = pulseExecutions.get(task.id)?.publication ?? {
            kind: 'pulse-execution',
            publicationKey: `pulse-execution:${task.id}`,
            messageId: message.id,
            taskId: task.id,
            cardKeys: [],
            canonicalPublication: true,
            taskDone: task.status === 'done',
            noModelDispatch: false,
          };
          publication.cardKeys.push(moment.momentKey);
          pulseExecutions.set(task.id, { publication, message, moment, task });
        }
      }
      const executions = [...pulseExecutions.values()];
      const observationFence = executions.some(
        ({ task }) => typeof task.pulsePublicationDigest === 'string',
      )
        ? await tx
            .get(store.doc('privacyErasureJobs', agentId))
            .then((row) => pulseObservationGeneration(row, agentId))
            .catch(() => undefined)
        : undefined;
      const publications = await Promise.all([
        ...renewalPublications.map((publication) => {
          const unavailable = {
            ...publication,
            costEvidenceUnavailable: true as const,
            events: [],
            attempts: [],
          };
          return publication.costEvidenceUnavailable
            ? unavailable
            : readFirestorePublicationCosts(tx, store, publication).catch(() => unavailable);
        }),
        ...executions.map((execution) =>
          readPulseExecutionCosts(tx, store, execution, observationFence),
        ),
      ]);
      const phoneOutcomes = includePhoneOutcomes
        ? await assertPrivacyErasureInactiveInTransaction(tx, store, agentId)
            .then(() => readPulsePhoneOutcomes(tx, store, agentId, asOf, phoneTargets))
            .catch(() => null)
        : null;
      return {
        claims,
        publications: [...publications, ...recoveryPublications, ...departures],
        phoneOutcomes,
      };
    },
    { readOnly: true },
  );
}
