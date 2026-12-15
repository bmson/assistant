import { beforeEach, expect, it, vi } from 'vitest';
import { rateMorningSuggestion, readMorningSuggestionRatings } from './actions';

const mocks = vi.hoisted(() => ({
  owner: vi.fn(),
  config: vi.fn(),
  repo: vi.fn(),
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
  expect(await readMorningSuggestionRatings(target)).toEqual([row]);
  expect(await rateMorningSuggestion(choice)).toEqual(row);
  expect(mocks.owner).toHaveBeenCalledTimes(2);
  expect(mocks.repo.mock.calls).toEqual([
    ['installation', 'installation-owner'],
    ['installation', 'installation-owner'],
  ]);
  expect(mocks.read.mock.calls).toEqual([[target]]);
  expect(mocks.rate.mock.calls).toEqual([[choice]]);
  expect(mocks.decisions).not.toHaveBeenCalled();
});

it('requires owner authorization before any repository access', async () => {
  mocks.owner.mockRejectedValue(new Error('unauthorized'));
  await expect(readMorningSuggestionRatings(target)).rejects.toThrow('unauthorized');
  await expect(rateMorningSuggestion(choice)).rejects.toThrow('unauthorized');
  expect(mocks.store).not.toHaveBeenCalled();
});

it('rejects foreign fields, malformed references and decision verbs before opening the store', async () => {
  const injected = { ...choice, agentId: 'untrusted' };
  expect(await readMorningSuggestionRatings({ ...target, messageId: 'ordinary' })).toEqual([]);
  expect(await readMorningSuggestionRatings({ ...target, conversationId: '../bad' })).toEqual([]);
  expect(await readMorningSuggestionRatings(injected)).toEqual([]);
  expect(await rateMorningSuggestion(injected)).toBeNull();
  expect(await rateMorningSuggestion({ ...choice, suggestionId: '../bad' })).toBeNull();
  expect(await rateMorningSuggestion({ ...choice, verdict: 'accepted' as never })).toBeNull();
  expect(mocks.store).not.toHaveBeenCalled();
});

it.each([
  { PERSISTENCE_DRIVER: 'postgres' },
  { RESTORE_REHEARSAL: true },
  { ASSISTANT_RELEASE_WRITES_PAUSED: true },
])('withholds unavailable controls and writes for %j', async (guard) => {
  mocks.config.mockReturnValue({ ...config, ...guard });
  expect(await readMorningSuggestionRatings(target)).toEqual([]);
  expect(await rateMorningSuggestion(choice)).toBeNull();
  expect(mocks.store).not.toHaveBeenCalled();
});
