import {
  buildReconnectBatch,
  CADENCE_MAIL_LIMIT,
  CADENCE_PERSON_LIMIT,
  type CadenceContact,
  type CadenceMail,
  cadenceAuthorizedSenders,
  cadenceEncounters,
  cadenceMailFields,
  cadencePreference,
  cadenceSenderIsConfirmed,
  cadenceTextReceipts,
  confirmEncounterOption,
  decideContactTextReceipt,
  type EncounterRepository,
  encounterOptions,
  encounterRevision,
  encounterView,
  personCadenceSettings,
  type RelationshipCadenceRepository,
  readRelationshipCadence,
  readWeeklyReconnectState,
  reconnectOccurrenceIsCurrent,
  reconnectWeek,
  relationshipCadencePreference,
  type SyntheticTextReceiptSource,
  sameCadencePreference,
  savedEncounter,
  type TextReceiptRepository,
  textReceiptView,
  updateWeeklyReconnect,
  type WeeklyReconnectRepository,
  weeklyReconnectNeedsEvidence,
  weeklyReconnectView,
  withdrawRelationshipEncounter,
} from '@assistant/persistence';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from './client.js';
import { readLockedPostgresHouseholdCalendar } from './google-calendar-connection-repository.js';
import { assertPostgresInstallationOwner } from './installation-owner.js';
import {
  type PostgresPrivacyObservationTransaction,
  withPostgresPrivacyObservationFence,
} from './privacy-erasure-repository.js';
import { agents, contacts, emailIngest, schedules } from './schema.js';

const contactFields = {
  id: contacts.id,
  name: contacts.name,
  trust: contacts.trust,
  identityAuthority: contacts.identityAuthority,
  emails: contacts.emails,
  relationshipCadence: contacts.relationshipCadence,
  relationshipTextReceipt: contacts.relationshipTextReceipt,
  relationshipEncounter: contacts.relationshipEncounter,
};
const mailFields = Object.fromEntries(
  cadenceMailFields.map((field) => [field, emailIngest[field]]),
) as Pick<typeof emailIngest, (typeof cadenceMailFields)[number]>;

