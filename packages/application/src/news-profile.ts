import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  type NewsBriefingStory,
  type NewsFeedbackRule,
  type NewsFeedRead,
  type NewsProfile,
  type NewsProfileRepository,
  type NewsStoryCommand,
  type NewsStoryTarget,
  newsFeedbackRules,
  newsRuleKey,
  newsStoryIdentity,
  normalizeNewsTerm,
} from '@assistant/persistence';
import { newsFeedUrl, readNewsFeed } from './news-feed.js';
import type { PublicWebFetch } from './public-web.js';

export interface NewsProfileView {
  topics: string[];
  places: string[];
  feedUrl: string | null;
  revision: string | null;
  enabled: boolean;
  canEnable: boolean;
  feedback: NewsFeedbackRule[];
}

export type NewsProfileEdit =
  | { kind: 'save'; topics: string[]; places: string[]; feedUrl: string }
  | { kind: 'add-interest'; interest: 'topic' | 'place'; term: string }
  | { kind: 'enable' | 'disable' | 'remove' }
  | { kind: 'story-feedback'; target: NewsStoryTarget; command: NewsStoryCommand }
  | { kind: 'undo-feedback'; key: string };

export type { NewsFeedRead } from '@assistant/persistence';
export { matchNewsPreview, type NewsPreviewStory } from './news-preview.js';

interface NewsProfileDependencies {
  repository: NewsProfileRepository;
  agentId: string;
  /** Fresh installation and owner authority, null where authority is unavailable. */
  authority(): Promise<{ secret: string; scope: readonly (string | number)[] } | null>;
  fetchPublic?: PublicWebFetch;
}

type Authority = Awaited<ReturnType<NewsProfileDependencies['authority']>>;

function sourceSignature(profile: NewsProfile, authority: Authority): string | null {
  if (!authority?.secret || !profile.feedUrl) return null;
  return createHmac('sha256', authority.secret)
    .update(
      JSON.stringify([
        'news-source-v1',
        authority.scope,
        profile.agentId,
        profile.revision,
        profile.feedUrl,
      ]),
    )
    .digest('hex');
}

function hasSourcePermission(profile: NewsProfile, authority: Authority): boolean {
  const expected = sourceSignature(profile, authority);
  return (
    !!expected &&
    typeof profile.sourceAuthority === 'string' &&
    /^[a-f0-9]{64}$/.test(profile.sourceAuthority) &&
    timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(profile.sourceAuthority, 'hex'))
  );
}

function normalizeChoices(choices: string[]): string[] {
  if (choices.length > 12 || choices.some((choice) => choice.trim().length > 80)) {
    throw new Error('Enter up to 12 choices, with up to 80 characters each.');
  }
  return [...new Set(choices.map((choice) => choice.trim()).filter(Boolean))];
}

function storyRule(
  command: NewsStoryCommand,
  story: NewsBriefingStory,
  profile: NewsProfile | null,
): NewsFeedbackRule | undefined {
  if (command === 'mute-story')
    return {
      kind: 'story',
      key: newsRuleKey('story', ...newsStoryIdentity(story)),
      label: story.title,
    };
  const { kind: interest, value } = story.reason;
  const choices = interest === 'topic' ? profile?.topics : profile?.places;
  const term = normalizeNewsTerm(value);
  const label =
    choices?.find((choice) => normalizeNewsTerm(choice) === term) ??
    (story.source === 'query' ? value : undefined);
  if (!label) return;
  if (command === 'mute-topic')
    return interest === 'topic'
      ? { kind: 'topic', key: newsRuleKey('topic', term), label }
      : undefined;
  return { kind: 'prefer', key: newsRuleKey('prefer', interest, term), label, interest };
}

