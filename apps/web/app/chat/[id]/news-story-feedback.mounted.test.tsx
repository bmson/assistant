// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { newsStoryFeedbackAction } from '../news-feedback-actions';
import { NewsStoryFeedback } from './news-story-feedback';

vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));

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
