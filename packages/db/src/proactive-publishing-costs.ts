import {
  briefingCostPublication,
  briefingCostReadLimit,
  pulseDeliveryWindowStart,
  type ReadBriefingCostPublications,
} from '@assistant/persistence';
import { and, eq, gte, isNull, lt, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import {
  conversations,
  costEvents,
  costReservations,
  messages,
  modelCalls,
  tasks,
} from './schema.js';

export function postgresBriefingCostPublications(db: Db): ReadBriefingCostPublications {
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
              gte(messages.createdAt, pulseDeliveryWindowStart(asOf)),
              lt(messages.createdAt, asOf),
              sql`(${messages.parts} @> '[{"type":"data-card","data":{"kind":"briefing"}}]'::jsonb or ${messages.channelMessageId} like 'evening-look-ahead:combined:%')`,
            ),
          )
          .limit(briefingCostReadLimit + 1);
        if (candidates.length > briefingCostReadLimit)
          throw new Error('Briefing publication read exceeded its bound');

        const publications = candidates.flatMap(({ message, task }) => {
          const publication = briefingCostPublication(message, task, agentId);
          return publication ? [publication] : [];
        });
        return Promise.all(
          publications.map(async (publication) => {
            const [events, attempts, calls] = await Promise.all([
              tx
                .select({
                  id: costEvents.id,
                  reservationId: costEvents.reservationId,
                  usd: costEvents.usd,
                  evidence: costEvents.evidence,
                })
                .from(costEvents)
                .where(
                  and(eq(costEvents.taskId, publication.taskId), eq(costEvents.source, 'model')),
                )
                .limit(briefingCostReadLimit + 1),
              tx
                .select({
                  id: costReservations.id,
                  status: costReservations.status,
                  attemptStartedAt: costReservations.attemptStartedAt,
                })
                .from(costReservations)
                .where(
                  and(
                    eq(costReservations.taskId, publication.taskId),
                    eq(costReservations.source, 'model'),
                    eq(costReservations.reservationKind, 'attempt'),
                  ),
                )
                .limit(briefingCostReadLimit + 1),
              publication.noModelDispatch
                ? tx
                    .select({ id: modelCalls.id })
                    .from(modelCalls)
                    .where(eq(modelCalls.taskId, publication.taskId))
                    .limit(1)
                : undefined,
            ]);
            return {
              ...publication,
              ...(calls?.length ? { modelCallObserved: true as const } : {}),
              events,
              attempts,
            };
          }),
        );
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}
