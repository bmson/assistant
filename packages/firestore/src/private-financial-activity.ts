import {
  matchesPayrollMessage,
  type PayrollSourceState,
  type Records,
} from '@assistant/persistence';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

export type PrivateFinancialActivity =
  | { status: 'off' }
  | { status: 'unavailable' }
  | { status: 'complete' | 'incomplete'; paychecks: number; charges: number };

const windowMs = 24 * 60 * 60 * 1000;
const recordLimit = 256;

export async function readFirestorePrivateFinancialActivity(
  store: InstallationStore,
  ownerId: string,
  asOf: Date,
): Promise<PrivateFinancialActivity> {
  try {
    return await store.db.runTransaction<PrivateFinancialActivity>(async (tx) => {
      const owners = await tx.get(store.collection('agents').limit(2));
      const owner = owners.docs[0];
      if (owners.size !== 1 || owner?.id !== documentKey(ownerId) || owner.get('id') !== ownerId)
        return { status: 'unavailable' };
      await assertPrivacyErasureInactiveInTransaction(tx, store, ownerId);
      const source = await tx.get(store.doc('payrollSources', ownerId));
      if (!source.exists) return { status: 'off' };
      if (source.get('agentId') !== ownerId) return { status: 'unavailable' };

      const { grant, records } = decodeRecord<PayrollSourceState>(source.get('state'));
      if (grant === null || grant?.enabled === false) return { status: 'off' };
      const enabledAt = Date.parse(grant?.enabledAt ?? '');
      const end = asOf.getTime();
      if (
        grant?.enabled !== true ||
        typeof grant.audience !== 'string' ||
        !grant.audience ||
        !Number.isFinite(enabledAt) ||
        !Number.isFinite(end) ||
        enabledAt > end ||
        !records ||
        typeof records !== 'object' ||
        Array.isArray(records) ||
        Object.keys(records).length > recordLimit
      )
        return { status: 'unavailable' };

      const counts = { paychecks: 0, charges: 0 };
      let incomplete = false;
      const candidates = Object.entries(records).flatMap(([recordId, record]) => {
        if (record.audience !== grant.audience || !record.receipt) return [];
        const receipt = record.receipt;
        const savedAt = Date.parse(receipt.savedAt);
        const postedAt = Date.parse(receipt.postedAt);
        if (!Number.isFinite(savedAt) || !Number.isFinite(postedAt)) {
          incomplete = true;
          return [];
        }
        // A re-import can move the record to the new audience and keep an old
        // receipt. The original posting and saved notice must also fit this grant.
        if (savedAt < end - windowMs || savedAt < enabledAt || postedAt < enabledAt) return [];
        if (
          savedAt === enabledAt ||
          savedAt > end ||
          postedAt > savedAt ||
          record.id !== recordId ||
          !/^[a-f0-9]{64}$/u.test(recordId) ||
          !Number.isSafeInteger(receipt.revision) ||
          receipt.revision <= 0 ||
          record.revision < receipt.revision ||
          !receipt.messageId ||
          !receipt.conversationId ||
          !receipt.taskId ||
          (receipt.purchase &&
            (!grant.chargeReview ||
              receipt.purchase.currency !== grant.chargeReview.currency ||
              !(receipt.purchase.amountMinor > grant.chargeReview.thresholdMinor)))
        ) {
          incomplete = true;
          return [];
        }
        return [{ recordId, receipt, savedAt }];
      });

      if (candidates.length) {
        const marker = await tx.get(store.doc('notificationConversations', ownerId));
        const conversationId = marker.get('conversationId');
        if (marker.get('agentId') !== ownerId || typeof conversationId !== 'string')
          return { status: 'incomplete', ...counts };
        const refs = new Map(
          candidates
            .filter(({ receipt }) => receipt.conversationId === conversationId)
            .map(({ receipt }) => [receipt.messageId, store.doc('messages', receipt.messageId)]),
        );
        const [conversation, ...messages] = await tx.getAll(
          store.doc('conversations', conversationId),
          ...refs.values(),
        );
        if (
          conversation?.get('id') !== conversationId ||
          conversation.get('agentId') !== ownerId ||
          conversation.get('channel') !== 'chat' ||
          conversation.get('isPrimary') !== false
        )
          return { status: 'incomplete', ...counts };
        const notices = new Map(
          messages.map((doc) => {
            const message = decodeRecord<Records['messages'] | undefined>(doc.data());
            return [doc.id, message];
          }),
        );
        for (const { recordId, receipt, savedAt } of candidates) {
          const ref = refs.get(receipt.messageId);
          const message = ref && notices.get(ref.id);
          const charge = Boolean(receipt.purchase);
          if (
            message?.id !== receipt.messageId ||
            message.conversationId !== receipt.conversationId ||
            message.taskId !== receipt.taskId ||
            message.role !== 'assistant' ||
            message.origin !== 'assistant' ||
            message.hiddenAt != null ||
            !(message.createdAt instanceof Date) ||
            message.createdAt.getTime() !== savedAt ||
            !matchesPayrollMessage(message.parts, recordId, receipt.revision, charge)
          ) {
            incomplete = true;
            continue;
          }
          if (charge) counts.charges += 1;
          else counts.paychecks += 1;
        }
      }
      return { status: incomplete ? 'incomplete' : 'complete', ...counts };
    });
  } catch {
    return { status: 'unavailable' };
  }
}
