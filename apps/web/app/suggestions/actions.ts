'use server';

import type { SuggestionDecision } from '@assistant/application/suggestions';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  FirestoreMorningSuggestionRatingRepository,
  FirestoreSuggestionDecisionRepository,
} from '@assistant/firestore';
import { suggestionUuid } from '@assistant/persistence';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireOwner } from '@/auth';
import { getFirestoreInstallationStore } from '@/lib/server';

function firestoreDecisions(): FirestoreSuggestionDecisionRepository {
  const config = loadConfig();
  const problems = validateAgentPersistenceConfig(config);
  if (problems.length) throw new Error(problems.join('; '));
  return new FirestoreSuggestionDecisionRepository(
    getFirestoreInstallationStore(),
    config.FIRESTORE_AGENT_ID,
  );
}

/**
 * Accept or dismiss a suggestion from its inline card.
 *
 * Accepting creates work rather than performing it, so the task views are
 * revalidated alongside the chat: the owner should see the thing they just
 * asked for appear where work lives.
 */
export async function decideSuggestionInline(
  suggestionId: string,
  decision: SuggestionDecision,
): Promise<{ ok: boolean; taskId?: string; error?: string }> {
  await requireOwner();
  const result = await firestoreDecisions().decide(suggestionId, decision);
  revalidatePath('/');
  revalidatePath('/tasks');
  revalidatePath('/chat', 'layout');
  return result.ok
    ? { ok: true, ...(result.taskId ? { taskId: result.taskId } : {}) }
    : { ok: false, error: result.reason };
}

/**
 * Put a suggestion down until tomorrow without answering it. "Later" means
 * later: the core snooze carries the expiry out with it, and the hydrated
 * card reads as a settled receipt until the snooze elapses.
 */
export async function snoozeSuggestionInline(
  suggestionId: string,
): Promise<{ ok: boolean; snoozedUntil?: string; error?: string }> {
  await requireOwner();
  const result = await firestoreDecisions().decide(suggestionId, 'snoozed');
  revalidatePath('/chat', 'layout');
  return result.ok
    ? { ok: true, snoozedUntil: result.snoozedUntil }
    : { ok: false, error: result.reason };
}

const morningMessage = z.strictObject({
  conversationId: z.string().regex(suggestionUuid),
  messageId: z
    .string()
    .refine(
      (id) => id.startsWith('briefing:') && suggestionUuid.test(id.slice('briefing:'.length)),
    ),
});
const morningVote = morningMessage.extend({
  suggestionId: z.string().regex(suggestionUuid),
  verdict: z.enum(['useful', 'not_useful']),
});

function morningRatings() {
  const config = loadConfig();
  if (
    config.PERSISTENCE_DRIVER !== 'firestore' ||
    config.RESTORE_REHEARSAL ||
    config.ASSISTANT_RELEASE_WRITES_PAUSED
  )
    return null;
  if (validateAgentPersistenceConfig(config).length)
    throw new Error('Suggestion ratings unavailable');
  return new FirestoreMorningSuggestionRatingRepository(
    getFirestoreInstallationStore(),
    config.FIRESTORE_AGENT_ID,
  );
}

export async function readMorningSuggestionRatings(target: z.infer<typeof morningMessage>) {
  await requireOwner();
  const parsed = morningMessage.safeParse(target);
  if (!parsed.success) return [];
  return morningRatings()?.read(parsed.data) ?? [];
}

// A rating records only the owner's opinion. It never goes through the decision dispatcher.
export async function rateMorningSuggestion(choice: z.infer<typeof morningVote>) {
  await requireOwner();
  const parsed = morningVote.safeParse(choice);
  if (!parsed.success) return null;
  return morningRatings()?.rate(parsed.data) ?? null;
}
