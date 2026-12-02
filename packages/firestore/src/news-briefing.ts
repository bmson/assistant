import {
  briefingMessageKey,
  DAILY_BRIEFING,
  type NewsBriefingFence,
  type NewsBriefingRequest,
  type NewsProfile,
  newsClaimDate,
  newsOccurrenceDate,
  newsSourceAuthorityHash,
  previousNewsOccurrences,
  type Records,
  savedBriefingMatches,
  savedNewsStories,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { decodeNewsFeedback } from './news-profile.js';
import { FirestoreOwnerAuthRepository } from './owner-auth.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

export async function readFirestoreNewsClaim(
  store: InstallationStore,
  request: NewsBriefingRequest,
  passkey: boolean,
  tx?: Transaction,
) {
  if (request.installationId !== store.installationId) return null;
  const ownersQuery = store.collection('agents').limit(2);
  const schedulesQuery = store.collection('schedules').where('name', '==', DAILY_BRIEFING).limit(2);
  const profileRef = store.doc('newsProfiles', request.agentId);
  const feedbackRef = store.doc('newsFeedback', request.agentId);
  const taskRef = store.doc('tasks', request.taskId);
  const [owners, schedules, profileSnap, taskSnap, state, feedbackSnap] = await Promise.all([
    tx ? tx.get(ownersQuery) : ownersQuery.get(),
    tx ? tx.get(schedulesQuery) : schedulesQuery.get(),
    tx ? tx.get(profileRef) : profileRef.get(),
    tx ? tx.get(taskRef) : taskRef.get(),
    passkey ? new FirestoreOwnerAuthRepository(store).state(tx) : null,
    tx ? tx.get(feedbackRef) : feedbackRef.get(),
  ]);
  const ownerSnap = owners.docs[0];
  const scheduleSnap = schedules.docs[0];
  if (
    owners.size !== 1 ||
    !ownerSnap ||
    ownerSnap.id !== documentKey(request.agentId) ||
    schedules.size !== 1 ||
    !scheduleSnap
  )
    return null;
  const owner = decodeRecord<Records['agents']>(ownerSnap.data());
  const schedule = decodeRecord<Records['schedules']>(scheduleSnap.data());
  if (scheduleSnap.id !== documentKey(schedule.id)) return null;
  const profile = decodeRecord<NewsProfile | undefined>(profileSnap.data());
  const task = decodeRecord<Records['tasks'] | undefined>(taskSnap.data());
  const date = newsClaimDate({ request, task, schedule, owner, now: store.now() });
  if (
    !date ||
    !profile ||
    profile.agentId !== owner.id ||
    profile.revision !== request.revision ||
    (passkey && !state?.claimedAt)
  )
    return null;
  const authorityHash = newsSourceAuthorityHash({
    ...profile,
    feedback: decodeNewsFeedback(feedbackSnap, owner.id),
  });
  if (!authorityHash) return null;
  const fence: NewsBriefingFence = {
    ...request,
    authorityHash,
    passkey: state?.claimedAt
      ? {
          claimedAt: +state.claimedAt,
          generation: state.sessionGeneration,
        }
      : null,
  };
  return { fence, date, owner, scheduleId: schedule.id, lockedUntil: task?.lockedUntil };
}

export async function previousFirestoreNews(
  store: InstallationStore,
  scope: { date: string; scheduleId: string; owner: { id: string; timezone: string } },
) {
  const { owner, scheduleId, date } = scope;
  const previous = previousNewsOccurrences(scheduleId, date);
  const tasks = store.collection('tasks');
  const [ordinary, early] = await Promise.all([
    tasks
      .where('externalEventId', '>=', previous.from)
      .where('externalEventId', '<', previous.until)
      .limit(9)
      .get(),
    tasks.where('externalEventId', 'in', previous.wake).limit(3).get(),
  ]);
  if (ordinary.size + early.size > 8) throw new Error('Too many daily briefing occurrences');
  const stories = await Promise.all(
    [...ordinary.docs, ...early.docs].map(async (snap) => {
      const task = decodeRecord<Records['tasks']>(snap.data());
      if (
        snap.id !== documentKey(task.id) ||
        task.agentId !== owner.id ||
        !previous.dates.has(newsOccurrenceDate(task, scheduleId, owner.timezone))
      )
        return [];
      const key = briefingMessageKey(task.id);
      const saved = await store.doc('messages', key).get();
      const message = decodeRecord<Records['messages'] | undefined>(saved.data());
      if (!message || message.id !== key || !savedBriefingMatches(message, task.id)) return [];
      const conversation = await store.doc('conversations', message.conversationId).get();
      return conversation.get('agentId') === owner.id &&
        conversation.get('id') === message.conversationId
        ? savedNewsStories(message.parts)
        : [];
    }),
  );
  return stories.flat();
}
