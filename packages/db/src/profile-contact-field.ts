import {
  CONTACT_IMPORT_DIRECTORY_LIMIT,
  type ContactFieldImport,
  type ContactFieldImportResult,
  contactFieldOperationReadback,
  planContactFieldImport,
  profileContactIdentityRevision,
} from '@assistant/persistence';
import { asc, eq, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { assertPostgresInstallationOwner } from './installation-owner.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { contacts } from './schema.js';

export function postgresContactFieldImport(
  db: Db,
  ownerId: string,
  input: ContactFieldImport,
): Promise<ContactFieldImportResult> {
  return db.transaction(async (tx) => {
    await lockPostgresPrivacyObservationFence(tx, ownerId);
    await assertPostgresInstallationOwner(tx, ownerId);
    const [target] = await tx
      .select({ contact: contacts, native: sql<Record<string, unknown>>`to_jsonb(${contacts})` })
      .from(contacts)
      .where(eq(contacts.id, input.contactId))
      .for('update');
    if (!target || target.contact.trust === 'owner') return { outcome: 'not_found' };
    const { selection } = input;
    if (!selection) return contactFieldOperationReadback(target.contact, input);
    const directory = await tx
      .select({
        id: contacts.id,
        phones: contacts.phones,
        emails: contacts.emails,
        phoneImportReceipts: contacts.phoneImportReceipts,
      })
      .from(contacts)
      .orderBy(asc(contacts.id))
      .limit(CONTACT_IMPORT_DIRECTORY_LIMIT + 1);
    const plan = planContactFieldImport(
      target.contact,
      profileContactIdentityRevision({ driver: 'postgres', ownerId, native: target.native }),
      directory,
      { ...input, selection },
    );
    if (plan.update) {
      const [saved] = await tx
        .update(contacts)
        .set({ ...plan.update, updatedAt: sql`now()` })
        .where(eq(contacts.id, input.contactId))
        .returning();
      if (!saved) throw new Error('Contacts import destination disappeared');
      return contactFieldOperationReadback(saved, input);
    }
    return plan.result;
  });
}
