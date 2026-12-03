import type { NewsBriefingStory, NewsFeedItem } from '@assistant/persistence';

const MAX_STORIES = 5;
const RECENT_WINDOW_MS = 48 * 60 * 60 * 1000;

function normalized(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
}

function articleLink(item: { url: string | null }) {
  return item.url?.split('#', 1)[0];
}

function storyIdentity(item: { title: string; url: string | null }) {
  return articleLink(item) ?? normalized(item.title);
}

function termPattern(term: string) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escaped}(?![\\p{L}\\p{M}\\p{N}])`, 'u');
}

export function selectObservedNewsStory(
  story: NewsBriefingStory,
  previouslyPublished: ReadonlyArray<Pick<NewsBriefingStory, 'title' | 'url'>>,
): NewsBriefingStory[] {
  const term = normalized(story.reason.value);
  const identity = storyIdentity(story);
  return term &&
    termPattern(term).test(normalized(story.title)) &&
    !previouslyPublished.some((prior) => storyIdentity(prior) === identity)
    ? [story]
    : [];
}

export function selectNewsStories(
  items: NewsFeedItem[],
  profile: { topics: string[]; places: string[] },
  now: Date,
  previouslyPublished: ReadonlyArray<Pick<NewsBriefingStory, 'title' | 'url'>> = [],
): NewsBriefingStory[] {
  const choices = new Map<string, NewsBriefingStory['reason']>();
  for (const [kind, values] of [
    ['topic', profile.topics],
    ['place', profile.places],
  ] as const) {
    for (const value of values) {
      const term = normalized(value);
      if (term && !choices.has(term)) choices.set(term, { kind, value });
    }
  }
  const rules = [...choices].map(([term, reason]) => ({ pattern: termPattern(term), reason }));
  const previous = new Set(previouslyPublished.map(storyIdentity));
  const candidates = items.flatMap((item) => {
    if (previous.has(storyIdentity(item))) return [];
    const published = Date.parse(item.publishedAt ?? '');
    if (!Number.isFinite(published) || published > +now || published < +now - RECENT_WINDOW_MS) {
      return [];
    }
    const headline = normalized(item.title);
    const matches = rules.filter(({ pattern }) => pattern.test(headline));
    const first = matches[0];
    return first
      ? [{ item, headline, published, score: matches.length, reason: first.reason }]
      : [];
  });
  candidates.sort((a, b) => b.score - a.score || b.published - a.published);

  const headlines = new Set<string>();
  const urls = new Set<string>();
  const stories: NewsBriefingStory[] = [];
  for (const { item, headline, reason } of candidates) {
    const articleUrl = articleLink(item);
    if (headlines.has(headline) || (articleUrl && urls.has(articleUrl))) continue;
    headlines.add(headline);
    if (articleUrl) urls.add(articleUrl);
    stories.push({ title: item.title, url: item.url, reason });
    if (stories.length === MAX_STORIES) break;
  }
  return stories;
}
