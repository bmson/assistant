import { beforeEach, expect, it, vi } from 'vitest';
import { GET, POST } from './route';

const { authenticated, handle } = vi.hoisted(() => ({ authenticated: vi.fn(), handle: vi.fn() }));

vi.mock('@/lib/server', () => ({ savedInvitationRsvp: handle }));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: authenticated,
  mobileJson: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  mobileUnauthorized: () => new Response(null, { status: 401 }),
}));

const conversationId = '00000000-0000-4000-8000-000000000001';
const messageId = '00000000-0000-4000-8000-000000000002';
const signalId = 'a'.repeat(64);
const context = { params: Promise.resolve({ id: conversationId, messageId }) };
const url = `http://localhost/api/mobile/v1/chats/${conversationId}/messages/${messageId}/invitation-rsvp?signalId=${signalId}`;

beforeEach(() => {
  vi.resetAllMocks();
  authenticated.mockResolvedValue(true);
});

it('requires owner authentication before reading or starting the saved reply', async () => {
  authenticated.mockResolvedValue(false);
  expect((await GET(new Request(url), context)).status).toBe(401);
  expect((await POST(new Request(url, { method: 'POST' }), context)).status).toBe(401);
  expect(handle).not.toHaveBeenCalled();
});

it('uses the saved row identity and owner choice without accepting recipient overrides', async () => {
  const post = (body: unknown) =>
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  expect(
    (await POST(post({ choice: 'declined', organizer: 'wrong@example.test' }), context)).status,
  ).toBe(400);
  expect(handle).not.toHaveBeenCalled();
  handle.mockResolvedValue({ status: 'approval_pending' });
  expect(await (await POST(post({ choice: 'declined' }), context)).json()).toEqual({
    status: 'approval_pending',
  });
  expect(handle).toHaveBeenCalledWith({ conversationId, messageId, signalId }, 'declined');
  expect(await (await GET(new Request(url), context)).json()).toEqual({
    status: 'approval_pending',
  });
  expect(handle).toHaveBeenLastCalledWith({ conversationId, messageId, signalId }, undefined);
});
