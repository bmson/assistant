import {
  isPulseMailFeedbackReason,
  matchesPulseRatingDelivery,
  type PulseCardRatingRepository,
  planPulseCardRatingWithReason,
  pulseMailSource,
  pulseRankingFeedback,
  type ReadPulseCardRatings,
} from '@assistant/persistence';
import { and, eq, gte, lt } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import {
  conversations,
  messages,
  proactiveMoments,
  pulseCardRatings,
  pulseMailFeedback,
} from './schema.js';

export function createPostgresPulseCardRatingRepository(db: Db): PulseCardRatingRepository {
  return {
    rating: (target, choice) =>
      db.transaction(async (tx) => {
        const { agentId, conversationId, messageId, cardId } = target;
        if (choice) {
          const [owner] = await tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(and(eq(conversations.id, conversationId), eq(conversations.agentId, agentId)));
          if (!owner) return null;
          await lockPostgresPrivacyObservationFence(tx, agentId);
        }
        const query = tx
          .select({ rating: pulseCardRatings, moment: proactiveMoments, message: messages })
          .from(pulseCardRatings)
          .innerJoin(proactiveMoments, eq(proactiveMoments.id, pulseCardRatings.momentId))
          .innerJoin(messages, eq(messages.id, pulseCardRatings.messageId))
          .innerJoin(conversations, eq(conversations.id, messages.conversationId))
          .where(
            and(
              eq(pulseCardRatings.agentId, agentId),
              eq(pulseCardRatings.messageId, messageId),
              eq(pulseCardRatings.cardId, cardId),
              eq(conversations.id, conversationId),
              eq(conversations.agentId, agentId),
            ),
          );
        const [row] = await (choice ? query.for('update') : query);
        if (!row || !matchesPulseRatingDelivery(row.rating, row.moment, row.message)) return null;

        const boundMail = pulseMailSource(row.message) !== undefined;
        if (boundMail && choice?.reason) return null;
        const [stored] = boundMail
          ? []
          : await tx
              .select()
              .from(pulseMailFeedback)
              .where(eq(pulseMailFeedback.messageId, messageId));
        if (stored && (stored.agentId !== agentId || stored.cardId !== cardId)) return null;
        const feedback =
          stored && isPulseMailFeedbackReason(stored.reason)
            ? { reason: stored.reason, operationId: stored.operationId, savedAt: stored.savedAt }
            : undefined;
        const { result, update, newFeedback } = planPulseCardRatingWithReason(
          row.rating,
          choice,
          feedback,
          new Date(),
        );
        if (update)
          await tx
            .update(pulseCardRatings)
            .set(update)
            .where(eq(pulseCardRatings.messageId, messageId));
        if (newFeedback)
          await tx.insert(pulseMailFeedback).values({ agentId, cardId, messageId, ...newFeedback });
        return result;
      }),
  };
}

export function postgresPulseCardRatings(db: Db): ReadPulseCardRatings {
  return async ({ agentId, since, until, limit, source }) => {
    if (source === 'morning-stack') return [];
    const deliveries = await db
      .select({ rating: pulseCardRatings, moment: proactiveMoments, message: messages })
      .from(pulseCardRatings)
      .innerJoin(proactiveMoments, eq(proactiveMoments.id, pulseCardRatings.momentId))
      .innerJoin(messages, eq(messages.id, pulseCardRatings.messageId))
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(
        and(
          eq(pulseCardRatings.agentId, agentId),
          eq(conversations.agentId, agentId),
          eq(conversations.channel, 'chat'),
          gte(pulseCardRatings.deliveredAt, since),
          lt(pulseCardRatings.deliveredAt, until),
        ),
      )
      .limit(limit);
    if (deliveries.length >= limit) throw new Error('Pulse rating read exceeded its bound');
    return deliveries.flatMap(({ rating, moment, message }) => {
      if (
        message.createdAt.getTime() !== rating.deliveredAt.getTime() ||
        !matchesPulseRatingDelivery(rating, moment, message)
      )
        return [];
      const feedback =
        source === 'pulse'
          ? pulseRankingFeedback(rating, moment.kind, message, until)
          : { kind: moment.kind, verdict: rating.verdict };
      return feedback ? [feedback] : [];
    });
  };
}
