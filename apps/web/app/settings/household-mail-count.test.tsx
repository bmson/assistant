// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { HouseholdMailCount } from './household-mail-count';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('distinguishes zero, withdrawal, and unavailable sharing in the open Settings view', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ state: 'active', unread: 0, reference: 'mock-count-reference' }),
    )
    .mockResolvedValueOnce(Response.json({ state: 'off' }))
    .mockResolvedValueOnce(Response.json({ state: 'unavailable' }));
  vi.stubGlobal('fetch', fetcher);
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  const click = async () => act(async () => mount.querySelector('button')?.click());
  try {
    await act(async () => root.render(<HouseholdMailCount />));
    expect(fetcher).not.toHaveBeenCalled();
    await click();
    expect(mount.textContent).toContain('0 unread');
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(mount.textContent).toContain('Household mail sharing is off.');
    expect(mount.textContent).not.toContain('0 unread');
    const check = fetcher.mock.calls[1]?.[1];
    expect(check?.body.get('action')).toBe('permission');
    expect(check?.body.get('ref')).toBe('mock-count-reference');
    await click();
    expect(mount.textContent).toContain('Couldn’t verify sharing.');
  } finally {
    await act(async () => root.unmount());
    mount.remove();
  }
});
