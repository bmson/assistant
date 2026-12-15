// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { dismissPulseCardAction, pulseCardRatingAction } from '../pulse-rating-actions';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({
  pulseCardRatingAction: vi.fn(),
  dismissPulseCardAction: vi.fn(),
}));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

it('uses the exact saved shipping row for Useful and Dismiss and leaves legacy rows without controls', async () => {
  const owner = '00000000-0000-4000-8000-000000000001';
  const conversationId = '00000000-0000-4000-8000-000000000002';
  const messageId = '00000000-0000-4000-8000-000000000003';
  const cardId = `weekly-birthday-shipping:${'a'.repeat(64)}`;
  const target = { conversationId, messageId, cardId };
  const rate = vi.mocked(pulseCardRatingAction);
  const dismiss = vi.mocked(dismissPulseCardAction);
  rate.mockImplementation(async (_target, choice) => ({
    conflict: false,
    receipt: { revision: choice ? 1 : 0, verdict: choice ? 'useful' : null },
  }));
  dismiss.mockImplementation(async (_target, operationId) => ({
    operationId,
    dismissedAt: new Date('2026-11-23T01:00:01Z'),
  }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const element = document.createElement('div');
  const root = createRoot(element);
  const mount = async (mode: 'legacy' | 'saved' | 'copied') => {
    const row = {
      title: 'Synthetic birthday shipping',
      ...(mode !== 'legacy' && { weeklyBirthdayShippingRatingId: cardId }),
    };
    await act(async () =>
      root.render(
        <ResponseCards
          key={mode}
          conversationId={conversationId}
          messageId={messageId}
          timeZone="UTC"
          cards={[
            {
              id: `weekly-review-v1:${owner}:2026-11-23`,
              kind: 'briefing',
              review: 'weekly',
              date: '2026-11-23 to 2026-11-29',
              sections: [
                {
                  type: 'upcoming',
                  title: 'Birthday shipping',
                  items:
                    mode === 'copied' ? [row, { ...row, title: 'Copied shipping row' }] : [row],
                },
              ],
            },
          ]}
        />,
      ),
    );
  };
  const click = async (text: string) => {
    const button = [...element.querySelectorAll('button')].find(
      (item) => item.textContent === text,
    );
    if (!button) throw new Error(`Missing ${text} control`);
    await act(async () => button.click());
  };
  try {
    await mount('legacy');
    await mount('copied');
    expect(rate).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
    await mount('saved');
    expect(rate).toHaveBeenCalledWith(target);
    await click('Useful');
    expect(rate).toHaveBeenLastCalledWith(target, {
      verdict: 'useful',
      expectedRevision: 0,
      operationId: expect.any(String),
    });
    await click('Dismiss card');
    expect(dismiss).toHaveBeenCalledWith(target, expect.any(String));
    expect(element.textContent).toContain('Card dismissed in Chat');
  } finally {
    await act(async () => root.unmount());
    rate.mockReset();
    dismiss.mockReset();
    vi.unstubAllGlobals();
  }
});
