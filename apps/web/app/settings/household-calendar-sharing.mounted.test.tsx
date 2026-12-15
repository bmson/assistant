// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { GET } from '@/app/api/household-calendar-sharing/route';
import { HouseholdCalendarSharing } from './household-calendar-sharing';

const fixture = vi.hoisted(() => ({
  ownerSettings: vi.fn(),
  tomorrowCoverageLink: vi.fn(),
  openConsumer: vi.fn(),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/auth', () => ({
  authMode: 'passkey',
  isAuthed: async () => true,
  requireOwner: vi.fn(),
}));
vi.mock('@/lib/server', () => ({
  householdCalendarConsentRuntime: async () => fixture,
  getAgentTimezone: async () => 'America/Los_Angeles',
}));

it('opens the private comparison only on request and drops stale links on failure or withdrawal', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const href =
    'https://assistant.example.test/api/household-calendar-sharing?view=coverage&ref=coverage.synthetic';
  fixture.ownerSettings.mockResolvedValue({
    coverage: { label: 'Shared schedule', visibility: 'busy' },
  });
  fixture.tomorrowCoverageLink
    .mockResolvedValueOnce({ day: '2026-11-26', href })
    .mockRejectedValueOnce(new Error('Selection unavailable'));
  fixture.openConsumer.mockResolvedValue({
    comparison: 'work',
    visibility: 'busy',
    timeZone: 'America/Los_Angeles',
    rows: [{ start: '2026-11-27T04:05:00Z', end: '2026-11-27T04:45:00Z' }],
  });
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  const openSettings = () => act(async () => root.render(await HouseholdCalendarSharing()));
  try {
    await openSettings();
    const link = mount.querySelector<HTMLAnchorElement>('a[href*="view=coverage"]');
    if (!link) throw new Error('Expected comparison link');
    expect(link.textContent).toBe('Compare busy times for 2026-11-26');
    expect(fixture.tomorrowCoverageLink).toHaveBeenCalledWith('America/Los_Angeles');
    expect(fixture.openConsumer).not.toHaveBeenCalled();
    const clicked = Promise.withResolvers<Response>();
    link.addEventListener(
      'click',
      (event) => {
        event.preventDefault();
        clicked.resolve(GET(new Request(link.href)));
      },
      { once: true },
    );
    link.click();
    const result = await clicked.promise;
    expect(result.status).toBe(200);
    expect(fixture.openConsumer).toHaveBeenCalledExactlyOnceWith('coverage', 'coverage.synthetic');
    const view = new DOMParser().parseFromString(await result.text(), 'text/html');
    expect(view.querySelector('li')?.textContent).toBe(
      'Nov 26, 8:05 PM PST to Nov 26, 8:45 PM PST',
    );
    await openSettings();
    expect(mount.textContent).toContain('Couldn’t check calendar access');
    expect(mount.querySelector('a[href*="view=coverage"]')).toBeNull();
    fixture.ownerSettings.mockResolvedValueOnce({ coverage: null });
    await openSettings();
    expect(mount.textContent).toContain('Caregiver coverage · Off');
    expect(mount.querySelector('a[href*="view=coverage"]')).toBeNull();
    expect(fixture.tomorrowCoverageLink).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    mount.remove();
    vi.unstubAllGlobals();
  }
});
