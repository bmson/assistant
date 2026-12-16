import {
  briefingMessageKey,
  isPulseCardVerdict,
  type MorningSuggestionRating,
  type MorningSuggestionRatingRepository,
  type MorningSuggestionRatingTarget,
  type MorningSuggestionVote,
  type Records,
  type ScheduledSuggestionKind,
  savedBriefingMatches,
  scheduledSuggestionTargets,
  suggestionUuid,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import {
  linkedMorningSuggestions,
  linkedSuggestionGeneration,
} from './linked-morning-suggestions.js';
import {
  type MorningSuggestionFeedback,
  maxSuggestions,
  type SavedMorningSuggestion,
  savedMorningSuggestions,
} from './morning-suggestion-publications.js';
import { privacyErasureIsActive } from './privacy-erasure.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';

type Message = Records['messages'];

export function morningSuggestionEnvelope(message: Message, task: Records['tasks']) {
  const envelopes = Array.isArray(message.parts)
    ? message.parts.filter((part) => part?.type === 'data-card' && part.data?.kind === 'briefing')
    : [];
  return (
    task.status === 'done' &&
    task.archivedAt == null &&
    message.hiddenAt == null &&
    message.id === briefingMessageKey(task.id) &&
    (message.channelMessageId == null || message.channelMessageId === message.id) &&
    savedBriefingMatches(message, task.id) &&
    envelopes.length === 1 &&
    envelopes[0]?.data?.review == null &&
    envelopes[0]?.data?.presentation == null
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

type Proposal = {
  suggestionId: string;
  kind: SavedMorningSuggestion['kind'] | ScheduledSuggestionKind;
};

export async function uniqueMorningPublication(
  tx: Transaction,
  store: InstallationStore,
  taskId: string,
  messageId: string,
) {
  const copies = await tx.get(
    store.collection('messages').where('taskId', '==', taskId).select('hiddenAt').limit(3),
  );
  return (
    copies.size < 3 &&
    copies.docs.some((doc) => doc.id === documentKey(messageId)) &&
    !copies.docs.some((doc) => doc.id !== documentKey(messageId) && doc.get('hiddenAt') == null)
  );
}

function readVote(
  votes: unknown,
  message: Message,
  { suggestionId, kind }: Proposal,
  until: Date,
): MorningSuggestionFeedback['vote'] {
  if (!record(votes)) return 'unknown';
  if (!Object.hasOwn(votes, suggestionId))
    return Object.keys(votes).length >= maxSuggestions ? 'unknown' : null;
  const vote = votes[suggestionId];
  return record(vote) &&
    vote.suggestionId === suggestionId &&
    vote.kind === kind &&
    vote.messageId === message.id &&
    vote.conversationId === message.conversationId &&
    isPulseCardVerdict(vote.verdict) &&
    vote.ratedAt instanceof Date &&
    vote.ratedAt >= message.createdAt &&
    vote.ratedAt < until
    ? vote.verdict
    : 'unknown';
}

// Keep private votes beside the message's scheduled ratings. Message pruning and
// privacy erasure remove this record. The Chat parts and proposal stay unchanged.
export async function readMorningSuggestionVotes<T extends Proposal>(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  message: Message,
  suggestions: readonly T[],
  until: Date,
) {
  const ref = store.doc('pulseCardRatings', message.id);
  const snapshot = await tx.get(ref);
  const parent = decodeRecord<Record<string, unknown> | undefined>(snapshot.data());
  const valid =
    !snapshot.exists ||
    (parent?.source === 'morning-stack' &&
      parent.agentId === agentId &&
      parent.messageId === message.id &&
      parent.taskId === message.taskId &&
      parent.deliveredAt instanceof Date &&
      +parent.deliveredAt === +message.createdAt &&
      Array.isArray(parent.cards));
  const votes = valid
    ? parent?.morningSuggestionVotes === undefined
      ? {}
      : parent.morningSuggestionVotes
    : null;
  return {
    ref,
    exists: snapshot.exists,
    rows: suggestions.map((suggestion) => ({
      ...suggestion,
      vote: readVote(votes, message, suggestion, until),
    })),
  };
}

export class FirestoreMorningSuggestionRatingRepository
  implements MorningSuggestionRatingRepository
{
  constructor(
    private readonly store: InstallationStore,
    private readonly agentId: string,
  ) {}

  read(target: MorningSuggestionRatingTarget): Promise<MorningSuggestionRating[]> {
    return this.apply(target);
  }

  async rate(
    choice: MorningSuggestionRatingTarget & MorningSuggestionVote,
  ): Promise<MorningSuggestionVote | null> {
    if (!isPulseCardVerdict(choice.verdict) || !suggestionUuid.test(choice.suggestionId))
      return null;
    const [saved] = await this.apply(choice, choice);
    return saved?.verdict ? { suggestionId: saved.suggestionId, verdict: saved.verdict } : null;
  }

  private async apply(
    { conversationId, messageId }: MorningSuggestionRatingTarget,
    choice?: MorningSuggestionVote,
  ): Promise<MorningSuggestionRating[]> {
    if (
      typeof conversationId !== 'string' ||
      !conversationId ||
      Buffer.byteLength(conversationId) > 1000 ||
      typeof messageId !== 'string' ||
      !messageId.startsWith('briefing:')
    )
      return [];
    const taskId = messageId.slice('briefing:'.length);
    if (!suggestionUuid.test(taskId)) return [];
    const { store, agentId } = this;
    return store.db.runTransaction(
      async (tx) => {
        const [privacy, chat, notice, job] = await tx.getAll(
          store.doc('privacyErasureJobs', agentId),
          store.doc('conversations', conversationId),
          store.doc('messages', messageId),
          store.doc('tasks', taskId),
        );
        if (
          !privacy ||
          (privacy.exists &&
            (privacy.get('agentId') !== agentId ||
              privacyErasureIsActive(privacy.get('status')))) ||
          !chat?.exists ||
          chat.get('id') !== conversationId ||
          chat.get('agentId') !== agentId ||
          chat.get('channel') !== 'chat' ||
          chat.get('archivedAt') != null ||
          !notice?.exists ||
          !job?.exists
        )
          return [];
        const message = decodeRecord<Message>(notice.data());
        const task = decodeRecord<Records['tasks']>(job.data());
        const now = store.now();
        if (
          task.id !== taskId ||
          task.agentId !== agentId ||
          message.conversationId !== conversationId ||
          message.id !== messageId ||
          !(message.createdAt instanceof Date) ||
          message.createdAt > now ||
          !morningSuggestionEnvelope(message, task)
        )
          return [];

        if (!(await uniqueMorningPublication(tx, store, taskId, messageId))) return [];
        // Activity uses an exclusive end. Include votes written in this clock tick on reopen.
        const until = new Date(+now + 1);
        const ordinary = await savedMorningSuggestions(tx, store, agentId, message, task, until);
        const targets = scheduledSuggestionTargets(message.parts, taskId, agentId);
        const linked = await linkedMorningSuggestions(
          tx,
          store,
          agentId,
          message,
          task,
          targets,
          until,
          linkedSuggestionGeneration(privacy, agentId),
        ).catch(() => []);
        const suggestions = [...ordinary, ...linked.filter(({ canRate }) => canRate)];
        if (!suggestions.length) return [];
        const { ref, exists, rows } = await readMorningSuggestionVotes(
          tx,
          store,
          agentId,
          message,
          suggestions,
          until,
        );
        if (!choice)
          return rows.flatMap(({ suggestionId, vote }) =>
            vote === 'unknown' ? [] : [{ suggestionId, verdict: vote }],
          );
        const row = rows.find(({ suggestionId }) => suggestionId === choice.suggestionId);
        if (!row || row.vote === 'unknown') return [];
        const { suggestionId, verdict } = choice;
        if (row.vote !== verdict) {
          const vote = {
            suggestionId,
            kind: row.kind,
            conversationId,
            messageId,
            verdict,
            ratedAt: now,
          };
          if (exists) tx.update(ref, `morningSuggestionVotes.${suggestionId}`, vote);
          else
            tx.create(ref, {
              source: 'morning-stack',
              agentId,
              taskId,
              messageId,
              deliveredAt: message.createdAt,
              cards: [],
              morningSuggestionVotes: { [suggestionId]: vote },
            });
        }
        return [{ suggestionId, verdict }];
      },
      choice ? undefined : { readOnly: true },
    );
  }
}
