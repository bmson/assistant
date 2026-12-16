// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import CardsPage from './page';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  read: vi.fn(),
  rate: vi.fn(),
  dismiss: vi.fn(),
  refresh: vi.fn(),
  store: vi.fn(),
  renderCard: vi.fn(() => null),
}));
vi.mock('@/auth', () => ({ requireOwner: async () => {} }));
vi.mock('@/lib/server', () => ({
  getAgentIdentity: async () => ({ id: 'owner' }),
  getAgentTimezone: async () => 'UTC',
  getGeneratedCards: () => ({}),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock('@/lib/saved-card-ratings', () => ({ savedCardRatingStore: mocks.store }));
vi.mock('@assistant/firestore', () => ({ firestoreGeneratedMailCardRatings: mocks.read }));
vi.mock('@assistant/application/cards', () => ({ listSavedCards: mocks.list }));
vi.mock('@/app/chat/[id]/response-card', () => ({ ResponseCards: mocks.renderCard }));
vi.mock('./actions', () => ({
  rateSavedCardInline: mocks.rate,
  dismissCard: mocks.dismiss,
  refreshSavedCardInline: vi.fn(),
}));

const target = {
  cardId: '11111111-2222-4333-8444-555555555555',
  revisionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
};
const card = {
  id: target.cardId,
  revisionId: target.revisionId,
  status: 'active',
  updatedAt: new Date(),
};
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  root = createRoot(container);
  mocks.store.mockReturnValue('store');
  mocks.list.mockResolvedValue([card]);
  mocks.read.mockResolvedValue([{ ...target, verdict: null }]);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function load() {
  const page = await CardsPage();
  await act(async () => root.render(page));
}
function button(label: string) {
  const found = [...container.querySelectorAll('button')].find(
    (element) => element.textContent === label,
  );
  if (!found) throw new Error(`Missing ${label}`);
  return found;
}

it('shows an active exact match, switches a saved vote, and reopens it separately from Dismiss', async () => {
  await load();
  expect(mocks.read).toHaveBeenCalledWith('store', 'owner', [target]);
  expect(button('Useful').closest('form')).toBeNull();
  expect(button('Dismiss').closest('form')).toBeTruthy();
  expect(button('Useful').getAttribute('aria-pressed')).toBe('false');
  mocks.rate.mockResolvedValueOnce('useful');
  await act(async () => button('Useful').click());
  expect(mocks.rate).toHaveBeenCalledWith({ ...target, verdict: 'useful' });
  expect(button('Useful').getAttribute('aria-pressed')).toBe('true');
  mocks.rate.mockResolvedValueOnce('not_useful');
  await act(async () => button('Not useful').click());
  expect(mocks.rate).toHaveBeenLastCalledWith({ ...target, verdict: 'not_useful' });
  expect(button('Useful').getAttribute('aria-pressed')).toBe('false');
  expect(button('Not useful').getAttribute('aria-pressed')).toBe('true');
  await act(async () => root.render(null));
  mocks.read.mockResolvedValueOnce([{ ...target, verdict: 'not_useful' }]);
  await load();
  expect(button('Not useful').getAttribute('aria-pressed')).toBe('true');
  expect(mocks.dismiss).not.toHaveBeenCalled();
});

it('withholds controls for missing, ambiguous, changed or inactive revisions and unsupported stores', async () => {
  const row = { ...target, verdict: 'useful' };
  for (const rows of [
    [],
    [row, row],
    [{ ...row, revisionId: 'old' }],
    [{ ...row, cardId: 'other' }],
  ]) {
    mocks.read.mockResolvedValueOnce(rows);
    await load();
    expect(container.querySelector('fieldset')).toBeNull();
  }
  mocks.read.mockClear();
  mocks.list.mockResolvedValueOnce([{ ...card, status: 'expired' }]);
  await load();
  expect(container.querySelector('fieldset')).toBeNull();
  mocks.store.mockReturnValueOnce(null);
  await load();
  expect(mocks.read).not.toHaveBeenCalled();
  expect(container.querySelector('fieldset')).toBeNull();
});

it('retains the card on lookup failure and only shows confirmed votes after retry', async () => {
  mocks.read.mockRejectedValueOnce(new Error('private read failure'));
  await load();
  expect(button('Dismiss')).toBeTruthy();
  expect(container.querySelector('fieldset')).toBeNull();
  await act(async () => button('Retry ratings').click());
  expect(mocks.refresh).toHaveBeenCalledOnce();
  await load();
  mocks.rate.mockRejectedValueOnce(new Error('private write failure'));
  await act(async () => button('Useful').click());
  expect(button('Useful').getAttribute('aria-pressed')).toBe('false');
  expect(container.querySelector('[role=alert]')?.textContent).toContain('retry');
  expect(container.textContent).not.toContain('private');
  mocks.rate.mockResolvedValueOnce(null);
  await act(async () => button('Useful').click());
  expect(container.querySelector('fieldset')).toBeNull();
  expect(button('Reload cards')).toBeTruthy();
  expect(button('Dismiss')).toBeTruthy();
});
