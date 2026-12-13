import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DAILY_BRIEFING, scheduledBriefingIdentity } from './briefing.js';
import type { NewsProfileWithFeedback } from './news-profile.js';
import { savedMorningStackParts } from './notifications.js';
import type { Records } from './records.js';
import {
  newsSearchFromTemplate,
  SAVED_NEWS_SEARCH,
  type SavedNewsSearchGrant,
  savedNewsSearchOccurrence,
} from './saved-news-search.js';

export const NEWS_BRIEFING_PATH = '/api/internal/briefing-news';
export const newsBriefingRequest = z
  .object({
    installationId: z.string().min(1).max(200),
    agentId: z.string().uuid(),
    taskId: z.string().uuid(),
    leaseToken: z.string().uuid(),
    revision: z.string().uuid(),
    source: z.literal('query').optional(),
  })
  .strict();

export const newsBriefingStory = z.object({
  title: z.string().min(1).max(300),
  url: z.string().max(2048).nullable(),
  source: z.literal('query').optional(),
  reason: z.object({ kind: z.enum(['topic', 'place']), value: z.string().min(1).max(100) }),
});

export const newsBriefingFence = newsBriefingRequest.extend({
  authorityHash: z.string().regex(/^[a-f0-9]{64}$/),
  passkey: z
    .object({ generation: z.number().int().nonnegative(), claimedAt: z.number().int() })
    .nullable(),
});

export const newsBriefingResult = z
  .object({
    fence: newsBriefingFence,
    stories: z.array(newsBriefingStory).min(1).max(5),
  })
  .strict();

export type NewsBriefingRequest = z.infer<typeof newsBriefingRequest>;
export type NewsBriefingFence = z.infer<typeof newsBriefingFence>;
export type NewsBriefingStory = z.infer<typeof newsBriefingStory>;
export type NewsBriefingResult = z.infer<typeof newsBriefingResult>;
export type NewsBriefingReader = (task: Records['tasks']) => Promise<NewsBriefingResult | null>;

export function newsSourceAuthorityHash(profile: NewsProfileWithFeedback): string | null {
  if (!profile.feedUrl || !/^[a-f0-9]{64}$/.test(profile.sourceAuthority ?? '')) return null;
  return createHash('sha256')
    .update(
      JSON.stringify([
        profile.feedUrl,
        profile.sourceAuthority,
        profile.topics,
        profile.places,
        ...(profile.feedback?.length ? [profile.feedback] : []),
      ]),
    )
    .digest('hex');
}

export function briefingQueryGrant(
  schedule: Records['schedules'] | undefined,
  request: NewsBriefingRequest,
  now: Date,
): SavedNewsSearchGrant | null {
  if (
    !schedule?.enabled ||
    !schedule.nextRunAt ||
    schedule.nextRunAt <= now ||
    !schedule.lastRunAt ||
    schedule.lastRunAt > now ||
    schedule.name !== SAVED_NEWS_SEARCH ||
    schedule.agentId !== request.agentId
  )
    return null;
  const grant = newsSearchFromTemplate(schedule.taskTemplate);
  return grant?.briefingConsent?.enabled && grant.ownerScope && grant.revision === request.revision
    ? grant
    : null;
}

export function briefingQueryOccurrenceRange(scheduleId: string, now: Date) {
  const prefix = `schedule:${scheduleId}:`;
  // A previous 08:00 read can be 25 hours old across a clock change.
  const from = new Date(+now - 27 * 60 * 60 * 1000);
  return { from: prefix + from.toISOString(), until: prefix + now.toISOString() };
}

