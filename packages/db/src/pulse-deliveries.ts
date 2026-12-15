import {
  commitmentClosedKind,
  curiosityPublication,
  hasCalendarConflictNotice,
  hasRenewalDigestNotice,
  isTextOnlyProactiveNotice,
  matchesCommitmentClosedReceipt,
  publishedPulseNoticeId,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  pulseNoticeMessageId,
  type ReadSavedPulseDeliveryClaims,
  recoveryCostPublication,
  recoveryPublicationKinds,
  schoolBreakCoverageKeys,
  schoolBreakCoverageKind,
  schoolCareDeliveryReceiptName,
  shipmentDeliveryKind,
} from '@assistant/persistence';
import { and, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import {
  commitmentDigestMentions,
  conversations,
  maintenanceCursors,
  messages,
  proactiveMoments,
} from './schema.js';

/** The Postgres curiosity publisher puts the source key on the visible message. */
export async function postgresCuriosityPublications(
  db: Pick<Db, 'select'>,
  agentId: string,
  start: Date,
  asOf: Date,
) {
  const prefix = `curiosity:${agentId}:`;
  const rows = await db
    .select({ id: messages.id, parts: messages.parts, key: messages.channelMessageId })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(
      and(
        eq(conversations.agentId, agentId),
        eq(conversations.channel, 'chat'),
        eq(messages.role, 'assistant'),
        eq(messages.origin, 'assistant'),
        isNull(messages.hiddenAt),
        gte(messages.createdAt, start),
        lt(messages.createdAt, asOf),
        sql`starts_with(${messages.channelMessageId}, ${prefix})`,
      ),
    )
    .limit(pulseDeliveryReadLimit + 1);
  if (rows.length > pulseDeliveryReadLimit)
    throw new Error('Curiosity publication read exceeded its bound');
  return rows.flatMap((row) => {
    const publication = curiosityPublication(agentId, row.key?.slice(prefix.length) ?? '', row);
    return publication ? [publication] : [];
  });
}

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
              when ${proactiveMoments.kind} in (${shipmentDeliveryKind}, 'sweep-recovery', 'watchdog-outage', 'renewal') then false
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

        const closed = await tx
          .select()
          .from(commitmentDigestMentions)
          .where(
            and(
              eq(commitmentDigestMentions.agentId, agentId),
              gte(commitmentDigestMentions.deliveredAt, start),
              lt(commitmentDigestMentions.deliveredAt, asOf),
              sql`${commitmentDigestMentions.momentKey} ~ '^commitment-closed:[a-f0-9]{64}$'`,
            ),
          )
          .limit(pulseDeliveryReadLimit + 1);
        if (closed.length > pulseDeliveryReadLimit)
          throw new Error('Commitment closure receipt read exceeded its bound');

        const messageIdFor = ({ kind, momentKey }: (typeof claims)[number]) =>
          publishedPulseNoticeId(agentId, kind, momentKey);
        const noticeIds = [
          ...claims.flatMap((claim) => {
            const id = messageIdFor(claim);
            return id ? [id] : [];
          }),
          ...closed.flatMap(({ momentKey, messageId }) =>
            messageId === pulseNoticeMessageId(agentId, momentKey) ? [messageId] : [],
          ),
        ];
        const notices = noticeIds.length
          ? await tx
              .select({ id: messages.id, createdAt: messages.createdAt, parts: messages.parts })
              .from(messages)
              .innerJoin(conversations, eq(conversations.id, messages.conversationId))
              .where(
                and(
                  inArray(messages.id, noticeIds),
                  eq(conversations.agentId, agentId),
                  eq(conversations.channel, 'chat'),
                  eq(messages.role, 'assistant'),
                  eq(messages.origin, 'assistant'),
                  isNull(messages.hiddenAt),
                ),
              )
          : [];
        const byNoticeId = new Map(notices.map((notice) => [notice.id, notice]));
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
        const carePrefix = schoolCareDeliveryReceiptName(agentId, '');
        const schoolBreakReceipts = await tx
          .select({ name: maintenanceCursors.name, parts: messages.parts })
          .from(maintenanceCursors)
          .innerJoin(
            messages,
            and(
              sql`${maintenanceCursors.cursor} = ${messages.id}::text`,
              eq(maintenanceCursors.updatedAt, messages.createdAt),
            ),
          )
          .innerJoin(conversations, eq(conversations.id, messages.conversationId))
          .where(
            and(
              sql`starts_with(${maintenanceCursors.name}, ${carePrefix})`,
              eq(conversations.agentId, agentId),
              eq(conversations.channel, 'chat'),
              eq(messages.role, 'assistant'),
              eq(messages.origin, 'assistant'),
              isNull(messages.hiddenAt),
              gte(messages.createdAt, start),
              lt(messages.createdAt, asOf),
            ),
          )
          .limit(pulseDeliveryReadLimit + 1);
        if (schoolBreakReceipts.length > pulseDeliveryReadLimit)
          throw new Error('School-break delivery read exceeded its bound');
        const schoolBreakClaims = schoolBreakReceipts.flatMap(({ name, parts }) => {
          const key = name.slice(carePrefix.length);
          return schoolBreakCoverageKeys(parts).includes(key)
            ? [
                {
                  momentKey: `${schoolBreakCoverageKind}:${key}`,
                  kind: schoolBreakCoverageKind,
                  hasSavedNotice: true,
                },
              ]
            : [];
        });
        const curiosity = await postgresCuriosityPublications(tx, agentId, start, asOf);
        const shipmentKeys = new Set(shipments.map(({ momentKey }) => momentKey));
        return [
          ...claims
            .filter(
              ({ kind, momentKey }) =>
                kind !== shipmentDeliveryKind || !shipmentKeys.has(momentKey),
            )
            .map((row) => {
              const { deliveredAt, ...claim } = row;
              const id = messageIdFor(row);
              // Only older kinds without a stable message identity use a timestamp match.
              if (!id && !isTextOnlyProactiveNotice(claim.kind) && claim.kind !== 'renewal')
                return claim;
              const notice = id ? byNoticeId.get(id) : undefined;
              return {
                ...claim,
                hasSavedNotice:
                  notice?.createdAt.getTime() === deliveredAt.getTime() &&
                  (claim.kind !== 'renewal' || hasRenewalDigestNotice(notice.parts)) &&
                  (claim.kind !== 'conflict-proposal' ||
                    hasCalendarConflictNotice(notice.parts, claim.momentKey)),
              };
            }),
          ...closed.map((receipt) => {
            const notice = byNoticeId.get(receipt.messageId);
            return {
              momentKey: receipt.momentKey,
              kind: commitmentClosedKind,
              hasSavedNotice: !!notice && matchesCommitmentClosedReceipt(receipt, notice),
            };
          }),
          ...curiosity.map(({ momentKey, kind }) => ({ momentKey, kind, hasSavedNotice: true })),
          ...shipments.map((shipment) => ({ ...shipment, hasSavedNotice: true })),
          ...schoolBreakClaims,
        ];
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}

