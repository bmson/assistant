import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import { getFirestoreInstallationStore } from '@/lib/server';

// Both the page and the action must use the same configured installation.
export function savedCardRatingStore(agentId: string) {
  const config = loadConfig();
  if (
    !agentId ||
    config.PERSISTENCE_DRIVER !== 'firestore' ||
    config.FIRESTORE_AGENT_ID !== agentId ||
    config.RESTORE_REHEARSAL ||
    config.ASSISTANT_RELEASE_WRITES_PAUSED ||
    validateAgentPersistenceConfig(config).length
  )
    return null;
  return getFirestoreInstallationStore();
}
