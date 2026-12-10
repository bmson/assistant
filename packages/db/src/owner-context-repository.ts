import {
  type CommitmentDueWindow,
  type HomeWeatherRepository,
  type OwnerContextRepository,
  readHomeWeatherSettings,
} from '@assistant/persistence';
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import {
  agents,
  ambientSnapshots,
  commitments,
  contacts,
  conversations,
  locationPings,
  messages,
  ownerCard,
} from './schema.js';

function boundedCommitmentLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 120) {
    throw new Error('Owner context commitment limit must be between 1 and 120');
  }
  return limit;
}

function boundedOpenCommitmentLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 60) {
    throw new Error('Owner context commitment limit must be between 1 and 60');
  }
  return limit;
}

type CommitmentVisibility = 'open' | 'resolvable' | 'closed';

/** Shared owner-visible commitment filter for chat, resolution and closed-loop views. */
export async function listEligibleOwnerCommitments(
  db: Pick<Db, 'select'>,
  input: {
    agentId: string;
    limit: number;
    visibility: CommitmentVisibility;
    now?: Date;
    dueWindow?: CommitmentDueWindow;
    personId?: string;
    commitmentId?: string;
  },
) {
  const visibility =
    input.visibility === 'closed'
      ? inArray(commitments.status, ['resolved', 'dismissed'])
      : input.visibility === 'resolvable'
        ? and(
            isNull(commitments.resolvedAt),
            inArray(commitments.status, ['open', 'snoozed', 'stale']),
          )
        : and(
            isNull(commitments.resolvedAt),
            or(
              inArray(commitments.status, ['open', 'stale']),
              and(
                eq(commitments.status, 'snoozed'),
                lte(commitments.snoozedUntil, input.now ?? new Date()),
              ),
            ),
          );
  const validSourceFreeRow = or(
    isNull(commitments.sourceOccurrenceKey),
    and(
      isNotNull(commitments.reopenedFromId),
      isNotNull(commitments.reopenOperationId),
      sql`${commitments.sourceOccurrenceKey} = concat('manual-reopen:v1:', ${commitments.agentId}, ':', ${commitments.reopenOperationId})`,
    ),
  );
  const ordinarySourceMessage = sql`(
    ${messages.channelMessageId} is null or (
      ${messages.channelMessageId} not like 'visual-qa:%' and
      ${messages.channelMessageId} not like 'readability-%'
    )
  )`;
  const eligibleSource = or(
    and(isNull(commitments.sourceMessageId), validSourceFreeRow),
    and(
      isNotNull(commitments.sourceMessageId),
      isNotNull(messages.id),
      eq(messages.role, 'user'),
      isNull(messages.hiddenAt),
      ordinarySourceMessage,
    ),
  );
  const rows = await db
    .select({ commitment: commitments })
    .from(commitments)
    .innerJoin(
      conversations,
      and(
        eq(conversations.id, commitments.conversationId),
        eq(conversations.agentId, commitments.agentId),
      ),
    )
    .leftJoin(
      messages,
      and(
        eq(messages.id, commitments.sourceMessageId),
        eq(messages.conversationId, commitments.conversationId),
      ),
    )
    .where(
      and(
        eq(commitments.agentId, input.agentId),
        input.personId === undefined ? undefined : eq(commitments.personContactId, input.personId),
        input.commitmentId === undefined ? undefined : eq(commitments.id, input.commitmentId),
        visibility,
        input.dueWindow
          ? and(
              gte(commitments.dueAt, input.dueWindow.start),
              lt(commitments.dueAt, input.dueWindow.endExclusive),
            )
          : undefined,
        sql`jsonb_typeof(${conversations.metadata}) = 'object'`,
        sql`jsonb_typeof(${conversations.metadata}->'visualQaRunId') is null`,
        eligibleSource,
      ),
    )
    .orderBy(desc(commitments.updatedAt))
    .limit(boundedCommitmentLimit(input.limit));
  return rows.map(({ commitment }) => commitment);
}

