// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { pulseCardRatingAction } from '../pulse-rating-actions';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

it('rates only the selected saved three-day renewal after an exact read', async () => {
  const owner = '00000000-0000-4000-8000-000000000001';
  const conversationId = '00000000-0000-4000-8000-000000000002';
  const messageId = '00000000-0000-4000-8000-000000000003';
  const first = `renewal:weekly-t3:${'a'.repeat(64)}`;
  const second = `renewal:weekly-t3:${'b'.repeat(64)}`;
  const target = (cardId: string) => ({ conversationId, messageId, cardId });
  const rate = vi.mocked(pulseCardRatingAction);
  const state = new Map<string, Awaited<ReturnType<typeof pulseCardRatingAction>>>();
  rate.mockImplementation(async ({ cardId }, choice) => {
    if (choice?.reason)
      state.set(cardId, {
        receipt: { revision: 1, verdict: choice.verdict },
        feedback: { reason: choice.reason, operationId: choice.operationId, savedAt: new Date() },
        conflict: false,
      });
    return state.get(cardId) ?? { receipt: { revision: 0, verdict: null }, conflict: false };
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const mount = (key: string, ids?: string[]) =>
    act(async () =>
      root.render(
        <ResponseCards
          key={key}
          cards={[
            {
              kind: 'briefing',
              id: `weekly-renewal:${owner}:2030-01-01`,
              review: 'weekly',
              date: '2030-01-01',
              sections: [
                {
                  type: 'upcoming',
                  title: 'Renewing in three days',
                  items: ['Library subscription', 'Studio membership'].map((title, index) => ({
                    title,
                    weeklyRenewalRatingId: ids?.[index],
                  })),
                },
              ],
            },
          ]}
          conversationId={conversationId}
          messageId={messageId}
          timeZone="UTC"
        />,
      ),
    );
  try {
    await mount('legacy');
    await mount('duplicate', [first, first]);
    expect(rate).not.toHaveBeenCalled();
    await mount('issued', [first, second]);
    expect(rate.mock.calls).toEqual([[target(first)], [target(second)]]);
    const [selected] = container.querySelectorAll('li');
    if (!selected) throw new Error('Missing renewal row');
    const click = (name: string) =>
      act(async () =>
        [...selected.querySelectorAll('button')]
          .find(({ textContent }) => textContent === name)
          ?.click(),
      );
    await click('Not useful');
    const reason = selected.querySelector<HTMLSelectElement>(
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
    await mount('reopened', [first, second]);
    expect(container.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
    expect(container.textContent).toContain('Reason saved');
    expect(rate.mock.calls.filter(([, choice]) => choice)).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    rate.mockReset();
    vi.unstubAllGlobals();
  }
});
