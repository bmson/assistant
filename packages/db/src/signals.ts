import {
  admitsOwnerOccasionSignal,
  emailIngestReadable,
  INVITATION_REMINDER_LIMIT,
  type InvitationReminder,
  type InvitationReminderSlot,
  invitationReminderFromSource,
  invitationReminderRootId,
  type OwnerOccasionSignalRepository,
  ownerLocalDay,
  parseSignal,
  planOwnerOccasionSignal,
  planSignalWrite,
  prepareBillSignal,
  prepareOwnerOccasionSignal,
  previewOwnerOccasionSignal,
  type Signal,
  type SignalQuery,
  selectInvitationReminder,
  signalQueryTimes,
  signalsValidAt,
  withInvitationResponseChannel,
} from '@assistant/persistence';
import { and, arrayContains, asc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import {
  lockPostgresPrivacyObservationFence,
  withPostgresPrivacyObservationFence,
} from './privacy-erasure-repository.js';
import {
  commitmentDigestMentions,
  contacts,
  conversations,
  emailIngest,
  emailObserverSources,
  messages,
  occasions,
  signals,
} from './schema.js';

async function getSignal(db: Pick<Db, 'select'>, agentId: string, id: string) {
  const [row] = await db
    .select({ record: signals.record })
    .from(signals)
    .where(and(eq(signals.agentId, agentId), eq(signals.id, id)));
  if (!row) return null;
  const signal = parseSignal(row.record);
  if (signal.agentId !== agentId || signal.id !== id) throw new Error('Signal identity mismatch');
  return signal;
}

async function occurrenceSource(db: Pick<Db, 'select'>, agentId: string, id: string) {
  const [row] = await db
    .select({ source: occasions })
    .from(occasions)
    .innerJoin(contacts, eq(contacts.id, occasions.contactId))
    .where(and(eq(occasions.agentId, agentId), eq(occasions.id, id), eq(contacts.trust, 'owner')));
  return row?.source;
}

async function signalWithAuthority(tx: Pick<Db, 'select'>, signal: Signal | null) {
  if (signal?.kind !== 'occasion') return signal;
  const source = await occurrenceSource(tx, signal.agentId, signal.sourceRefs[0].id);
  return admitsOwnerOccasionSignal(signal, source) ? signal : null;
}

export function createPostgresSignalRepository(
  db: Db,
  { allowSignalV2Writes = false }: { allowSignalV2Writes?: boolean } = {},
): OwnerOccasionSignalRepository {
  return {
    record: (input) =>
      db.transaction(async (tx) => {
        await lockPostgresPrivacyObservationFence(tx, input.agentId);
        const [source] = await tx
          .select()
          .from(emailIngest)
          .where(
            and(eq(emailIngest.agentId, input.agentId), eq(emailIngest.id, input.emailIngestId)),
          );
        const signal = prepareBillSignal(input, source);
        const existing = await getSignal(tx, input.agentId, signal.id);
        const prior = input.replaces ? await getSignal(tx, input.agentId, input.replaces) : null;
        const write = planSignalWrite(input, signal, existing, prior);
        if (write.insert) {
          await tx.insert(signals).values({ ...signal, record: signal });
        }
        if (write.close) {
          await tx
            .update(signals)
            .set({ record: write.close })
            .where(and(eq(signals.agentId, input.agentId), eq(signals.id, write.close.id)));
        }
        return write.signal;
      }),
    previewOwnerOccasion: (input) =>
      withPostgresPrivacyObservationFence(db, input.agentId, async (tx) =>
        previewOwnerOccasionSignal(
          input,
          await occurrenceSource(tx, input.agentId, input.sourceId),
        ),
      ),
    recordOwnerOccasion: async (input) => {
      if (!allowSignalV2Writes) throw new Error('Signal v2 writes are disabled');
      return db.transaction(async (tx) => {
        await lockPostgresPrivacyObservationFence(tx, input.agentId);
        const source = await occurrenceSource(tx, input.agentId, input.sourceId);
        const candidate = prepareOwnerOccasionSignal(input, source);
        const history = await tx
          .select({ record: signals.record })
          .from(signals)
          .where(
            and(
              eq(signals.agentId, input.agentId),
              eq(signals.kind, 'occasion'),
              sql`${signals.record}->>'dedupeKey' = ${candidate.dedupeKey}`,
            ),
          );
        const versions = history.map(({ record }) => parseSignal(record));
        const matching = versions.find((version) => version.id === candidate.id);
        const active = versions.filter((version) => version.validTo === null);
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
          await tx.insert(signals).values({ ...write.signal, record: write.signal });
        if (write.close)
          await tx
            .update(signals)
            .set({ record: write.close })
            .where(and(eq(signals.id, write.close.id), eq(signals.agentId, input.agentId)));
        return write.signal;
      });
    },
    get: (agentId, id) =>
      withPostgresPrivacyObservationFence(db, agentId, async (tx) =>
        signalWithAuthority(tx, await getSignal(tx, agentId, id)),
      ),
    list: (query) =>
      withPostgresPrivacyObservationFence(db, query.agentId, async (tx) => {
        return listPostgresSignals(tx, query);
      }),
  };
}

/** Used within an already fenced owner transaction. */
export async function listPostgresSignals(tx: Pick<Db, 'select'>, query: SignalQuery) {
  const { from, to, asOf } = signalQueryTimes(query);
  const rows = await tx
    .select({ record: signals.record })
    .from(signals)
    .where(
      and(
        eq(signals.agentId, query.agentId),
        query.kind === undefined ? undefined : eq(signals.kind, query.kind),
        query.personId === undefined
          ? undefined
          : arrayContains(signals.subjectPersonIds, [query.personId]),
        from === undefined ? undefined : gte(signals.at, from),
        to === undefined ? undefined : lt(signals.at, to),
      ),
    );
  const valid = signalsValidAt(
    rows.map(({ record }) => {
      const signal = parseSignal(record);
      if (signal.agentId !== query.agentId) throw new Error('Signal owner mismatch');
      return signal;
    }),
    asOf,
  );
  const visible = await Promise.all(valid.map((signal) => signalWithAuthority(tx, signal)));
  return visible.filter((signal) => signal !== null);
}

export async function readPostgresRenewalSource(
  tx: Pick<Db, 'select'>,
  agentId: string,
  id: string,
) {
  const [row] = await tx
    .select({ ingest: emailIngest })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .innerJoin(emailIngest, eq(emailIngest.channelMessageId, messages.channelMessageId))
    .where(
      and(
        eq(messages.id, id),
        isNull(messages.hiddenAt),
        eq(conversations.agentId, agentId),
        eq(emailIngest.agentId, agentId),
        eq(emailIngest.admittedSourceId, id),
      ),
    )
    .for('share', { of: [messages, emailIngest] });
  const source = row?.ingest;
  return source?.admittedSourceKind === 'message' &&
    source.ingestMode === 'direct' &&
    source.authenticated &&
    (source.contentTrust === 'owner' || source.contentTrust === 'known') &&
    emailIngestReadable(source) &&
    source.providerMessageId &&
    source.channelMessageId === `gmail:${source.providerMessageId}`
    ? {
        agentId,
        id,
        issuer: source.fromEmail.toLowerCase(),
        providerMessageId: source.providerMessageId,
      }
    : null;
}

export async function readPostgresInvitationReminder(
  tx: Pick<Db, 'select'>,
  owner: { id: string; email: string; timezone: string },
  slot: InvitationReminderSlot,
  now: Date,
  signalId: string,
): Promise<InvitationReminder | null> {
  const [current] = await tx
    .select({ record: signals.record })
    .from(signals)
    .where(and(eq(signals.agentId, owner.id), eq(signals.id, signalId)))
    .for('share');
  const signal = current ? parseSignal(current.record) : null;
  if (
    signal?.kind !== 'invitation' ||
    signal.validTo !== null ||
    signal.responseStatus !== 'awaiting'
  )
    return null;
  const [root, sources] = await Promise.all([
    getSignal(tx, owner.id, invitationReminderRootId(signal)),
    tx
      .select()
      .from(emailIngest)
      .where(
        and(
          eq(emailIngest.agentId, owner.id),
          eq(emailIngest.admittedSourceId, signal.sourceRefs[0].id),
        ),
      )
      .limit(2)
      .for('share'),
  ]);
  const source = sources.length === 1 ? sources[0] : undefined;
  if (root?.kind !== 'invitation' || !source) return null;
  const candidate = invitationReminderFromSource(signal, root, source, owner, slot, now);
  if (!candidate) return null;
  const [canonical] =
    source.admittedSourceKind === 'message'
      ? await tx
          .select({ id: messages.id, text: messages.text })
          .from(messages)
          .innerJoin(conversations, eq(messages.conversationId, conversations.id))
          .where(
            and(
              eq(messages.id, signal.sourceRefs[0].id),
              eq(messages.channelMessageId, source.channelMessageId),
              isNull(messages.hiddenAt),
              eq(conversations.agentId, owner.id),
            ),
          )
          .for('share')
      : await tx
          .select({ id: emailObserverSources.id, text: emailObserverSources.body })
          .from(emailObserverSources)
          .where(
            and(
              eq(emailObserverSources.id, signal.sourceRefs[0].id),
              eq(emailObserverSources.agentId, owner.id),
              eq(emailObserverSources.channelMessageId, source.channelMessageId),
            ),
          )
          .for('share');
  if (!canonical) return null;
  const keys = [
    ...new Set([candidate.firstKey, ...candidate.eligible.map(({ momentKey }) => momentKey)]),
  ];
  const receipts = await tx
    .select({
      momentKey: commitmentDigestMentions.momentKey,
      deliveredAt: commitmentDigestMentions.deliveredAt,
    })
    .from(commitmentDigestMentions)
    .where(
      and(
        eq(commitmentDigestMentions.agentId, owner.id),
        inArray(commitmentDigestMentions.momentKey, keys),
      ),
    );
  const selected = selectInvitationReminder(candidate, receipts, slot);
  return selected ? withInvitationResponseChannel(selected, signal, source, canonical.text) : null;
}

export async function readPostgresInvitationReminders(
  db: Db,
  owner: { id: string; email: string; timezone: string },
  slot: InvitationReminderSlot,
  now: Date,
): Promise<InvitationReminder[]> {
  return withPostgresPrivacyObservationFence(db, owner.id, async (tx) => {
    const signalsToCheck = await tx
      .select({ id: signals.id })
      .from(signals)
      .where(
        and(
          eq(signals.agentId, owner.id),
          eq(signals.kind, 'invitation'),
          gte(signals.at, `${ownerLocalDay(owner.timezone, now)}T00:00:00.000Z`),
        ),
      )
      .orderBy(asc(signals.at), asc(signals.id))
      .limit(101);
    if (signalsToCheck.length > 100) return [];
    const reminders: InvitationReminder[] = [];
    for (const { id } of signalsToCheck) {
      const candidate = await readPostgresInvitationReminder(tx, owner, slot, now, id);
      if (candidate) reminders.push(candidate);
      if (reminders.length === INVITATION_REMINDER_LIMIT) break;
    }
    return reminders;
  });
}
