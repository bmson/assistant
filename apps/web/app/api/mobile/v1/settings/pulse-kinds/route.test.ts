import { beforeEach, expect, it, vi } from 'vitest';
import { mobilePulseKindSettings } from '@/lib/server';
import { GET, PATCH } from './route';

vi.mock('@/lib/server', () => ({ mobilePulseKindSettings: vi.fn() }));
vi.mock('@/auth', () => ({ isAuthed: vi.fn() }));
const auth = vi.hoisted(() => ({ bearer: vi.fn(), owner: vi.fn() }));
vi.mock('@/mobile-auth', async (original) => ({
  ...(await original<typeof import('@/mobile-auth')>()),
  authenticateMobileBearer: auth.bearer,
  resolveMobileOwner: auth.owner,
}));

const route = 'https://assistant.example.test/api/mobile/v1/settings/pulse-kinds';

const patch = (body: Record<string, unknown>) =>
  new Request(route, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.resetAllMocks();
  auth.bearer.mockResolvedValue({ kind: 'configured_installation_bearer' });
  auth.owner.mockResolvedValue({ ok: true, ownerId: 'synthetic-owner' });
});

it('requires the native bearer and resolved installation owner', async () => {
  auth.bearer.mockResolvedValueOnce(null);
  expect((await GET(new Request(route))).status).toBe(401);
  expect(auth.owner).not.toHaveBeenCalled();
  auth.owner.mockResolvedValueOnce({ ok: false });
  expect((await PATCH(patch({ changes: { 'mail-action': false } }))).status).toBe(503);
  expect(mobilePulseKindSettings).not.toHaveBeenCalled();
});

it.each([
  {},
  { changes: {} },
  { changes: [] },
  { changes: { 'mail-action': 'false' } },
  { changes: { 'mail-action': false, 'synthetic-future-kind': true } },
  { changes: { 'watchdog-outage': false } },
  { changes: { 'mail-action': false }, ambientDailyCap: 1 },
])('rejects an invalid, unknown or out-of-scope patch %j', async (body) => {
  expect((await PATCH(patch(body))).status).toBe(400);
  expect(mobilePulseKindSettings).not.toHaveBeenCalled();
});

it('returns canonical sparse-choice results and exposes read or save errors', async () => {
  const kinds = [{ id: 'mail-action' as const, title: 'Ordinary mail follow-ups', enabled: false }];
  const changes = { 'mail-action': false };
  vi.mocked(mobilePulseKindSettings)
    .mockRejectedValueOnce(new Error('synthetic read error'))
    .mockRejectedValueOnce(new Error('synthetic write error'))
    .mockResolvedValueOnce({ kinds });
  expect((await GET(new Request(route))).status).toBe(503);
  expect((await PATCH(patch({ changes }))).status).toBe(503);
  expect(await (await PATCH(patch({ changes }))).json()).toEqual({ kinds });
  expect(mobilePulseKindSettings).toHaveBeenNthCalledWith(3, 'synthetic-owner', changes);
});
