import { beforeEach, expect, it, vi } from 'vitest';
import { mobileDailyAlertLimit } from '@/lib/server';
import { GET, PATCH } from './route';

vi.mock('@/lib/server', () => ({ mobileDailyAlertLimit: vi.fn() }));
vi.mock('@/auth', () => ({ isAuthed: vi.fn() }));
const auth = vi.hoisted(() => ({ bearer: vi.fn(), owner: vi.fn() }));
vi.mock('@/mobile-auth', async (original) => ({
  ...(await original<typeof import('@/mobile-auth')>()),
  authenticateMobileBearer: auth.bearer,
  resolveMobileOwner: auth.owner,
}));

const route = 'https://assistant.example.test/api/mobile/v1/settings/daily-alert-limit';
const request = () => new Request(route);
const patch = (body: Record<string, unknown>) =>
  new Request(route, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
const timezone = 'America/Los_Angeles';

beforeEach(() => {
  vi.resetAllMocks();
  auth.bearer.mockResolvedValue({ kind: 'configured_installation_bearer' });
  auth.owner.mockResolvedValue({ ok: true, ownerId: 'synthetic-owner' });
});

it('requires a bearer before resolving the owner or reading and writing preferences', async () => {
  auth.bearer.mockResolvedValue(null);
  expect((await GET(request())).status).toBe(401);
  expect((await PATCH(patch({ ambientDailyCap: null }))).status).toBe(401);
  expect(auth.owner).not.toHaveBeenCalled();
  expect(mobileDailyAlertLimit).not.toHaveBeenCalled();
});

it('distinguishes an unavailable read, a legacy zero and no custom limit', async () => {
  vi.mocked(mobileDailyAlertLimit)
    .mockRejectedValueOnce(new Error('synthetic read error'))
    .mockResolvedValueOnce({ timezone, ambientDailyCap: 0 })
    .mockResolvedValueOnce({ timezone, ambientDailyCap: null });
  expect((await GET(request())).status).toBe(503);
  expect(await (await GET(request())).json()).toEqual({ timezone, ambientDailyCap: 0 });
  expect(await (await GET(request())).json()).toEqual({ timezone, ambientDailyCap: null });
});

it.each([
  {},
  { ambientDailyCap: 0 },
  { ambientDailyCap: -1 },
  { ambientDailyCap: 101 },
  { ambientDailyCap: '1' },
  { ambientDailyCap: 1.5 },
  { ambientDailyCap: 1, quietStartMin: null },
])('rejects unsupported mutations without touching preferences %j', async (body) => {
  expect((await PATCH(patch(body))).status).toBe(400);
  expect(mobileDailyAlertLimit).not.toHaveBeenCalled();
});

it('returns stored values after an unconfirmed save, deliberate retry and removal', async () => {
  vi.mocked(mobileDailyAlertLimit)
    .mockRejectedValueOnce(new Error('synthetic write error'))
    .mockResolvedValueOnce({ timezone, ambientDailyCap: 100 })
    .mockResolvedValueOnce({ timezone, ambientDailyCap: null });
  expect((await PATCH(patch({ ambientDailyCap: 100 }))).status).toBe(503);
  expect(await (await PATCH(patch({ ambientDailyCap: 100 }))).json()).toEqual({
    timezone,
    ambientDailyCap: 100,
  });
  expect(await (await PATCH(patch({ ambientDailyCap: null }))).json()).toEqual({
    timezone,
    ambientDailyCap: null,
  });
  expect(mobileDailyAlertLimit).toHaveBeenNthCalledWith(2, 'synthetic-owner', 100);
  expect(mobileDailyAlertLimit).toHaveBeenNthCalledWith(3, 'synthetic-owner', null);
});
