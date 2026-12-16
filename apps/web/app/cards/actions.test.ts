import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  owner: vi.fn(),
  rate: vi.fn(),
  read: vi.fn(),
  config: vi.fn(),
  store: vi.fn(),
  identity: vi.fn(),
  refresh: vi.fn(),
  dismiss: vi.fn(),
  revalidate: vi.fn(),
  cardRefresh: {},
  cards: {},
}));
vi.mock('@assistant/config', () => ({
  loadConfig: mocks.config,
  validateAgentPersistenceConfig: () => [],
}));
vi.mock('@assistant/firestore', () => ({
  rateGeneratedMailCard: mocks.rate,
  readGeneratedMailCardRating: mocks.read,
}));
vi.mock('@/auth', () => ({ requireOwner: mocks.owner }));
vi.mock('@/lib/server', () => ({
  getAgentIdentity: mocks.identity,
  getFirestoreInstallationStore: mocks.store,
  getCardRefresh: () => mocks.cardRefresh,
  getGeneratedCards: () => mocks.cards,
}));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }));
vi.mock('@assistant/application/cards', () => ({
  requestSavedCardRefresh: mocks.refresh,
  dismissSavedCard: mocks.dismiss,
}));

import {
  dismissCard,
  rateSavedCardInline,
  readSavedCardRating,
  refreshSavedCardInline,
} from './actions';

const id = '11111111-2222-4333-8444-555555555555';
beforeEach(() => {
  vi.clearAllMocks();
  mocks.owner.mockResolvedValue(undefined);
  mocks.identity.mockResolvedValue({ id: 'owner-agent' });
  mocks.refresh.mockResolvedValue({ ok: true, taskId: 'task-1', refreshState: 'refreshing' });
});

it('dismisses the exact saved card revision with the authenticated owner identity', async () => {
  const form = new FormData();
  const revisionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  form.set('cardId', id);
  form.set('revisionId', revisionId);
  mocks.owner.mockRejectedValueOnce(new Error('Unauthorized'));
  await expect(dismissCard(form)).rejects.toThrow('Unauthorized');
  expect(mocks.dismiss).not.toHaveBeenCalled();

  await dismissCard(form);
  expect(mocks.dismiss).toHaveBeenCalledWith(mocks.cards, 'owner-agent', id, revisionId);
  expect(mocks.revalidate).toHaveBeenCalledWith('/cards');
});

