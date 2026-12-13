import { getShellPresence as projectShellPresence } from '@assistant/application';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import { createInstallationStore, FirestoreShellPresenceRepository } from '@assistant/firestore';

const runtime = globalThis as typeof globalThis & {
  __assistantFirestoreShellPresence?: FirestoreShellPresenceRepository;
};

function getFirestoreRepository(config: ReturnType<typeof loadConfig>) {
  if (config.PERSISTENCE_DRIVER !== 'firestore')
    throw new Error('Shell presence requires Firestore persistence');
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  runtime.__assistantFirestoreShellPresence ??= new FirestoreShellPresenceRepository(
    createInstallationStore({
      projectId: config.GCP_PROJECT,
      installationId: config.ASSISTANT_WORKSPACE_ID,
      databaseId: config.FIRESTORE_DATABASE_ID,
    }),
    config.FIRESTORE_AGENT_ID,
  );
  return runtime.__assistantFirestoreShellPresence;
}

/** Live shell polling uses a narrow presence read, separate from memory health. */
export function getWebShellPresence(agentId: string) {
  return projectShellPresence(getFirestoreRepository(loadConfig()), agentId);
}
