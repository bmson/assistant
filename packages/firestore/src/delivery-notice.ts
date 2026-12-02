import { createHash } from 'node:crypto';
import {
  currentDeliveryNotice,
  type DeliveryNoticeTarget,
  decideSavedDeliveryNotice,
  deliveryNoticeSignalIds,
  parseSignal,
  type Records,
  savedDeliveryNotice,
} from '@assistant/persistence';
import { readFirestoreDeliveryText } from './briefing.js';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, encodeRecord, type InstallationStore } from './store.js';

export function firestoreDeliveryNotice(store: InstallationStore, target: DeliveryNoticeTarget) {
  return store.db.runTransaction(async (tx) => {
    await assertPrivacyErasureInactiveInTransaction(tx, store, target.agentId);
    const messageRef = store.doc('messages', target.messageId);
    const [owner, conversation, saved] = await tx.getAll(
      store.doc('agents', target.agentId),
      store.doc('conversations', target.conversationId),
      messageRef,
    );
    if (!owner || !conversation || !saved) return null;
    const timeZone: unknown = owner.get('timezone');
    const message = decodeRecord<Records['messages'] | undefined>(saved.data());
    if (
      owner.get('id') !== target.agentId ||
      typeof timeZone !== 'string' ||
      conversation.get('id') !== target.conversationId ||
      conversation.get('agentId') !== target.agentId ||
      conversation.get('channel') !== 'chat' ||
      message?.id !== target.messageId ||
      message.conversationId !== target.conversationId ||
      !message.taskId
    )
      return null;
    const task = decodeRecord<Records['tasks'] | undefined>(
      (await tx.get(store.doc('tasks', message.taskId))).data(),
    );
    if (task?.id !== message.taskId) return null;
    const notice = savedDeliveryNotice(message, task, target);
    if (!notice) return null;

    const momentId = `pulse-moment:${createHash('sha256')
      .update(JSON.stringify([target.agentId, notice.momentKey]))
      .digest('hex')}`;
    const [momentSnapshot, ingests] = await Promise.all([
      tx.get(store.doc('proactiveMoments', momentId)),
      tx.get(
        store
          .collection('emailIngest')
          .where('agentId', '==', target.agentId)
          .where('channelMessageId', '==', notice.channelMessageId)
          .limit(2),
      ),
    ]);
    const moment = decodeRecord<Records['proactiveMoments'] | undefined>(momentSnapshot.data());
    const [ingestSnapshot] = ingests.docs;
    if (moment?.id !== momentId || ingests.size !== 1 || !ingestSnapshot) return null;
    const ingest = decodeRecord<Records['emailIngest']>(ingestSnapshot.data());
    const text = await readFirestoreDeliveryText(store, target.agentId, ingest, tx);
    if (text === null) return null;
    const ids = deliveryNoticeSignalIds(ingest, text);
    if (!ids.length) return null;
    const candidates = await tx.getAll(...ids.map((id) => store.doc('signals', id)));
    const now = store.now();
    if (
      !currentDeliveryNotice(
        notice,
        target,
        ingest,
        text,
        candidates.flatMap((snapshot, index) => {
          if (!snapshot.exists) return [];
          const signal = parseSignal(decodeRecord(snapshot.data()));
          return signal.id === ids[index] ? [signal] : [];
        }),
        moment,
        now,
        timeZone,
      )
    )
      return null;
    const result = decideSavedDeliveryNotice(notice, target.choice, now, timeZone);
    if (result.parts) tx.update(messageRef, encodeRecord({ parts: result.parts }));
    return result.state;
  });
}
