import { beforeEach, expect, it, vi } from 'vitest';
import { POST as postMobile } from '../mobile/v1/chat/route';
import { POST as postWeb } from './route';

const session = vi.hoisted(() => ({ authenticated: true, handle: vi.fn() }));
vi.mock('@/auth', () => ({ isAuthed: () => session.authenticated }));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: () => session.authenticated,
  mobileUnauthorized: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
}));
vi.mock('@/lib/server', () => ({ getChatApplication: () => ({ handleChatTurn: session.handle }) }));

beforeEach(() => {
  session.authenticated = true;
  session.handle.mockReset().mockImplementation(async () => new Response());
});

it.each([
  { post: postWeb, path: '/api/chat', text: 'What time did I wake up, and how did I sleep?' },
  { post: postMobile, path: '/api/mobile/v1/chat', text: 'And today?', spoken: true },
])('only forwards the original F5 payload through signed-in $path', async (scenario) => {
  const request = new Request(`https://assistant.example${scenario.path}`, {
    method: 'POST',
    body: JSON.stringify({
      ...(scenario.spoken ? { spoken: true } : {}),
      messages: [{ role: 'user', parts: [{ type: 'text', text: scenario.text }] }],
    }),
  });

  session.authenticated = false;
  expect((await scenario.post(request)).status).toBe(401);
  expect(session.handle).not.toHaveBeenCalled();

  session.authenticated = true;
  expect((await scenario.post(request)).status).toBe(200);
  expect(session.handle).toHaveBeenCalledExactlyOnceWith(request);
});
