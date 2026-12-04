import {
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  type ReadSavedPulseDeliveryClaims,
} from '@assistant/persistence';
import { and, eq, gte, lt, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { conversations, messages, proactiveMoments } from './schema.js';

export function postgresSavedPulseDeliveryClaims(db: Db): ReadSavedPulseDeliveryClaims {
  return (agentId, asOf) =>
    db
      .select({
        momentKey: proactiveMoments.momentKey,
        kind: proactiveMoments.kind,
        hasSavedNotice: sql<boolean>`exists (
        select 1
        from ${conversations} as owner_chat
        join ${messages} as notice on notice.conversation_id = owner_chat.id
          and notice.created_at = proactive_moments.delivered_at
        where owner_chat.agent_id = proactive_moments.agent_id
          and notice.role = 'assistant' and notice.origin = 'assistant'
          and notice.parts @> jsonb_build_array(jsonb_build_object(
            'type', 'data-card', 'data', jsonb_build_object(
              'kind', 'proactive-alert', 'id', proactive_moments.moment_key
            )
          ))
      )`,
      })
      .from(proactiveMoments)
      .where(
        and(
          eq(proactiveMoments.agentId, agentId),
          gte(proactiveMoments.deliveredAt, pulseDeliveryWindowStart(asOf)),
          lt(proactiveMoments.deliveredAt, asOf),
        ),
      )
      .limit(pulseDeliveryReadLimit + 1);
}
