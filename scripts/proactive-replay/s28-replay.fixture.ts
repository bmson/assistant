import type { ReplayCase } from '../../apps/agent/src/proactive-replay-score.js';

export const zone = 'America/Los_Angeles';
export const morning = (day: number) => new Date(Date.UTC(2026, 11, 2 + day, 15, 45));
export const feedUrl = 'https://s28-news.invalid/feed.xml';
export const profile = { topics: ['Robotics'], places: ['Harbor Vale', 'North Reach'], feedUrl };
export const storyFixtures = [
  {
    slug: 'library',
    title: 'Harbor Vale Library',
    kind: 'place',
    value: 'Harbor Vale',
    ageMinutes: 1,
  },
  { slug: 'rail', title: 'North Reach Rail', kind: 'place', value: 'North Reach', ageMinutes: 2 },
  { slug: 'fair', title: 'Robotics Fair', kind: 'topic', value: 'Robotics', ageMinutes: 3 },
  {
    slug: 'museum',
    title: 'Harbor Vale Museum',
    kind: 'place',
    value: 'Harbor Vale',
    ageMinutes: 4,
  },
  { slug: 'workshop', title: 'Robotics Workshop', kind: 'topic', value: 'Robotics', ageMinutes: 5 },
  { slug: 'overflow', title: 'Robotics Overflow', kind: 'topic', value: 'Robotics', ageMinutes: 6 },
  {
    slug: 'stale',
    title: 'North Reach Old Report',
    kind: 'place',
    value: 'North Reach',
    ageMinutes: 4_320,
  },
  { slug: 'unrelated', title: 'Unrelated Harbor Report', kind: null, value: null, ageMinutes: 1 },
] as const;
export const storyUrl = (slug: string) => new URL(slug, feedUrl).href;

export const newsTick = 'scheduled personal news';
export const newsControls = {
  'same occurrence retry': 'already completed',
  'disabled feed': 'no active feed grant',
  'withdrawn after read': 'feed authority withdrawn',
} as const;
export const personalNewsReplay = {
  id: 'S28',
  facts: { approvalRequests: 0 },
  ticks: {
    [newsTick]: {
      deliveries: 1,
      kind: 'news-digest',
      channel: 'stack',
      earliestMinutes: 0,
      latestMinutes: 254,
    },
    'same occurrence retry': {
      deliveries: 0,
      phase: 'suppressed',
      reason: newsControls['same occurrence retry'],
    },
    'disabled feed': {
      deliveries: 0,
      phase: 'suppressed',
      reason: newsControls['disabled feed'],
    },
    'withdrawn after read': {
      deliveries: 0,
      phase: 'suppressed',
      reason: newsControls['withdrawn after read'],
    },
  },
} satisfies ReplayCase;

export interface NewsSourceFixture {
  grant(): Promise<unknown>;
  disable(): Promise<unknown>;
  withdrawAfterRead(): void;
  receipts(): unknown;
}

export interface NewsSourceFixtureInput {
  ownerId: string;
  db: import('@assistant/db').Db | null;
  store: import('@assistant/firestore').InstallationStore | null;
  authenticate(): void;
}