/** Recover taskless model-cost evidence from the exact owner-bound notice and its ledger row. */
export function postgresRecoveryCostPublications(db: Db, agentId: string, asOf: Date) {
  return db.transaction(
    async (tx) => {
      const moments = await tx
        .select()
        .from(proactiveMoments)
        .where(
          and(
            eq(proactiveMoments.agentId, agentId),
            inArray(proactiveMoments.kind, recoveryPublicationKinds),
            gte(proactiveMoments.deliveredAt, pulseDeliveryWindowStart(asOf)),
            lt(proactiveMoments.deliveredAt, asOf),
          ),
        )
        .limit(pulseDeliveryReadLimit + 1);
      if (moments.length > pulseDeliveryReadLimit)
        throw new Error('Recovery publication read exceeded its bound');
      if (!moments.length) return [];
      const ids = moments.map(({ momentKey }) => pulseNoticeMessageId(agentId, momentKey));
      const rows = await tx
        .select({ message: messages })
        .from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .where(
          and(
            inArray(messages.id, ids),
            eq(conversations.agentId, agentId),
            eq(conversations.channel, 'chat'),
            eq(messages.role, 'assistant'),
            eq(messages.origin, 'assistant'),
            isNull(messages.hiddenAt),
          ),
        );
      const byId = new Map(rows.map(({ message }) => [message.id, message]));
      return moments.flatMap((moment, index) => {
        const message = byId.get(ids[index]!);
        const publication = message && recoveryCostPublication(agentId, moment, message);
        return publication ? [publication] : [];
      });
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
