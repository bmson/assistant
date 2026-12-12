// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  { use: 'agenda', unavailable: false },
  { use: 'briefing', unavailable: false },
  { use: 'briefing', unavailable: true },
] as const)(
  'clears continuously visible and reopened $use rows (unavailable=$unavailable)',
  async ({ use, unavailable }) => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const interval = { start: '2026-11-26T18:00:00Z', end: '2026-11-26T19:00:00Z' };
    const row = use === 'agenda' ? interval : { ...interval, title: 'Synthetic rehearsal' };
    const ref = 'synthetic-reference';
    const card = {
      kind: 'briefing',
      ...(use === 'agenda' ? { presentation: 'calendar-agenda', compactCoverage: 'Today' } : {}),
      lead: 'Your overview',
      sections: [],
      householdCalendarLink: `https://assistant.example.test/api/household-calendar-sharing?view=${use}&ref=${ref}`,
    };
    const fetchLive = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ visibility: use === 'agenda' ? 'busy' : 'titles', rows: [row] }),
      )
      .mockResolvedValueOnce(Response.json({ active: true }))
      .mockImplementationOnce(() =>
        unavailable ? new Promise(() => {}) : Promise.resolve(Response.json({ active: false })),
      )
      .mockResolvedValueOnce(Response.json({ visibility: 'off', rows: [] }))
      .mockResolvedValueOnce(Response.json({ visibility: 'off', rows: [] }));
    vi.stubGlobal('fetch', fetchLive);
    const mount = document.createElement('div');
    document.body.append(mount);
    const root = createRoot(mount);
    const render = () => <ResponseCards cards={[card]} timeZone="America/Los_Angeles" />;
    const toggle = async () => {
      const button = mount.querySelector('button');
      if (!button) throw new Error('Expected a shared Calendar disclosure.');
      await act(async () => button.click());
    };
    try {
      await act(async () => root.render(render()));
      expect(mount.textContent).toContain('Your overview');
      expect(fetchLive).not.toHaveBeenCalled();
      await toggle();
      const rows = () => mount.querySelector('[aria-label="Shared calendar"]')?.textContent;
      expect(rows()).toContain(use === 'agenda' ? 'Busy' : 'Synthetic rehearsal');
      expect(rows()).toContain('10:00 AM–11:00 AM');
      expect(fetchLive).toHaveBeenCalledWith(
        `/api/household-calendar-sharing?view=${use}&ref=${ref}&format=card`,
        expect.objectContaining({ cache: 'no-store' }),
      );

      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(rows()).toBeDefined();
      expect(fetchLive).toHaveBeenLastCalledWith(
        `/api/household-calendar-sharing?view=${use}&ref=${ref}&format=permission`,
        expect.objectContaining({ cache: 'no-store' }),
      );
      await act(async () => vi.advanceTimersByTimeAsync(unavailable ? 15_000 : 10_000));
      expect(rows()).toBeUndefined();
      expect(mount.textContent).toContain(
        unavailable ? 'Could not verify calendar sharing.' : 'Sharing is off.',
      );
      expect(
        fetchLive.mock.calls.filter(([url]) => String(url).endsWith('format=card')),
      ).toHaveLength(1);

      // Simulate returning to stored chat history after the adult withdraws.
      await act(async () => window.dispatchEvent(new Event('pagehide')));
      expect(rows()).toBeUndefined();
      await toggle();
      expect(mount.textContent).toContain('Sharing is off.');
      expect(rows()).toBeUndefined();
      await act(async () => root.render(null));
      await act(async () => root.render(render()));
      await toggle();
      expect(mount.textContent).toContain('Sharing is off.');
      expect(rows()).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      mount.remove();
    }
  },
);
