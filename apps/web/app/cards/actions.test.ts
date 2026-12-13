import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  owner: vi.fn(),
  identity: vi.fn(),
  refresh: vi.fn(),
  dismiss: vi.fn(),
  revalidate: vi.fn(),
  cardRefresh: {},
  cards: {},
}));
vi.mock('@/auth', () => ({ requireOwner: mocks.owner }));
vi.mock('@/lib/server', () => ({
  getAgentIdentity: mocks.identity,
  getCardRefresh: () => mocks.cardRefresh,
  getGeneratedCards: () => mocks.cards,
}));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }));
vi.mock('@assistant/application/cards', () => ({
  requestSavedCardRefresh: mocks.refresh,
  dismissSavedCard: mocks.dismiss,
}));

import { dismissCard, refreshSavedCardInline } from './actions';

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
