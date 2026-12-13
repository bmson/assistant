import {
  countPlanReviewDismissals,
  countScheduledSuggestionDismissals,
  isScheduledSuggestionMessage,
  mailActionKeyPrefix,
  matchesPlanReviewSuggestion,
  planningSuggestionCategory,
  planningSuggestionOrigin,
  planReviewDeliveryStart,
  planReviewMomentKind,
  planReviewReadLimit,
  type ReadPlanReviewDismissals,
  type ReadScheduledSuggestionDismissals,
  scheduledSuggestionDisposition,
  scheduledSuggestionTargets,
} from '@assistant/persistence';
import { and, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import {
  conversations,
  maintenanceCursors,
  messages,
  proactiveMoments,
  suggestions,
  tasks,
} from './schema.js';

export function postgresPlanReviewDismissals(db: Db): ReadPlanReviewDismissals {
  return async (agentId, asOf, kind = planReviewMomentKind) => {
    const sourceRef =
      kind === 'mail-action'
        ? sql`case when starts_with(${proactiveMoments.momentKey}, ${mailActionKeyPrefix})
                  then 'pulse:' || substr(${proactiveMoments.momentKey}, ${mailActionKeyPrefix.length + 1})
             end`
        : proactiveMoments.momentKey;
    const rows = await db
      .select({
        moment: {
          agentId: proactiveMoments.agentId,
          kind: proactiveMoments.kind,
          momentKey: proactiveMoments.momentKey,
          deliveredAt: proactiveMoments.deliveredAt,
        },
        message: {
          id: messages.id,
          conversationId: messages.conversationId,
          role: messages.role,
          hiddenAt: messages.hiddenAt,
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
          eq(suggestions.sourceRef, sourceRef),
          eq(suggestions.origin, planningSuggestionOrigin(kind)),
          eq(suggestions.createdAt, proactiveMoments.deliveredAt),
        ),
      )
      .innerJoin(
        conversations,
        and(
          eq(conversations.id, suggestions.conversationId),
          eq(conversations.agentId, agentId),
          eq(conversations.channel, 'chat'),
        ),
      )
      .innerJoin(
        messages,
        and(
          eq(messages.conversationId, conversations.id),
          eq(messages.createdAt, proactiveMoments.deliveredAt),
          eq(messages.role, 'assistant'),
          isNull(messages.hiddenAt),
          eq(messages.origin, 'assistant'),
          sql`${messages.parts} @> jsonb_build_array(
            jsonb_build_object('type', 'suggestion', 'suggestionId', ${suggestions.id}),
            jsonb_build_object('type', 'data-card', 'data',
              jsonb_build_object('id', ${proactiveMoments.momentKey}, 'kind', 'proactive-alert',
                'category', ${planningSuggestionCategory(kind)}::text))
          )`,
        ),
      )
      .where(
        and(
          eq(proactiveMoments.agentId, agentId),
          eq(proactiveMoments.kind, kind),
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

export function postgresScheduledSuggestionDismissals(db: Db): ReadScheduledSuggestionDismissals {
  return (agentId, asOf) =>
    db.transaction(
      async (tx) => {
        const candidates = await tx
          .select({ message: messages, task: tasks })
          .from(messages)
          .innerJoin(conversations, eq(conversations.id, messages.conversationId))
          .innerJoin(tasks, eq(tasks.id, messages.taskId))
          .where(
            and(
              eq(conversations.agentId, agentId),
              eq(conversations.channel, 'chat'),
              eq(tasks.agentId, agentId),
              eq(tasks.type, 'scheduled'),
              eq(messages.role, 'assistant'),
              eq(messages.origin, 'assistant'),
              isNull(messages.hiddenAt),
              gte(messages.createdAt, planReviewDeliveryStart(asOf)),
              lt(messages.createdAt, asOf),
              sql`${messages.channelMessageId} = 'briefing:' || ${tasks.id}::text`,
              sql`${messages.parts} @> '[{"type":"suggestion"}]'::jsonb`,
            ),
          )
          .limit(planReviewReadLimit + 1);
        if (candidates.length > planReviewReadLimit)
          throw new Error('Scheduled suggestion read exceeded its bound');
        const targets = candidates.flatMap(({ message, task }) =>
          isScheduledSuggestionMessage(message, task, agentId)
            ? scheduledSuggestionTargets(message.parts, task.id, agentId).map((target) => ({
                target,
                message,
              }))
            : [],
        );
        if (!targets.length) return countScheduledSuggestionDismissals([]);
        const gifts = targets.flatMap(({ target }) =>
          target.kind === 'birthday-gift-plan' ? [target.sourceRef] : [],
        );
        const [rows, receipts] = await Promise.all([
          tx
            .select()
            .from(suggestions)
            .where(
              and(
                eq(suggestions.agentId, agentId),
                inArray(
                  suggestions.id,
                  targets.map(({ target }) => target.suggestionId),
                ),
              ),
            ),
          gifts.length
            ? tx.select().from(maintenanceCursors).where(inArray(maintenanceCursors.name, gifts))
            : [],
        ]);
        const byId = new Map(rows.map((row) => [row.id, row]));
        const bySource = new Map(receipts.map((row) => [row.name, row]));
        return countScheduledSuggestionDismissals(
          targets.flatMap(({ message, target }) => {
            const suggestion = byId.get(target.suggestionId);
            return suggestion
              ? scheduledSuggestionDisposition(
                  target,
                  message,
                  agentId,
                  suggestion,
                  asOf,
                  bySource.get(target.sourceRef),
                )
              : [];
          }),
        );
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}
