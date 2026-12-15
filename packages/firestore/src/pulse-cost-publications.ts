import {
  hasLeaveByNoModelDispatchWitness,
  hasRenewalDigestNotice,
  isPulseRatingCard,
  isPulseRatingKind,
  isRecoveryPublicationKind,
  isScheduledPulseActivityTask,
  type LeaveByCostPublication,
  type ProactiveCostPublication,
  type PulseDeliveryClaim,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  pulseNoticeMessageId,
  type Records,
  recoveryCostPublication,
  renewalNoModelDispatchEvidence,
} from '@assistant/persistence';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { readFirestorePublicationCosts } from './proactive-publishing-costs.js';
import { savedOwnedChatNotice } from './pulse-deliveries.js';
import { pulsePhoneTarget, readPulsePhoneOutcomes } from './pulse-phone-outcomes.js';
import {
  decodeRecord,
  documentKey,
  type InstallationStore,
  proactiveMomentDocumentId,
} from './store.js';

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
    (renewal ? job === 'renewal.digest' : job === 'pulse.check' || job === 'life-awareness.review')
  );
}

type Publication = Omit<ProactiveCostPublication, 'events' | 'attempts'>;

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
            moment.id !== proactiveMomentDocumentId(agentId, moment.momentKey) ||
            doc.id !== documentKey(moment.id) ||
            (renewal
              ? !/^renewal:digest:[0-9]{4}-(?:0[1-9]|1[0-2])$/u.test(moment.momentKey)
              : !isPulseRatingKind(moment.kind) && !isRecoveryPublicationKind(moment.kind))
          )
            return null;
          const message = await savedOwnedChatNotice(
            tx,
            store,
            pulseNoticeMessageId(agentId, moment.momentKey),
            agentId,
          );
          if (message && isRecoveryPublicationKind(moment.kind))
            return { recovery: recoveryCostPublication(agentId, moment, message) };
          if (
            !message ||
            +message.createdAt !== +moment.deliveredAt ||
            (renewal
              ? !hasRenewalDigestNotice(message.parts)
              : !isPulseRatingCard(message.parts, moment.momentKey, moment.kind))
          )
            return null;
          return { message, moment, renewal };
        }),
      );

      const tasks = new Map<string, Records['tasks']>();
      const taskIds = [
        ...new Set(
          bindings.flatMap((binding) => (binding?.message?.taskId ? [binding.message.taskId] : [])),
        ),
      ];
      if (taskIds.length > 0) {
        const docs = await tx.getAll(...taskIds.map((id) => store.doc('tasks', id)));
        for (const doc of docs) {
          if (!doc.exists) continue;
          const task = decodeRecord<Records['tasks']>(doc.data());
          if (typeof task.id === 'string' && doc.id === documentKey(task.id))
            tasks.set(task.id, task);
        }
      }
      const claims: PulseDeliveryClaim[] = [];
      const phoneTargets: NonNullable<ReturnType<typeof pulsePhoneTarget>>[] = [];
      const pulseExecutions = new Map<string, Publication>();
      const renewalPublications: Publication[] = [];
      const recoveryPublications = [];
      const departures: LeaveByCostPublication[] = [];
      for (const binding of bindings) {
        if (!binding) continue;
        if (binding.recovery) {
          const { kind, publicationKey } = binding.recovery;
          claims.push({ kind, momentKey: publicationKey, hasSavedNotice: true });
          recoveryPublications.push(binding.recovery);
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
            cardKeys: [],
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
          const execution = pulseExecutions.get(task.id) ?? {
            kind: 'pulse-execution',
            publicationKey: `pulse-execution:${task.id}`,
            messageId: message.id,
            taskId: task.id,
            cardKeys: [],
            canonicalPublication: true,
            taskDone: task.status === 'done',
            noModelDispatch: false,
          };
          execution.cardKeys.push(moment.momentKey);
          pulseExecutions.set(task.id, execution);
        }
      }
      const publications = await Promise.all(
        [...renewalPublications, ...pulseExecutions.values()].map((publication) =>
          publication.costEvidenceUnavailable
            ? { ...publication, events: [], attempts: [] }
            : readFirestorePublicationCosts(tx, store, publication),
        ),
      );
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
