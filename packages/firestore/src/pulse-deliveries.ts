import {
  hasPulseNoticeCard,
  isTextOnlyProactiveNotice,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  pulseNoticeMessageId,
  type ReadSavedPulseDeliveryClaims,
  type Records,
  shipmentDeliveryKind,
  shipmentNoticeKeys,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

// Briefing cards have no separate message reference on historical claims.
const shipmentMessageReadLimit = 2_000;

async function savedShipmentKeys(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  start: Date,
  asOf: Date,
) {
  const notices = await tx.get(
    store
      .collection('messages')
      .where('createdAt', '>=', start)
      .where('createdAt', '<', asOf)
      .select('id', 'conversationId', 'role', 'origin', 'hiddenAt', 'parts')
      .limit(shipmentMessageReadLimit + 1),
  );
  if (notices.size > shipmentMessageReadLimit)
    throw new Error('Shipment notice read exceeded its bound');

  const keysByChat = new Map<string, Set<string>>();
  for (const document of notices.docs) {
    const row = decodeRecord<Records['messages']>(document.data());
    if (
      row.role !== 'assistant' ||
      row.origin !== 'assistant' ||
      row.hiddenAt ||
      typeof row.id !== 'string' ||
      document.id !== documentKey(row.id) ||
      !row.conversationId
    )
      continue;
    const keys = shipmentNoticeKeys(row.parts);
    if (keys.length) {
      const chatKeys = keysByChat.get(row.conversationId) ?? new Set<string>();
      for (const key of keys) chatKeys.add(key);
      keysByChat.set(row.conversationId, chatKeys);
    }
  }

  const keys = new Set<string>();
  if (!keysByChat.size) return keys;
  const chats = await tx.getAll(
    ...[...keysByChat.keys()].map((id) => store.doc('conversations', id)),
  );
  for (const chat of chats) {
    const id = chat.get('id');
    if (typeof id !== 'string' || chat.id !== documentKey(id) || chat.get('agentId') !== agentId)
      continue;
    for (const key of keysByChat.get(id) ?? []) keys.add(key);
  }
  if (keys.size > pulseDeliveryReadLimit)
    throw new Error('Shipment delivery read exceeded its bound');
  return keys;
}

async function hasSavedTextNotice(
  tx: Transaction,
  store: InstallationStore,
  moment: Records['proactiveMoments'],
) {
  if (!moment.momentKey.startsWith(`${moment.kind}:`)) return false;
  const id = pulseNoticeMessageId(moment.agentId, moment.momentKey);
  const notice = await tx.get(store.doc('messages', id));
  if (!notice.exists) return false;
  const row = decodeRecord<Records['messages']>(notice.data());
  if (
    row.id !== id ||
    row.role !== 'assistant' ||
    row.origin !== 'assistant' ||
    row.hiddenAt ||
    !row.conversationId ||
    !(row.createdAt instanceof Date) ||
    row.createdAt.getTime() !== moment.deliveredAt.getTime()
  )
    return false;

  const chat = await tx.get(store.doc('conversations', row.conversationId));
  return chat.get('id') === row.conversationId && chat.get('agentId') === moment.agentId;
}

export function firestoreSavedPulseDeliveryClaims(
  store: InstallationStore,
): ReadSavedPulseDeliveryClaims {
  return (agentId, asOf) =>
    store.db.runTransaction(
      async (tx) => {
        const start = pulseDeliveryWindowStart(asOf);
        const moments = await tx.get(
          store
            .collection('proactiveMoments')
            .where('agentId', '==', agentId)
            .where('deliveredAt', '>=', start)
            .where('deliveredAt', '<', asOf)
            .limit(pulseDeliveryReadLimit + 1),
        );
        if (moments.size > pulseDeliveryReadLimit)
          throw new Error('Pulse delivery read exceeded its bound');

        const shipments = await savedShipmentKeys(tx, store, agentId, start, asOf);
        const shipmentClaims = new Set<string>();
        const claims = await Promise.all(
          moments.docs.map(async (doc) => {
            const moment = decodeRecord<Records['proactiveMoments']>(doc.data());
            if (
              moment.agentId !== agentId ||
              typeof moment.id !== 'string' ||
              doc.id !== documentKey(moment.id) ||
              typeof moment.momentKey !== 'string' ||
              !(moment.deliveredAt instanceof Date) ||
              !Number.isFinite(moment.deliveredAt.getTime())
            ) {
              throw new Error('Invalid Pulse delivery record');
            }

            const { momentKey, kind } = moment;
            if (kind === shipmentDeliveryKind) {
              shipmentClaims.add(momentKey);
              return { momentKey, kind, hasSavedNotice: shipments.has(momentKey) };
            }
            if (isTextOnlyProactiveNotice(kind)) {
              return {
                momentKey,
                kind,
                hasSavedNotice: await hasSavedTextNotice(tx, store, moment),
              };
            }

            // Pulse stamps the message and moment together. Looking up that timestamp also
            // supports imported messages whose original IDs differ from Firestore's stable ID.
            const notices = await tx.get(
              store
                .collection('messages')
                .where('createdAt', '==', moment.deliveredAt)
                .limit(pulseDeliveryReadLimit + 1),
            );
            if (notices.size > pulseDeliveryReadLimit)
              throw new Error('Pulse notice match exceeded its bound');
            const chatIds = [
              ...new Set(
                notices.docs.flatMap((notice) => {
                  const row = decodeRecord<Records['messages']>(notice.data());
                  return row.role === 'assistant' &&
                    row.origin === 'assistant' &&
                    !row.hiddenAt &&
                    typeof row.id === 'string' &&
                    notice.id === documentKey(row.id) &&
                    typeof row.conversationId === 'string' &&
                    row.conversationId &&
                    hasPulseNoticeCard(row.parts, moment.momentKey)
                    ? [row.conversationId]
                    : [];
                }),
              ),
            ];
            const chats = chatIds.length
              ? await tx.getAll(...chatIds.map((id) => store.doc('conversations', id)))
              : [];
            const hasSavedNotice = chats.some((chat) => {
              const id = chat.get('id');
              return (
                chat.exists &&
                chat.get('agentId') === agentId &&
                typeof id === 'string' &&
                chat.id === documentKey(id)
              );
            });
            return { momentKey: moment.momentKey, kind: moment.kind, hasSavedNotice };
          }),
        );

        // The briefing's admission clock may precede this window even though
        // the matching card's saved message is inside it.
        for (const momentKey of shipments) {
          if (shipmentClaims.has(momentKey)) continue;
          const matches = await tx.get(
            store
              .collection('proactiveMoments')
              .where('momentKey', '==', momentKey)
              .limit(pulseDeliveryReadLimit + 1),
          );
          if (matches.size > pulseDeliveryReadLimit)
            throw new Error('Shipment claim read exceeded its bound');
          if (
            matches.docs.some((doc) => {
              const row = decodeRecord<Records['proactiveMoments']>(doc.data());
              return (
                row.agentId === agentId &&
                row.kind === shipmentDeliveryKind &&
                typeof row.id === 'string' &&
                doc.id === documentKey(row.id)
              );
            })
          )
            claims.push({ momentKey, kind: shipmentDeliveryKind, hasSavedNotice: true });
        }
        return claims;
      },
      { readOnly: true },
    );
}
