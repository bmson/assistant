import {
  belongsToFamilyOccasion,
  CONTACT_BIRTHDAY_SOURCE,
  canConfirmOccasionBirthday,
  confirmedBirthday,
  FAMILY_OCCASION_SOURCE,
  type FamilyOccasionWriter,
  familyOccasionRevision,
  matchesFamilyOccasionChoice,
  profileContactIdentityRevision,
  shippingLeadRevision,
} from '@assistant/persistence';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { contacts, occasionImportLineage, occasions } from './schema.js';

export function createPostgresFamilyOccasionWriter(db: Db, agentId: string): FamilyOccasionWriter {
  return {
    async confirmFamilyOccasion(input) {
      return db.transaction(async (tx) => {
        await lockPostgresPrivacyObservationFence(tx as unknown as Db, agentId);
        const [contact] = await tx
          .select({
            trust: contacts.trust,
            native: sql<Record<string, unknown>>`to_jsonb(${contacts})`,
          })
          .from(contacts)
          .where(eq(contacts.id, input.contactId))
          .for('update');
        const operationId =
          'selectedContactOperationId' in input ? input.selectedContactOperationId : undefined;
        if (
          !contact ||
          (input.kind === 'anniversary' && !operationId && contact.trust !== 'owner') ||
          (operationId && contact.trust === 'owner')
        )
          return null;
        const rows = await tx
          .select()
          .from(occasions)
          .where(
            and(
              eq(occasions.agentId, agentId),
              eq(occasions.contactId, input.contactId),
              eq(occasions.kind, input.kind),
            ),
          )
          .for('update');
        if (
          operationId &&
          rows.some(
            (row) =>
              input.kind === 'birthday' || (row.month === input.month && row.day === input.day),
          )
        )
          return null;
        if ('shippingLeadDays' in input) {
          const birthday = confirmedBirthday(rows);
          if (
            birthday?.id !== input.occasionId ||
            shippingLeadRevision(birthday) !== input.expected
          )
            return null;
          const [saved] = await tx
            .update(occasions)
            .set({ shippingLeadDays: input.shippingLeadDays, updatedAt: new Date() })
            .where(eq(occasions.id, birthday.id))
            .returning();
          return saved ?? null;
        }

        const familyRows = rows.filter((row) => belongsToFamilyOccasion(row, input.kind));
        if (
          rows.some(
            (row) =>
              !belongsToFamilyOccasion(row, input.kind) &&
              row.month === input.month &&
              row.day === input.day,
          )
        )
          return null;
        const active = familyRows.filter((row) => !row.quarantined);
        if (
          !operationId &&
          active.length === 1 &&
          active[0] &&
          matchesFamilyOccasionChoice(active[0], input)
        )
          return active[0];
        const identityRevision = profileContactIdentityRevision({
          driver: 'postgres',
          ownerId: agentId,
          native: contact.native,
        });
        if (
          familyOccasionRevision(operationId ? rows : familyRows, identityRevision) !==
          input.expected
        )
          return null;

        const winner = operationId
          ? undefined
          : familyRows.find((row) => row.month === input.month && row.day === input.day);
        const now = new Date();
        if (!canConfirmOccasionBirthday(input, winner, now)) return null;
        const obsolete = operationId ? [] : active.filter((row) => row.id !== winner?.id);
        const accepted = {
          contactId: input.contactId,
          kind: input.kind,
          month: input.month,
          day: input.day,
          year: input.year,
          label: input.label,
          notes: input.notes,
          leadDays: input.leadDays,
          deceased: input.deceased,
          recurrence: 'annual',
          source: operationId ? CONTACT_BIRTHDAY_SOURCE : FAMILY_OCCASION_SOURCE,
          ownerConfirmed: true,
          originTrust: 'owner',
          quarantined: false,
          updatedAt: now,
        };
        if (obsolete.length)
          await tx.delete(occasions).where(
            inArray(
              occasions.id,
              obsolete.map(({ id }) => id),
            ),
          );
        if (winner)
          await tx
            .delete(occasionImportLineage)
            .where(eq(occasionImportLineage.occasionId, winner.id));
        const insert = tx
          .insert(occasions)
          .values({ ...accepted, agentId, ...(operationId ? { id: operationId } : {}) });
        const [saved] = winner
          ? await tx.update(occasions).set(accepted).where(eq(occasions.id, winner.id)).returning()
          : await (operationId
              ? insert.onConflictDoNothing({ target: occasions.id })
              : insert
            ).returning();
        if (!saved && !operationId) throw new Error('Occasion readback is missing');
        return saved ?? null;
      });
    },
  };
}
