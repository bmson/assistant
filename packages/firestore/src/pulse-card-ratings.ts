import {
  isPulseMailFeedbackReason,
  matchesPulseRatingDelivery,
  type PulseCardRating,
  type PulseCardRatingChoice,
  type PulseCardRatingRepository,
  type PulseCardRatingTarget,
  planPulseCardRatingWithReason,
  pulseMailSource,
  type ReadPulseCardRatings,
  type Records,
} from '@assistant/persistence';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';

export class FirestorePulseCardRatingRepository implements PulseCardRatingRepository {
  constructor(readonly store: InstallationStore) {}

  rating(target: PulseCardRatingTarget, choice?: PulseCardRatingChoice) {
    return this.store.db.runTransaction(
      async (tx) => {
        const { agentId, conversationId, messageId, cardId } = target;
        const ratingRef = this.store.doc('pulseCardRatings', messageId);
        const [conversation, message, delivery] = await tx.getAll(
          this.store.doc('conversations', conversationId),
          this.store.doc('messages', messageId),
          ratingRef,
        );
        if (
          !conversation?.exists ||
          conversation.get('agentId') !== agentId ||
          conversation.get('id') !== conversationId ||
          !message?.exists ||
          message.get('id') !== messageId ||
          message.get('conversationId') !== conversationId ||
          !delivery?.exists
        )
          return null;
        const rating = decodeRecord<PulseCardRating>(delivery.data());
        if (
          rating.agentId !== agentId ||
          rating.messageId !== messageId ||
          rating.cardId !== cardId
        )
          return null;
        const moment = await tx.get(this.store.doc('proactiveMoments', rating.momentId));
        const persisted = moment.exists
          ? decodeRecord<Records['proactiveMoments']>(moment.data())
          : null;
        const savedMessage = decodeRecord<Records['messages']>(message.data());
        if (
          !persisted ||
          persisted.id !== rating.momentId ||
          !matchesPulseRatingDelivery(rating, persisted, savedMessage)
        )
          return null;
        if (choice) await assertPrivacyErasureInactiveInTransaction(tx, this.store, agentId);
        const boundMail = pulseMailSource(savedMessage) !== undefined;
        if (boundMail && choice?.reason) return null;
        const feedbackRef = this.store.doc('pulseMailFeedback', messageId);
        const snapshot = boundMail ? null : await tx.get(feedbackRef);
        const stored = snapshot?.exists
          ? decodeRecord<Records['pulseMailFeedback']>(snapshot.data())
          : null;
        if (
          stored &&
          (stored.agentId !== agentId || stored.cardId !== cardId || stored.messageId !== messageId)
        )
          return null;
        const feedback =
          stored && isPulseMailFeedbackReason(stored.reason)
            ? { reason: stored.reason, operationId: stored.operationId, savedAt: stored.savedAt }
            : undefined;
        const { result, update, newFeedback } = planPulseCardRatingWithReason(
          rating,
          choice,
          feedback,
          this.store.now(),
        );
        if (update) tx.update(ratingRef, encodeRecord(update));
        if (newFeedback)
          tx.create(feedbackRef, encodeRecord({ agentId, cardId, messageId, ...newFeedback }));
        return result;
      },
      choice ? undefined : { readOnly: true },
    );
  }
}

export function firestorePulseCardRatings(store: InstallationStore): ReadPulseCardRatings {
  return ({ agentId, since, until, limit }) =>
    store.db.runTransaction(
      async (tx) => {
        const snapshot = await tx.get(
          store
            .collection('pulseCardRatings')
            .where('agentId', '==', agentId)
            .where('deliveredAt', '>=', since)
            .where('deliveredAt', '<', until)
            .limit(limit),
        );
        const ratings = snapshot.docs.map((doc) => decodeRecord<PulseCardRating>(doc.data()));
        if (ratings.length === 0) return [];
        const momentIds = new Set(ratings.map(({ momentId }) => momentId));
        if (momentIds.size !== ratings.length) throw new Error('Duplicate Pulse rating delivery');
        const docs = await tx.getAll(
          ...Array.from(momentIds, (id) => store.doc('proactiveMoments', id)),
        );
        return ratings.flatMap((rating, i) => {
          const doc = docs[i];
          const moment = doc?.exists ? decodeRecord<Records['proactiveMoments']>(doc.data()) : null;
          if (
            !moment ||
            moment.id !== rating.momentId ||
            moment.agentId !== agentId ||
            moment.momentKey !== rating.cardId ||
            moment.deliveredAt.getTime() !== rating.deliveredAt.getTime()
          )
            return [];
          return [{ kind: moment.kind, verdict: rating.verdict }];
        });
      },
      { readOnly: true },
    );
}
