import {
  INVITATION_REMINDER_LIMIT,
  type InvitationReminder,
  type InvitationReminderSlot,
  invitationReminderFromSource,
  invitationReminderReceiptId,
  invitationReminderRootId,
  ownerLocalDay,
  parseSignal,
  planSignalWrite,
  prepareBillSignal,
  type Records,
  type Signal,
  type SignalRepository,
  signalQueryTimes,
  signalsValidAt,
  withInvitationEmailReply,
} from '@assistant/persistence';
import type { DocumentSnapshot, Transaction } from '@google-cloud/firestore';
import {
  assertPrivacyErasureFenceUnchanged,
  assertPrivacyErasureInactiveInTransaction,
  readPrivacyErasureFence,
} from './privacy-erasure.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';

function readSignal(snapshot: DocumentSnapshot, agentId: string): Signal | null {
  if (!snapshot.exists || snapshot.get('agentId') !== agentId) return null;
  const record = parseSignal(decodeRecord(snapshot.data()));
  if (documentKey(record.id) !== snapshot.id) throw new Error('Signal identity mismatch');
  return record;
}

export function createFirestoreSignalRepository(store: InstallationStore): SignalRepository {
  return {
    record: (input) =>
      store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, input.agentId);
        const snapshot = await tx.get(store.doc('emailIngest', input.emailIngestId));
        const source = decodeRecord<Records['emailIngest'] | undefined>(snapshot.data());
        const signal = prepareBillSignal(input, source);
        const ref = store.doc('signals', signal.id);
        const existing = readSignal(await tx.get(ref), input.agentId);
        const prior = input.replaces
          ? readSignal(await tx.get(store.doc('signals', input.replaces)), input.agentId)
          : null;
        const write = planSignalWrite(input, signal, existing, prior);
        if (write.insert) tx.create(ref, encodeRecord(signal));
        if (write.close)
          tx.update(
            store.doc('signals', write.close.id),
            encodeRecord({
              validTo: write.close.validTo,
              supersededBy: write.close.supersededBy,
            }),
          );
        return write.signal;
      }),
    async get(agentId, id) {
      const fence = await readPrivacyErasureFence(store, agentId);
      const row = readSignal(await store.doc('signals', id).get(), agentId);
      await assertPrivacyErasureFenceUnchanged(store, agentId, fence);
      return row;
    },
    async list(query) {
      const { from, to, asOf } = signalQueryTimes(query);
      const fence = await readPrivacyErasureFence(store, query.agentId);
      let scoped = store.collection('signals').where('agentId', '==', query.agentId);
      if (query.kind !== undefined) scoped = scoped.where('kind', '==', query.kind);
      if (query.personId !== undefined)
        scoped = scoped.where('subjectPersonIds', 'array-contains', query.personId);
      if (from !== undefined && to !== undefined)
        scoped = scoped.where('at', '>=', from).where('at', '<', to);
      const rows = await scoped.orderBy('at').get();
      await assertPrivacyErasureFenceUnchanged(store, query.agentId, fence);
      return signalsValidAt(
        rows.docs.flatMap((doc) => readSignal(doc, query.agentId) ?? []),
        asOf,
      );
    },
  };
}

export async function readFirestoreInvitationReminder(
  tx: Transaction,
  store: InstallationStore,
  owner: { id: string; email: string; timezone: string },
  slot: InvitationReminderSlot,
  now: Date,
  signalId: string,
): Promise<InvitationReminder | null> {
  const signal = readSignal(await tx.get(store.doc('signals', signalId)), owner.id);
  if (
    signal?.kind !== 'invitation' ||
    signal.validTo !== null ||
    signal.responseStatus !== 'awaiting'
  )
    return null;
  const [rootDoc, sources] = await Promise.all([
    tx.get(store.doc('signals', invitationReminderRootId(signal))),
    tx.get(
      store
        .collection('emailIngest')
        .where('agentId', '==', owner.id)
        .where('admittedSourceId', '==', signal.sourceRefs[0].id)
        .limit(2),
    ),
  ]);
  const root = readSignal(rootDoc, owner.id);
  const source =
    sources.size === 1 ? decodeRecord<Records['emailIngest']>(sources.docs[0]?.data()) : null;
  if (root?.kind !== 'invitation' || !source) return null;
  const candidate = invitationReminderFromSource(signal, root, source, owner, slot, now);
  if (!candidate) return null;
  const visible = source.admittedSourceKind === 'message';
  const canonical = await tx.get(
    store.doc(visible ? 'messages' : 'emailObserverSources', signal.sourceRefs[0].id),
  );
  if (
    !canonical.exists ||
    canonical.get('channelMessageId') !== source.channelMessageId ||
    (visible && canonical.get('hiddenAt') != null)
  )
    return null;
  const conversationId = canonical.get('conversationId');
  const sourceOwner = visible
    ? typeof conversationId === 'string' &&
      (await tx.get(store.doc('conversations', conversationId))).get('agentId')
    : canonical.get('agentId');
  if (sourceOwner !== owner.id) return null;
  const prior = await tx.get(
    store.doc(
      'commitmentDigestMentions',
      invitationReminderReceiptId(owner.id, candidate.momentKey),
    ),
  );
  const text = canonical.get('text');
  return prior.exists
    ? null
    : withInvitationEmailReply(candidate, signal, source, typeof text === 'string' ? text : '');
}

export async function readFirestoreInvitationReminders(
  store: InstallationStore,
  owner: { id: string; email: string; timezone: string },
  slot: InvitationReminderSlot,
  now: Date,
): Promise<InvitationReminder[]> {
  return store.db.runTransaction(async (tx) => {
    await assertPrivacyErasureInactiveInTransaction(tx, store, owner.id);
    const signalsToCheck = await tx.get(
      store
        .collection('signals')
        .where('agentId', '==', owner.id)
        .where('kind', '==', 'invitation')
        .where('at', '>=', `${ownerLocalDay(owner.timezone, now)}T00:00:00.000Z`)
        .orderBy('at')
        .limit(101),
    );
    if (signalsToCheck.size > 100) return [];
    const reminders: InvitationReminder[] = [];
    for (const doc of signalsToCheck.docs) {
      const signal = readSignal(doc, owner.id);
      if (!signal) continue;
      const candidate = await readFirestoreInvitationReminder(
        tx,
        store,
        owner,
        slot,
        now,
        signal.id,
      );
      if (candidate) reminders.push(candidate);
      if (reminders.length === INVITATION_REMINDER_LIMIT) break;
    }
    return reminders;
  });
}
