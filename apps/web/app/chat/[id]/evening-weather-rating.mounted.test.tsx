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

it.each(['combined', 'standalone'])(
  'binds feedback to the issued %s evening weather row',
  async (kind) => {
    const owner = '00000000-0000-4000-8000-000000000001';
    const conversationId = '00000000-0000-4000-8000-000000000002';
    const taskId = '00000000-0000-4000-8000-000000000003';
    const messageId =
      kind === 'standalone'
        ? `briefing:${taskId}`
        : `evening-look-ahead:combined:${owner}:2030-04-25`;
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
    const dismiss = vi.mocked(dismissPulseCardAction);
    dismiss.mockImplementation(async (_, operationId) => ({
      operationId,
      dismissedAt: new Date(),
    }));
    const rate = vi.mocked(pulseCardRatingAction);
    rate.mockImplementation(async (_, choice) => ({
      receipt: { revision: choice ? 1 : 0, verdict: choice?.verdict ?? null },
      conflict: false,
      ...(choice?.reason
        ? {
            feedback: {
              operationId: choice.operationId,
              reason: choice.reason,
              savedAt: new Date(),
            },
          }
        : {}),
    }));
    const reactErrors = vi.spyOn(console, 'error');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    const root = createRoot(container);
    const mount = (
      key: string,
      ids?: string[],
      sections = [weather],
      actualMessageId = messageId,
    ) =>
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
      await mount('other-task', [cardId], [weather], `briefing:${owner}`);
      await mount('mixed-days', [cardId, `weather-impact:evening:2030-04-26:${'b'.repeat(64)}`]);
      await mount('wrong-occurrence', [`weather-impact:evening:2030-04-25:${'c'.repeat(64)}`]);
      await mount(
        'mixed-sections',
        [cardId],
        [weather, { ...weather, title: 'Other', items: weather.items.slice(0, 1) }],
        `briefing:${taskId}`,
      );
      await mount('duplicate-marker', [cardId, cardId]);
      await mount('invalid-day', [cardId.replace('04-25', '04-31')]);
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
      await click('Dismiss card');
      expect(dismiss).toHaveBeenCalledWith(
        { conversationId, messageId, cardId },
        expect.any(String),
      );
      expect(container.textContent).toContain('Card dismissed in Chat');
      expect(container.textContent).toContain('Second grounds');
      expect(reactErrors.mock.calls.some(([message]) => String(message).includes('same key'))).toBe(
        false,
      );
    } finally {
      await act(async () => root.unmount());
      rate.mockReset();
      dismiss.mockReset();
      reactErrors.mockRestore();
      vi.unstubAllGlobals();
    }
  },
);
