'use server';

import { loadConfig } from '@assistant/config';
import type { PulseCardRatingChoice, PulseCardRatingTarget } from '@assistant/persistence';
import { isAuthed } from '@/auth';
import { getChatApplication } from '@/lib/server';

export async function pulseCardRatingAction(
  target: Omit<PulseCardRatingTarget, 'agentId'>,
  choice?: PulseCardRatingChoice,
) {
  if (!(await isAuthed())) return null;
  return getChatApplication().pulseCardRating(target, choice);
}

export async function dismissPulseCardAction(
  target: Omit<PulseCardRatingTarget, 'agentId'>,
  operationId: string,
) {
  if (!(await isAuthed())) return null;
  const config = loadConfig();
  if (
    config.PERSISTENCE_DRIVER !== 'firestore' ||
    config.RESTORE_REHEARSAL ||
    config.ASSISTANT_RELEASE_WRITES_PAUSED
  )
    return null;
  return getChatApplication().dismissPulseCard(target, operationId);
}
