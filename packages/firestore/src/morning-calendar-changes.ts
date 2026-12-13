import {
  currentMorningCalendarChanges,
  isMorningCalendarChangeKey,
  MAX_MORNING_STACK_CARDS,
  momentReceiptId,
  pastPulseCalendarChangeKeys,
  type Records,
  savedMorningStackParts,
  upcomingMorningCalendarChanges,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { readFirestoreSavedBriefing } from './briefing-watchdog.js';
import { readFirestoreCalendarDigest } from './google-calendar-connections.js';
import { decodeRecord, type InstallationStore } from './store.js';

/** Rank only currently selected D2 observations, under the same transaction used for admission. */
export async function readFirestoreMorningCalendarChanges(
  tx: Transaction,
  store: InstallationStore,
  agentId: string,
  at: Date,
  selectedKeys?: ReadonlySet<string>,
) {
  const digest = await readFirestoreCalendarDigest(tx, store, agentId);
  if (!digest) return [];
  const changes = upcomingMorningCalendarChanges(digest, at)
    .filter(({ key }) => !selectedKeys || selectedKeys.has(key))
    .map((item) => ({ ...item, pulseKeys: pastPulseCalendarChangeKeys(item.change) }));
  const aliases = [...new Set(changes.flatMap(({ pulseKeys }) => pulseKeys))];
  const prior = new Set<string>();
  for (let offset = 0; offset < aliases.length; offset += 30) {
    const rows = await tx.get(
      store
        .collection('proactiveMoments')
        .where('agentId', '==', agentId)
        .where('momentKey', 'in', aliases.slice(offset, offset + 30))
        .select('momentKey'),
    );
    for (const row of rows.docs) prior.add(row.get('momentKey'));
  }
  return changes
    .filter(({ pulseKeys }) => !pulseKeys.some((key) => prior.has(key)))
    .map(({ key, startsAt }) => ({ key, startsAt }));
}

/** Resolve private display copy only for an owned saved briefing and its exact ranked receipts. */
export function resolveFirestoreMorningCalendarChanges(
  store: InstallationStore,
  agentId: string,
  messageId: string,
  keys: readonly string[],
  now: Date,
  tx?: Transaction,
) {
  const unique = [...new Set(keys)];
  if (
    unique.length > MAX_MORNING_STACK_CARDS ||
    !unique.length ||
    !unique.every(isMorningCalendarChangeKey)
  )
    return Promise.resolve([]);
  const resolve = async (tx: Transaction) => {
    const message = decodeRecord<Records['messages'] | undefined>(
      (await tx.get(store.doc('messages', messageId))).data(),
    );
    if (
      !message?.taskId ||
      message.hiddenAt != null ||
      message.role !== 'assistant' ||
      message.origin !== 'assistant'
    )
      return [];
    const publication = await readFirestoreSavedBriefing(
      store,
      agentId,
      message.taskId,
      messageId,
      tx,
    );
    if (!publication) return [];
    const stack = savedMorningStackParts(message.parts, message.taskId);
    const selected = unique.filter(
      (key) =>
        stack?.cards.filter(({ id, category }) => id === key && category === 'event').length === 1,
    );
    if (!selected.length) return [];
    const [digest, receipts] = await Promise.all([
      readFirestoreCalendarDigest(tx, store, agentId),
      tx.getAll(
        ...selected.map((key) =>
          store.doc('commitmentDigestMentions', momentReceiptId(agentId, key)),
        ),
      ),
    ]);
    if (!digest) return [];
    const verified = new Set(
      selected.filter((key, index) => {
        const receipt = decodeRecord<Records['commitmentDigestMentions'] | undefined>(
          receipts[index]?.data(),
        );
        return (
          receipt?.id === momentReceiptId(agentId, key) &&
          receipt.agentId === agentId &&
          receipt.momentKey === key &&
          receipt.messageId === publication.messageId &&
          receipt.deliveredAt instanceof Date &&
          +receipt.deliveredAt === +publication.createdAt
        );
      }),
    );
    return currentMorningCalendarChanges(digest, now)
      .filter(({ key }) => verified.has(key))
      .map(({ key, change }) => ({ key, change }));
  };
  return tx ? resolve(tx) : store.db.runTransaction(resolve);
}
