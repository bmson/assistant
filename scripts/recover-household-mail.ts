import { pathToFileURL } from 'node:url';
import { type Config, loadConfig } from '@assistant/config';
import {
  createDb,
  createPostgresHouseholdMailConsentRepository,
  prepareRestoredHouseholdMailConsent as resetPostgres,
} from '@assistant/db';
import {
  createFirestoreHouseholdMailConsentRepository,
  createInstallationStore,
  prepareRestoredHouseholdMailConsent as resetFirestore,
} from '@assistant/firestore';
import type { HouseholdMailConsent } from '@assistant/persistence';
import { z } from 'zod';
import {
  assertAllocatedTestDatabaseOwnership,
  assertAllocatedTestTargetMarker,
} from './test-target.js';

export async function recoverHouseholdMail(config: Config, explicitOwner: string) {
  const env = process.env;
  if (
    (env.NODE_ENV !== 'test' && env.NODE_ENV !== 'development') ||
    !config.ASSISTANT_RELEASE_WRITES_PAUSED ||
    config.QUEUE_DRIVER !== 'inert' ||
    config.GOOGLE_HOUSEHOLD_MAIL_PREVIEW_ENABLED
  )
    throw new Error('Keep ingress paused, the queue inert, and mail sharing disabled.');
  const owner = z.uuid().parse(explicitOwner);
  const epoch = z.uuid().parse(config.GOOGLE_HOUSEHOLD_MAIL_EPOCH);
  const verify = (state: HouseholdMailConsent | null) => {
    if (state?.epoch !== epoch || state.invitation !== null || state.participant !== null)
      throw new Error('Mail recovery readback did not confirm a scrubbed epoch.');
    return { confirmed: true as const };
  };
  if (config.PERSISTENCE_DRIVER === 'firestore') {
    if (
      !/^127\.0\.0\.1:\d+$/.test(env.FIRESTORE_EMULATOR_HOST ?? '') ||
      !/^demo-[a-z0-9-]+$/.test(config.GCP_PROJECT) ||
      !config.ASSISTANT_WORKSPACE_ID ||
      config.FIRESTORE_AGENT_ID !== owner
    )
      throw new Error(
        'Recovery requires an explicit owner on a local demo Firestore installation.',
      );
    const store = createInstallationStore({
      projectId: config.GCP_PROJECT,
      installationId: config.ASSISTANT_WORKSPACE_ID,
      databaseId: config.FIRESTORE_DATABASE_ID,
    });
    try {
      await resetFirestore(store, owner, epoch);
      return verify(await createFirestoreHouseholdMailConsentRepository(store).read(owner));
    } finally {
      await store.db.terminate();
    }
  }

  const url = new URL(config.DATABASE_URL);
  if (url.search || url.hash)
    throw new Error('Recovery requires an allocator-owned local PostgreSQL target.');
  const target = assertAllocatedTestTargetMarker({
    databaseUrl: config.DATABASE_URL,
    testDatabaseUrl: env.TEST_DATABASE_URL,
    token: env.ASSISTANT_TEST_TARGET_TOKEN,
    kind: env.ASSISTANT_TEST_TARGET_KIND === 'restore' ? 'restore' : 'standard',
  });
  const db = createDb(target.databaseUrl, { max: 1, statementTimeoutMs: 15_000 });
  try {
    await assertAllocatedTestDatabaseOwnership(db, target);
    await resetPostgres(db, owner, epoch);
    return verify(await createPostgresHouseholdMailConsentRepository(db).read(owner));
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [option, owner, ...rest] = process.argv.slice(2);
    if (option !== '--owner' || !owner || rest.length)
      throw new Error('Pass the exact restored installation owner with --owner.');
    await recoverHouseholdMail(loadConfig(), owner);
    console.log('Mail recovery reset confirmed. Household mail starts Off.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Mail recovery failed.');
    process.exitCode = 1;
  }
}
