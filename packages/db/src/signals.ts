import {
  INVITATION_REMINDER_LIMIT,
  type InvitationReminder,
  type InvitationReminderSlot,
  invitationReminderFromSource,
  invitationReminderRootId,
  ownerLocalDay,
  parseSignal,
  planSignalWrite,
  prepareBillSignal,
  type SignalRepository,
  signalQueryTimes,
  signalsValidAt,
  withInvitationEmailReply,
} from '@assistant/persistence';
import { and, arrayContains, asc, eq, gte, isNull, lt } from 'drizzle-orm';
import type { Db } from './client.js';
import {
  lockPostgresPrivacyObservationFence,
  withPostgresPrivacyObservationFence,
} from './privacy-erasure-repository.js';
import {
  commitmentDigestMentions,
  conversations,
  emailIngest,
  emailObserverSources,
  messages,
  signals,
} from './schema.js';

async function getSignal(db: Pick<Db, 'select'>, agentId: string, id: string) {
  const [row] = await db
    .select({ record: signals.record })
    .from(signals)
    .where(and(eq(signals.agentId, agentId), eq(signals.id, id)));
  return row ? parseSignal(row.record) : null;
}

export function createPostgresSignalRepository(db: Db): SignalRepository {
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
    get: (agentId, id) =>
      withPostgresPrivacyObservationFence(db, agentId, (tx) => getSignal(tx, agentId, id)),
    list: (query) =>
      withPostgresPrivacyObservationFence(db, query.agentId, async (tx) => {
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
        return signalsValidAt(
          rows.map(({ record }) => parseSignal(record)),
          asOf,
        );
      }),
  };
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
  const [prior] = await tx
    .select({ id: commitmentDigestMentions.id })
    .from(commitmentDigestMentions)
    .where(
      and(
        eq(commitmentDigestMentions.agentId, owner.id),
        eq(commitmentDigestMentions.momentKey, candidate.momentKey),
      ),
    );
  return prior ? null : withInvitationEmailReply(candidate, signal, source, canonical.text);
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