export async function setPostgresCommitmentPerson(
  db: Db,
  ownerId: string,
  commitmentId: string,
  personId: string | null,
  expectedPersonId: string | null,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockPostgresPrivacyObservationFence(tx, ownerId);
    if (personId !== null) {
      const [person] = await tx
        .select({ trust: contacts.trust })
        .from(contacts)
        .where(eq(contacts.id, personId))
        .for('key share')
        .limit(1);
      if (!person || person.trust === 'owner') return false;
    }
    const [eligible] = await listEligibleOwnerCommitments(tx, {
      agentId: ownerId,
      commitmentId,
      limit: 1,
      visibility: 'resolvable',
    });
    if (!eligible) return false;
    if (eligible.personContactId === personId) return true;
    const updated = await tx
      .update(commitments)
      .set({ personContactId: personId })
      .where(
        and(
          eq(commitments.agentId, ownerId),
          eq(commitments.id, commitmentId),
          inArray(commitments.status, ['open', 'snoozed', 'stale']),
          isNull(commitments.resolvedAt),
          expectedPersonId === null
            ? isNull(commitments.personContactId)
            : eq(commitments.personContactId, expectedPersonId),
        ),
      )
      .returning({ id: commitments.id });
    return updated.length === 1;
  });
}

export async function readPostgresHomeWeather(db: Pick<Db, 'select'>, agentId: string) {
  const [row] = await db
    .select({ value: agents.homeWeather })
    .from(agents)
    .where(eq(agents.id, agentId));
  return readHomeWeatherSettings(row?.value);
}

export function createPostgresHomeWeatherRepository(db: Db): HomeWeatherRepository {
  return {
    getHomeWeather: (agentId) => readPostgresHomeWeather(db, agentId),
    async setHomeWeather(agentId, value) {
      return db.transaction(async (tx) => {
        const owners = await tx.select({ id: agents.id }).from(agents).limit(2);
        if (owners.length !== 1 || owners[0]?.id !== agentId) return false;
        await lockPostgresPrivacyObservationFence(tx, agentId);
        const rows = await tx
          .update(agents)
          .set({ homeWeather: value })
          .where(eq(agents.id, agentId))
          .returning({ id: agents.id });
        return rows.length === 1;
      });
    },
  };
}

export function createPostgresOwnerContextRepository(db: Db): OwnerContextRepository {
  return {
    kind: 'owner-context-repository',
    getHomeWeather: createPostgresHomeWeatherRepository(db).getHomeWeather,

    async getOwnerCard(agentId) {
      // `owner_card` predates agent scoping. It is safe only for the sole agent in
      // this installation; a multi-agent database cannot attribute the singleton.
      const configuredAgents = await db.select({ id: agents.id }).from(agents).limit(2);
      if (configuredAgents.length !== 1 || configuredAgents[0]?.id !== agentId) return null;
      const [row] = await db
        .select({ content: ownerCard.content, compiledAt: ownerCard.compiledAt })
        .from(ownerCard)
        .where(eq(ownerCard.id, 1))
        .limit(1);
      return row ?? null;
    },

    async getAmbientSnapshot(agentId) {
      const [row] = await db
        .select({
          agentId: ambientSnapshots.agentId,
          block: ambientSnapshots.block,
          flags: ambientSnapshots.flags,
          sources: ambientSnapshots.sources,
          computedAt: ambientSnapshots.computedAt,
        })
        .from(ambientSnapshots)
        .where(eq(ambientSnapshots.agentId, agentId))
        .limit(1);
      return row ?? null;
    },

    async getLatestLocation({ agentId, notBefore, notAfter, source }) {
      const [row] = await db
        .select()
        .from(locationPings)
        .where(
          and(
            eq(locationPings.agentId, agentId),
            gte(locationPings.capturedAt, notBefore),
            lte(locationPings.capturedAt, notAfter),
            source ? eq(locationPings.source, source) : undefined,
          ),
        )
        .orderBy(desc(locationPings.capturedAt))
        .limit(1);
      return row ?? null;
    },

    async listOpenCommitments({ agentId, now, limit, dueWindow, personId }) {
      return listEligibleOwnerCommitments(db, {
        agentId,
        now,
        personId,
        limit: boundedOpenCommitmentLimit(limit),
        visibility: 'open',
        dueWindow,
      });
    },
  };
}
