import { loadConfig } from '@assistant/config';
import { createDb, reconcilePostgresSchoolDeadlines } from '@assistant/db';
import { createInstallationStore, reconcileFirestoreSchoolDeadlines } from '@assistant/firestore';
import { z } from 'zod';

const [expectedOwner, ...extra] = process.argv.slice(2);
const owner = z.uuid().safeParse(expectedOwner);
if (!owner.success || extra.length) throw new Error('Supply the expected installation owner UUID');
const config = loadConfig();
if (config.PERSISTENCE_DRIVER === 'firestore') {
  if (config.FIRESTORE_AGENT_ID !== owner.data)
    throw new Error('The expected owner differs from the configured Firestore owner');
  const store = createInstallationStore({
    projectId: config.GCP_PROJECT,
    installationId: config.ASSISTANT_WORKSPACE_ID,
    databaseId: config.FIRESTORE_DATABASE_ID,
  });
  try {
    console.log(JSON.stringify(await reconcileFirestoreSchoolDeadlines(store, owner.data)));
  } finally {
    await store.db.terminate();
  }
} else {
  const db = createDb(config.DATABASE_URL);
  try {
    console.log(JSON.stringify(await reconcilePostgresSchoolDeadlines(db, owner.data)));
  } finally {
    await db.$client.end();
  }
}