export function briefingQueryEvidence(
  grant: SavedNewsSearchGrant,
  scheduleId: string,
  task: Records['tasks'],
  calls: Records['toolCalls'][],
) {
  const occurrence = savedNewsSearchOccurrence(task.trigger);
  const trigger = task.trigger as { agentId?: string; externalEventId?: string; trust?: string };
  if (
    task.status !== 'done' ||
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    task.parentTaskId ||
    !occurrence ||
    occurrence.scheduleId !== scheduleId ||
    occurrence.newsSearchRevision !== grant.revision ||
    occurrence.newsBriefingConsentRevision !== grant.briefingConsent?.revision ||
    occurrence.occurrenceId !== task.externalEventId ||
    trigger.agentId !== task.agentId ||
    trigger.externalEventId !== task.externalEventId ||
    trigger.trust !== 'assistant' ||
    calls.length !== 2
  )
    return null;
  const step = (number: number, name: string) =>
    calls.find((call) => {
      const decision = call.decision as { model?: string; modelToolCallId?: string } | null;
      return (
        call.taskId === task.id &&
        call.step === number &&
        call.toolName === name &&
        call.status === 'succeeded' &&
        call.approvalId === null &&
        !!call.finishedAt &&
        decision?.model === 'saved-news-search' &&
        decision.modelToolCallId === `${task.id}:saved-news:${number}`
      );
    });
  const search = step(1, 'web.search');
  const article = step(2, 'web.fetch');
  const searchArgs = search?.args as { query?: unknown; count?: unknown } | null;
  const searchResult = search?.result as {
    query?: unknown;
    results?: Array<{ url?: unknown; title?: unknown }>;
  } | null;
  const result = Array.isArray(searchResult?.results) ? searchResult.results[0] : undefined;
  const articleArgs = article?.args as { url?: unknown } | null;
  const fetched = article?.result as { finalUrl?: unknown; status?: number; text?: unknown } | null;
  if (
    !search ||
    !article ||
    searchArgs?.query !== grant.query ||
    searchArgs.count !== grant.count ||
    searchResult?.query !== grant.query ||
    !result ||
    typeof result.title !== 'string' ||
    typeof result.url !== 'string' ||
    result.url !== articleArgs?.url ||
    result.url !== fetched?.finalUrl ||
    typeof fetched.status !== 'number' ||
    fetched.status < 200 ||
    fetched.status >= 300 ||
    typeof fetched.text !== 'string' ||
    !fetched.text.trim()
  )
    return null;
  const url = URL.parse(result.url);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    return null;
  const story = newsBriefingStory.safeParse({
    title: result.title.trim(),
    url: result.url,
    reason: { kind: 'topic', value: grant.topic },
    source: 'query',
  });
  if (!story.success) return null;
  const authorityHash = createHash('sha256')
    .update(
      JSON.stringify([
        'query',
        scheduleId,
        grant,
        task.id,
        occurrence.occurrenceId,
        search.id,
        article.id,
        search.finishedAt,
        article.finishedAt,
        story.data,
      ]),
    )
    .digest('hex');
  return { story: story.data, ownerScope: grant.ownerScope, authorityHash };
}

export function newsQueryAuthorityHash(
  hash: string,
  feedback: NonNullable<NewsProfileWithFeedback['feedback']>,
): string {
  return createHash('sha256')
    .update(JSON.stringify([hash, feedback]))
    .digest('hex');
}

function localDate(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(instant);
}

export function newsOccurrenceDate(task: Records['tasks'], scheduleId: string, timeZone: string) {
  const identity = scheduledBriefingIdentity(task);
  if (
    !identity ||
    identity.scheduleId !== scheduleId ||
    task.type !== 'scheduled' ||
    task.trust !== 'assistant'
  )
    return;
  const trigger = task.trigger as {
    agentId?: string;
    externalEventId?: string;
    trust?: string;
    payload?: { occurrenceId?: string; taintedOrigin?: boolean };
  };
  const id = task.externalEventId;
  const prefix = `schedule:${scheduleId}:`;
  if (
    trigger.agentId !== task.agentId ||
    trigger.trust !== 'assistant' ||
    trigger.payload?.taintedOrigin ||
    !id?.startsWith(prefix) ||
    id !== trigger.externalEventId ||
    id !== trigger.payload?.occurrenceId
  )
    return;
  const marker = id.slice(prefix.length);
  const wake = /^wake:(\d{4}-\d{2}-\d{2})$/.exec(marker);
  if (wake) return wake[1];
  const instant = new Date(marker);
  if (Number.isFinite(+instant) && instant.toISOString() === marker)
    return localDate(instant, timeZone);
}

