// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { pulseCardRatingAction } from '../pulse-rating-actions';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

it('gives only the exact issued combined evening row a private reason control', async () => {
  const owner = '00000000-0000-4000-8000-000000000001';
  const conversationId = '00000000-0000-4000-8000-000000000002';
  const taskId = '00000000-0000-4000-8000-000000000003';
  const messageId = `evening-look-ahead:combined:${owner}:2030-04-25`;
  const occurrence = 'a'.repeat(64);
  const cardId = `weather-impact:evening:2030-04-25:${occurrence}`;
  const weather = {
    type: 'attention',
    title: 'Weather impact tomorrow',
    items: [
      {
        title: 'Outdoor practice',
        detail: 'First grounds',
        weatherImpact: { phase: 'evening', occurrence },
      },
      {
        title: 'Outdoor practice',
        detail: 'Second grounds',
        weatherImpact: { phase: 'evening', occurrence: 'b'.repeat(64) },
      },
    ],
  };
  const rate = vi.mocked(pulseCardRatingAction);
  rate.mockImplementation(async (_, choice) => ({
    receipt: { revision: choice ? 1 : 0, verdict: choice?.verdict ?? null },
    conflict: false,
    ...(choice?.reason
      ? {
          feedback: { operationId: choice.operationId, reason: choice.reason, savedAt: new Date() },
        }
      : {}),
  }));
  const reactErrors = vi.spyOn(console, 'error');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const mount = (key: string, ids?: string[], sections = [weather], actualMessageId = messageId) =>
    act(async () =>
      root.render(
        <ResponseCards
          key={key}
          conversationId={conversationId}
          messageId={actualMessageId}
          timeZone="UTC"
          cards={[
            {
              kind: 'briefing',
              id: `briefing-${taskId}`,
              date: '2030-04-25',
              eveningWeatherRatingIds: ids,
              sections,
            },
          ]}
        />,
      ),
    );
  try {
    await mount('legacy');
    await mount(
      'duplicate',
      [cardId],
      [{ ...weather, items: [...weather.items, weather.items[0]!] }],
    );
    await mount('standalone', [cardId], [weather], `briefing:${taskId}`);
    expect(rate).not.toHaveBeenCalled();

    await mount('issued', [cardId]);
    expect(rate.mock.calls).toEqual([[{ conversationId, messageId, cardId }]]);
    const row = [...container.querySelectorAll('li')].find(({ textContent }) =>
      textContent?.includes('First grounds'),
    );
    if (!row) throw new Error('Missing exact weather row');
    const click = (name: string) =>
      act(async () => {
        const button = [...row.querySelectorAll('button')].find(
          ({ textContent }) => textContent === name,
        );
        if (!button) throw new Error(`Missing ${name}`);
        button.click();
      });
    await click('Not useful');
    const reason = row.querySelector<HTMLSelectElement>('select[aria-label="Feedback reason"]');
    if (!reason) throw new Error('Missing exact reason');
    await act(async () => {
      reason.value = 'already_knew';
      reason.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('Save feedback');
    expect(rate).toHaveBeenLastCalledWith(
      { conversationId, messageId, cardId },
      {
        verdict: 'not_useful',
        expectedRevision: 0,
        operationId: expect.any(String),
        reason: 'already_knew',
      },
    );
    expect(rate.mock.calls.filter(([, choice]) => choice)).toHaveLength(1);
    expect(reactErrors.mock.calls.some(([message]) => String(message).includes('same key'))).toBe(
      false,
    );
  } finally {
    await act(async () => root.unmount());
    rate.mockReset();
    reactErrors.mockRestore();
    vi.unstubAllGlobals();
  }
});
