'use server';

import { loadConfig } from '@assistant/config';
import { billNoticeScope, billNoticeSnooze } from '@assistant/persistence';
import { isAuthed } from '@/auth';
import { readOrSnoozeBillNotice } from '@/lib/bill-notice';

export async function savedBillNoticeAction(scope: unknown, choice?: unknown) {
  if (!(await isAuthed())) return null;
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER !== 'firestore') return null;
  const target = billNoticeScope.safeParse(scope);
  const operation = choice === undefined ? undefined : billNoticeSnooze.safeParse(choice);
  if (!target.success || (operation && !operation.success)) return null;
  return readOrSnoozeBillNotice(config.FIRESTORE_AGENT_ID, target.data, operation?.data);
}
