import { beforeEach, expect, it, vi } from 'vitest';
import { rateSuggestionInline, readSuggestionRatings } from './actions';

const mocks = vi.hoisted(() => ({
  owner: vi.fn(),
  config: vi.fn(),
  repo: vi.fn(),
  watchRepo: vi.fn(),
  read: vi.fn(),
  rate: vi.fn(),
  decisions: vi.fn(),
  store: vi.fn(),
}));
vi.mock('@/auth', () => ({ requireOwner: mocks.owner }));
vi.mock('@/lib/server', () => ({ getFirestoreInstallationStore: mocks.store }));
vi.mock('@assistant/config', () => ({
  loadConfig: mocks.config,
  validateAgentPersistenceConfig: () => [],
}));
vi.mock('@assistant/firestore', () => ({
  FirestoreSuggestionDecisionRepository: mocks.decisions,
  FirestoreWatchSuggestionRatingRepository: class {
    constructor(store: unknown, agentId: string) {
      mocks.watchRepo(store, agentId);
    }
    read = mocks.read;
    rate = mocks.rate;
  },
  FirestoreMorningSuggestionRatingRepository: class {
    constructor(store: unknown, agentId: string) {
      mocks.repo(store, agentId);
    }
    read = mocks.read;
    rate = mocks.rate;
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const target = {
  conversationId: '00000000-0000-4000-8000-000000000001',
  messageId: 'briefing:00000000-0000-4000-8000-000000000002',
};
const watchTarget = {
  conversationId: `watch-notifications:${'d'.repeat(64)}`,
  messageId: '00000000-0000-4000-8000-000000000004',
};
const choice = {
  ...target,
  suggestionId: '00000000-0000-5000-8000-000000000003',
  verdict: 'useful' as const,
};
const config = { PERSISTENCE_DRIVER: 'firestore', FIRESTORE_AGENT_ID: 'installation-owner' };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.config.mockReturnValue(config);
  mocks.store.mockReturnValue('installation');
});

it('uses only the authenticated installation for both actions with no task or suggestion decision', async () => {
  const row = { suggestionId: choice.suggestionId, verdict: choice.verdict };
  mocks.read.mockResolvedValue([row]);
  mocks.rate.mockResolvedValue(row);
  expect(await readSuggestionRatings(target)).toEqual([row]);
  expect(await rateSuggestionInline(choice)).toEqual(row);
  expect(mocks.owner).toHaveBeenCalledTimes(2);
  expect(mocks.repo.mock.calls).toEqual([
    ['installation', 'installation-owner'],
    ['installation', 'installation-owner'],
  ]);
  expect(mocks.read.mock.calls).toEqual([[target]]);
  expect(mocks.rate.mock.calls).toEqual([[choice]]);
  expect(mocks.decisions).not.toHaveBeenCalled();
});

it.each([watchTarget.conversationId, target.conversationId])(
  'uses the independent watch repository for a saved Chat UUID in %s',
  async (conversationId) => {
    const reference = { ...watchTarget, conversationId };
    const row = { suggestionId: choice.suggestionId, verdict: 'not_useful' as const };
    const vote = { ...reference, ...row };
    mocks.read.mockResolvedValue([{ ...row, verdict: null }]);
    mocks.rate.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
    expect(await readSuggestionRatings(reference)).toEqual([{ ...row, verdict: null }]);
    expect(await rateSuggestionInline(vote)).toEqual(row);
    expect(await rateSuggestionInline(vote)).toBeNull();
    expect(mocks.owner).toHaveBeenCalledTimes(3);
    expect(mocks.watchRepo.mock.calls).toEqual(
      Array(3).fill(['installation', 'installation-owner']),
    );
    expect(mocks.read.mock.calls).toEqual([[reference]]);
    expect(mocks.rate.mock.calls).toEqual([[vote], [vote]]);
    expect(mocks.repo).not.toHaveBeenCalled();
    expect(mocks.decisions).not.toHaveBeenCalled();
  },
);

it('requires owner authorization before any repository access', async () => {
  mocks.owner.mockRejectedValue(new Error('unauthorized'));
  await expect(readSuggestionRatings(target)).rejects.toThrow('unauthorized');
  await expect(rateSuggestionInline(choice)).rejects.toThrow('unauthorized');
  await expect(readSuggestionRatings(watchTarget)).rejects.toThrow('unauthorized');
  await expect(rateSuggestionInline({ ...choice, ...watchTarget })).rejects.toThrow('unauthorized');
  expect(mocks.store).not.toHaveBeenCalled();
});

it('rejects foreign fields, malformed references and decision verbs before opening the store', async () => {
  const injected = { ...choice, agentId: 'untrusted' };
  expect(await readSuggestionRatings({ ...target, messageId: 'ordinary' })).toEqual([]);
  expect(await readSuggestionRatings({ ...target, conversationId: '../bad' })).toEqual([]);
  expect(await readSuggestionRatings(injected)).toEqual([]);
  expect(await rateSuggestionInline(injected)).toBeNull();
  expect(await rateSuggestionInline({ ...injected, ...watchTarget })).toBeNull();
  expect(
    await readSuggestionRatings({
      ...watchTarget,
      messageId: `watch-suggest:${watchTarget.messageId}`,
    }),
  ).toEqual([]);
  expect(
    await readSuggestionRatings({
      ...watchTarget,
      conversationId: watchTarget.conversationId.slice(0, -1),
    }),
  ).toEqual([]);
  expect(
    await rateSuggestionInline({
      ...choice,
      ...watchTarget,
      suggestionId: 'watch-suggestion:legacy',
    }),
  ).toBeNull();
  expect(await rateSuggestionInline({ ...choice, suggestionId: '../bad' })).toBeNull();
  expect(await rateSuggestionInline({ ...choice, verdict: 'accepted' as never })).toBeNull();
  expect(mocks.store).not.toHaveBeenCalled();
});

it.each([
  { PERSISTENCE_DRIVER: 'postgres' },
  { RESTORE_REHEARSAL: true },
  { ASSISTANT_RELEASE_WRITES_PAUSED: true },
])('withholds unavailable controls and writes for %j', async (guard) => {
  mocks.config.mockReturnValue({ ...config, ...guard });
  expect(await readSuggestionRatings(target)).toEqual([]);
  expect(await rateSuggestionInline(choice)).toBeNull();
  expect(await readSuggestionRatings(watchTarget)).toEqual([]);
  expect(await rateSuggestionInline({ ...choice, ...watchTarget })).toBeNull();
  expect(mocks.store).not.toHaveBeenCalled();
});