describe('saved email card rating action', () => {
  const config = { PERSISTENCE_DRIVER: 'firestore', FIRESTORE_AGENT_ID: 'owner-agent' };
  const store = {};
  const target = {
    cardId: id,
    conversationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    messageId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    revisionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  };
  const choice = { ...target, verdict: 'useful' as const };
  beforeEach(() => {
    mocks.config.mockReturnValue(config);
    mocks.store.mockReturnValue(store);
    mocks.rate.mockResolvedValue(null);
  });

  it('only requests a rating for the authenticated owner and the exact saved notice', async () => {
    mocks.owner.mockRejectedValueOnce(new Error('Unauthorized'));
    await expect(readSavedCardRating(target)).rejects.toThrow('Unauthorized');
    expect(await readSavedCardRating({ ...target, messageId: 'x' })).toBeNull();
    expect(await rateSavedCardInline({ ...choice, conversationId: '' })).toBeNull();
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.rate).not.toHaveBeenCalled();
    mocks.read.mockResolvedValueOnce({ verdict: null });
    expect(await readSavedCardRating(target)).toEqual({ verdict: null });
    expect(mocks.read).toHaveBeenCalledWith(store, 'owner-agent', target);
  });

  it('authenticates first and accepts only the exact revision and an explicit verdict', async () => {
    mocks.owner.mockRejectedValueOnce(new Error('Unauthorized'));
    await expect(rateSavedCardInline(choice)).rejects.toThrow('Unauthorized');
    const untrusted = rateSavedCardInline as (input: unknown) => Promise<unknown>;
    for (const input of [
      null,
      { ...choice, agentId: 'other' },
      { ...choice, cardId: [id] },
      { ...choice, revisionId: 'wrong' },
      { ...choice, verdict: 'dismiss' },
      { ...target },
    ])
      expect(await untrusted(input)).toBeNull();
    expect(mocks.identity).not.toHaveBeenCalled();
    expect(mocks.rate).not.toHaveBeenCalled();
  });

  it('never reaches storage outside the configured writable Firestore installation', async () => {
    for (const override of [
      { PERSISTENCE_DRIVER: 'postgres' },
      { RESTORE_REHEARSAL: true },
      { ASSISTANT_RELEASE_WRITES_PAUSED: true },
      { FIRESTORE_AGENT_ID: 'another-agent' },
    ]) {
      mocks.config.mockReturnValueOnce({ ...config, ...override });
      expect(await rateSavedCardInline(choice)).toBeNull();
    }
    mocks.identity.mockResolvedValueOnce({ id: '' });
    expect(await rateSavedCardInline(choice)).toBeNull();
    expect(mocks.store).not.toHaveBeenCalled();
    expect(mocks.rate).not.toHaveBeenCalled();
  });

  it('only acknowledges the saved choice and never refreshes or dismisses the card', async () => {
    expect(await rateSavedCardInline(choice)).toBeNull();
    mocks.rate.mockResolvedValueOnce('not_useful');
    expect(await rateSavedCardInline(choice)).toBeNull();
    expect(mocks.revalidate).not.toHaveBeenCalled();
    for (const verdict of ['useful', 'not_useful'] as const) {
      mocks.rate.mockResolvedValueOnce(verdict);
      expect(await rateSavedCardInline({ ...target, verdict })).toBe(verdict);
      expect(mocks.rate).toHaveBeenLastCalledWith(store, 'owner-agent', { ...target, verdict });
    }
    expect(mocks.revalidate).toHaveBeenCalledWith('/tasks');
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.dismiss).not.toHaveBeenCalled();
  });
});

describe('saved-card refresh action', () => {
  it('authenticates before queueing and scopes the request to the signed-in agent', async () => {
    await expect(
      refreshSavedCardInline(
        id,
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ),
    ).resolves.toEqual({ ok: true, taskId: 'task-1' });
    expect(mocks.owner).toHaveBeenCalledOnce();
    expect(mocks.refresh).toHaveBeenCalledWith(
      mocks.cardRefresh,
      'owner-agent',
      id,
      undefined,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    );
    expect(mocks.revalidate).toHaveBeenCalledWith('/chat', 'layout');
  });
  it('does not refresh without owner authentication or a valid card id', async () => {
    mocks.owner.mockRejectedValueOnce(new Error('Unauthorized'));
    await expect(
      refreshSavedCardInline(
        id,
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ),
    ).rejects.toThrow('Unauthorized');
    expect(mocks.refresh).not.toHaveBeenCalled();
    await expect(
      refreshSavedCardInline(
        'not-a-card-id',
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      refreshSavedCardInline(id, 'not-a-revision-id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      refreshSavedCardInline(id, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'not-an-operation'),
    ).resolves.toMatchObject({ ok: false });
    const untrustedCall = refreshSavedCardInline as unknown as (
      cardId: unknown,
      expectedRevisionId: unknown,
      operationId: unknown,
    ) => Promise<unknown>;
    await expect(
      untrustedCall(
        [],
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      untrustedCall(id, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', null),
    ).resolves.toMatchObject({ ok: false });
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
  it('reports rejected refreshes rather than claiming work started', async () => {
    mocks.refresh.mockResolvedValueOnce({
      ok: false,
      status: 409,
      error: 'This card changed. Reload it before starting another refresh.',
    });
    await expect(
      refreshSavedCardInline(
        id,
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ),
    ).resolves.toEqual({
      ok: false,
      error: 'This card changed. Reload it before starting another refresh.',
    });
  });
});
