'use server';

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
