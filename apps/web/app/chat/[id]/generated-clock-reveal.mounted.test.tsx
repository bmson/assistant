// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

it.each([
  ['America/Los_Angeles', 'Nov 25, 2026, 11:45 PM GMT-8'],
  ['', 'Time unavailable'],
])('reveals only an owner-local clock for owner zone %s', async (timeZone, expected) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const instant = '2026-11-26T07:45:00Z';
  const card = {
    kind: 'generated-card',
    id: 'private-clock',
    spec: {
      version: 1,
      title: 'Fictional schedule',
      facts: [{ id: 'date', label: 'Private time', value: instant, sensitive: true }],
      blocks: [{ type: 'facts', factIds: ['date'] }],
    },
  };
  try {
    await act(async () => root.render(<ResponseCards cards={[card]} timeZone={timeZone} />));
    expect(container.textContent).not.toContain(instant);
    expect(container.textContent).not.toContain(expected);
    const show = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show private time"]',
    );
    if (!show) throw new Error('Private clock has no reveal control');
    await act(async () => show.click());
    expect(container.querySelector('[role="status"]')?.textContent).toBe(expected);
    expect(container.textContent).not.toContain(instant);
    const hide = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Hide private time"]',
    );
    if (!hide) throw new Error('Private clock has no hide control');
    await act(async () => hide.click());
    expect(container.textContent).not.toContain(expected);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
