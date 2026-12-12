import {
  attachedPlanReviewSuggestion,
  countPlanReviewDismissals,
  matchesPlanReviewSuggestion,
  planReviewDeliveryStart,
  planReviewMomentKind,
  planReviewReadLimit,
  pulseNoticeMessageId,
  type ReadPlanReviewDismissals,
  type Records,
} from '@assistant/persistence';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

export function firestorePlanReviewDismissals(store: InstallationStore): ReadPlanReviewDismissals {
  return (agentId, asOf, kind = planReviewMomentKind) =>
    store.db.runTransaction(
      async (tx) => {
        const snapshot = await tx.get(
          store
            .collection('proactiveMoments')
            .where('agentId', '==', agentId)
            .where('deliveredAt', '>=', planReviewDeliveryStart(asOf))
            .where('deliveredAt', '<', asOf)
            .limit(planReviewReadLimit + 1),
        );
        if (snapshot.size > planReviewReadLimit)
          throw new Error('Plan review dismissal read exceeded its bound');

        const links = await Promise.all(
          snapshot.docs.map(async (doc) => {
            const moment = decodeRecord<Records['proactiveMoments']>(doc.data());
            if (
              moment.kind !== kind ||
              moment.agentId !== agentId ||
              typeof moment.id !== 'string' ||
              doc.id !== documentKey(moment.id) ||
              typeof moment.momentKey !== 'string' ||
              !moment.momentKey ||
              !(moment.deliveredAt instanceof Date)
            )
              return [];
            const messageId = pulseNoticeMessageId(agentId, moment.momentKey);
            const messageDoc = await tx.get(store.doc('messages', messageId));
            if (!messageDoc.exists) return [];
            const message = decodeRecord<Records['messages']>(messageDoc.data());
            if (
              message.id !== messageId ||
              !message.conversationId ||
              !(message.createdAt instanceof Date)
            )
              return [];
            const suggestionId = attachedPlanReviewSuggestion(
              message.parts,
              moment.momentKey,
              moment.kind,
            );
            if (!suggestionId || Buffer.byteLength(suggestionId, 'utf8') > 1000) return [];
            const [conversation, suggestionDoc] = await tx.getAll(
              store.doc('conversations', message.conversationId),
              store.doc('suggestions', suggestionId),
            );
            if (
              conversation?.get('agentId') !== agentId ||
              conversation.get('channel') !== 'chat' ||
              conversation.get('id') !== message.conversationId ||
              !suggestionDoc?.exists
            )
              return [];
            const suggestion = decodeRecord<Records['suggestions']>(suggestionDoc.data());
            return suggestion.id === suggestionId &&
              suggestion.createdAt instanceof Date &&
              typeof suggestion.status === 'string' &&
              matchesPlanReviewSuggestion(moment, message, suggestion)
              ? [{ momentKey: moment.momentKey, messageId, status: suggestion.status }]
              : [];
          }),
        );
        return countPlanReviewDismissals(links.flat());
      },
      { readOnly: true },
    );
}
