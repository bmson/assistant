import {
  type NewsFeedbackRule,
  type NewsFeedItem,
  type NewsFeedRead,
  type NewsBriefingStory as NewsPreviewStory,
  newsRuleKey,
  newsStoryIdentity,
  newsStoryLink,
  normalizeNewsTerm,
  scoreEligibleMoment,
} from '@assistant/persistence';

export type { NewsPreviewStory };

const MAX_STORIES = 5;
const RECENT_WINDOW_MS = 48 * 60 * 60 * 1000;

function storyIdentity(item: { title: string; url: string | null }) {
  return newsRuleKey('story', ...newsStoryIdentity(item));
}

function termPattern(term: string) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escaped}(?![\\p{L}\\p{M}\\p{N}])`, 'u');
}

export function selectObservedNewsStory(
  story: NewsPreviewStory,
  previouslyPublished: ReadonlyArray<Pick<NewsPreviewStory, 'title' | 'url'>>,
  feedback: NewsFeedbackRule[],
): NewsPreviewStory[] {
  const term = normalizeNewsTerm(story.reason.value);
  const title = normalizeNewsTerm(story.title);
  const identity = storyIdentity(story);
  const muted = feedback.some(
    (rule) =>
      (rule.kind === 'story' && rule.key === identity) ||
      (rule.kind === 'topic' && termPattern(normalizeNewsTerm(rule.label)).test(title)),
  );
  return term &&
    termPattern(term).test(title) &&
    !muted &&
    !previouslyPublished.some((prior) => storyIdentity(prior) === identity)
    ? [story]
    : [];
}

/** Use only after the scheduled reader has rechecked the source grant and read repeat history. */
export function selectScheduledFeedNewsStories(
  feed: Extract<NewsFeedRead, { kind: 'read' }>,
  profile: {
    feedUrl: string | null;
    topics: string[];
    places: string[];
    feedback?: NewsFeedbackRule[];
  },
  now: Date,
  previouslyPublished: ReadonlyArray<Pick<NewsPreviewStory, 'title' | 'url'>>,
): NewsPreviewStory[] {
  if (feed.source !== profile.feedUrl) return [];
  return selectStories(feed.items, profile, now, previouslyPublished, true);
}

export function selectNewsStories(
  items: NewsFeedItem[],
  profile: { topics: string[]; places: string[]; feedback?: NewsFeedbackRule[] },
  now: Date,
  previouslyPublished: ReadonlyArray<Pick<NewsPreviewStory, 'title' | 'url'>> = [],
): NewsPreviewStory[] {
  return selectStories(items, profile, now, previouslyPublished, false);
}

function selectStories(
  items: NewsFeedItem[],
  profile: { topics: string[]; places: string[]; feedback?: NewsFeedbackRule[] },
  now: Date,
  previouslyPublished: ReadonlyArray<Pick<NewsPreviewStory, 'title' | 'url'>>,
  verifiedFeed: boolean,
): NewsPreviewStory[] {
  const choices = new Map<string, NewsPreviewStory['reason']>();
  for (const [kind, values] of [
    ['topic', profile.topics],
    ['place', profile.places],
  ] as const) {
    for (const value of values) {
      const term = normalizeNewsTerm(value);
      if (term && !choices.has(term)) choices.set(term, { kind, value });
    }
  }
  const feedback = profile.feedback ?? [];
  const preferences = new Set(
    feedback.filter((rule) => rule.kind === 'prefer').map(({ key }) => key),
  );
  const mutedTopics = feedback
    .filter((rule) => rule.kind === 'topic')
    .map(({ label }) => termPattern(normalizeNewsTerm(label)));
  const rules = [...choices].map(([term, reason]) => ({
    pattern: termPattern(term),
    reason,
    preferred: preferences.has(newsRuleKey('prefer', reason.kind, term)),
  }));
  const previous = new Set(previouslyPublished.map(storyIdentity));
  for (const rule of feedback) if (rule.kind === 'story') previous.add(rule.key);
  const candidates = items.flatMap((item) => {
    if (previous.has(storyIdentity(item))) return [];
    const published = Date.parse(item.publishedAt ?? '');
    if (!Number.isFinite(published) || published > +now || published < +now - RECENT_WINDOW_MS) {
      return [];
    }
    const headline = normalizeNewsTerm(item.title);
    if (mutedTopics.some((pattern) => pattern.test(headline))) return [];
    const matches = rules.filter(({ pattern }) => pattern.test(headline));
    const preferred = matches.find((rule) => rule.preferred);
    const first = preferred ?? matches[0];
    return first
      ? [
          {
            item,
            headline,
            published,
            matchCount: matches.length,
            // Source confidence is provenance only: the story arrived on the exact authorized
            // feed. Novelty is relative to the checked repeat window and story mutes above.
            momentScore: verifiedFeed
              ? scoreEligibleMoment('news-digest', {
                  urgency: 1 - (+now - published) / (2 * RECENT_WINDOW_MS),
                  confidence: 1,
                  novelty: 1,
                  preference: preferred ? 1 : matches.length / rules.length,
                })
              : null,
            preferred: Number(!!preferred),
            reason: first.reason,
          },
        ]
      : [];
  });
  candidates.sort(
    // Keep explicit match and preference tiers. Within a tier the moment score
    // ranks by freshness, with the original timestamp as an exact tie-breaker.
    (a, b) =>
      b.matchCount - a.matchCount ||
      b.preferred - a.preferred ||
      (a.momentScore !== null && b.momentScore !== null ? b.momentScore - a.momentScore : 0) ||
      b.published - a.published,
  );

  const headlines = new Set<string>();
  const urls = new Set<string>();
  const stories: NewsPreviewStory[] = [];
  for (const { item, headline, reason } of candidates) {
    const articleUrl = newsStoryLink(item);
    if (headlines.has(headline) || (articleUrl && urls.has(articleUrl))) continue;
    headlines.add(headline);
    if (articleUrl) urls.add(articleUrl);
    stories.push({ title: item.title, url: item.url, reason });
    if (stories.length === MAX_STORIES) break;
  }
  return stories;
}
