import {
  briefingMessageKey,
  briefingQueryEvidence,
  briefingQueryGrant,
  briefingQueryOccurrenceRange,
  DAILY_BRIEFING,
  type NewsBriefingFence,
  type NewsBriefingRequest,
  type NewsProfile,
  newsClaimDate,
  newsOccurrenceDate,
  newsQueryAuthorityHash,
  newsSourceAuthorityHash,
  previousNewsOccurrences,
  type Records,
  SAVED_NEWS_SEARCH,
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
    request.source === 'query' ? null : tx ? tx.get(profileRef) : profileRef.get(),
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
  const task = decodeRecord<Records['tasks'] | undefined>(taskSnap.data());
  const now = store.now();
  const date = newsClaimDate({ request, task, schedule, owner, now });
  if (!date || !task || (passkey && !state?.claimedAt)) return null;
  const base = { date, owner, scheduleId: schedule.id, lockedUntil: task.lockedUntil };
  const ownerEpoch = state?.claimedAt
    ? { claimedAt: +state.claimedAt, generation: state.sessionGeneration }
    : null;
  const feedback = decodeNewsFeedback(feedbackSnap, owner.id);
  if (request.source === 'query') {
    const searchSchedules = store
      .collection('schedules')
      .where('name', '==', SAVED_NEWS_SEARCH)
      .limit(2);
    const rows = await (tx ? tx.get(searchSchedules) : searchSchedules.get());
    const row = rows.docs[0];
    if (rows.size !== 1 || !row) return null;
    const searchSchedule = decodeRecord<Records['schedules']>(row.data());
    const grant = briefingQueryGrant(searchSchedule, request, now);
    if (!grant || row.id !== documentKey(searchSchedule.id)) return null;
    const { from, until } = briefingQueryOccurrenceRange(searchSchedule.id, now);
    const searchTasks = store
      .collection('tasks')
      .where('externalEventId', '>=', from)
      .where('externalEventId', '<=', until)
      .orderBy('externalEventId', 'desc')
      .limit(1);
    const result = await (tx ? tx.get(searchTasks) : searchTasks.get());
    const latest = result.docs[0];
    if (!latest) return null;
    const searchTask = decodeRecord<Records['tasks']>(latest.data());
    if (latest.id !== documentKey(searchTask.id) || searchTask.agentId !== owner.id) return null;
    const callsQuery = store.collection('toolCalls').where('taskId', '==', searchTask.id).limit(3);
    const callRows = await (tx ? tx.get(callsQuery) : callsQuery.get());
    const calls = callRows.docs.map((doc) => decodeRecord<Records['toolCalls']>(doc.data()));
    if (calls.some((call, index) => callRows.docs[index]?.id !== documentKey(call.id))) return null;
    const query = briefingQueryEvidence(grant, searchSchedule.id, searchTask, calls);
    return query
      ? {
          ...base,
          query: { ...query, feedback },
          fence: {
            ...request,
            authorityHash: newsQueryAuthorityHash(query.authorityHash, feedback),
            passkey: ownerEpoch,
          },
        }
      : null;
  }
  const profile = decodeRecord<NewsProfile | undefined>(profileSnap?.data());
  if (!profile || profile.agentId !== owner.id || profile.revision !== request.revision)
    return null;
  const authorityHash = newsSourceAuthorityHash({
    ...profile,
    feedback,
  });
  if (!authorityHash) return null;
  const fence: NewsBriefingFence = { ...request, authorityHash, passkey: ownerEpoch };
  return { ...base, fence, query: null };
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
