import { createHash } from 'node:crypto';
import { z } from 'zod';
import { savedBriefingMatches } from './briefing.js';
import { savedNewsStories } from './news-briefing.js';
import type { Records } from './records.js';

export const newsStoryTarget = z
  .object({
    conversationId: z.string().uuid(),
    messageId: z
      .string()
      .max(100)
      .regex(/^(?:briefing:)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
    index: z.number().int().min(0).max(4),
  })
  .strict();
export type NewsStoryTarget = z.infer<typeof newsStoryTarget>;
export const newsStoryCommand = z.enum(['mute-story', 'mute-topic', 'prefer']);
export type NewsStoryCommand = z.infer<typeof newsStoryCommand>;

const ruleKey = z.string().regex(/^[a-f0-9]{64}$/);
export const newsFeedbackRules = z
  .array(
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('story'), key: ruleKey, label: z.string().min(1).max(300) }),
      z.object({ kind: z.literal('topic'), key: ruleKey, label: z.string().min(1).max(100) }),
      z.object({
        kind: z.literal('prefer'),
        key: ruleKey,
        label: z.string().min(1).max(100),
        interest: z.enum(['topic', 'place']),
      }),
    ]),
  )
  .max(64);
export type NewsFeedbackRule = z.infer<typeof newsFeedbackRules>[number];

export function normalizeNewsTerm(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
}

export function newsStoryLink(item: { url: string | null }) {
  return item.url?.split('#', 1)[0];
}

export function newsStoryIdentity(item: { title: string; url: string | null }) {
  const url = newsStoryLink(item);
  return url ? ['url', url] : ['headline', normalizeNewsTerm(item.title)];
}

export function newsRuleKey(kind: string, ...data: string[]) {
  return createHash('sha256')
    .update(JSON.stringify([kind, ...data]))
    .digest('hex');
}

export function canonicalNewsStory(message: Records['messages'], index: number) {
  if (!message.taskId || message.hiddenAt != null || !savedBriefingMatches(message, message.taskId))
    return null;
  return savedNewsStories(message.parts)[index] ?? null;
}
