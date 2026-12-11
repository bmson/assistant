import {
  briefingMessageKey,
  canonicalNewsStory,
  type NewsFeedbackRule,
  type NewsProfile,
  type NewsProfileRepository,
  type NewsStoryTarget,
  newsFeedbackRules,
  type Records,
} from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';

export function decodeNewsFeedback(
  snapshot: DocumentSnapshot,
  agentId: string,
): NewsFeedbackRule[] {
  if (!snapshot.exists) return [];
  if (snapshot.get('agentId') !== agentId) throw new Error('News feedback owner mismatch');
  return newsFeedbackRules.parse(snapshot.get('rules'));
}

export function createFirestoreNewsProfileRepository(
  store: InstallationStore,
): NewsProfileRepository {
  function decode(snapshot: DocumentSnapshot, agentId: string) {
    if (!snapshot.exists) return null;
    const profile = decodeRecord<NewsProfile>(snapshot.data());
    if (profile.agentId !== agentId) throw new Error('News profile owner mismatch');
    return profile;
  }

  async function readStory(tx: Transaction, agentId: string, target: NewsStoryTarget) {
    const [conversation, snapshot] = await tx.getAll(
      store.doc('conversations', target.conversationId),
      store.doc('messages', target.messageId),
    );
    if (
      !conversation ||
      !snapshot?.exists ||
      conversation.get('agentId') !== agentId ||
      conversation.get('id') !== target.conversationId
    )
      return null;
    const message = decodeRecord<Records['messages']>(snapshot.data());
    if (
      message.conversationId !== target.conversationId ||
      message.id !== target.messageId ||
      !message.taskId ||
      target.messageId !== briefingMessageKey(message.taskId)
    )
      return null;
    return canonicalNewsStory(message, target.index);
  }

  return {
    read(agentId) {
      return store.db.runTransaction(
        async (tx) => {
          const profile = decode(await tx.get(store.doc('newsProfiles', agentId)), agentId);
          if (!profile) return null;
          const feedback = await tx.get(store.doc('newsFeedback', agentId));
          return { ...profile, feedback: decodeNewsFeedback(feedback, agentId) };
        },
        { readOnly: true },
      );
    },
    readStory: (agentId, target) =>
      store.db.runTransaction((tx) => readStory(tx, agentId, target), { readOnly: true }),
    save(profile, expectedRevision, feedback) {
      const { agentId } = profile;
      const ref = store.doc('newsProfiles', agentId);
      return store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
        const current = decode(await tx.get(ref), agentId);
        if ((current?.revision ?? null) !== expectedRevision) return false;
        if (feedback?.witness) {
          const { target, story } = feedback.witness;
          if (JSON.stringify(await readStory(tx, agentId, target)) !== JSON.stringify(story))
            return false;
        }
        tx.set(ref, encodeRecord(profile));
        if (feedback)
          tx.set(store.doc('newsFeedback', agentId), { agentId, rules: feedback.rules });
        return true;
      });
    },
  };
}