export function newsClaimDate(input: {
  request: NewsBriefingRequest;
  task: Records['tasks'] | undefined | null;
  schedule: Records['schedules'] | undefined | null;
  owner: Pick<Records['agents'], 'id' | 'timezone'>;
  now: Date;
  leaseNow?: Date;
}): string | undefined {
  const { request, task, schedule, owner, now } = input;
  if (
    !task ||
    !schedule ||
    request.agentId !== owner.id ||
    task.agentId !== owner.id ||
    task.id !== request.taskId ||
    task.status !== 'running' ||
    task.leaseToken !== request.leaseToken ||
    !(task.lockedUntil instanceof Date) ||
    !(task.lockedUntil > (input.leaseNow ?? now)) ||
    schedule.agentId !== owner.id ||
    !schedule.enabled ||
    schedule.name !== DAILY_BRIEFING ||
    !schedule.lastRunAt ||
    (schedule.taskTemplate as { job?: string } | null)?.job !== 'briefing.compose'
  )
    return;
  const date = newsOccurrenceDate(task, schedule.id, owner.timezone);
  if (
    date === localDate(now, owner.timezone) &&
    schedule.lastRunAt <= now &&
    localDate(schedule.lastRunAt, owner.timezone) === date
  )
    return date;
}

/** Scan the two prior owner dates for ordinary and early-wake occurrences. */
export function previousNewsOccurrences(scheduleId: string, date: string) {
  const current = Date.parse(`${date}T00:00:00Z`);
  const day = 86_400_000;
  const prefix = `schedule:${scheduleId}:`;
  const dates = [1, 2].map((daysAgo) =>
    new Date(current - daysAgo * day).toISOString().slice(0, 10),
  );
  return {
    from: prefix + new Date(current - 3 * day).toISOString(),
    until: prefix + new Date(current + day).toISOString(),
    wake: dates.map((ownerDate) => `${prefix}wake:${ownerDate}`),
    dates: new Set<string | undefined>(dates),
  };
}

export function savedNewsStories(parts: unknown): NewsBriefingStory[] {
  if (!Array.isArray(parts)) return [];
  return parts.flatMap((part) => {
    if (
      part?.type !== 'data-card' ||
      part.data?.kind !== 'briefing' ||
      !Array.isArray(part.data.sections)
    )
      return [];
    return part.data.sections.flatMap((section: { type?: unknown; items?: unknown }) => {
      if (section?.type !== 'news') return [];
      const parsed = z.array(newsBriefingStory).max(5).safeParse(section.items);
      return parsed.success ? parsed.data : [];
    });
  });
}

export const newsDigestKind = 'news-digest';

export function newsDigestMomentKey(taskId: string) {
  return `${newsDigestKind}:${taskId}`;
}

/** One news section in the canonical briefing envelope is one delivered moment. */
export function savedMorningNewsSection(parts: unknown, taskId: string) {
  if (!Array.isArray(parts)) return null;
  const stack = savedMorningStackParts(parts, taskId);
  if (
    !stack ||
    !Array.isArray(stack.sections) ||
    stack.sections.filter((section) => section?.type === 'news').length !== 1
  )
    return null;
  const index = stack.firstCardIndex - 1;
  const envelope = parts[index];
  const stories = savedNewsStories([envelope]);
  if (!stories.length || stories.some(({ title, reason }) => !title.trim() || !reason.value.trim()))
    return null;
  const cardId = newsDigestMomentKey(taskId);
  return { cardId, index, available: envelope.data.newsDigestRatingId === cardId };
}

export function sameNewsAuthority(a: NewsBriefingFence, b: NewsBriefingFence): boolean {
  return (
    a.source === b.source &&
    a.authorityHash === b.authorityHash &&
    a.passkey?.claimedAt === b.passkey?.claimedAt &&
    a.passkey?.generation === b.passkey?.generation
  );
}
