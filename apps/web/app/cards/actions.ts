'use server';

import { dismissSavedCard, requestSavedCardRefresh } from '@assistant/application/cards';
import { rateGeneratedMailCard, readGeneratedMailCardRating } from '@assistant/firestore';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireOwner } from '@/auth';
import { savedCardRatingStore } from '@/lib/saved-card-ratings';
import { getAgentIdentity, getCardRefresh, getGeneratedCards } from '@/lib/server';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const notice = z.strictObject({
  conversationId: z.string().regex(UUID_RE),
  messageId: z.string().regex(UUID_RE),
  cardId: z.string().regex(UUID_RE),
  revisionId: z.string().regex(UUID_RE),
});
const rating = notice.extend({
  verdict: z.enum(['useful', 'not_useful']),
});

export async function readSavedCardRating(target: z.infer<typeof notice>) {
  await requireOwner();
  const parsed = notice.safeParse(target);
  if (!parsed.success) return null;
  const agent = await getAgentIdentity();
  const store = savedCardRatingStore(agent.id);
  return store ? readGeneratedMailCardRating(store, agent.id, parsed.data) : null;
}

export async function rateSavedCardInline(choice: z.infer<typeof rating>) {
  await requireOwner();
  const parsed = rating.safeParse(choice);
  if (!parsed.success) return null;
  const agent = await getAgentIdentity();
  const store = savedCardRatingStore(agent.id);
  if (!store) return null;
  const saved = await rateGeneratedMailCard(store, agent.id, parsed.data);
  if (saved !== parsed.data.verdict) return null;
  revalidatePath('/tasks');
  return saved;
}

export async function dismissCard(formData: FormData): Promise<void> {
  await requireOwner();
  const cardId = String(formData.get('cardId') ?? '');
  const revisionId = formData.get('revisionId');
  if (
    !UUID_RE.test(cardId) ||
    (revisionId !== null && (typeof revisionId !== 'string' || !UUID_RE.test(revisionId)))
  )
    return;
  const agent = await getAgentIdentity();
  if (!agent.id) return;
  await dismissSavedCard(getGeneratedCards(), agent.id, cardId, revisionId ?? undefined);
  revalidatePath('/cards');
}

/** Refresh a saved object; the task updates its existing card after fresh source reads. */
export async function refreshSavedCardInline(
  cardId: string,
  expectedRevisionId: string,
  operationId: string,
): Promise<{ ok: boolean; taskId?: string; error?: string }> {
  await requireOwner();
  const agent = await getAgentIdentity();
  if (
    !agent.id ||
    typeof cardId !== 'string' ||
    !UUID_RE.test(cardId) ||
    typeof expectedRevisionId !== 'string' ||
    !UUID_RE.test(expectedRevisionId) ||
    typeof operationId !== 'string' ||
    !UUID_RE.test(operationId)
  ) {
    return { ok: false, error: 'This saved card is unavailable.' };
  }
  const result = await requestSavedCardRefresh(
    getCardRefresh(),
    agent.id,
    cardId,
    undefined,
    operationId,
    expectedRevisionId,
  );
  revalidatePath('/cards');
  revalidatePath('/chat', 'layout');
  return result.ok ? { ok: true, taskId: result.taskId } : { ok: false, error: result.error };
}
