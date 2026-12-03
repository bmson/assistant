import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ authed: vi.fn(), conversation: vi.fn() }));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: mocks.authed,
  mobileJson: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  mobileUnauthorized: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
}));
vi.mock('@/lib/server', () => ({
  getChatApplication: () => ({ getChatConversation: mocks.conversation }),
}));
vi.mock('@/lib/mobile-card-capabilities', () => ({
  projectMobileCardCapabilities: (conversation: unknown) => conversation,
}));

import { GET } from './route';

const chat = '22222222-2222-4222-8222-222222222222';
const owner = '33333333-3333-4333-8333-333333333333';
const message = '44444444-4444-4444-8444-444444444444';

function open(parameters: Record<string, string>) {
  const url = new URL(`https://example.test/api/mobile/v1/chats/${chat}`);
  url.search = new URLSearchParams(parameters).toString();
  return GET(new Request(url), { params: Promise.resolve({ id: chat }) });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.authed.mockResolvedValue(true);
});

describe('opening a saved morning briefing', () => {
  it.each([message, `briefing:${message}`])(
    'passes the exact authenticated tuple %s',
    async (messageId) => {
      mocks.conversation.mockResolvedValue({ notificationMessageId: messageId });
      const response = await open({ agentId: owner, messageId, messageKind: 'briefing' });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ notificationMessageId: messageId });
      expect(mocks.conversation).toHaveBeenCalledWith(chat, {
        savedMessageTarget: { kind: 'briefing', agentId: owner, conversationId: chat, messageId },
      });
    },
  );

  it('accepts UUID reminder targets and reserves the briefing prefix for briefings', async () => {
    mocks.conversation.mockResolvedValue({ notificationMessageId: message });
    expect(
      (await open({ agentId: owner, messageId: message, messageKind: 'reminder' })).status,
    ).toBe(200);
    expect(mocks.conversation).toHaveBeenCalledWith(chat, {
      savedMessageTarget: {
        kind: 'reminder',
        agentId: owner,
        conversationId: chat,
        messageId: message,
      },
    });
    expect(
      (await open({ agentId: owner, messageId: `briefing:${message}`, messageKind: 'reminder' }))
        .status,
    ).toBe(400);
    expect(mocks.conversation).toHaveBeenCalledOnce();
  });

  it('rejects unauthenticated and incomplete exact requests', async () => {
    mocks.authed.mockResolvedValueOnce(false);
    expect(
      (await open({ messageKind: 'briefing', messageId: message, agentId: owner })).status,
    ).toBe(401);
    expect((await open({ messageId: message, messageKind: 'briefing' })).status).toBe(400);
    expect((await open({ messageId: `briefing:${message}` })).status).toBe(400);
    expect(
      (await open({ agentId: owner, messageKind: 'briefing', messageId: '../briefing' })).status,
    ).toBe(400);
    expect(mocks.conversation).not.toHaveBeenCalled();
  });

  it('returns unavailable for an exact miss and preserves older destinations', async () => {
    mocks.conversation.mockResolvedValueOnce(null).mockResolvedValue({ messages: [] });
    expect(
      (await open({ messageKind: 'briefing', messageId: message, agentId: owner })).status,
    ).toBe(404);
    expect(mocks.conversation).toHaveBeenCalledTimes(1);
    expect((await open({ messageId: message })).status).toBe(200);
    expect(mocks.conversation).toHaveBeenLastCalledWith(chat, { messageId: message });
    expect((await open({})).status).toBe(200);
    expect(mocks.conversation).toHaveBeenLastCalledWith(chat, {});
  });
});
