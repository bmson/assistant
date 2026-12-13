import { exportLongTermMemoryData } from '@assistant/application/profile';
import { loadConfig } from '@assistant/config';
import { FirestorePrivacyExportRepository } from '@assistant/firestore';
import { getFirestoreInstallationStore } from '@/lib/server';

/** Both owner clients download the same privacy-scoped long-term memory view. */
export function loadOwnerProfileExport() {
  return exportLongTermMemoryData(
    new FirestorePrivacyExportRepository(
      getFirestoreInstallationStore(),
      loadConfig().FIRESTORE_AGENT_ID,
    ),
  );
}
