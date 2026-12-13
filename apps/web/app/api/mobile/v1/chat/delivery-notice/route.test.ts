import { beforeEach, expect, it, vi } from 'vitest';
import { GET, POST } from './route';

const { authed, bill, shipment } = vi.hoisted(() => ({
  authed: vi.fn(),
  bill: vi.fn(),
  shipment: vi.fn(),
}));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: authed,
  resolveAuthenticatedInstallationOwner: async () => ({ ok: true, ownerId: 'owner' }),
  mobileJson: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  mobileUnauthorized: () => new Response(null, { status: 401 }),
}));
vi.mock('@/lib/bill-notice', () => ({ readOrSnoozeBillNotice: bill }));
vi.mock('@/lib/server', () => ({ readOrDecideDeliveryNotice: shipment }));

const invoice = {
  conversationId: '00000000-0000-4000-8000-000000000001',
  messageId: '00000000-0000-4000-8000-000000000002',
  cardId: `bill-due:${'a'.repeat(64)}`,
};
const delivery = {
  ...invoice,
  messageId: `briefing:${invoice.messageId}`,
  cardId: 'delivery-today:gmail:synthetic-shipment',
};
const choice = { expectedVersion: 2, operationId: '00000000-0000-4000-8000-000000000003' };
const url = (scope: typeof invoice) =>
  `http://localhost/api/mobile/v1/chat/delivery-notice?${new URLSearchParams(scope)}`;
const post = (scope: typeof invoice, decision: string) =>
  new Request(url(scope), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...choice, decision }),
  });

beforeEach(() => {
  vi.resetAllMocks();
  authed.mockResolvedValue(true);
});

it('maps the canonical invoice receipt for the mobile card and retains the early remaining time', async () => {
  const receipt = { ...choice, snoozedUntil: '2037-05-03T13:00:00.000Z' };
  const canonical = { status: 'snoozed', version: 3, remainingMs: 2000, receipt };
  bill.mockResolvedValue(canonical);
  const response = await POST(post(invoice, 'snooze'));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    ...canonical,
    operationId: choice.operationId,
    snoozedUntil: receipt.snoozedUntil,
    canSnooze: false,
  });
  expect(bill).toHaveBeenCalledWith('owner', invoice, choice);
  const readback = await GET(new Request(url(invoice)));
  expect(readback.status).toBe(200);
  expect(bill).toHaveBeenLastCalledWith('owner', invoice, undefined);
  expect(shipment).not.toHaveBeenCalled();
});

it('rejects an unauthenticated request or an invoice Done and declines unavailable invoices', async () => {
  authed.mockResolvedValueOnce(false);
  expect((await POST(post(invoice, 'snooze'))).status).toBe(401);
  expect((await POST(post(invoice, 'done'))).status).toBe(400);
  expect(bill).not.toHaveBeenCalled();
  bill.mockResolvedValue(null);
  expect((await GET(new Request(url(invoice)))).status).toBe(404);
});

it('continues dispatching shipment Done with its existing target and result', async () => {
  const canonical = { status: 'done', version: 3, timeZone: 'UTC', canSnooze: false };
  shipment.mockResolvedValue(canonical);
  expect(await (await POST(post(delivery, 'done'))).json()).toEqual(canonical);
  expect(shipment).toHaveBeenCalledWith({
    agentId: 'owner',
    ...delivery,
    choice: { ...choice, decision: 'done' },
  });
  expect(bill).not.toHaveBeenCalled();
});
