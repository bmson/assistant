import {
  type ContactAliasChatRepository,
  type ContactAliasEditResult,
  contactEditFields,
  contactEditProjection,
  runConfirmedOwnerChatWrite,
  sameContactAliasName,
} from '@assistant/persistence';
import { eq, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { assertPostgresInstallationOwner } from './installation-owner.js';
import { OWNER_CARD_ADVISORY_LOCK } from './owner-card-compilation-repository.js';
import { postgresOwnerChatWrite } from './owner-chat-write.js';
import { postgresOwnerEditorContact } from './owner-editor-people.js';
import { invalidatePostgresProfileOwnerCard } from './profile-memory-management-repository.js';
import { contacts } from './schema.js';

const contactLimit = 5000;

function directory(db: Pick<Db, 'select'>) {
  return db
    .select({ id: contacts.id, name: contacts.name, aliases: contacts.aliases })
    .from(contacts)
    .limit(contactLimit + 1);
}

export function createPostgresContactAliasChatRepository(db: Db): ContactAliasChatRepository {
  return {
    async findCanonical({ agentId, subject }) {
      return db.transaction(
        async (tx) => {
          await assertPostgresInstallationOwner(tx, agentId);
          const people = await directory(tx);
          if (people.length > contactLimit) return { outcome: 'lookup_unavailable' };
          const matches = people.filter((person) => sameContactAliasName(person.name, subject));
          if (matches.length > 1) return { outcome: 'ambiguous_contact' };
          const id = matches[0]?.id;
          const row = id ? await postgresOwnerEditorContact(tx, agentId, id) : null;
          if (!row || row.trust === 'owner' || !sameContactAliasName(row.name, subject))
            return { outcome: 'contact_not_found' };
          return {
            outcome: 'found',
            contact: {
              id: row.id,
              name: row.name,
              aliases: row.aliases,
              relationship: row.relationship,
              revision: row.revision,
            },
          };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      );
    },

    async applyEdit({ agentId, subject, binding }, operation) {
      const fields = contactEditFields(binding);
      if (binding.agentId !== agentId) throw new Error('Alias confirmation has the wrong owner');
      return runConfirmedOwnerChatWrite(postgresOwnerChatWrite(db), {
        agentId,
        operation,
        args: { subject, ...fields, _approvedContact: binding },
        tool: 'contacts.update',
        expectedTarget: binding.contactId,
        resultTarget: (result: ContactAliasEditResult) =>
          'contact' in result ? result.contact.id : undefined,
        async apply(tx): Promise<ContactAliasEditResult> {
          if (!('aliases' in fields)) await tx.execute(sql`select ${OWNER_CARD_ADVISORY_LOCK}`);
          // Alias uniqueness spans contacts. Serialize this check with contact inserts and edits.
          await tx.execute(sql`lock table contacts in share row exclusive mode`);
          const current = await postgresOwnerEditorContact(tx, agentId, binding.contactId, true);
          if (
            !current ||
            current.trust === 'owner' ||
            current.name !== binding.name ||
            current.revision !== binding.expectedVersion
          )
            return { outcome: 'stale_target' };
          const people = await directory(tx);
          if (people.length > contactLimit) return { outcome: 'lookup_unavailable' };
          const others = people.filter((person) => person.id !== current.id);
          if (others.some((person) => sameContactAliasName(person.name, subject)))
            return { outcome: 'ambiguous_contact' };
          const { patch, ...result } = contactEditProjection(current, fields, others);
          if (patch) {
            await tx
              .update(contacts)
              .set({ ...patch, updatedAt: sql`now()` })
              .where(eq(contacts.id, current.id));
            if (!('aliases' in fields)) await invalidatePostgresProfileOwnerCard(tx);
          }
          return result;
        },
      });
    },
  };
}
