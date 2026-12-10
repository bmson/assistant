import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ authed: vi.fn(), feedback: vi.fn(), card: vi.fn() }));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: mocks.authed,
  mobileJson: (value: unknown, init: ResponseInit) => Response.json(value, init),
  mobileUnauthorized: () => new Response(null, { status: 401 }),
}));
vi.mock('@/lib/server', () => ({
  getChatApplication: () => ({ pulseMailFeedback: mocks.feedback, pulseMailCard: mocks.card }),
}));

import { GET, POST } from './route';

const context = { params: Promise.resolve({ id: 'chat', messageId: 'delivery' }) };
const url = 'http://localhost/fixture';
const operationId = '6e555555-0000-4000-8000-111111111111';
const choice = { reason: 'already_knew', operationId };
const post = (body: unknown) =>
  POST(
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    context,
  );

describe('Pulse mail card feedback', () => {
  it('rejects non-owner reads and writes before resolving the card or receipt', async () => {
    mocks.authed.mockResolvedValue(false);
    expect((await GET(new Request(url), context)).status).toBe(401);
    expect((await post(choice)).status).toBe(401);
    expect(mocks.feedback).not.toHaveBeenCalled();
    expect(mocks.card).not.toHaveBeenCalled();
  });

  it('rejects incomplete, free-text and mixed obligation and feedback choices', async () => {
    mocks.authed.mockResolvedValue(true);
    mocks.feedback.mockClear();
    for (const body of [
      { operationId },
      { reason: 'already_knew' },
      { reason: 'synthetic free text', operationId },
      { ...choice, decision: 'resolve', expectedVersion: 0 },
    ])
      expect((await post(body)).status).toBe(400);
    expect(mocks.feedback).not.toHaveBeenCalled();
    expect(mocks.card).not.toHaveBeenCalled();
  });

  it('replays the identical receipt and declines to overwrite a different choice', async () => {
    mocks.authed.mockResolvedValue(true);
    const feedback = { ...choice, savedAt: new Date('2037-05-01T12:00:00Z') };
    mocks.feedback.mockResolvedValue({ feedback });
    expect((await post(choice)).status).toBe(200);
    expect((await post(choice)).status).toBe(200);
    expect((await post({ ...choice, reason: 'not_relevant' })).status).toBe(409);
    expect(mocks.feedback).toHaveBeenCalledWith('chat', 'delivery', choice);
    expect(mocks.card).not.toHaveBeenCalled();
    mocks.card.mockResolvedValue({ state: null, confirmed: false });
    expect(await (await GET(new Request(url), context)).json()).toEqual({
      state: null,
      confirmed: false,
      feedback: { ...choice, savedAt: feedback.savedAt.toISOString() },
      supportsFeedback: true,
    });
  });
});
