import { beforeEach, expect, it, vi } from 'vitest';
import { GET, POST } from './route';

const { authed, owner, saved, config } = vi.hoisted(() => ({
  authed: vi.fn(),
  owner: vi.fn(),
  saved: vi.fn(),
  config: vi.fn(),
}));
vi.mock('@assistant/config', () => ({ loadConfig: config }));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: authed,
  resolveAuthenticatedInstallationOwner: owner,
  mobileJson: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  mobileUnauthorized: () => new Response(null, { status: 401 }),
}));
vi.mock('@/lib/server', () => ({ savedCommitmentCard: saved }));

const target = {
  agentId: 'owner',
  conversationId: '00000000-0000-4000-8000-000000000001',
  messageId: 'briefing:00000000-0000-4000-8000-000000000002',
  cardId: 'morning-commitment:00000000-0000-4000-8000-000000000003:2124990000000',
};
const { agentId: _owner, ...query } = target;
const url = `http://localhost/api/mobile/v1/chat/commitment-card?${new URLSearchParams(query)}`;
const post = (payload = {}) =>
  new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

beforeEach(() => {
  vi.resetAllMocks();
  authed.mockResolvedValue(true);
  owner.mockResolvedValue({ ok: true, ownerId: 'owner' });
  config.mockReturnValue({ PERSISTENCE_DRIVER: 'firestore' });
});

it('returns current state and forwards only the authenticated exact card and action', async () => {
  const active = { status: 'active', canSnooze: true };
  const receipt = { status: 'snoozed', snoozedUntil: '2037-05-03T13:00:00.000Z' };
  const snoozed = { status: 'snoozed', canDone: true, receipt };
  const done = { status: 'done', receipt: { status: 'resolved' } };
  saved
    .mockResolvedValueOnce(active)
    .mockResolvedValueOnce(snoozed)
    .mockResolvedValueOnce(done)
    .mockResolvedValueOnce({ ...done, operationReceipt: receipt })
    .mockResolvedValueOnce(done);
  expect(await (await GET(new Request(url))).json()).toEqual(active);
  expect(await (await POST(post({ action: 'snooze' }))).json()).toEqual(snoozed);
  expect(await (await POST(post())).json()).toEqual(done);
  expect(await (await POST(post({ action: 'snooze' }))).json()).toEqual({
    ...done,
    operationReceipt: receipt,
  });
  expect(await (await GET(new Request(url))).json()).toEqual(done);
  expect(saved.mock.calls).toEqual([
    [target, undefined],
    [target, 'snooze'],
    [target, 'done'],
    [target, 'snooze'],
    [target, undefined],
  ]);
});

it('withholds a decision for invalid targets, missing authority, or paused writes', async () => {
  authed.mockResolvedValueOnce(false);
  expect((await POST(post())).status).toBe(401);
  expect((await POST(post({ expectedUpdatedAt: '2037-05-02T19:00:00.000Z' }))).status).toBe(400);
  expect((await POST(post({ action: 'reschedule' }))).status).toBe(400);
  const invalid = new URL(url);
  invalid.searchParams.set('cardId', 'bill-due:wrong-family');
  expect((await GET(new Request(invalid))).status).toBe(400);
  owner.mockResolvedValueOnce({ ok: false });
  expect((await GET(new Request(url))).status).toBe(503);
  config.mockReturnValueOnce({ PERSISTENCE_DRIVER: 'firestore', RESTORE_REHEARSAL: true });
  expect((await POST(post())).status).toBe(503);
  expect(saved).not.toHaveBeenCalled();
  saved.mockResolvedValue(null);
  expect((await POST(post())).status).toBe(404);
  expect((await GET(new Request(url))).status).toBe(404);
});
