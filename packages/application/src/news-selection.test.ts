import { expect, it } from 'vitest';
import { selectScheduledFeedNewsStories } from './news-selection.js';

const now = new Date('2030-03-11T10:30:00Z');
const profile = {
  feedUrl: 'https://harbor-vale.invalid/feed',
  topics: ['Transit'],
  places: ['Harbor Vale'],
};
function story(title: string, ageHours: number) {
  return {
    title,
    url: null,
    publishedAt: new Date(+now - ageHours * 3_600_000).toISOString(),
  };
}
const earlier = story('Transit route map', 48);
const recent = story('Transit service update', 2);
const both = story('Harbor Vale transit opens', 24);
const feed = {
  kind: 'read' as const,
  source: profile.feedUrl,
  items: [
    earlier,
    story('Transit archive', 49),
    story('Transit future', -1),
    recent,
    both,
    { title: 'Transit undated', url: null },
  ],
};

it('requires the authorized feed even when all interests still match', () => {
  expect(
    selectScheduledFeedNewsStories(
      { ...feed, source: 'https://other.invalid/feed' },
      profile,
      now,
      [],
    ),
  ).toEqual([]);
});

it('ranks eligible news by interest matches then freshness and removes prior deliveries', () => {
  const titles = (history: typeof feed.items) =>
    selectScheduledFeedNewsStories(feed, profile, now, history).map(({ title }) => title);
  expect(titles([])).toEqual([both.title, recent.title, earlier.title]);
  expect(titles([recent])).toEqual([both.title, earlier.title]);
});
