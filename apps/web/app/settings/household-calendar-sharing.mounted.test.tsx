// @vitest-environment jsdom
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { GET } from '@/app/api/household-calendar-sharing/route';
import { HouseholdCalendarSharing } from './household-calendar-sharing';

const fixture = vi.hoisted(() => ({
  ownerSettings: vi.fn(),
  tomorrowCoverageLink: vi.fn(),
  openConsumer: vi.fn(),
  consumerActive: vi.fn(),
  isAuthed: vi.fn(async () => true),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/auth', () => ({
  authMode: 'passkey',
  isAuthed: fixture.isAuthed,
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
    const view = new DOMParser().parseFromString(await result.text(), 'text/html');
    expect(fixture.openConsumer).not.toHaveBeenCalled();
    expect(view.querySelector('#comparison-rows')?.textContent).toBe('');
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

const comparisonUrl =
  'https://assistant.example.test/api/household-calendar-sharing?view=coverage&ref=coverage.synthetic';
const interval = { start: '2026-11-27T04:05:00Z', end: '2026-11-27T04:45:00Z' };
const busy = {
  comparison: 'work',
  visibility: 'busy',
  timeZone: 'America/Los_Angeles',
  rows: [{ ...interval, title: '<img src=x onerror=alert(1)>' }],
};
const localized = 'Nov 26, 8:05 PM PST to Nov 26, 8:45 PM PST';

it.each(['coverage', 'briefing'] as const)(
  'mounts the standalone %s comparison without intervals or references in the initial HTML',
  async (use) => {
    vi.useFakeTimers();
    fixture.openConsumer.mockReset().mockResolvedValue(busy);
    fixture.consumerActive.mockReset().mockResolvedValue(true);
    const url = new URL(comparisonUrl);
    url.searchParams.set('view', use);
    const initial = await GET(new Request(url));
    expect(initial.headers.get('cache-control')).toBe('no-store');
    expect(initial.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await initial.text();
    for (const withheld of [
      interval.start,
      interval.end,
      localized,
      'coverage.synthetic',
      'onerror=',
    ])
      expect(html).not.toContain(withheld);
    expect(fixture.openConsumer).not.toHaveBeenCalled();
    const dom = new JSDOM(html, {
      url: url.href,
      runScripts: 'outside-only',
      pretendToBeVisual: true,
    });
    const script = dom.window.document.querySelector('script');
    const policy = initial.headers.get('content-security-policy');
    const fetcher = vi.fn((href: URL) => GET(new Request(href.href)));
    dom.window.fetch = fetcher as typeof fetch;
    dom.window.setTimeout = window.setTimeout.bind(window);
    dom.window.clearTimeout = window.clearTimeout.bind(window);
    const rows = () => dom.window.document.querySelector('#comparison-rows')?.textContent;
    const status = () => dom.window.document.querySelector('#comparison-status')?.textContent;
    const flush = () => vi.advanceTimersByTimeAsync(0);
    const show = () => dom.window.document.querySelector('button')?.click();
    try {
      expect(script?.nonce).toBeTruthy();
      expect(policy).toContain(`script-src 'nonce-${script?.nonce}'`);
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("frame-ancestors 'none'");
      expect(policy).toContain("connect-src 'self'");
      expect(policy).not.toContain("'unsafe-inline'");
      dom.window.eval(script?.textContent ?? '');
      await flush();
      expect(rows()).toBe(localized);
      expect(fixture.openConsumer).toHaveBeenCalledExactlyOnceWith(use, 'coverage.synthetic');
      expect(fetcher.mock.calls.map(([href]) => href.searchParams.get('format'))).toEqual([
        'card',
        'permission',
      ]);

      fixture.consumerActive.mockResolvedValueOnce(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(status()).toContain('expired');
      expect(rows()).toBe('');
      expect(fixture.openConsumer).toHaveBeenCalledTimes(1);

      show();
      await flush();
      expect(rows()).toBe(localized);
      Object.defineProperty(dom.window.document, 'hidden', { configurable: true, value: true });
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
      expect(rows()).toBe('');
      Object.defineProperty(dom.window.document, 'hidden', { configurable: true, value: false });
      show();
      await flush();
      expect(rows()).toBe(localized);
      dom.window.dispatchEvent(new dom.window.Event('pagehide'));
      expect(rows()).toBe('');
      show();
      await flush();
      dom.window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', { persisted: true }));
      expect(rows()).toBe('');

      show();
      await flush();
      expect(rows()).toBe(localized);
      fixture.consumerActive.mockImplementationOnce(() => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(rows()).toBe('');
      expect(status()).toContain('Couldn’t verify');
      fixture.openConsumer.mockRejectedValueOnce(new Error('Calendar provider unavailable'));
      show();
      await flush();
      expect(rows()).toBe('');
      expect(status()).toContain('Couldn’t verify');

      const pending = Promise.withResolvers<typeof busy>();
      fixture.openConsumer.mockReturnValueOnce(pending.promise);
      show();
      await flush();
      dom.window.dispatchEvent(new dom.window.Event('pagehide'));
      const requestsWhenHidden = fetcher.mock.calls.length;
      pending.resolve(busy);
      await flush();
      expect(rows()).toBe('');
      expect(fetcher).toHaveBeenCalledTimes(requestsWhenHidden);
    } finally {
      dom.window.dispatchEvent(new dom.window.Event('pagehide'));
      dom.window.close();
      vi.useRealTimers();
    }
  },
);

it('withholds the standalone script from signed-out requests', async () => {
  fixture.isAuthed.mockResolvedValueOnce(false);
  const response = await GET(new Request(comparisonUrl));
  expect(response.status).toBe(401);
  expect(response.headers.get('content-security-policy')).not.toContain('script-src');
  expect(await response.text()).not.toContain('<script');
});
