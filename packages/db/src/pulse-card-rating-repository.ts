import {
  matchesPulseRatingDelivery,
  type PulseCardRatingRepository,
  planPulseCardRating,
  type ReadPulseCardRatings,
} from '@assistant/persistence';
import { and, eq, gte, lt } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { conversations, messages, proactiveMoments, pulseCardRatings } from './schema.js';

export function createPostgresPulseCardRatingRepository(db: Db): PulseCardRatingRepository {
  return {
    rating: (target, choice) =>
      db.transaction(async (tx) => {
        const { agentId, conversationId, messageId, cardId } = target;
        if (choice) await lockPostgresPrivacyObservationFence(tx, agentId);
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

        const { result, update } = planPulseCardRating(row.rating, choice, new Date());
        if (update)
          await tx
            .update(pulseCardRatings)
            .set(update)
            .where(eq(pulseCardRatings.messageId, messageId));
        return result;
      }),
  };
}

export function postgresPulseCardRatings(db: Db): ReadPulseCardRatings {
  return async ({ agentId, since, until, limit }) => {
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
    return deliveries.flatMap(({ rating, moment, message }) =>
      message.createdAt.getTime() === rating.deliveredAt.getTime() &&
      matchesPulseRatingDelivery(rating, moment, message)
        ? [{ kind: moment.kind, verdict: rating.verdict }]
        : [],
    );
  };
}
