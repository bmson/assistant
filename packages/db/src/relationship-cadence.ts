import {
  CADENCE_MAIL_LIMIT,
  CADENCE_PERSON_LIMIT,
  type CadenceContact,
  type CadenceMail,
  cadenceAuthorizedSenders,
  cadenceMailFields,
  cadencePreference,
  cadenceSenderIsConfirmed,
  personCadenceSettings,
  type RelationshipCadenceRepository,
  readRelationshipCadence,
  relationshipCadencePreference,
  sameCadencePreference,
} from '@assistant/persistence';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from './client.js';
import { assertPostgresInstallationOwner } from './installation-owner.js';
import { withPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { agents, contacts, emailIngest } from './schema.js';

const contactFields = {
  id: contacts.id,
  name: contacts.name,
  trust: contacts.trust,
  identityAuthority: contacts.identityAuthority,
  emails: contacts.emails,
  relationshipCadence: contacts.relationshipCadence,
};
const mailFields = Object.fromEntries(
  cadenceMailFields.map((field) => [field, emailIngest[field]]),
) as Pick<typeof emailIngest, (typeof cadenceMailFields)[number]>;

export function createPostgresRelationshipCadenceRepository(
  db: Db,
  agentId: string,
  directMailEnabled: boolean,
): RelationshipCadenceRepository {
  async function loadOwner(tx: Pick<Db, 'select'>) {
    await assertPostgresInstallationOwner(tx, agentId);
    const [owner] = await tx
      .select({ email: agents.email, timeZone: agents.timezone })
      .from(agents)
      .where(eq(agents.id, agentId));
    if (!owner) throw new Error('Cadence owner is unavailable');
    return {
      mailbox: directMailEnabled ? owner.email.trim().toLowerCase() : null,
      timeZone: owner.timeZone,
    };
  }

  async function loadContacts(tx: Pick<Db, 'select'>): Promise<CadenceContact[]> {
    const rows = await tx
      .select(contactFields)
      .from(contacts)
      .limit(CADENCE_PERSON_LIMIT + 1)
      .for('share');
    if (rows.length > CADENCE_PERSON_LIMIT) throw new Error('Cadence contact limit reached');
    return rows;
  }

  return {
    async getPersonSettings(personId) {
      return withPostgresPrivacyObservationFence(db, agentId, async (tx) => {
        const owner = await loadOwner(tx);
        return personCadenceSettings(personId, owner.mailbox, await loadContacts(tx));
      });
    },
    async read(asOf) {
      return withPostgresPrivacyObservationFence(db, agentId, async (tx) => {
        const owner = await loadOwner(tx);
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
        return readRelationshipCadence({ agentId, ...owner, contacts: people, mail, asOf });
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
          .select(contactFields)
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
