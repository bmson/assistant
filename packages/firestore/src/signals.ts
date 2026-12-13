import {
  admitsOwnerOccasionSignal,
  emailIngestReadable,
  INVITATION_REMINDER_LIMIT,
  type InvitationReminder,
  type InvitationReminderSlot,
  invitationReminderFromSource,
  invitationReminderReceiptId,
  invitationReminderRootId,
  type OwnerOccasionSignalRepository,
  ownerLocalDay,
  parseSignal,
  planOwnerOccasionSignal,
  planSignalWrite,
  prepareBillSignal,
  prepareOwnerOccasionSignal,
  previewOwnerOccasionSignal,
  type Records,
  type Signal,
  type SignalQuery,
  selectInvitationReminder,
  signalQueryTimes,
  signalsValidAt,
  withInvitationResponseChannel,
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

async function occurrenceSource(
  store: InstallationStore,
  agentId: string,
  id: string,
  tx?: Transaction,
) {
  const sourceRef = store.doc('occasions', id);
  const snapshot = await (tx ? tx.get(sourceRef) : sourceRef.get());
  const source = decodeRecord<Records['occasions'] | undefined>(snapshot.data());
  if (!source || source.id !== id || source.agentId !== agentId) return null;
  const contactRef = store.doc('contacts', source.contactId);
  const contact = await (tx ? tx.get(contactRef) : contactRef.get());
  const contactOwner = contact.get('agentId');
  return contact.exists &&
    contact.get('id') === source.contactId &&
    contact.get('trust') === 'owner' &&
    (contactOwner === undefined || contactOwner === agentId)
    ? source
    : null;
}

async function signalWithAuthority(
  store: InstallationStore,
  signal: Signal | null,
  tx?: Transaction,
) {
  if (signal?.kind !== 'occasion') return signal;
  const source = await occurrenceSource(store, signal.agentId, signal.sourceRefs[0].id, tx);
  return admitsOwnerOccasionSignal(signal, source) ? signal : null;
}

export function createFirestoreSignalRepository(
  store: InstallationStore,
  { allowSignalV2Writes = false }: { allowSignalV2Writes?: boolean } = {},
): OwnerOccasionSignalRepository {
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
    async previewOwnerOccasion(input) {
      const fence = await readPrivacyErasureFence(store, input.agentId);
      const source = await occurrenceSource(store, input.agentId, input.sourceId);
      const candidate = previewOwnerOccasionSignal(input, source);
      await assertPrivacyErasureFenceUnchanged(store, input.agentId, fence);
      return candidate;
    },
    recordOwnerOccasion: async (input) => {
      if (!allowSignalV2Writes) throw new Error('Signal v2 writes are disabled');
      return store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, input.agentId);
        const migration = await tx.get(store.doc('coordination', 'migration'));
        if (migration.exists && migration.get('status') !== 'active')
          throw new Error('Workspace migration is not active');
        const source = await occurrenceSource(store, input.agentId, input.sourceId, tx);
        const candidate = prepareOwnerOccasionSignal(input, source);
        const history = await tx.get(
          store.collection('signals').where('dedupeKey', '==', candidate.dedupeKey),
        );
        const versions = history.docs.map((doc) => readSignal(doc, input.agentId));
        const matching = versions.find((version) => version?.id === candidate.id);
        const active = versions.filter((version) => version?.validTo === null);
        if (
          active.length > 1 ||
          (matching && matching.kind !== 'occasion') ||
          (active[0] && active[0].kind !== 'occasion')
        )
          throw new Error('Invalid anniversary signal lineage');
        const write = planOwnerOccasionSignal(
          input,
          candidate,
          matching ?? null,
          active[0] ?? null,
        );
        if (write.insert)
          tx.create(store.doc('signals', write.signal.id), encodeRecord(write.signal));
        if (write.close)
          tx.update(
            store.doc('signals', write.close.id),
            encodeRecord({
              validTo: write.close.validTo,
              supersededBy: write.close.supersededBy,
            }),
          );
        return write.signal;
      });
    },
    async get(agentId, id) {
      const fence = await readPrivacyErasureFence(store, agentId);
      const row = await signalWithAuthority(
        store,
        readSignal(await store.doc('signals', id).get(), agentId),
      );
      await assertPrivacyErasureFenceUnchanged(store, agentId, fence);
      return row;
    },
    async list(query) {
      const fence = await readPrivacyErasureFence(store, query.agentId);
      const rows = await listFirestoreSignals(store, query);
      await assertPrivacyErasureFenceUnchanged(store, query.agentId, fence);
      return rows;
    },
  };
}

