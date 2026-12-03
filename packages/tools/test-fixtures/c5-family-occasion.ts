import { getAgent } from '@assistant/core/chat';
import { type SaveOccasionInput, saveOccasion } from '@assistant/core/memory/occasions';
import {
  contacts,
  createDb,
  createPostgresOccasionToolReadRepository,
  memories,
  occasions,
} from '@assistant/db';
import { assertAllocatedTestTarget } from '@assistant/db/test-target';
import { eq, inArray } from 'drizzle-orm';

export {
  createPostgresFamilyOccasionWriter,
  createPostgresProfilePeopleReadRepository,
} from '@assistant/db';
export { briefingLifeContext } from '../../core/src/proactive/life-context.js';

export async function createPostgresFamilyOccasionFixture() {
  assertAllocatedTestTarget({
    databaseUrl: process.env.DATABASE_URL,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
  });
  const db = createDb(process.env.DATABASE_URL as string);
  const { id: agentId } = await getAgent(db);
  const originalOwners = (
    await db.select({ id: contacts.id }).from(contacts).where(eq(contacts.trust, 'owner'))
  ).map(({ id }) => id);
  return {
    db,
    agentId,
    async seed(
      people: (typeof contacts.$inferInsert)[],
      legacy: (typeof occasions.$inferInsert)[],
    ) {
      if (originalOwners.length)
        await db
          .update(contacts)
          .set({ trust: 'known' })
          .where(inArray(contacts.id, originalOwners));
      await db.insert(contacts).values(people);
      if (legacy.length) await db.insert(occasions).values(legacy);
    },
    async seedFact(fact: typeof memories.$inferInsert) {
      await db.insert(memories).values(fact);
    },
    briefingOccasions: () => createPostgresOccasionToolReadRepository(db).list(agentId),
    saveOccasion: (input: SaveOccasionInput) => saveOccasion(db, input),
    async dispose(ids: string[]) {
      await db.delete(occasions).where(inArray(occasions.contactId, ids));
      await db.delete(memories).where(inArray(memories.subjectContactId, ids));
      await db.delete(contacts).where(inArray(contacts.id, ids));
      if (originalOwners.length)
        await db
          .update(contacts)
          .set({ trust: 'owner' })
          .where(inArray(contacts.id, originalOwners));
      await db.$client.end();
    },
  };
}
