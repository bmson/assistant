import {
  isPulseMailFeedbackReason,
  isReasonedCalendarPulseKind,
  matchesPulseRatingDelivery,
  type PulseCardRatingRepository,
  planPulseCardRatingWithReason,
  pulseCardVerdictAt,
  pulseMailSource,
  type ReadPulseCardRatings,
  readPulseRankingFeedback,
} from '@assistant/persistence';
import { and, eq, gte, lt, or } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import {
  commitmentSnoozeReceipts,
  commitments,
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
        if (
          isReasonedCalendarPulseKind(row.moment.kind) &&
          choice?.verdict === 'not_useful' &&
          !choice.reason &&
          (!feedback ||
            !row.rating.ratedAt ||
            !(
              +feedback.savedAt >= +row.rating.deliveredAt &&
              +feedback.savedAt <= +row.rating.ratedAt
            ))
        )
          return null;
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
    return db.transaction(
      async (tx) => {
        const deliveries = await tx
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
        const visible = deliveries.flatMap(({ rating, moment, message }) =>
          message.createdAt.getTime() === rating.deliveredAt.getTime() &&
          matchesPulseRatingDelivery(rating, moment, message)
            ? [{ rating, kind: moment.kind, message }]
            : [],
        );
        if (source !== 'pulse')
          return visible.map(({ rating, kind }) => ({
            kind,
            verdict: pulseCardVerdictAt(rating, rating.deliveredAt, until),
          }));
        return readPulseRankingFeedback(visible, until, async (targets) => {
          const receipts = await tx
            .select({
              operationId: commitmentSnoozeReceipts.operationId,
              receipt: commitmentSnoozeReceipts.receipt,
            })
            .from(commitmentSnoozeReceipts)
            .innerJoin(commitments, eq(commitments.id, commitmentSnoozeReceipts.commitmentId))
            .where(
              and(
                eq(commitments.agentId, agentId),
                or(
                  ...targets.map(({ id, operationId }) =>
                    and(
                      eq(commitmentSnoozeReceipts.commitmentId, id),
                      eq(commitmentSnoozeReceipts.operationId, operationId),
                    ),
                  ),
                ),
              ),
            );
          return new Map(receipts.map(({ operationId, receipt }) => [operationId, receipt]));
        });
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  };
}
