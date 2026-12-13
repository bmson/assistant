import {
  attachedPlanReviewSuggestion,
  briefingCostMessageReadLimit,
  briefingCostReadLimit,
  countPlanReviewDismissals,
  countScheduledSuggestionDismissals,
  isScheduledSuggestionMessage,
  matchesPlanReviewSuggestion,
  planReviewDeliveryStart,
  planReviewMomentKind,
  planReviewReadLimit,
  pulseNoticeMessageId,
  type ReadPlanReviewDismissals,
  type ReadScheduledSuggestionDismissals,
  type Records,
  scheduledSuggestionDisposition,
  scheduledSuggestionTargets,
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

export function firestoreScheduledSuggestionDismissals(
  store: InstallationStore,
): ReadScheduledSuggestionDismissals {
  return (agentId, asOf) =>
    store.db.runTransaction(
      async (tx) => {
        const messages = await tx.get(
          store
            .collection('messages')
            .where('createdAt', '>=', planReviewDeliveryStart(asOf))
            .where('createdAt', '<', asOf)
            .select(
              'id',
              'conversationId',
              'taskId',
              'role',
              'origin',
              'parts',
              'hiddenAt',
              'channelMessageId',
              'createdAt',
            )
            .limit(briefingCostMessageReadLimit + 1),
        );
        if (messages.size > briefingCostMessageReadLimit)
          throw new Error('Scheduled suggestion message read exceeded its bound');
        const candidates = messages.docs.flatMap((doc) => {
          const message = decodeRecord<Records['messages']>(doc.data());
          if (
            typeof message.id !== 'string' ||
            doc.id !== documentKey(message.id) ||
            !message.taskId ||
            !message.conversationId ||
            message.role !== 'assistant' ||
            message.origin !== 'assistant' ||
            message.hiddenAt != null
          )
            return [];
          const targets = scheduledSuggestionTargets(message.parts, message.taskId, agentId);
          return targets.length ? [{ message, taskId: message.taskId, targets }] : [];
        });
        if (candidates.length > briefingCostReadLimit)
          throw new Error('Scheduled suggestion read exceeded its bound');
        const links = await Promise.all(
          candidates.map(async ({ message, taskId, targets }) => {
            const [chat, taskDoc] = await tx.getAll(
              store.doc('conversations', message.conversationId),
              store.doc('tasks', taskId),
            );
            const task = decodeRecord<Records['tasks'] | undefined>(taskDoc?.data());
            if (
              !task ||
              !isScheduledSuggestionMessage(message, task, agentId) ||
              chat?.get('id') !== message.conversationId ||
              chat.get('channel') !== 'chat' ||
              chat.get('agentId') !== agentId
            )
              return [];
            return (
              await Promise.all(
                targets.map(async (target) => {
                  const [suggestionDoc, receiptDoc] = await tx.getAll(
                    store.doc('suggestions', target.suggestionId),
                    ...(target.kind === 'birthday-gift-plan'
                      ? [store.doc('maintenanceCursors', target.sourceRef)]
                      : []),
                  );
                  const suggestion = decodeRecord<Records['suggestions'] | undefined>(
                    suggestionDoc?.data(),
                  );
                  const receipt = decodeRecord<Records['maintenanceCursors'] | undefined>(
                    receiptDoc?.data(),
                  );
                  return suggestion
                    ? scheduledSuggestionDisposition(
                        target,
                        message,
                        agentId,
                        suggestion,
                        asOf,
                        receipt,
                      )
                    : [];
                }),
              )
            ).flat();
          }),
        );
        return countScheduledSuggestionDismissals(links.flat());
      },
      { readOnly: true },
    );
}
