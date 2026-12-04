import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  owner: vi.fn(),
  occurrence: vi.fn(),
  deliveryNotice: vi.fn(),
  chat: vi.fn(),
}));
vi.mock('@/lib/server', () => ({
  getChatApplication: () => ({ getChatConversation: mocks.chat }),
  readOrDecideDeliveryNotice: mocks.deliveryNotice,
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
const shipmentMessageId = 'briefing:33333333-3333-3333-3333-333333333333';
const shipmentCardId = 'delivery-today:gmail:fictional';
const get = (query: Record<string, string> = {}) =>
  GET(new Request(`https://example.test/api/mobile/v1/chats/${id}?${new URLSearchParams(query)}`), {
    params: Promise.resolve({ id }),
  });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue(true);
  mocks.owner.mockResolvedValue({ ok: true, ownerId });
  mocks.occurrence.mockResolvedValue(true);
  mocks.deliveryNotice.mockResolvedValue({ status: 'active' });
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

const message = '44444444-4444-4444-8444-444444444444';

function openSaved(parameters: Record<string, string>) {
  const url = new URL(`https://example.test/api/mobile/v1/chats/${id}`);
  url.search = new URLSearchParams(parameters).toString();
  return GET(new Request(url), { params: Promise.resolve({ id: id }) });
}

describe('opening a saved morning briefing', () => {
  it.each([message, `briefing:${message}`])(
    'passes the exact authenticated tuple %s',
    async (messageId) => {
      mocks.chat.mockResolvedValue({ notificationMessageId: messageId });
      const response = await openSaved({ agentId: ownerId, messageId, messageKind: 'briefing' });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ notificationMessageId: messageId });
      expect(mocks.chat).toHaveBeenCalledWith(id, {
        savedMessageTarget: { kind: 'briefing', agentId: ownerId, conversationId: id, messageId },
      });
    },
  );

  it('accepts UUID reminder targets and reserves the briefing prefix for briefings', async () => {
    mocks.chat.mockResolvedValue({ notificationMessageId: message });
    expect(
      (await openSaved({ agentId: ownerId, messageId: message, messageKind: 'reminder' })).status,
    ).toBe(200);
    expect(mocks.chat).toHaveBeenCalledWith(id, {
      savedMessageTarget: {
        kind: 'reminder',
        agentId: ownerId,
        conversationId: id,
        messageId: message,
      },
    });
    expect(
      (
        await openSaved({
          agentId: ownerId,
          messageId: `briefing:${message}`,
          messageKind: 'reminder',
        })
      ).status,
    ).toBe(400);
    expect(mocks.chat).toHaveBeenCalledOnce();
  });

  it('rejects unauthenticated and incomplete exact requests', async () => {
    mocks.auth.mockResolvedValueOnce(false);
    expect(
      (await openSaved({ messageKind: 'briefing', messageId: message, agentId: ownerId })).status,
    ).toBe(401);
    expect((await openSaved({ messageId: message, messageKind: 'briefing' })).status).toBe(400);
    expect((await openSaved({ messageId: `briefing:${message}` })).status).toBe(400);
    expect(
      (await openSaved({ agentId: ownerId, messageKind: 'briefing', messageId: '../briefing' }))
        .status,
    ).toBe(400);
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it('returns unavailable for an exact miss and preserves older destinations', async () => {
    mocks.chat.mockResolvedValueOnce(null).mockResolvedValue({ messages: [] });
    expect(
      (await openSaved({ messageKind: 'briefing', messageId: message, agentId: ownerId })).status,
    ).toBe(404);
    expect(mocks.chat).toHaveBeenCalledTimes(1);
    expect((await openSaved({ messageId: message })).status).toBe(200);
    expect(mocks.chat).toHaveBeenLastCalledWith(id, { messageId: message });
    expect((await openSaved({})).status).toBe(200);
    expect(mocks.chat).toHaveBeenLastCalledWith(id, {});
  });
});

describe('mobile shipment notification Open', () => {
  it('checks the authenticated exact card read before requesting the saved chat', async () => {
    const response = await get({ messageId: shipmentMessageId, shipmentCardId });
    expect(response.status).toBe(200);
    expect(mocks.deliveryNotice).toHaveBeenCalledWith({
      agentId: ownerId,
      conversationId: id,
      messageId: shipmentMessageId,
      cardId: shipmentCardId,
    });
    expect(mocks.chat).toHaveBeenCalledWith(id, { messageId: shipmentMessageId, shipmentCardId });
    expect(await response.json()).toMatchObject({ notificationShipmentCardId: shipmentCardId });
  });

  it.each([null, { status: 'past' }])(
    'does not open a withdrawn or past card (%j)',
    async (state) => {
      mocks.deliveryNotice.mockResolvedValue(state);
      expect((await get({ messageId: shipmentMessageId, shipmentCardId })).status).toBe(404);
      expect(mocks.chat).not.toHaveBeenCalled();
    },
  );

  it('rejects an unsafe target before any saved reads', async () => {
    expect(
      (await get({ messageId: shipmentMessageId, shipmentCardId: '../another-card' })).status,
    ).toBe(400);
    expect(mocks.owner).not.toHaveBeenCalled();
    expect(mocks.deliveryNotice).not.toHaveBeenCalled();
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it('requires authentication before resolving any target', async () => {
    mocks.auth.mockResolvedValue(false);
    expect((await get({ messageId: shipmentMessageId, shipmentCardId })).status).toBe(401);
    expect(mocks.owner).not.toHaveBeenCalled();
    expect(mocks.deliveryNotice).not.toHaveBeenCalled();
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it('loads a generic conversation or Pulse message without the shipment gate', async () => {
    expect((await get()).status).toBe(200);
    expect((await get({ messageId: shipmentMessageId.slice('briefing:'.length) })).status).toBe(
      200,
    );
    expect((await get({ messageId: shipmentMessageId })).status).toBe(400);
    expect(mocks.deliveryNotice).not.toHaveBeenCalled();
    expect(mocks.chat).toHaveBeenCalledTimes(2);
  });
});
