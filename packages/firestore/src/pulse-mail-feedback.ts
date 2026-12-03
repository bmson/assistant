import {
  isPulseMailFeedbackReason,
  type PulseMailFeedbackChoice,
  type PulseMailFeedbackDelivery,
  type PulseMailFeedbackRepository,
  pulseMailSource,
  type Records,
} from '@assistant/persistence';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';

export class FirestorePulseMailFeedbackRepository implements PulseMailFeedbackRepository {
  constructor(readonly store: InstallationStore) {}

  async feedback(delivery: PulseMailFeedbackDelivery, choice?: PulseMailFeedbackChoice) {
    const { agentId, conversationId, messageId } = delivery;
    return this.store.db.runTransaction(
      async (tx) => {
        if (choice) await assertPrivacyErasureInactiveInTransaction(tx, this.store, agentId);
        const ref = this.store.doc('pulseMailFeedback', messageId);
        const [conversation, message, existing] = await tx.getAll(
          this.store.doc('conversations', conversationId),
          this.store.doc('messages', messageId),
          ref,
        );
        if (
          !conversation?.exists ||
          conversation.get('agentId') !== agentId ||
          conversation.get('id') !== conversationId ||
          !message?.exists ||
          message.get('id') !== messageId ||
          message.get('conversationId') !== conversationId
        )
          return null;
        const source = pulseMailSource(message.data() ?? {});
        if (!source) return null;
        const cardId = `mail-action:${source}`;
        if (existing?.exists) {
          const receipt = decodeRecord<Records['pulseMailFeedback']>(existing.data());
          if (
            receipt.agentId !== agentId ||
            receipt.messageId !== messageId ||
            receipt.cardId !== cardId ||
            !isPulseMailFeedbackReason(receipt.reason)
          )
            throw new Error('Feedback delivery mismatch');
          return {
            feedback: {
              reason: receipt.reason,
              operationId: receipt.operationId,
              savedAt: receipt.savedAt,
            },
          };
        }
        if (!choice) return { feedback: null };
        const feedback = { ...choice, savedAt: this.store.now() };
        tx.create(ref, encodeRecord({ agentId, messageId, cardId, ...feedback }));
        return { feedback };
      },
      choice ? undefined : { readOnly: true },
    );
  }
}
