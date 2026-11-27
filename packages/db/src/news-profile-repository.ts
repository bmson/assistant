import type { NewsProfileRepository } from '@assistant/persistence';
import { and, eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { newsProfiles } from './schema.js';

export function createPostgresNewsProfileRepository(db: Db): NewsProfileRepository {
  return {
    async read(agentId) {
      const [profile] = await db
        .select()
        .from(newsProfiles)
        .where(eq(newsProfiles.agentId, agentId));
      return profile ?? null;
    },
    async save(profile, expectedRevision) {
      const { agentId, ...fields } = profile;
      const rows =
        expectedRevision === null
          ? await db.insert(newsProfiles).values(profile).onConflictDoNothing().returning()
          : await db
              .update(newsProfiles)
              .set(fields)
              .where(
                and(eq(newsProfiles.agentId, agentId), eq(newsProfiles.revision, expectedRevision)),
              )
              .returning();
      return rows.length === 1;
    },
  };
}
