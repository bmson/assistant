import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { PrivateFinancialActivity } from './private-financial-activity';

const fixture = vi.hoisted(() => ({
  mode: 'google',
  session: vi.fn(),
  getStore: vi.fn(),
  read: vi.fn(),
}));
vi.mock('@/auth', () => ({
  get authMode() {
    return fixture.mode;
  },
  isAuthed: fixture.session,
}));
vi.mock('@assistant/config', () => ({
  loadConfig: () => ({ OWNER_EMAIL: 'owner@example.test', FIRESTORE_AGENT_ID: 'fixture-owner' }),
}));
vi.mock('@/lib/server', () => ({ getFirestoreInstallationStore: fixture.getStore }));
vi.mock('@assistant/firestore/private-financial-activity', () => ({
  readFirestorePrivateFinancialActivity: fixture.read,
}));

const asOf = new Date('2026-12-11T09:00:00Z');
const render = async () => renderToStaticMarkup(await PrivateFinancialActivity({ asOf }));

beforeEach(() => {
  vi.resetAllMocks();
  fixture.mode = 'google';
  fixture.session.mockResolvedValue({ user: { email: 'owner@example.test' } });
  fixture.getStore.mockReturnValue('fixture-store');
  fixture.read.mockResolvedValue({ status: 'complete', paychecks: 1, charges: 2 });
});

it.each(['dev-bypass', 'disabled'])(
  'hides the section under %s without reading any source',
  async (mode) => {
    fixture.mode = mode;
    expect(await render()).toBe('');
    expect(fixture.session).not.toHaveBeenCalled();
    expect(fixture.getStore).not.toHaveBeenCalled();
    expect(fixture.read).not.toHaveBeenCalled();
  },
);

it.each([null, { user: { email: 'other@example.test' } }])(
  'rejects an absent session or non-owner identity',
  async (session) => {
    fixture.session.mockResolvedValue(session);
    expect(await render()).toBe('');
    expect(fixture.read).not.toHaveBeenCalled();
  },
);

it.each(['google', 'passkey'])('shows totals for a verified %s owner', async (mode) => {
  fixture.mode = mode;
  const html = await render();
  expect(html).toContain('Paychecks · 1');
  expect(html).toContain('Unusual charges · 2');
  expect(html).not.toContain('fixture-owner');
  expect(html).not.toContain('owner@example.test');
  expect(fixture.read).toHaveBeenCalledWith('fixture-store', 'fixture-owner', asOf);
});

it('distinguishes unavailable and incomplete readback from a disabled source', async () => {
  fixture.read.mockResolvedValueOnce({ status: 'off' });
  expect(await render()).toBe('');
  fixture.read.mockResolvedValueOnce({ status: 'unavailable' });
  const unavailable = await render();
  expect(unavailable).toContain('counts are unavailable');
  expect(unavailable).not.toContain('Paychecks ·');
  fixture.read.mockResolvedValueOnce({ status: 'incomplete', paychecks: 0, charges: 1 });
  const partial = await render();
  expect(partial).toContain('Some saved notices could not be verified');
  expect(partial).toContain('Unusual charges · 1');
});
