import { parseArgs } from 'node:util';
import { loadConfig } from '@assistant/config';
import {
  assertPostgresInstallationOwner,
  createDb,
  createPostgresSignalRepository,
} from '@assistant/db';
import {
  assertFirestoreInstallationOwner,
  createFirestoreSignalRepository,
  createInstallationStore,
} from '@assistant/firestore';
import type { OwnerOccasionSignalRepository } from '@assistant/persistence';
import { z } from 'zod';

const { values } = parseArgs({
  options: {
    help: { type: 'boolean' },
    apply: { type: 'boolean' },
    'confirm-v2-signal-readers': { type: 'boolean' },
    'agent-id': { type: 'string' },
    'occasion-id': { type: 'string' },
    year: { type: 'string' },
    'source-revision': { type: 'string' },
    'allow-cloud': { type: 'boolean' },
    'project-id': { type: 'string' },
    'database-id': { type: 'string' },
    'installation-id': { type: 'string' },
  },
});
if (values.help) {
  console.log(
    'Preview one confirmed anniversary using --agent-id, --occasion-id and --year. To save it, add --apply, --confirm-v2-signal-readers and the source revision from preview as --source-revision.',
  );
  process.exit(0);
}

const agentId = z.uuid().parse(values['agent-id']);
const sourceId = z.uuid().parse(values['occasion-id']);
const year = values.year;
if (!year || !/^\d{4}$/.test(year) || year === '0000')
  throw new Error('--year must be a civil year');
const occurrenceYear = Number(year);
const expectedRevision = values['source-revision'];
const apply = values.apply === true;
if (
  apply &&
  (!values['confirm-v2-signal-readers'] || !/^[a-f0-9]{64}$/.test(expectedRevision ?? ''))
)
  throw new Error(
    '--apply requires --confirm-v2-signal-readers and the reviewed --source-revision',
  );

const config = loadConfig();
const input = { agentId, sourceId, occurrenceYear, now: new Date() };

async function run(repository: OwnerOccasionSignalRepository) {
  if (!apply || !expectedRevision) {
    const candidate = await repository.previewOwnerOccasion(input);
    console.log(
      JSON.stringify({
        mode: 'preview',
        agentId,
        sourceId,
        sourceRevision: candidate.sourceRefs[0].revision,
        civilDate: candidate.civilDate,
      }),
    );
    return;
  }
  const signal = await repository.recordOwnerOccasion({ ...input, expectedRevision });
  const reopened = await repository.get(agentId, signal.id);
  if (reopened?.kind !== 'occasion')
    throw new Error('Admission returned a signal ID that is no longer readable');
  console.log(
    JSON.stringify({
      mode: 'applied',
      agentId,
      sourceId,
      sourceRevision: reopened.sourceRefs[0].revision,
      civilDate: reopened.civilDate,
      signalId: reopened.id,
      status: reopened.status,
    }),
  );
}

if (config.PERSISTENCE_DRIVER === 'postgres') {
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL for the installation');
  if (apply && config.POSTGRES_SOURCE_WRITES_FENCED)
    throw new Error('PostgreSQL source writes are fenced');
  const db = createDb(config.DATABASE_URL, { max: 1 });
  try {
    await assertPostgresInstallationOwner(db, agentId);
    await run(createPostgresSignalRepository(db, { allowSignalV2Writes: apply }));
  } finally {
    await db.$client.end();
  }
} else {
  const projectId = values['project-id'];
  const databaseId = values['database-id'];
  const installationId = values['installation-id'];
  if (!projectId || !databaseId || !installationId)
    throw new Error(
      'Firestore requires explicit --project-id, --database-id and --installation-id',
    );
  if (!process.env.FIRESTORE_EMULATOR_HOST && !values['allow-cloud'])
    throw new Error('Firestore requires the emulator or explicit --allow-cloud');
  const store = createInstallationStore({ projectId, databaseId, installationId });
  try {
    await assertFirestoreInstallationOwner(store, agentId);
    await run(createFirestoreSignalRepository(store, { allowSignalV2Writes: apply }));
  } finally {
    await store.db.terminate();
  }
}
