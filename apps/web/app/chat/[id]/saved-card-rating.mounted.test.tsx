// @vitest-environment jsdom
import type { UIMessage } from 'ai';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  rateSavedCardInline,
  readSavedCardRating,
  refreshSavedCardInline,
} from '@/app/cards/actions';
import { ChatLog } from './chat-log';

vi.mock('@/app/cards/actions', () => ({
  readSavedCardRating: vi.fn(),
  rateSavedCardInline: vi.fn(),
  refreshSavedCardInline: vi.fn(),
}));
vi.mock('@/app/suggestions/actions', () => ({
  decideSuggestionInline: vi.fn(),
  snoozeSuggestionInline: vi.fn(),
  readSuggestionRatings: vi.fn(),
  rateSuggestionInline: vi.fn(),
}));
vi.mock('@/app/tasks/actions', () => ({ cancelTask: vi.fn(), raiseTaskBudgetAndRetry: vi.fn() }));
vi.mock('@/app/approvals/actions', () => ({ resolveApprovalInline: vi.fn() }));
vi.mock('../actions', () => ({ recordRecallFeedbackAction: vi.fn() }));
vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

const target = {
  conversationId: '00000000-0000-4000-8000-000000000001',
  messageId: '00000000-0000-4000-8000-000000000002',
  cardId: '00000000-0000-4000-8000-000000000003',
  revisionId: '00000000-0000-4000-8000-000000000004',
};
const text = { type: 'text', text: 'Saved “Event tickets” from your email to your Cards page.' };
const marker = {
  type: 'data-generated-mail-card-publication',
  data: { cardId: target.cardId, revisionId: target.revisionId },
};
const read = vi.mocked(readSavedCardRating);
const rate = vi.mocked(rateSavedCardInline);
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  root = createRoot(container);
  read.mockResolvedValue(null);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function mount(
  parts: unknown[] = [text, marker],
  role = 'assistant',
  conversationId = target.conversationId,
  id = target.messageId,
) {
  return act(async () =>
    root.render(
      <ChatLog
        log={
          [
            { id, role, parts, metadata: { channelMessageId: `notification:${'a'.repeat(64)}` } },
          ] as unknown as UIMessage[]
        }
        conversationId={conversationId}
        busy={false}
        streaming={false}
        notificationMode
        agentTimezone="UTC"
        renderedNow={new Date('2030-04-01T07:00:00Z')}
        initialMessageIds={new Set([id])}
        onSend={vi.fn()}
        onRunForReal={vi.fn()}
      />,
    ),
  );
}

function button(label: string) {
  const found = [...container.querySelectorAll('button')].find(
    (node) => node.textContent === label,
  );
  if (!found) throw new Error(`Missing ${label}`);
  return found;
}

it('rates exactly the original Chat notice and shows the saved choice on reopen', async () => {
  read.mockResolvedValueOnce({ verdict: null }).mockResolvedValueOnce({ verdict: 'not_useful' });
  rate.mockResolvedValueOnce('useful').mockResolvedValueOnce('not_useful');
  await mount();
  expect(read.mock.calls).toEqual([[target]]);
  expect(container.querySelector('fieldset[aria-label="Rate saved email card"]')).toBeTruthy();
  expect(button('Useful').getAttribute('aria-pressed')).toBe('false');
  await act(async () => button('Useful').click());
  expect(button('Useful').getAttribute('aria-pressed')).toBe('true');
  await act(async () => button('Not useful').click());
  expect(rate.mock.calls).toEqual([
    [{ ...target, verdict: 'useful' }],
    [{ ...target, verdict: 'not_useful' }],
  ]);
  expect(button('Useful').getAttribute('aria-pressed')).toBe('false');
  await mount([text]);
  await mount();
  expect(button('Not useful').getAttribute('aria-pressed')).toBe('true');
  expect(container.textContent).not.toContain(target.cardId);
  expect(refreshSavedCardInline).not.toHaveBeenCalled();
});

it('does not offer votes on unmarked, malformed, ambiguous, invisible or unverified messages', async () => {
  for (const parts of [
    [text],
    [marker],
    [text, marker, marker],
    [text, { ...marker, data: { ...marker.data, revisionId: 'bad' } }],
    [text, { ...marker, data: { ...marker.data, extra: true } }],
  ]) {
    await mount(parts);
  }
  await mount([text, marker], 'user');
  await mount([text, marker], 'assistant', '');
  expect(read).not.toHaveBeenCalled();
  await mount();
  expect(read.mock.calls).toEqual([[target]]);
  expect(container.querySelector('[aria-pressed]')).toBeNull();
  expect(container.textContent).toContain('Event tickets');
});

it('keeps the original vote on transport errors and removes controls when authority is lost', async () => {
  read.mockRejectedValueOnce(new Error('private')).mockResolvedValueOnce({ verdict: 'useful' });
  rate.mockRejectedValueOnce(new Error('private')).mockResolvedValueOnce(null);
  await mount();
  await act(async () => button('Retry rating').click());
  await act(async () => button('Not useful').click());
  expect(button('Useful').getAttribute('aria-pressed')).toBe('true');
  expect(container.querySelector('[role=alert]')?.textContent).toContain('retry');
  expect(container.textContent).not.toContain('private');
  await act(async () => button('Not useful').click());
  expect(container.querySelector('[aria-pressed]')).toBeNull();
});

it('never transfers late read authorization to a different revision or conversation', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof readSavedCardRating>>>();
  read.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ verdict: null });
  await mount();
  expect(container.textContent).toContain('Checking rating…');
  const revisionId = '00000000-0000-4000-8000-000000000005';
  const updated = { ...marker, data: { ...marker.data, revisionId } };
  await mount([text, updated]);
  await act(async () => pending.resolve({ verdict: 'useful' }));
  expect(button('Useful').getAttribute('aria-pressed')).toBe('false');
  const other = '00000000-0000-4000-8000-000000000006';
  await mount([text, updated], 'assistant', other);
  expect(read.mock.calls).toEqual([
    [target],
    [{ ...target, revisionId }],
    [{ ...target, revisionId, conversationId: other }],
  ]);
  expect(container.querySelector('[aria-pressed]')).toBeNull();
});