export function createPostgresRelationshipCadenceRepository(
  db: Db,
  agentId: string,
  directMailEnabled: boolean,
  calendarEvidenceEnabled = false,
  textSource: SyntheticTextReceiptSource | null = null,
): RelationshipCadenceRepository &
  WeeklyReconnectRepository &
  EncounterRepository &
  TextReceiptRepository {
  const readFields = {
    ...contactFields,
    ...(textSource
      ? { phones: contacts.phones, phoneImportReceipts: contacts.phoneImportReceipts }
      : {}),
  };
  async function loadOwner(tx: Pick<Db, 'select'>) {
    await assertPostgresInstallationOwner(tx, agentId);
    const [owner] = await tx
      .select({
        email: agents.email,
        timeZone: agents.timezone,
        weeklyReconnect: agents.weeklyReconnect,
      })
      .from(agents)
      .where(eq(agents.id, agentId));
    if (!owner) throw new Error('Cadence owner is unavailable');
    return {
      mailbox: directMailEnabled ? owner.email.trim().toLowerCase() : null,
      timeZone: owner.timeZone,
      weeklyReconnect: owner.weeklyReconnect,
    };
  }

  async function loadContacts(tx: Pick<Db, 'select'>): Promise<CadenceContact[]> {
    const rows = await tx
      .select(readFields)
      .from(contacts)
      .limit(CADENCE_PERSON_LIMIT + 1)
      .for('share');
    if (rows.length > CADENCE_PERSON_LIMIT) throw new Error('Cadence contact limit reached');
    return rows;
  }

  async function calendarState(tx: PostgresPrivacyObservationTransaction) {
    if (!calendarEvidenceEnabled) return null;
    try {
      return (await readLockedPostgresHouseholdCalendar(tx as unknown as Db, agentId)).base;
    } catch {
      return null;
    }
  }

  async function readCadence(
    tx: PostgresPrivacyObservationTransaction,
    owner: Awaited<ReturnType<typeof loadOwner>>,
    asOf: Date,
  ) {
    const people = await loadContacts(tx);
    const senders = [...cadenceAuthorizedSenders(people, owner.mailbox).keys()];
    let mail: CadenceMail[] | null = [];
    if (owner.mailbox && senders.length) {
      const rows = await tx
        .select(mailFields)
        .from(emailIngest)
        .where(
          and(
            eq(emailIngest.agentId, agentId),
            eq(emailIngest.mailbox, owner.mailbox),
            eq(emailIngest.ingestMode, 'direct'),
            inArray(emailIngest.fromEmail, senders),
          ),
        )
        .limit(CADENCE_MAIL_LIMIT + 1);
      mail = rows.length > CADENCE_MAIL_LIMIT ? null : rows;
    }
    return readRelationshipCadence({
      agentId,
      mailbox: owner.mailbox,
      timeZone: owner.timeZone,
      contacts: people,
      mail,
      texts: cadenceTextReceipts(people, agentId, textSource, asOf),
      encounters: cadenceEncounters(
        people,
        people.some(
          (person) =>
            person.relationshipCadence && person.relationshipEncounter?.withdrawnAt === null,
        )
          ? await calendarState(tx)
          : null,
        agentId,
        asOf,
      ),
      asOf,
    });
  }

  return {
    async getPersonSettings(personId, now = new Date()) {
      return withPostgresPrivacyObservationFence(db, agentId, async (tx) => {
        const owner = await loadOwner(tx);
        const people = await loadContacts(tx);
        const settings = personCadenceSettings(personId, owner.mailbox, people);
        const person = people.find((row) => row.id === personId);
        if (!settings || !person) return settings;
        const source =
          person.relationshipEncounter && !person.relationshipEncounter.withdrawnAt
            ? await calendarState(tx)
            : null;
        const encounter = person.relationshipEncounter
          ? encounterView(person, people, source, agentId, now)
          : null;
        const textReceipt = textReceiptView(person, people, agentId, textSource, now);
        return {
          ...settings,
          ...(encounter ? { encounter } : {}),
          ...(textReceipt ? { textReceipt } : {}),
        };
      });
    },
    read(asOf) {
      return withPostgresPrivacyObservationFence(db, agentId, async (tx) =>
        readCadence(tx, await loadOwner(tx), asOf),
      );
    },
    readWeekly(now) {
      return withPostgresPrivacyObservationFence(db, agentId, async (tx) => {
        const owner = await loadOwner(tx);
        const state = readWeeklyReconnectState(owner.weeklyReconnect);
        const available = owner.mailbox !== null;
        const cadence =
          available && weeklyReconnectNeedsEvidence(state, owner.timeZone, now)
            ? await readCadence(tx, owner, now)
            : null;
        return weeklyReconnectView(state, owner.timeZone, available, now, cadence);
      });
    },
    updateWeekly(command, now) {
      return withPostgresPrivacyObservationFence(db, agentId, async (tx) => {
        const owner = await loadOwner(tx);
        const state = readWeeklyReconnectState(owner.weeklyReconnect);
        const available = owner.mailbox !== null;
        const cadence =
          available &&
          !(command.kind === 'consent' && !command.enabled) &&
          weeklyReconnectNeedsEvidence(state, owner.timeZone, now)
            ? await readCadence(tx, owner, now)
            : null;
        const result = updateWeeklyReconnect(
          state,
          command,
          owner.timeZone,
          available,
          now,
          cadence,
        );
        if (result.state !== state)
          await tx
            .update(agents)
            .set({ weeklyReconnect: result.state })
            .where(eq(agents.id, agentId));
        return {
          ok: result.ok,
          view: weeklyReconnectView(result.state, owner.timeZone, available, now, cadence),
        };
      });
    },
    produce(occurrence, now) {
      return withPostgresPrivacyObservationFence(db, agentId, async (tx) => {
        const owner = await loadOwner(tx);
        const state = readWeeklyReconnectState(owner.weeklyReconnect);
        if (
          !state.enabledSince ||
          state.enabledSince > occurrence.dueAt.toISOString() ||
          !owner.mailbox
        )
          return 'skipped';
        const [schedule] = await tx
          .select()
          .from(schedules)
          .where(and(eq(schedules.id, occurrence.scheduleId), eq(schedules.agentId, agentId)))
          .for('share');
        if (!reconnectOccurrenceIsCurrent(schedule, occurrence, owner.timeZone, now))
          return 'skipped';
        const week = reconnectWeek(owner.timeZone, now);
        if (state.batch && state.batch.week >= week)
          return state.batch.week === week && state.batch.suggestions.length ? 'saved' : 'quiet';
        const batch = buildReconnectBatch(
          state,
          await readCadence(tx, owner, now),
          occurrence.occurrenceId,
        );
        await tx
          .update(agents)
          .set({ weeklyReconnect: { ...state, batch } })
          .where(eq(agents.id, agentId));
        return batch.suggestions.length ? 'saved' : 'quiet';
      });
    },
    previewEncounter(event, now) {
      return withPostgresPrivacyObservationFence(db, agentId, async (tx) => {
        await loadOwner(tx);
        return encounterOptions(event, await loadContacts(tx), now);
      });
    },
    confirmEncounter(event, personId, review, now) {
      return withPostgresPrivacyObservationFence(db, agentId, async (tx) => {
        await loadOwner(tx);
        const [person] = await tx
          .select(readFields)
          .from(contacts)
          .where(eq(contacts.id, personId))
          .for('update');
        if (!person) return false;
        const value = confirmEncounterOption(
          event,
          person,
          await loadContacts(tx),
          review,
          await calendarState(tx),
          agentId,
          now,
        );
        if (!value) return false;
        await tx
          .update(contacts)
          .set({ relationshipEncounter: value, updatedAt: new Date() })
          .where(eq(contacts.id, personId));
        return true;
      });
    },
    withdrawEncounter(personId, revision, now) {
      return withPostgresPrivacyObservationFence(db, agentId, async (tx) => {
        await loadOwner(tx);
        const [person] = await tx
          .select(readFields)
          .from(contacts)
          .where(eq(contacts.id, personId))
          .for('update');
        const saved = person && savedEncounter(person);
        if (!saved || encounterRevision(saved) !== revision) return false;
        const value = withdrawRelationshipEncounter(saved, now);
        await tx
          .update(contacts)
          .set({ relationshipEncounter: value, updatedAt: new Date() })
          .where(eq(contacts.id, personId));
        return true;
      });
    },
    decideTextReceipt(personId, command, now) {
      return withPostgresPrivacyObservationFence(db, agentId, async (tx) => {
        await loadOwner(tx);
        const [person] = await tx
          .select(readFields)
          .from(contacts)
          .where(eq(contacts.id, personId))
          .for('update');
        if (!person || person.trust === 'owner') return null;
        const directory = command.action === 'withdraw' ? [] : await loadContacts(tx);
        const decision = decideContactTextReceipt(
          person,
          directory,
          agentId,
          textSource,
          command,
          now,
        );
        if (decision.outcome === 'conflict') return null;
        if (decision.outcome === 'unchanged') return decision.state.revision;
        await tx
          .update(contacts)
          .set({ relationshipTextReceipt: decision.state, updatedAt: new Date() })
          .where(eq(contacts.id, personId));
        return decision.state.revision;
      });
    },
    async savePreference(personId, input, previous) {
      const choice = relationshipCadencePreference.nullable().parse(input);
      const expected = relationshipCadencePreference.nullable().parse(previous);
      return withPostgresPrivacyObservationFence(db, agentId, async (tx) => {
        const owner = await loadOwner(tx);
        // The owner lock serializes cadence writes. Lock the target directly to
        // avoid upgrading a shared row lock during contact edits.
        const [person] = await tx
          .select(readFields)
          .from(contacts)
          .where(eq(contacts.id, personId))
          .for('update');
        if (!person || person.trust === 'owner') return false;
        const current = cadencePreference(person);
        if (sameCadencePreference(current, choice)) return true;
        if (!sameCadencePreference(current, expected)) return false;
        if (
          choice &&
          (choice.mailbox !== owner.mailbox ||
            !cadenceSenderIsConfirmed(person, choice.sender, await loadContacts(tx)))
        )
          return false;
        const [saved] = await tx
          .update(contacts)
          .set({ relationshipCadence: choice, updatedAt: new Date() })
          .where(eq(contacts.id, personId))
          .returning({ value: contacts.relationshipCadence });
        return saved !== undefined;
      });
    },
  };
}
