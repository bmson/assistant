import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  owner: vi.fn(),
  occurrence: vi.fn(),
  chat: vi.fn(),
}));
vi.mock('@/lib/server', () => ({
  getChatApplication: () => ({ getChatConversation: mocks.chat }),
  hasCurrentCommitmentDueOccurrence: mocks.occurrence,
}));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: mocks.auth,
  resolveAuthenticatedInstallationOwner: mocks.owner,
  mobileJson: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  mobileUnauthorized: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
}));

import { GET } from './route';

const id = '11111111-1111-1111-1111-111111111111';
const ownerId = '22222222-2222-2222-2222-222222222222';
const messageId = '33333333-3333-3333-3333-333333333333';
const commitmentId = '44444444-4444-4444-4444-444444444444';
const commitmentDueAt = '2026-12-20T19:30:00.000Z';
const target = { messageId, commitmentId, commitmentDueAt };
const get = (query: Record<string, string> = {}) =>
  GET(new Request(`https://example.test/api/mobile/v1/chats/${id}?${new URLSearchParams(query)}`), {
    params: Promise.resolve({ id }),
  });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue(true);
  mocks.owner.mockResolvedValue({ ok: true, ownerId });
  mocks.occurrence.mockResolvedValue(true);
  mocks.chat.mockResolvedValue({ conversation: { id }, messages: [] });
});

it('checks the authenticated due occurrence before requesting the exact saved card', async () => {
  expect((await get(target)).status).toBe(200);
  expect(mocks.occurrence).toHaveBeenCalledWith({
    agentId: ownerId,
    id: commitmentId,
    dueAt: commitmentDueAt,
  });
  expect(mocks.chat).toHaveBeenCalledWith(id, {
    messageId,
    commitmentKey: `commitment-due:${commitmentId}:${commitmentDueAt}`,
  });
});

it('leaves the saved chat unread when the commitment occurrence is unavailable', async () => {
  mocks.occurrence.mockResolvedValue(false);
  expect((await get(target)).status).toBe(404);
  expect(mocks.chat).not.toHaveBeenCalled();
});

it('rejects partial or noncanonical targets before any saved read', async () => {
  expect((await get({ messageId, commitmentId })).status).toBe(400);
  expect((await get({ ...target, commitmentDueAt: '2026-02-30T19:30:00.000Z' })).status).toBe(400);
  expect(mocks.owner).not.toHaveBeenCalled();
  expect(mocks.chat).not.toHaveBeenCalled();
});

it('requires authentication and leaves ordinary chat and Pulse mail routes alone', async () => {
  mocks.auth.mockResolvedValueOnce(false);
  expect((await get(target)).status).toBe(401);
  expect((await get()).status).toBe(200);
  expect((await get({ messageId })).status).toBe(200);
  expect(mocks.chat.mock.calls).toEqual([
    [id, {}],
    [id, { messageId }],
  ]);
  expect(mocks.occurrence).not.toHaveBeenCalled();
});
