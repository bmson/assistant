import { loadConfig } from '@assistant/config';
import { firestoreBillNotice } from '@assistant/firestore';
import type { BillNoticeScope, BillNoticeSnooze } from '@assistant/persistence';
import { getFirestoreInstallationStore } from '@/lib/server';

export function readOrSnoozeBillNotice(
  agentId: string,
  scope: BillNoticeScope,
  choice?: BillNoticeSnooze,
) {
  const config = loadConfig();
  if (
    config.PERSISTENCE_DRIVER !== 'firestore' ||
    (choice && (config.RESTORE_REHEARSAL || config.ASSISTANT_RELEASE_WRITES_PAUSED))
  )
    return null;
  return firestoreBillNotice(getFirestoreInstallationStore(), agentId, scope, choice);
}
