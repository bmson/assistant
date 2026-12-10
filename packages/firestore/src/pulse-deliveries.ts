import {
  hasPulseNoticeCard,
  pulseDeliveryReadLimit,
  pulseDeliveryWindowStart,
  type ReadSavedPulseDeliveryClaims,
  type Records,
} from '@assistant/persistence';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

export function firestoreSavedPulseDeliveryClaims(
  store: InstallationStore,
): ReadSavedPulseDeliveryClaims {
  return (agentId, asOf) =>
    store.db.runTransaction(
      async (tx) => {
        const moments = await tx.get(
          store
            .collection('proactiveMoments')
            .where('agentId', '==', agentId)
            .where('deliveredAt', '>=', pulseDeliveryWindowStart(asOf))
            .where('deliveredAt', '<', asOf)
            .limit(pulseDeliveryReadLimit + 1),
        );
        if (moments.size > pulseDeliveryReadLimit)
          throw new Error('Pulse delivery read exceeded its bound');

        return Promise.all(
          moments.docs.map(async (doc) => {
            const moment = decodeRecord<Records['proactiveMoments']>(doc.data());
            if (
              moment.agentId !== agentId ||
              typeof moment.id !== 'string' ||
              doc.id !== documentKey(moment.id) ||
              !(moment.deliveredAt instanceof Date) ||
              !Number.isFinite(moment.deliveredAt.getTime())
            ) {
              throw new Error('Invalid Pulse delivery record');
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
      },
      { readOnly: true },
    );
}
