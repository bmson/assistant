'use server';

import { loadConfig } from '@assistant/config';
import { firestoreBillNotice } from '@assistant/firestore';
import { billNoticeScope, billNoticeSnooze } from '@assistant/persistence';
import { isAuthed } from '@/auth';
import { getFirestoreInstallationStore } from '@/lib/server';

export async function savedBillNoticeAction(scope: unknown, choice?: unknown) {
  if (!(await isAuthed())) return null;
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER !== 'firestore') return null;
  const target = billNoticeScope.safeParse(scope);
  const operation = choice === undefined ? undefined : billNoticeSnooze.safeParse(choice);
  if (
    !target.success ||
    (operation &&
      (!operation.success || config.RESTORE_REHEARSAL || config.ASSISTANT_RELEASE_WRITES_PAUSED))
  )
    return null;
  return firestoreBillNotice(
    getFirestoreInstallationStore(),
    config.FIRESTORE_AGENT_ID,
    target.data,
    operation?.data,
  );
}
