// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

it('marks the exact saved security notice expected and reopens the durable result', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const conversationId = '00000000-0000-4000-8000-000000000001';
  const messageId = '00000000-0000-4000-8000-000000000002';
  const id = 'security-incident:00000000-0000-5000-8000-000000000003:r1';
  const legacyCard = { kind: 'proactive-alert', category: 'email', id, title: 'Synthetic sign-in' };
  let status = 'available';
  const send = vi.fn(async (url: string, init?: RequestInit) => {
    const request = new URL(url, 'http://synthetic.local');
    expect(request.pathname).toBe('/api/mobile/v1/chat/security-card');
    expect(Object.fromEntries(request.searchParams)).toEqual({
      conversationId,
      messageId,
      cardId: id,
    });
    if (init?.method === 'POST') {
      status = 'expected';
      throw new Error('Synthetic lost response');
    }
    return Response.json({ status });
  });
  vi.stubGlobal('fetch', send);
  const container = document.createElement('div');
  const root = createRoot(container);
  const mount = (key: string, bound: boolean) =>
    act(async () =>
      root.render(
        <ResponseCards
          key={key}
          cards={[bound ? { ...legacyCard, securityReview: {} } : legacyCard]}
          timeZone="UTC"
          conversationId={conversationId}
          messageId={messageId}
        />,
      ),
    );
  try {
    await mount('legacy', false);
    expect(container.querySelector('button')).toBeNull();
    expect(send).not.toHaveBeenCalled();
    await mount('saved', true);
    const button = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === 'Mark expected',
    );
    expect(button).toBeDefined();
    await act(async () => button?.click());
    expect(container.textContent).toContain('Marked expected');
    await mount('reopened', true);
    expect(container.textContent).toContain('Marked expected');
    expect(container.querySelector('button')).toBeNull();
    expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
