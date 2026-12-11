import { getAgent } from '@assistant/core/chat';
import {
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresNotificationOutboxRepository,
  createPostgresNudgePolicyRepository,
  emailIngest,
} from '@assistant/db';
import type { Records } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

export async function createPulseMailPostgresFixture() {
  const postgres = await createIsolatedTestDatabase();
  try {
    const agentId = (await getAgent(postgres.db)).id;
    return {
      agentId,
      db: postgres.db,
      chat: createPostgresApplicationChatPersistence(postgres.db),
      email: createPostgresEmailSyncRepository(postgres.db, agentId),
      outbox: createPostgresNotificationOutboxRepository(postgres.db),
      nudgePolicy: createPostgresNudgePolicyRepository(postgres.db),
      seedSource: (row: typeof emailIngest.$inferInsert) =>
        postgres.db.insert(emailIngest).values(row),
      setSource: (id: string, patch: Partial<Records['emailIngest']>) =>
        postgres.db.update(emailIngest).set(patch).where(eq(emailIngest.id, id)),
      close: () => postgres.close(),
    };
  } catch (error) {
    await postgres.close();
    throw error;
  }
}