export function createNewsProfileService(deps: NewsProfileDependencies) {
  const { agentId, repository } = deps;

  async function readProfile() {
    const profile = await repository.read(agentId);
    if (
      profile &&
      (profile.agentId !== agentId ||
        typeof profile.revision !== 'string' ||
        !Array.isArray(profile.topics) ||
        profile.topics.some((topic) => typeof topic !== 'string') ||
        !Array.isArray(profile.places) ||
        profile.places.some((place) => typeof place !== 'string') ||
        (profile.feedUrl !== null && typeof profile.feedUrl !== 'string'))
    ) {
      throw new Error('Invalid stored news profile');
    }
    return profile;
  }

  return {
    async view(): Promise<NewsProfileView> {
      const [profile, authority] = await Promise.all([readProfile(), deps.authority()]);
      return {
        topics: profile?.topics ?? [],
        places: profile?.places ?? [],
        feedUrl: profile?.feedUrl ?? null,
        revision: profile?.revision ?? null,
        enabled: !!profile && hasSourcePermission(profile, authority),
        canEnable: !!authority?.secret,
        feedback: profile?.feedback ?? [],
      };
    },

    async storyFeedback(target: NewsStoryTarget) {
      const [profile, story] = await Promise.all([
        readProfile(),
        repository.readStory?.(agentId, target),
      ]);
      if (!story || (!profile && story.source !== 'query')) return null;
      const choices = (['mute-story', 'mute-topic', 'prefer'] as const).flatMap((command) => {
        const rule = storyRule(command, story, profile);
        return rule
          ? [{ command, active: (profile?.feedback ?? []).some(({ key }) => key === rule.key) }]
          : [];
      });
      return {
        revision: profile?.revision ?? null,
        choices,
        headlineOnly: !story.url,
        interest: story.reason.value,
      };
    },

    async edit(expectedRevision: string | null, change: NewsProfileEdit): Promise<boolean> {
      const [current, authority] = await Promise.all([readProfile(), deps.authority()]);
      if ((current?.revision ?? null) !== expectedRevision) return false;
      const next: NewsProfile = {
        agentId,
        topics: current?.topics ?? [],
        places: current?.places ?? [],
        feedUrl: current?.feedUrl ?? null,
        revision: randomUUID(),
        sourceAuthority: null,
      };
      let feedback: Parameters<NewsProfileRepository['save']>[2];
      if (change.kind === 'story-feedback') {
        const story = await repository.readStory?.(agentId, change.target);
        if (!current && story?.source !== 'query') return false;
        const rule = story && storyRule(change.command, story, current);
        if (!story || !rule) return false;
        const rules = current?.feedback ?? [];
        if (rules.some(({ key }) => key === rule.key)) return true;
        feedback = {
          rules: newsFeedbackRules.parse([...rules, rule]),
          witness: { target: change.target, story },
        };
      }
      if (change.kind === 'undo-feedback') {
        if (!current) return false;
        const rules = current.feedback ?? [];
        const filtered = rules.filter(({ key }) => key !== change.key);
        if (filtered.length === rules.length) return true;
        feedback = { rules: filtered };
      }
      if (change.kind === 'save') {
        next.topics = normalizeChoices(change.topics);
        next.places = normalizeChoices(change.places);
        next.feedUrl = change.feedUrl.trim() ? newsFeedUrl(change.feedUrl) : null;
      }
      if (change.kind === 'add-interest') {
        if (!current || !change.term.trim()) return false;
        const choices = change.interest === 'topic' ? next.topics : next.places;
        const updated = normalizeChoices([...new Set([...choices, change.term.trim()])]);
        if (change.interest === 'topic') next.topics = updated;
        else next.places = updated;
      }
      if (
        (change.kind === 'save' || change.kind === 'add-interest' || feedback) &&
        current &&
        current.feedUrl === next.feedUrl &&
        hasSourcePermission(current, authority)
      ) {
        next.sourceAuthority = sourceSignature(next, authority);
      }
      if (change.kind === 'remove') next.feedUrl = null;
      if (change.kind === 'enable') {
        if (!next.feedUrl || newsFeedUrl(next.feedUrl) !== next.feedUrl) return false;
        next.sourceAuthority = sourceSignature(next, authority);
        if (!next.sourceAuthority) return false;
      }
      return repository.save(next, expectedRevision, feedback);
    },

    /** The caller supplies a saved profile revision, never a network destination. */
    async read(revision: string): Promise<NewsFeedRead> {
      try {
        const [profile, authority] = await Promise.all([readProfile(), deps.authority()]);
        if (
          !profile?.feedUrl ||
          profile.revision !== revision ||
          !hasSourcePermission(profile, authority)
        ) {
          return { kind: 'inactive' };
        }
        const items = await readNewsFeed(profile.feedUrl, deps.fetchPublic);
        const [latest, currentAuthority] = await Promise.all([readProfile(), deps.authority()]);
        if (
          !latest ||
          latest.revision !== revision ||
          latest.feedUrl !== profile.feedUrl ||
          !hasSourcePermission(latest, currentAuthority)
        ) {
          return { kind: 'inactive' };
        }
        return { kind: 'read', source: profile.feedUrl, items };
      } catch {
        return { kind: 'unavailable' };
      }
    },
  };
}
