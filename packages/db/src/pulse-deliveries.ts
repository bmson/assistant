import {
  isTextOnlyProactiveNotice,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  pulseNoticeMessageId,
  type ReadSavedPulseDeliveryClaims,
  shipmentDeliveryKind,
} from '@assistant/persistence';
import { and, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { conversations, messages, proactiveMoments } from './schema.js';

export function postgresSavedPulseDeliveryClaims(db: Db): ReadSavedPulseDeliveryClaims {
  return (agentId, asOf) =>
    db.transaction(
      async (tx) => {
        const start = pulseDeliveryWindowStart(asOf);
        const claims = await tx
          .select({
            momentKey: proactiveMoments.momentKey,
            kind: proactiveMoments.kind,
            deliveredAt: proactiveMoments.deliveredAt,
            hasSavedNotice: sql<boolean>`case
              when ${proactiveMoments.kind} in (${shipmentDeliveryKind}, 'sweep-recovery', 'watchdog-outage') then false
              else exists (
                select 1
                from ${conversations} as owner_chat
                join ${messages} as notice on notice.conversation_id = owner_chat.id
                  and notice.created_at = proactive_moments.delivered_at
                where owner_chat.agent_id = proactive_moments.agent_id
                  and notice.role = 'assistant' and notice.origin = 'assistant' and notice.hidden_at is null
                  and notice.parts @> jsonb_build_array(jsonb_build_object(
                    'type', 'data-card', 'data', jsonb_build_object(
                      'kind', 'proactive-alert', 'id', proactive_moments.moment_key
                    )
                  ))
              )
            end`,
          })
          .from(proactiveMoments)
          .where(
            and(
              eq(proactiveMoments.agentId, agentId),
              gte(proactiveMoments.deliveredAt, start),
              lt(proactiveMoments.deliveredAt, asOf),
            ),
          )
          .limit(pulseDeliveryReadLimit + 1);
        if (claims.length > pulseDeliveryReadLimit)
          throw new Error('Proactive delivery read exceeded its bound');

        const textIds = claims
          .filter(
            ({ kind, momentKey }) =>
              isTextOnlyProactiveNotice(kind) && momentKey.startsWith(`${kind}:`),
          )
          .map(({ momentKey }) => pulseNoticeMessageId(agentId, momentKey));
        const savedTexts = textIds.length
          ? await tx
              .select({ id: messages.id, createdAt: messages.createdAt })
              .from(messages)
              .innerJoin(conversations, eq(conversations.id, messages.conversationId))
              .where(
                and(
                  inArray(messages.id, textIds),
                  eq(conversations.agentId, agentId),
                  eq(messages.role, 'assistant'),
                  eq(messages.origin, 'assistant'),
                  isNull(messages.hiddenAt),
                ),
              )
          : [];
        const textTimes = new Map(savedTexts.map(({ id, createdAt }) => [id, createdAt.getTime()]));

        // Briefing can stamp its claim and saved message with different clocks.
        const shipments = await tx
          .selectDistinct({ momentKey: proactiveMoments.momentKey, kind: proactiveMoments.kind })
          .from(conversations)
          .innerJoin(messages, eq(messages.conversationId, conversations.id))
          .innerJoin(
            sql`lateral jsonb_path_query(${messages.parts},
              '$[*] ? (@.type == "data-card" && @.data.kind == "proactive-alert" &&
                @.data.id.type() == "string").data.id'
            ) as shipment_card(key)`,
            sql`true`,
          )
          .innerJoin(
            proactiveMoments,
            and(
              eq(proactiveMoments.agentId, conversations.agentId),
              eq(proactiveMoments.kind, shipmentDeliveryKind),
              sql`${proactiveMoments.momentKey} like 'delivery-today:_%'`,
              sql`${proactiveMoments.momentKey} = shipment_card.key #>> '{}'`,
            ),
          )
          .where(
            and(
              eq(conversations.agentId, agentId),
              eq(messages.role, 'assistant'),
              eq(messages.origin, 'assistant'),
              isNull(messages.hiddenAt),
              gte(messages.createdAt, start),
              lt(messages.createdAt, asOf),
            ),
          )
          .limit(pulseDeliveryReadLimit + 1);
        const shipmentKeys = new Set(shipments.map(({ momentKey }) => momentKey));
        return [
          ...claims
            .filter(
              ({ kind, momentKey }) =>
                kind !== shipmentDeliveryKind || !shipmentKeys.has(momentKey),
            )
            .map(({ deliveredAt, ...claim }) => ({
              ...claim,
              hasSavedNotice: isTextOnlyProactiveNotice(claim.kind)
                ? claim.momentKey.startsWith(`${claim.kind}:`) &&
                  textTimes.get(pulseNoticeMessageId(agentId, claim.momentKey)) ===
                    deliveredAt.getTime()
                : claim.hasSavedNotice,
            })),
          ...shipments.map((shipment) => ({ ...shipment, hasSavedNotice: true })),
        ];
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}
