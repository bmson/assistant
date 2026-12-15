import { createHash } from 'node:crypto';
import {
  monthlyRenewalActivityEvidence,
  monthlyRenewalTaskDueAt,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  pulseNoticeMessageId,
  RENEWAL_DIGEST_MESSAGE_PART,
  type Records,
  renewalDigestLedgerKeys,
} from '@assistant/persistence';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { savedOwnedChatNotice } from './pulse-deliveries.js';
import {
  decodeRecord,
  documentKey,
  type InstallationStore,
  proactiveMomentDocumentId,
} from './store.js';

// Bind the exact saved ledger and ordered source revisions without copying mail identifiers to a task.
export function monthlyPublicationHash(summary: unknown, items: unknown) {
  if (typeof summary !== 'string' || !Array.isArray(items) || !items.length) return null;
  const fields = items.map((item) => [
    item?.signalId,
    item?.sourceId,
    item?.revision,
    item?.renewalDate,
    item?.effectiveDate,
  ]);
  return createHash('sha256')
    .update(JSON.stringify([summary, fields]))
    .digest('hex');
}

/** Each monthly occurrence reports its latest fenced decision, including a parked attempt. */
export function readFirestoreMonthlyRenewalActivity(
  store: InstallationStore,
  agentId: string,
  asOf: Date,
) {
  return store.db.runTransaction(
    async (tx) => {
      await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
      const tasks = await tx.get(
        store
          .collection('tasks')
          .where('monthlyRenewalActivity.recordedAt', '>=', pulseDeliveryWindowStart(asOf))
          .where('monthlyRenewalActivity.recordedAt', '<', asOf)
          .select(
            'id',
            'agentId',
            'type',
            'trust',
            'parentTaskId',
            'conversationId',
            'externalEventId',
            'trigger',
            'monthlyRenewalActivity',
          )
          .limit(pulseDeliveryReadLimit + 1),
      );
      if (tasks.size > pulseDeliveryReadLimit) return null;
      const seen = new Set<string>();
      let previouslyReported: number | null = 0;
      const totals = {
        produced: 0,
        saved: 0,
        held: { sourceChanged: 0, permission: 0, dailyCap: 0, minGap: 0 },
      };
      for (const doc of tasks.docs) {
        const task = decodeRecord<Records['tasks'] & { monthlyRenewalActivity?: unknown }>(
          doc.data(),
        );
        if (task.agentId !== agentId) continue;
        const due = monthlyRenewalTaskDueAt(task);
        const parsed = monthlyRenewalActivityEvidence.safeParse(task.monthlyRenewalActivity);
        if (!task.id || doc.id !== documentKey(task.id) || !due || !parsed.success) return null;
        const counts = parsed.data;
        if (
          counts.occurrenceId !== task.externalEventId ||
          counts.recordedAt < due ||
          seen.has(counts.momentKey)
        )
          return null;
        if (counts.messageId !== null) {
          if (counts.messageId !== pulseNoticeMessageId(agentId, counts.momentKey)) return null;
          const momentId = proactiveMomentDocumentId(agentId, counts.momentKey);
          const [message, snapshot] = await Promise.all([
            savedOwnedChatNotice(tx, store, counts.messageId, agentId),
            tx.get(store.doc('proactiveMoments', momentId)),
          ]);
          const moment = decodeRecord<Records['proactiveMoments'] | undefined>(snapshot.data());
          const keys = renewalDigestLedgerKeys(moment?.summary);
          const parts = Array.isArray(message?.parts)
            ? message.parts.filter((part) => part?.type === RENEWAL_DIGEST_MESSAGE_PART)
            : [];
          if (
            message?.taskId !== task.id ||
            +message.createdAt !== +counts.recordedAt ||
            moment?.id !== momentId ||
            moment.agentId !== agentId ||
            moment.kind !== 'renewal' ||
            moment.momentKey !== counts.momentKey ||
            !(moment.deliveredAt instanceof Date) ||
            +moment.deliveredAt !== +counts.recordedAt ||
            keys?.length !== counts.saved ||
            new Set(keys).size !== counts.saved ||
            parts.length !== 1 ||
            !Array.isArray(parts[0]?.data?.items) ||
            parts[0].data.items.length !== counts.saved ||
            monthlyPublicationHash(moment.summary, parts[0].data.items) !== counts.publicationHash
          )
            return null;
        }
        seen.add(counts.momentKey);
        // Legacy and permission-revoked decisions do not establish a repeat count.
        if (counts.previouslyReported === undefined) previouslyReported = null;
        else if (previouslyReported !== null) previouslyReported += counts.previouslyReported;
        totals.produced += counts.produced;
        totals.saved += counts.saved;
        totals.held.sourceChanged += counts.held.sourceChanged;
        totals.held.permission += counts.held.permission;
        totals.held.dailyCap += counts.held.dailyCap;
        totals.held.minGap += counts.held.minGap;
      }
      return seen.size ? { ...totals, previouslyReported } : null;
    },
    { readOnly: true },
  );
}
