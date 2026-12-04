import {
  type NewsFeedbackRule,
  type NewsFeedItem,
  type NewsBriefingStory as NewsPreviewStory,
  newsRuleKey,
  newsStoryIdentity,
  newsStoryLink,
  normalizeNewsTerm,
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

export function selectNewsStories(
  items: NewsFeedItem[],
  profile: { topics: string[]; places: string[]; feedback?: NewsFeedbackRule[] },
  now: Date,
  previouslyPublished: ReadonlyArray<Pick<NewsPreviewStory, 'title' | 'url'>> = [],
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
            score: matches.length,
            preferred: Number(!!preferred),
            reason: first.reason,
          },
        ]
      : [];
  });
  candidates.sort(
    (a, b) => b.score - a.score || b.preferred - a.preferred || b.published - a.published,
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