/** A partial source scan cannot establish the candidate set for an audit. */
export async function listBoundedFirestoreAuditSignals(
  store: InstallationStore,
  query: SignalQuery,
  limit: number,
): Promise<Signal[]> {
  const fence = await readPrivacyErasureFence(store, query.agentId);
  const rows = await listFirestoreSignals(store, query, undefined, limit);
  await assertPrivacyErasureFenceUnchanged(store, query.agentId, fence);
  return rows;
}

/** Use the admission transaction when rechecking the matched revision. */
export async function listFirestoreSignals(
  store: InstallationStore,
  query: SignalQuery,
  tx?: Transaction,
  limit?: number,
) {
  const { from, to, asOf } = signalQueryTimes(query);
  let scoped = store.collection('signals').where('agentId', '==', query.agentId);
  if (query.kind !== undefined) scoped = scoped.where('kind', '==', query.kind);
  if (query.personId !== undefined)
    scoped = scoped.where('subjectPersonIds', 'array-contains', query.personId);
  if (from !== undefined && to !== undefined)
    scoped = scoped.where('at', '>=', from).where('at', '<', to);
  const ordered = scoped.orderBy('at');
  const scan = limit !== undefined ? ordered.limit(limit + 1) : ordered;
  const rows = await (tx ? tx.get(scan) : scan.get());
  if (limit !== undefined && rows.size > limit) return [];
  const valid = signalsValidAt(
    rows.docs.flatMap((doc) => readSignal(doc, query.agentId) ?? []),
    asOf,
  );
  const visible = await Promise.all(valid.map((signal) => signalWithAuthority(store, signal, tx)));
  return visible.filter((signal) => signal !== null);
}

export async function readFirestoreRenewalSource(
  store: InstallationStore,
  agentId: string,
  id: string,
  tx?: Transaction,
) {
  const ref = store.doc('messages', id);
  const message = await (tx ? tx.get(ref) : ref.get());
  const conversationId = message.get('conversationId');
  const channelMessageId = message.get('channelMessageId');
  if (
    message.get('id') !== id ||
    message.get('hiddenAt') != null ||
    typeof conversationId !== 'string' ||
    typeof channelMessageId !== 'string'
  )
    return null;
  const conversationRef = store.doc('conversations', conversationId);
  const ingestQuery = store
    .collection('emailIngest')
    .where('agentId', '==', agentId)
    .where('channelMessageId', '==', channelMessageId)
    .limit(2);
  const [conversation, ingests] = await Promise.all([
    tx ? tx.get(conversationRef) : conversationRef.get(),
    tx ? tx.get(ingestQuery) : ingestQuery.get(),
  ]);
  if (conversation.get('agentId') !== agentId || ingests.size !== 1) return null;
  const source = decodeRecord<Records['emailIngest']>(ingests.docs[0]?.data());
  return source.admittedSourceId === id &&
    source.admittedSourceKind === 'message' &&
    source.ingestMode === 'direct' &&
    source.authenticated &&
    (source.contentTrust === 'owner' || source.contentTrust === 'known') &&
    emailIngestReadable(source) &&
    source.providerMessageId &&
    channelMessageId === `gmail:${source.providerMessageId}`
    ? {
        agentId,
        id,
        issuer: source.fromEmail.toLowerCase(),
        providerMessageId: source.providerMessageId,
      }
    : null;
}

export async function readFirestoreInvitationReminderEvidence(
  tx: Transaction,
  store: InstallationStore,
  owner: { id: string; email: string; timezone: string },
  slot: InvitationReminderSlot,
  now: Date,
  signalId: string,
) {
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
  const text = canonical.get('text');
  return { candidate, signal, source, text: typeof text === 'string' ? text : '' };
}

export async function readFirestoreInvitationReminder(
  tx: Transaction,
  store: InstallationStore,
  owner: { id: string; email: string; timezone: string },
  slot: InvitationReminderSlot,
  now: Date,
  signalId: string,
): Promise<InvitationReminder | null> {
  const evidence = await readFirestoreInvitationReminderEvidence(
    tx,
    store,
    owner,
    slot,
    now,
    signalId,
  );
  if (!evidence) return null;
  const { candidate, signal, source, text } = evidence;
  const keys = [
    ...new Set([candidate.firstKey, ...candidate.eligible.map(({ momentKey }) => momentKey)]),
  ];
  const prior = await tx.getAll(
    ...keys.map((momentKey) =>
      store.doc('commitmentDigestMentions', invitationReminderReceiptId(owner.id, momentKey)),
    ),
  );
  const receipts = prior.flatMap((snapshot) =>
    snapshot.exists ? [decodeRecord<Records['commitmentDigestMentions']>(snapshot.data())] : [],
  );
  const selected = selectInvitationReminder(candidate, receipts, slot);
  return selected ? withInvitationResponseChannel(selected, signal, source, text) : null;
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
