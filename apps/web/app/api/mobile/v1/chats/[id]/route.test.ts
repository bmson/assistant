import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  owner: vi.fn(),
  deliveryNotice: vi.fn(),
  chat: vi.fn(),
}));
vi.mock('@/lib/server', () => ({
  getChatApplication: () => ({ getChatConversation: mocks.chat }),
  readOrDecideDeliveryNotice: mocks.deliveryNotice,
}));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: mocks.auth,
  mobileJson: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  mobileUnauthorized: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
  resolveAuthenticatedInstallationOwner: mocks.owner,
}));

import { GET } from './route';

const id = '11111111-1111-1111-1111-111111111111';
const ownerId = '22222222-2222-2222-2222-222222222222';
const messageId = 'briefing:33333333-3333-3333-3333-333333333333';
const shipmentCardId = 'delivery-today:gmail:fictional';
const get = (query: Record<string, string> = {}) =>
  GET(new Request(`https://example.test/api/mobile/v1/chats/${id}?${new URLSearchParams(query)}`), {
    params: Promise.resolve({ id }),
  });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue(true);
  mocks.owner.mockResolvedValue({ ok: true, ownerId });
  mocks.deliveryNotice.mockResolvedValue({ status: 'active' });
  mocks.chat.mockResolvedValue({ conversation: { id }, messages: [] });
});

describe('mobile shipment notification Open', () => {
  it('checks the authenticated exact card read before requesting the saved chat', async () => {
    const response = await get({ messageId, shipmentCardId });
    expect(response.status).toBe(200);
    expect(mocks.deliveryNotice).toHaveBeenCalledWith({
      agentId: ownerId,
      conversationId: id,
      messageId,
      cardId: shipmentCardId,
    });
    expect(mocks.chat).toHaveBeenCalledWith(id, { messageId, shipmentCardId });
    expect(await response.json()).toMatchObject({ notificationShipmentCardId: shipmentCardId });
  });

  it.each([null, { status: 'past' }])(
    'does not open a withdrawn or past card (%j)',
    async (state) => {
      mocks.deliveryNotice.mockResolvedValue(state);
      expect((await get({ messageId, shipmentCardId })).status).toBe(404);
      expect(mocks.chat).not.toHaveBeenCalled();
    },
  );

  it('rejects an unsafe target before any saved reads', async () => {
    expect((await get({ messageId, shipmentCardId: '../another-card' })).status).toBe(400);
    expect(mocks.owner).not.toHaveBeenCalled();
    expect(mocks.deliveryNotice).not.toHaveBeenCalled();
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it('requires authentication before resolving any target', async () => {
    mocks.auth.mockResolvedValue(false);
    expect((await get({ messageId, shipmentCardId })).status).toBe(401);
    expect(mocks.owner).not.toHaveBeenCalled();
    expect(mocks.deliveryNotice).not.toHaveBeenCalled();
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it('loads a generic conversation or Pulse message without the shipment gate', async () => {
    expect((await get()).status).toBe(200);
    expect((await get({ messageId: messageId.slice('briefing:'.length) })).status).toBe(200);
    expect((await get({ messageId })).status).toBe(400);
    expect(mocks.deliveryNotice).not.toHaveBeenCalled();
    expect(mocks.chat).toHaveBeenCalledTimes(2);
  });
});
