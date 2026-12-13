import {
  applyCalendarDigestObservation,
  calendarDigestAuthority,
  createGoogleCalendarConnectionRepository,
  emptyGoogleCalendarConnection,
  type GoogleCalendarConnectionRepository,
  parseGoogleCalendarConnection,
  readHouseholdCalendarSettings,
  sameCalendarDigestAuthority,
  splitHouseholdAttribution,
  withHouseholdAttribution,
} from '@assistant/persistence';
import { eq, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import {
  calendarChangeDigests,
  googleCalendarConnections,
  googleHouseholdAttribution,
  googleHouseholdCalendarChoices,
} from './schema.js';

async function readConnection(db: Pick<Db, 'select'>, ownerId: string) {
  const [row] = await db
    .select({
      state: googleCalendarConnections.state,
      settings: googleHouseholdCalendarChoices.settings,
    })
    .from(googleCalendarConnections)
    .leftJoin(
      googleHouseholdCalendarChoices,
      eq(googleHouseholdCalendarChoices.agentId, googleCalendarConnections.agentId),
    )
    .where(eq(googleCalendarConnections.agentId, ownerId))
    .limit(1);
  if (!row) return null;
  const state = parseGoogleCalendarConnection(row.state, ownerId);
  const household = readHouseholdCalendarSettings(row.settings, state.connection?.id);
  return { ...state, ...(household ? { household } : {}) };
}

const serialize = (ownerId: string) =>
  sql`select pg_advisory_xact_lock(hashtextextended(${`assistant:google-calendar:${ownerId}`}, 0))`;
const readAttribution = async (tx: Pick<Db, 'select'>, ownerId: string) => {
  const [row] = await tx
    .select({ settings: googleHouseholdAttribution.settings })
    .from(googleHouseholdAttribution)
    .where(eq(googleHouseholdAttribution.agentId, ownerId))
    .limit(1);
  return row?.settings;
};

export async function readLockedPostgresHouseholdCalendar(tx: Db, ownerId: string) {
  await tx.execute(serialize(ownerId));
  const base = await readConnection(tx, ownerId);
  const household = base && withHouseholdAttribution(base, await readAttribution(tx, ownerId));
  return { base, household };
}

async function readDigest(tx: Pick<Db, 'select'>, ownerId: string) {
  const [row] = await tx
    .select()
    .from(calendarChangeDigests)
    .where(eq(calendarChangeDigests.agentId, ownerId));
  return row;
}

/** Takes the same Calendar lock as selection edits and digest commits. */
export async function readLockedPostgresCalendarDigest(
  tx: Pick<Db, 'select' | 'execute'>,
  ownerId: string,
  erasureFence: string | null,
) {
  await tx.execute(serialize(ownerId));
  const authority = calendarDigestAuthority(await readConnection(tx, ownerId));
  if (!authority) return null;
  const row = await readDigest(tx, ownerId);
  if (!row || !sameCalendarDigestAuthority(row.authority, authority)) {
    return { authority, erasureFence, state: { baseline: [], changes: [] } };
  }
  return { authority, erasureFence, state: row.state, observedAt: row.observedAt.getTime() };
}

export function createPostgresGoogleCalendarConnectionRepository(
  db: Db,
  digestEnabled = false,
): GoogleCalendarConnectionRepository {
  const connectionRepository = createGoogleCalendarConnectionRepository({
    read: (ownerId) => readConnection(db, ownerId),
    readHousehold: (ownerId) =>
      db.transaction(
        async (tx) =>
          (await readLockedPostgresHouseholdCalendar(tx as unknown as Db, ownerId)).household,
      ),
    updateHousehold: (ownerId, change) =>
      db.transaction(async (tx) => {
        await tx.execute(serialize(ownerId));
        const base = (await readConnection(tx, ownerId)) ?? emptyGoogleCalendarConnection(ownerId);
        const prior = withHouseholdAttribution(base, await readAttribution(tx, ownerId));
        const { state, result } = change(prior);
        if (state.household && state.household !== prior.household) {
          const { selection, attribution } = splitHouseholdAttribution(base, state.household);
          if (selection) {
            if (digestEnabled)
              await tx
                .delete(calendarChangeDigests)
                .where(eq(calendarChangeDigests.agentId, ownerId));
            await tx
              .insert(googleHouseholdCalendarChoices)
              .values({ agentId: ownerId, settings: selection })
              .onConflictDoUpdate({
                target: googleHouseholdCalendarChoices.agentId,
                set: { settings: selection },
              });
          }
          await tx
            .insert(googleHouseholdAttribution)
            .values({ agentId: ownerId, settings: attribution })
            .onConflictDoUpdate({
              target: googleHouseholdAttribution.agentId,
              set: { settings: attribution },
            });
        }
        return result;
      }),
    update: (ownerId, change) =>
      db.transaction(async (tx) => {
        await tx.execute(serialize(ownerId));
        const prior = await readConnection(tx, ownerId);
        const {
          state: { household, ...state },
          result,
        } = change(prior ?? emptyGoogleCalendarConnection(ownerId));
        parseGoogleCalendarConnection(state, ownerId);
        const previousAuthority = calendarDigestAuthority(prior);
        const authority = calendarDigestAuthority({ ...state, household });
        if (
          digestEnabled &&
          previousAuthority &&
          (!authority || !sameCalendarDigestAuthority(previousAuthority, authority))
        )
          await tx.delete(calendarChangeDigests).where(eq(calendarChangeDigests.agentId, ownerId));
        await tx
          .insert(googleCalendarConnections)
          .values({ agentId: ownerId, state })
          .onConflictDoUpdate({
            target: googleCalendarConnections.agentId,
            set: { state, updatedAt: sql`now()` },
          });
        if (
          household &&
          state.connection &&
          (prior?.household !== household || prior.connection?.id !== state.connection.id)
        ) {
          const settings = { ...household, connectionId: state.connection.id };
          await tx
            .insert(googleHouseholdCalendarChoices)
            .values({ agentId: ownerId, settings })
            .onConflictDoUpdate({
              target: googleHouseholdCalendarChoices.agentId,
              set: { settings },
            });
        } else if (!state.connection) {
          await tx
            .delete(googleHouseholdCalendarChoices)
            .where(eq(googleHouseholdCalendarChoices.agentId, ownerId));
        }
        return result;
      }),
  });

  if (!digestEnabled) return connectionRepository;
  return {
    ...connectionRepository,
    readCalendarDigest: (ownerId) =>
      db.transaction(async (tx) => {
        const erasureFence = await lockPostgresPrivacyObservationFence(tx, ownerId);
        return readLockedPostgresCalendarDigest(tx, ownerId, erasureFence);
      }),
    commitCalendarDigest: (ownerId, input) =>
      db.transaction(async (tx) => {
        if ((await lockPostgresPrivacyObservationFence(tx, ownerId)) !== input.erasureFence)
          return false;
        await tx.execute(serialize(ownerId));
        if (
          !sameCalendarDigestAuthority(
            calendarDigestAuthority(await readConnection(tx, ownerId)),
            input.authority,
          )
        )
          return false;
        const row = await readDigest(tx, ownerId);
        if (row && row.observedAt.getTime() > input.observedAt) return false;
        const previous =
          row && sameCalendarDigestAuthority(row.authority, input.authority)
            ? row.state
            : { baseline: [], changes: [] };
        const state = applyCalendarDigestObservation(previous, input);
        const change = {
          authority: input.authority,
          state,
          observedAt: new Date(input.observedAt),
        };
        await tx
          .insert(calendarChangeDigests)
          .values({ agentId: ownerId, ...change })
          .onConflictDoUpdate({ target: calendarChangeDigests.agentId, set: change });
        return true;
      }),
  };
}
