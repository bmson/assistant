'use server';

import { newsStoryCommand, newsStoryTarget } from '@assistant/persistence';
import { requireOwner } from '@/auth';
import { newsSettingsService, newsSettingsWritesAllowed } from '@/lib/server';

export async function newsStoryFeedbackAction(
  target: unknown,
  change?: { command: unknown; revision: unknown },
) {
  await requireOwner();
  const parsed = newsStoryTarget.safeParse(target);
  if (!parsed.success) return null;
  const settings = await newsSettingsService();
  let saved = false;
  if (change) {
    const command = newsStoryCommand.safeParse(change.command);
    if (
      !command.success ||
      (change.revision !== null && typeof change.revision !== 'string') ||
      !newsSettingsWritesAllowed()
    )
      return null;
    saved = await settings.edit(change.revision, {
      kind: 'story-feedback',
      target: parsed.data,
      command: command.data,
    });
  }
  const state = await settings.storyFeedback(parsed.data);
  return state ? { ...state, saved, writable: newsSettingsWritesAllowed() } : null;
}
