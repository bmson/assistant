// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { pulseCardRatingAction } from '../pulse-rating-actions';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

it('reads feedback only for the independently identified saved care lead cards', async () => {
  const conversationId = '00000000-0000-4000-8000-000000000001';
  const messageId = '00000000-0000-4000-8000-000000000002';
  const gap = `break-coverage:${'a'.repeat(64)}`;
  const closure = `school-closure:${'b'.repeat(64)}`;
  const old = `break-coverage:${'c'.repeat(64)}`;
  const card = (id: string, label: string, available = true) => ({
    kind: 'briefing',
    id,
    pulseRatingAvailable: available,
    date: '2026-11-23 to 2026-11-29',
    sections: [
      {
        type: 'attention',
        title: 'School break coverage',
        items: [{ title: label, detail: 'Review the saved plan.' }],
      },
    ],
  });
  const rate = vi.mocked(pulseCardRatingAction);
  rate.mockResolvedValue({ receipt: { revision: 0, verdict: null }, conflict: false });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ResponseCards
          conversationId={conversationId}
          messageId={messageId}
          timeZone="UTC"
          cards={[
            card(gap, 'Care coverage needed'),
            card(closure, 'School closed'),
            card(old, 'Older saved gap', false),
            card('ordinary-briefing', 'Unrelated row'),
          ]}
        />,
      );
    });
    expect(rate.mock.calls.map(([request]) => request)).toEqual([
      { conversationId, messageId, cardId: gap },
      { conversationId, messageId, cardId: closure },
    ]);
    expect(
      [...container.querySelectorAll('button')].filter(
        (button) => button.textContent === 'Not useful',
      ),
    ).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    rate.mockReset();
    vi.unstubAllGlobals();
  }
});
