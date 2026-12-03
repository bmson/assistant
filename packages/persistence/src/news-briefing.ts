import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DAILY_BRIEFING, scheduledBriefingIdentity } from './briefing.js';
import type { NewsProfileWithFeedback } from './news-profile.js';
import type { Records } from './records.js';

export const NEWS_BRIEFING_PATH = '/api/internal/briefing-news';
export const newsBriefingRequest = z
  .object({
    installationId: z.string().min(1).max(200),
    agentId: z.string().uuid(),
    taskId: z.string().uuid(),
    leaseToken: z.string().uuid(),
    revision: z.string().uuid(),
  })
  .strict();

export const newsBriefingStory = z.object({
  title: z.string().min(1).max(300),
  url: z.string().max(2048).nullable(),
  reason: z.object({ kind: z.enum(['topic', 'place']), value: z.string().min(1).max(80) }),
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

export function sameNewsAuthority(a: NewsBriefingFence, b: NewsBriefingFence): boolean {
  return (
    a.authorityHash === b.authorityHash &&
    a.passkey?.claimedAt === b.passkey?.claimedAt &&
    a.passkey?.generation === b.passkey?.generation
  );
}
