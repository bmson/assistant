import type { NewsBriefingStory } from './news-briefing.js';
import type { NewsFeedbackRule, NewsStoryTarget } from './news-feedback.js';

export interface NewsFeedItem {
  title: string;
  url: string | null;
  /** A validated RSS publication timestamp, when provided. */
  publishedAt?: string;
}

export type NewsFeedRead =
  | { kind: 'inactive' | 'unavailable' }
  | { kind: 'read'; source: string; items: NewsFeedItem[] };

/** Server-only capability. The caller must already have authority to invoke a feed read. */
export interface OptedInFeedReader {
  read(revision: string): Promise<NewsFeedRead>;
}

/** Owner preferences and the source authorization for one exact feed. */
export interface NewsProfile {
  agentId: string;
  topics: string[];
  places: string[];
  feedUrl: string | null;
  revision: string;
  sourceAuthority: string | null;
}

export type NewsProfileWithFeedback = NewsProfile & { feedback?: NewsFeedbackRule[] };

export interface NewsProfileRepository {
  readStory?(agentId: string, target: NewsStoryTarget): Promise<NewsBriefingStory | null>;
  read(agentId: string): Promise<NewsProfileWithFeedback | null>;
  /** Compare-and-save so a stale Settings form cannot restore a removed grant. */
  save(
    profile: NewsProfile,
    expectedRevision: string | null,
    feedback?: {
      rules: NewsFeedbackRule[];
      witness?: { target: NewsStoryTarget; story: NewsBriefingStory };
    },
  ): Promise<boolean>;
}
