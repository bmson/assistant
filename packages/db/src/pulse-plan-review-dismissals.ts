import {
  countPlanReviewDismissals,
  matchesPlanReviewSuggestion,
  planReviewDeliveryStart,
  planReviewMomentKind,
  planReviewReadLimit,
  type ReadPlanReviewDismissals,
} from '@assistant/persistence';
import { and, eq, gte, lt, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { conversations, messages, proactiveMoments, suggestions } from './schema.js';

export function postgresPlanReviewDismissals(db: Db): ReadPlanReviewDismissals {
  return async (agentId, asOf) => {
    const rows = await db
      .select({
        moment: {
          agentId: proactiveMoments.agentId,
          momentKey: proactiveMoments.momentKey,
          deliveredAt: proactiveMoments.deliveredAt,
        },
        message: {
          id: messages.id,
          conversationId: messages.conversationId,
          role: messages.role,
          origin: messages.origin,
          createdAt: messages.createdAt,
          parts: messages.parts,
        },
        suggestion: {
          id: suggestions.id,
          agentId: suggestions.agentId,
          conversationId: suggestions.conversationId,
          origin: suggestions.origin,
          sourceRef: suggestions.sourceRef,
          createdAt: suggestions.createdAt,
          status: suggestions.status,
        },
      })
      .from(proactiveMoments)
      .innerJoin(
        suggestions,
        and(
          eq(suggestions.agentId, proactiveMoments.agentId),
          eq(suggestions.sourceRef, proactiveMoments.momentKey),
          eq(suggestions.origin, 'pulse'),
          eq(suggestions.createdAt, proactiveMoments.deliveredAt),
        ),
      )
      .innerJoin(
        conversations,
        and(eq(conversations.id, suggestions.conversationId), eq(conversations.agentId, agentId)),
      )
      .innerJoin(
        messages,
        and(
          eq(messages.conversationId, conversations.id),
          eq(messages.createdAt, proactiveMoments.deliveredAt),
          eq(messages.role, 'assistant'),
          eq(messages.origin, 'assistant'),
          sql`${messages.parts} @> jsonb_build_array(
            jsonb_build_object('type', 'suggestion', 'suggestionId', ${suggestions.id}),
            jsonb_build_object('type', 'data-card', 'data',
              jsonb_build_object('id', ${proactiveMoments.momentKey}, 'kind', 'proactive-alert',
                'category', 'commitment'))
          )`,
        ),
      )
      .where(
        and(
          eq(proactiveMoments.agentId, agentId),
          eq(proactiveMoments.kind, planReviewMomentKind),
          gte(proactiveMoments.deliveredAt, planReviewDeliveryStart(asOf)),
          lt(proactiveMoments.deliveredAt, asOf),
        ),
      )
      .limit(planReviewReadLimit + 1);

    if (rows.length > planReviewReadLimit)
      throw new Error('Plan review dismissal read exceeded its bound');
    return countPlanReviewDismissals(
      rows.flatMap(({ moment, message, suggestion }) =>
        matchesPlanReviewSuggestion(moment, message, suggestion)
          ? [{ momentKey: moment.momentKey, messageId: message.id, status: suggestion.status }]
          : [],
      ),
    );
  };
}
