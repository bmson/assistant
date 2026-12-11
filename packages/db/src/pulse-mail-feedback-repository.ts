import {
  isPulseMailFeedbackReason,
  type PulseMailFeedbackRepository,
  pulseMailSource,
} from '@assistant/persistence';
import { and, eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { conversations, messages, pulseMailFeedback } from './schema.js';

export function createPostgresPulseMailFeedbackRepository(db: Db): PulseMailFeedbackRepository {
  return {
    feedback: (delivery, choice) =>
      db.transaction(async (tx) => {
        const { agentId, conversationId, messageId } = delivery;
        if (choice) {
          const [owned] = await tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(and(eq(conversations.id, conversationId), eq(conversations.agentId, agentId)));
          if (!owned) return null;
          await lockPostgresPrivacyObservationFence(tx, agentId);
        }
        const matchedMessage = tx
          .select({
            role: messages.role,
            origin: messages.origin,
            hiddenAt: messages.hiddenAt,
            parts: messages.parts,
          })
          .from(messages)
          .innerJoin(conversations, eq(messages.conversationId, conversations.id))
          .where(
            and(
              eq(messages.id, messageId),
              eq(conversations.id, conversationId),
              eq(conversations.agentId, agentId),
            ),
          );
        const [message] = await (choice ? matchedMessage.for('update') : matchedMessage);
        const source = message && pulseMailSource(message);
        if (!source) return null;
        const cardId = `mail-action:${source}`;
        if (choice) {
          await tx
            .insert(pulseMailFeedback)
            .values({
              agentId,
              messageId,
              cardId,
              ...choice,
            })
            .onConflictDoNothing({ target: pulseMailFeedback.messageId });
        }
        const [receipt] = await tx
          .select()
          .from(pulseMailFeedback)
          .where(eq(pulseMailFeedback.messageId, messageId));
        if (!receipt) return { feedback: null };
        if (
          receipt.agentId !== agentId ||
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
      }),
  };
}
