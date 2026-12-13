// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { newsStoryFeedbackAction } from '../news-feedback-actions';
import { pulseCardRatingAction } from '../pulse-rating-actions';
import { NewsStoryFeedback } from './news-story-feedback';
import { ResponseCards } from './response-card';

vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

it('submits an explicit choice for the saved story and displays canonical readback', async () => {
  const action = vi.mocked(newsStoryFeedbackAction);
  const target = { conversationId: 'conversation', messageId: 'message', index: 1 };
  const open = {
    saved: false,
    writable: true,
    revision: 'revision-one',
    choices: [{ command: 'prefer' as const, active: false }],
    interest: 'North Reach',
    headlineOnly: false,
  };
  action.mockResolvedValueOnce(open).mockResolvedValueOnce({
    ...open,
    saved: true,
    revision: 'revision-two',
    choices: [{ command: 'prefer', active: true }],
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<NewsStoryFeedback {...target} />));
    const button = container.querySelector('button');
    expect(button?.textContent).toContain('More like this · North Reach');
    expect(action).toHaveBeenNthCalledWith(1, target);
    await act(async () => button?.click());
    expect(action).toHaveBeenNthCalledWith(2, target, {
      command: 'prefer',
      revision: 'revision-one',
    });
    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[role=status]')?.textContent).toContain('Preference saved');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('rates Personal news once per saved section without submitting a story preference', async () => {
  const story = vi.mocked(newsStoryFeedbackAction);
  story.mockReset().mockResolvedValue(null);
  const rate = vi.mocked(pulseCardRatingAction);
  const taskId = '00000000-0000-4000-8000-000000000001';
  const target = {
    conversationId: '00000000-0000-4000-8000-000000000002',
    messageId: `briefing:${taskId}`,
    cardId: `news-digest:${taskId}`,
  };
  const initial = { receipt: { revision: 0, verdict: null }, conflict: false };
  const useful = { receipt: { revision: 1, verdict: 'useful' as const }, conflict: false };
  rate.mockReset().mockResolvedValueOnce(initial).mockResolvedValue(useful);
  const section = {
    type: 'news',
    title: 'Personal news',
    items: [
      { title: 'Library exhibit opens', detail: 'Matches your saved library topic' },
      { title: 'North Reach rail plans', detail: 'Matches your saved place North Reach' },
    ],
  };
  const element = document.createElement('div');
  const root = createRoot(element);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const open = (key: string, ratingId?: string) =>
    act(async () =>
      root.render(
        <ResponseCards
          key={key}
          conversationId={target.conversationId}
          messageId={target.messageId}
          timeZone="UTC"
          cards={[{ kind: 'briefing', sections: [section], newsDigestRatingId: ratingId }]}
        />,
      ),
    );
  const usefulButton = () =>
    [...element.querySelectorAll('button')].find((button) => button.textContent === 'Useful');
  try {
    await open('saved', target.cardId);
    expect(element.querySelectorAll('fieldset')).toHaveLength(1);
    expect(element.querySelector('legend')?.textContent).toBe(
      'Was this Personal news section useful?',
    );
    expect(rate.mock.calls).toEqual([[target]]);
    const button = usefulButton();
    expect(button).toBeDefined();
    await act(async () => button?.click());
    expect(rate).toHaveBeenNthCalledWith(2, target, {
      verdict: 'useful',
      expectedRevision: 0,
      operationId: expect.any(String),
    });
    await open('reopened', target.cardId);
    expect(usefulButton()?.getAttribute('aria-pressed')).toBe('true');
    expect(story).toHaveBeenCalledTimes(4);
    expect(story.mock.calls.every((call) => call.length === 1)).toBe(true);
    await open('historical');
    expect(usefulButton()).toBeUndefined();
    expect(rate).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
