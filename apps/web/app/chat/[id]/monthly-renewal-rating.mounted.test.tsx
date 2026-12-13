// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { pulseCardRatingAction } from '../pulse-rating-actions';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

it('keeps monthly renewal feedback scoped to the selected saved card', async () => {
  const conversationId = '00000000-0000-4000-8000-000000000002';
  const messageId = '00000000-0000-4000-8000-000000000003';
  const first = `renewal:monthly-rating:${'a'.repeat(64)}`;
  const second = `renewal:monthly-rating:${'b'.repeat(64)}`;
  const target = (cardId: string) => ({ conversationId, messageId, cardId });
  const rate = vi.mocked(pulseCardRatingAction);
  const saved = new Map<string, Awaited<ReturnType<typeof pulseCardRatingAction>>>();
  rate.mockImplementation(async ({ cardId }, choice) => {
    if (choice?.reason)
      saved.set(cardId, {
        receipt: { revision: 1, verdict: choice.verdict },
        feedback: { reason: choice.reason, operationId: choice.operationId, savedAt: new Date() },
        conflict: false,
      });
    return saved.get(cardId) ?? { receipt: { revision: 0, verdict: null }, conflict: false };
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const mount = (key: string) =>
    act(async () =>
      root.render(
        <ResponseCards
          key={key}
          cards={[
            {
              id: first,
              kind: 'proactive-alert',
              category: 'email',
              title: 'Library subscription',
              urgencyLabel: 'Upcoming renewal',
              source: { href: 'https://mail.google.com/mail/u/0/#all/fictional_renewal' },
              pulseRatingAvailable: true,
            },
            {
              id: second,
              kind: 'proactive-alert',
              category: 'email',
              title: 'Studio membership',
              urgencyLabel: 'Price change',
              source: { href: 'https://mail.google.com/mail/u/0/#all/fictional_price' },
              pulseRatingAvailable: true,
            },
          ]}
          conversationId={conversationId}
          messageId={messageId}
          timeZone="UTC"
        />,
      ),
    );
  const click = (text: string) =>
    act(async () =>
      [...container.querySelectorAll('button')]
        .find(({ textContent }) => textContent === text)
        ?.click(),
    );
  try {
    await mount('initial');
    expect(rate.mock.calls).toEqual([[target(first)], [target(second)]]);
    expect([...container.querySelectorAll('a')].map(({ textContent }) => textContent)).toEqual([
      'Open renewal email',
      'Open price change email',
    ]);
    await click('Not useful');
    const reason = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Feedback reason"]',
    );
    if (!reason) throw new Error('Missing reason control');
    await act(async () => {
      reason.value = 'already_knew';
      reason.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('Save feedback');
    expect(rate).toHaveBeenLastCalledWith(target(first), {
      verdict: 'not_useful',
      expectedRevision: 0,
      reason: 'already_knew',
      operationId: expect.any(String),
    });
    await mount('reopened');
    expect(container.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
    expect(container.textContent).toContain('Reason saved');
    expect(rate.mock.calls.filter(([, choice]) => choice)).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    rate.mockReset();
    vi.unstubAllGlobals();
  }
});
