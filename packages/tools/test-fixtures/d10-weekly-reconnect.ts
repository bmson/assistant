import {
  agents,
  createDb,
  createPostgresRelationshipCadenceRepository,
  messages,
  notificationOutbox,
  tasks,
} from '@assistant/db';
import {
  createFirestoreRelationshipCadenceRepository,
  createInstallationStore,
} from '@assistant/firestore';
import {
  readWeeklyReconnectState,
  type WeeklyReconnectRepository,
  type WeeklyReconnectState,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { createCadenceFixture } from './c8-relationship-cadence.js';

/** Store probes stay outside the signed-in web adapter under test. */
export async function createWeeklyReconnectFixture(driver: 'postgres' | 'firestore') {
  const fixture = await createCadenceFixture(driver);
  const { db, store, agentId } = fixture;
  const owner = async () =>
    (
      await db
        ?.select({ timezone: agents.timezone, weeklyReconnect: agents.weeklyReconnect })
        .from(agents)
        .where(eq(agents.id, agentId))
    )?.[0];
  const previous = await owner();
  async function write(values: {
    timezone?: string;
    weeklyReconnect: WeeklyReconnectState | null;
  }) {
    if (db) await db.update(agents).set(values).where(eq(agents.id, agentId));
    if (store) await store.doc('agents', agentId).update(values);
  }
  return {
    agentId,
    installationId: fixture.installationId,
    people: fixture.people,
    admitMail: fixture.admitMail,
    updateEmails: fixture.updateEmails,
    write,
    async persisted() {
      const value = store
        ? (await store.doc('agents', agentId).get()).get('weeklyReconnect')
        : (await owner())?.weeklyReconnect;
      return readWeeklyReconnectState(value);
    },
    async reopen<T>(run: (repository: WeeklyReconnectRepository) => Promise<T>): Promise<T> {
      if (store) {
        const reopened = createInstallationStore({
          projectId: 'demo-assistant-test',
          installationId: fixture.installationId,
        });
        try {
          return await run(createFirestoreRelationshipCadenceRepository(reopened, agentId, true));
        } finally {
          await reopened.db.terminate();
        }
      }
      const url = process.env.DATABASE_URL;
      if (!url) throw new Error('Missing disposable database URL');
      const reopened = createDb(url);
      try {
        return await run(createPostgresRelationshipCadenceRepository(reopened, agentId, true));
      } finally {
        await reopened.$client.end();
      }
    },
    async activity() {
      return store
        ? Promise.all(
            (['tasks', 'messages', 'notificationOutbox', 'outbox'] as const).map(
              async (name) => (await store.collection(name).get()).size,
            ),
          )
        : Promise.all([db?.$count(tasks), db?.$count(messages), db?.$count(notificationOutbox)]);
    },
    async dispose() {
      try {
        if (previous) await write(previous);
      } finally {
        await fixture.dispose();
      }
    },
  };
}
