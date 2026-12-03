import { createHash } from 'node:crypto';
import { z } from 'zod';

export const SAVED_NEWS_SEARCH = 'news.saved-search';
export const SAVED_NEWS_SEARCH_CRON = '0 8 * * *';

export const savedNewsSearchChoice = z.object({
  topic: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\p{Cc}]+$/u),
  query: z
    .string()
    .trim()
    .min(2)
    .max(256)
    .regex(/^[^\p{Cc}]+$/u),
  count: z.number().int().min(1).max(5),
});

export const savedNewsSearchGrant = savedNewsSearchChoice.extend({
  revision: z.uuid(),
  ownerScope: z.string().nullable(),
  briefingConsent: z
    .object({ revision: z.uuid(), enabled: z.boolean() })
    .optional()
    .catch(undefined),
});

export type SavedNewsSearchGrant = z.infer<typeof savedNewsSearchGrant>;

export interface SavedNewsSearchRepository {
  readSavedNewsSearch(agentId: string, scheduleId?: string): Promise<SavedNewsSearchGrant | null>;
  setSavedNewsBriefingConsent(
    agentId: string,
    searchRevision: string,
    priorConsentRevision: string | null,
    consent: NonNullable<SavedNewsSearchGrant['briefingConsent']>,
  ): Promise<boolean>;
  saveNewsSearch(
    agentId: string,
    expectedRevision: string | null,
    grant: SavedNewsSearchGrant,
  ): Promise<boolean>;
}

export function updateSavedNewsBriefingConsent(
  row: { enabled: boolean; taskTemplate: unknown } | null | undefined,
  searchRevision: string,
  priorConsentRevision: string | null,
  consent: NonNullable<SavedNewsSearchGrant['briefingConsent']>,
): SavedNewsSearchGrant | null {
  const grant = newsSearchFromTemplate(row?.taskTemplate);
  if (
    !row?.enabled ||
    !grant?.ownerScope ||
    grant.revision !== searchRevision ||
    (grant.briefingConsent?.revision ?? null) !== priorConsentRevision
  )
    return null;
  return { ...grant, briefingConsent: consent };
}

export function savedNewsSearchTemplate(grant: SavedNewsSearchGrant) {
  return { type: 'scheduled', job: SAVED_NEWS_SEARCH, newsSearch: grant };
}

export function newsSearchFromTemplate(template: unknown): SavedNewsSearchGrant | null {
  if (!template || typeof template !== 'object' || !('newsSearch' in template)) return null;
  const grant = savedNewsSearchGrant.safeParse(template.newsSearch);
  return grant.success ? grant.data : null;
}

export function savedNewsSearchOccurrence(trigger: unknown) {
  const parsed = z
    .object({
      source: z.literal('schedule'),
      payload: z.object({
        job: z.literal(SAVED_NEWS_SEARCH),
        schedule: z.literal(SAVED_NEWS_SEARCH),
        scheduleId: z.uuid(),
        occurrenceId: z.string(),
        newsSearchRevision: z.uuid(),
        newsBriefingConsentRevision: z.uuid().optional(),
        taintedOrigin: z.literal(false).optional(),
      }),
    })
    .safeParse(trigger);
  if (!parsed.success) return null;
  const payload = parsed.data.payload;
  return payload.occurrenceId.startsWith(`schedule:${payload.scheduleId}:`) ? payload : null;
}

/** Constructed by the scheduled producer, never from tool arguments. */
export type SavedNewsSearchRead = {
  taskId: string;
  revision: string;
  query: string;
  count: number;
  isCurrent: () => Promise<boolean>;
} & ({ tool: 'web.search' } | { tool: 'web.fetch'; searchCallId: string; url: string });

export function savedNewsSearchScope(input: {
  installationId: string;
  ownerEmail: string;
  storage: string[];
  ownerEpoch: string[];
}): string | null {
  if (!input.installationId || !input.ownerEmail) return null;
  return createHash('sha256')
    .update(
      JSON.stringify([input.installationId, input.ownerEmail, input.storage, input.ownerEpoch]),
    )
    .digest('hex');
}
