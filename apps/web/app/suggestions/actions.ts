'use server';

import type { SuggestionDecision } from '@assistant/application/suggestions';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  FirestoreMorningSuggestionRatingRepository,
  FirestoreSuggestionDecisionRepository,
  FirestoreWatchSuggestionRatingRepository,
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

const ratingTarget = z.strictObject({
  // A watch without its original Chat can use the deterministic Notifications conversation.
  conversationId: z
    .string()
    .refine((id) => suggestionUuid.test(id) || /^watch-notifications:[a-f0-9]{64}$/u.test(id)),
  messageId: z
    .string()
    .refine(
      (id) =>
        suggestionUuid.test(id) ||
        (id.startsWith('briefing:') && suggestionUuid.test(id.slice('briefing:'.length))),
    ),
});
const ratingChoice = ratingTarget.extend({
  suggestionId: z.string().regex(suggestionUuid),
  verdict: z.enum(['useful', 'not_useful']),
});

function suggestionRatings(messageId: string) {
  const config = loadConfig();
  if (
    config.PERSISTENCE_DRIVER !== 'firestore' ||
    config.RESTORE_REHEARSAL ||
    config.ASSISTANT_RELEASE_WRITES_PAUSED
  )
    return null;
  if (validateAgentPersistenceConfig(config).length)
    throw new Error('Suggestion ratings unavailable');
  const Repository = messageId.startsWith('briefing:')
    ? FirestoreMorningSuggestionRatingRepository
    : FirestoreWatchSuggestionRatingRepository;
  return new Repository(getFirestoreInstallationStore(), config.FIRESTORE_AGENT_ID);
}

export async function readSuggestionRatings(target: z.infer<typeof ratingTarget>) {
  await requireOwner();
  const parsed = ratingTarget.safeParse(target);
  if (!parsed.success) return [];
  return suggestionRatings(parsed.data.messageId)?.read(parsed.data) ?? [];
}

// A rating records only the owner's opinion. It never goes through the decision dispatcher.
export async function rateSuggestionInline(choice: z.infer<typeof ratingChoice>) {
  await requireOwner();
  const parsed = ratingChoice.safeParse(choice);
  if (!parsed.success) return null;
  return suggestionRatings(parsed.data.messageId)?.rate(parsed.data) ?? null;
}
