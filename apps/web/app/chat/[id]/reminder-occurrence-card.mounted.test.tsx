// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { pulseCardRatingAction } from '../pulse-rating-actions';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

it.each([
  { status: 'open', title: 'recovers the saved wake and completes the original occurrence' },
  { status: 'done-only', title: 'completes and reopens the fired follow-up without Snooze' },
] as const)('$title', async ({ status }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const conversationId = '00000000-0000-4000-8000-000000000001';
  const messageId = '00000000-0000-4000-8000-000000000002';
  const cardId = 'reminder-fired:00000000-0000-4000-8000-000000000003';
  const identity = { conversationId, messageId, cardId };
  const rating = vi.mocked(pulseCardRatingAction);
  rating.mockReset();
  rating.mockResolvedValue({ receipt: { revision: 0, verdict: null }, conflict: false });
  const wakeAt = '2026-11-01T09:15:00.000Z';
  let state: 'open' | 'done-only' | 'snoozed' | 'done' = status;
  const action = vi.fn(async (url: string, init?: RequestInit) => {
    const request = new URL(url, 'http://localhost');
    expect(request.pathname).toBe('/api/mobile/v1/chat/reminder-occurrence');
    expect(Object.fromEntries(request.searchParams)).toEqual(identity);
    const decision = init?.method === 'POST' ? JSON.parse(String(init.body)).decision : undefined;
    if (decision === 'snooze') {
      expect(state).toBe('open');
      state = 'snoozed';
      throw new Error('Synthetic lost response');
    }
    if (decision === 'done') state = 'done';
    return Response.json({
      state: state === 'snoozed' ? { status: state, wakeAt } : { status: state },
      writesPaused: false,
      confirmed: Boolean(decision),
    });
  });
  vi.stubGlobal('fetch', action);
  const element = document.createElement('div');
  const root = createRoot(element);
  const buttons = () => [...element.querySelectorAll('button')];
  const button = (label: string) => buttons().find((candidate) => candidate.textContent === label);
  const open = (key: string) =>
    act(async () =>
      root.render(
        <ResponseCards
          key={key}
          conversationId={conversationId}
          messageId={messageId}
          timeZone="America/Los_Angeles"
          cards={[
            {
              kind: 'proactive-alert',
              category: 'commitment',
              id: cardId,
              title: 'Fictional reminder',
              pulseRatingAvailable: true,
            },
            {
              kind: 'proactive-alert',
              category: 'event',
              id: 'other',
              title: 'Neighboring notice',
            },
          ]}
        />,
      ),
    );
  try {
    await open('original');
    expect(rating.mock.calls).toEqual([[identity]]);
    expect(button('Not useful')).toBeDefined();
    const snooze = button('Snooze for 1 hour');
    if (status === 'open') {
      expect(snooze).toBeDefined();
      await act(async () => snooze?.click());
      expect(element.textContent).toContain('Snoozed until');
      expect(element.textContent).toContain('1:15 AM GMT-8');
      expect(button('Snooze for 1 hour')).toBeUndefined();
      await open('reopened');
      expect(element.textContent).toContain('1:15 AM GMT-8');
    } else {
      expect(snooze).toBeUndefined();
    }
    const done = button('Mark done');
    expect(done).toBeDefined();
    await act(async () => done?.click());
    expect(element.querySelector('[role="status"]')?.textContent).toBe('Done.');
    expect(button('Mark done')).toBeUndefined();
    expect(button('Not useful')).toBeDefined();
    expect(element.textContent).toContain('Neighboring notice');
    await open('completed');
    expect(element.querySelector('[role="status"]')?.textContent).toBe('Done.');
    expect(button('Mark done')).toBeUndefined();
    expect(button('Snooze for 1 hour')).toBeUndefined();
    expect(element.textContent).toContain('Neighboring notice');
    const decisions = action.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(decisions).toEqual(
      status === 'open' ? [{ decision: 'snooze' }, { decision: 'done' }] : [{ decision: 'done' }],
    );
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
