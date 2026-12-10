// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));

it('reopens a completed commitment after losing the save response and preserves the other card', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let status = 'active';
  const conversationId = '00000000-0000-4000-8000-000000000001';
  const messageId = 'briefing:00000000-0000-4000-8000-000000000002';
  const id = 'evening-commitment:00000000-0000-4000-8000-000000000003:2037-05-03';
  const dueAt = '2037-05-03T19:00:00.000Z';
  const fetchFixture = vi.fn(async (url: string, options?: RequestInit) => {
    const request = new URL(url, 'http://localhost');
    expect(request.pathname).toBe('/api/mobile/v1/chat/commitment-card');
    expect(Object.fromEntries(request.searchParams)).toEqual({
      conversationId,
      messageId,
      cardId: id,
    });
    if (options?.method === 'POST') {
      expect(JSON.parse(String(options.body))).toEqual({});
      status = 'done';
      throw new Error('Synthetic lost response');
    }
    return Response.json({ status });
  });
  vi.stubGlobal('fetch', fetchFixture);
  const element = document.createElement('div');
  const root = createRoot(element);
  async function mount(key: string) {
    await act(async () =>
      root.render(
        <ResponseCards
          key={key}
          conversationId={conversationId}
          messageId={messageId}
          timeZone="UTC"
          cards={[
            {
              kind: 'proactive-alert',
              category: 'commitment',
              title: 'Finish the fictional form',
              id,
              dueAt,
              commitmentAction: {},
            },
            {
              kind: 'proactive-alert',
              category: 'event',
              title: 'Other saved calendar notice',
              id: 'fixture-event',
            },
          ]}
        />,
      ),
    );
  }
  try {
    await mount('first');
    const button = [...element.querySelectorAll('button')].find(
      (item) => item.textContent === 'Mark done',
    );
    expect(button).toBeDefined();
    await act(async () => button?.click());
    expect(element.textContent).toContain('Done');
    expect(element.textContent).toContain('Other saved calendar notice');
    await mount('reopened');
    expect(element.textContent).toContain('Done');
    expect(element.textContent).not.toContain('Mark done');
    expect(
      fetchFixture.mock.calls.filter(([, options]) => options?.method === 'POST'),
    ).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
