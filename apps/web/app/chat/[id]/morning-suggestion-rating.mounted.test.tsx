// @vitest-environment jsdom
import type { UIMessage } from 'ai';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  decideSuggestionInline,
  rateMorningSuggestion,
  readMorningSuggestionRatings,
  snoozeSuggestionInline,
} from '@/app/suggestions/actions';
import { ChatLog } from './chat-log';
import { type InlineSuggestionPart, SuggestionCard } from './inline-suggestion';

vi.mock('@/app/suggestions/actions', () => ({
  decideSuggestionInline: vi.fn(),
  snoozeSuggestionInline: vi.fn(),
  readMorningSuggestionRatings: vi.fn(),
  rateMorningSuggestion: vi.fn(),
}));
vi.mock('@/app/cards/actions', () => ({ refreshSavedCardInline: vi.fn() }));
vi.mock('@/app/tasks/actions', () => ({ cancelTask: vi.fn(), raiseTaskBudgetAndRetry: vi.fn() }));
vi.mock('@/app/approvals/actions', () => ({ resolveApprovalInline: vi.fn() }));
vi.mock('../actions', () => ({ recordRecallFeedbackAction: vi.fn() }));
vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

const conversationId = '00000000-0000-4000-8000-000000000001';
const messageId = 'briefing:00000000-0000-4000-8000-000000000002';
const suggestionId = '00000000-0000-5000-8000-000000000003';
const secondId = '00000000-0000-5000-8000-000000000004';
const target = { conversationId, messageId };
const part: InlineSuggestionPart = {
  type: 'suggestion',
  suggestionId,
  summary: 'Review a booking?',
  proposedAction: 'Review booking details',
  status: 'pending',
};
const dismissed: InlineSuggestionPart = {
  ...part,
  suggestionId: secondId,
  summary: 'Review a payment?',
  status: 'dismissed',
};
const read = vi.mocked(readMorningSuggestionRatings);
const rate = vi.mocked(rateMorningSuggestion);
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function button(name: string, within: Element = container) {
  const found = [...within.querySelectorAll('button')].find((node) => {
    // ActionButton reserves space with a pair of hidden labels.
    const visible = node.cloneNode(true) as HTMLButtonElement;
    for (const hidden of visible.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
    return visible.textContent === name;
  });
  if (!found) throw new Error(`Missing ${name}`);
  return found;
}
function mount(message = messageId, parts = [part], conversation = conversationId) {
  return act(async () =>
    root.render(<SuggestionCard parts={parts} messageId={message} conversationId={conversation} />),
  );
}

it('reads once for the briefing and lets the owner revise votes independently of decisions and receipts', async () => {
  read.mockResolvedValue([
    { suggestionId, verdict: null },
    { suggestionId: secondId, verdict: 'useful' },
  ]);
  rate.mockImplementation(async ({ suggestionId, verdict }) => ({ suggestionId, verdict }));
  const unrelated = { ...part, suggestionId: '00000000-0000-5000-8000-000000000005' };
  await act(async () =>
    root.render(
      <ChatLog
        log={
          [
            { id: messageId, role: 'assistant', parts: [part, dismissed, unrelated] },
          ] as unknown as UIMessage[]
        }
        conversationId={conversationId}
        busy={false}
        streaming={false}
        notificationMode
        agentTimezone="UTC"
        renderedNow={new Date('2030-04-01T07:00:00Z')}
        initialMessageIds={new Set([messageId])}
        onSend={vi.fn()}
        onRunForReal={vi.fn()}
      />,
    ),
  );
  expect(read.mock.calls).toEqual([[target]]);
  expect(container.querySelectorAll('[aria-pressed]')).toHaveLength(4);
  const receipt = container.querySelector('details');
  if (!receipt) throw new Error('Missing resolved suggestion');
  receipt.open = true;
  expect(button('Useful', receipt).getAttribute('aria-pressed')).toBe('true');
  await act(async () => button('Not useful', receipt).click());
  await act(async () => button('Useful').click());
  expect(rate.mock.calls).toEqual([
    [{ ...target, suggestionId: secondId, verdict: 'not_useful' }],
    [{ ...target, suggestionId, verdict: 'useful' }],
  ]);
  expect(button('Not useful', receipt).getAttribute('aria-pressed')).toBe('true');
  expect(button('Useful').getAttribute('aria-pressed')).toBe('true');
  expect(container.textContent).toContain('Dismissed');
  expect(button('Start task').disabled).toBe(false);
  expect(decideSuggestionInline).not.toHaveBeenCalled();
  expect(snoozeSuggestionInline).not.toHaveBeenCalled();
});

it('retries one failed read and preserves the confirmed vote on a failed revision, even after dismissal', async () => {
  read
    .mockRejectedValueOnce(new Error('network'))
    .mockResolvedValue([{ suggestionId, verdict: 'useful' }]);
  rate
    .mockRejectedValueOnce(new Error('network'))
    .mockResolvedValue({ suggestionId, verdict: 'not_useful' });
  await mount();
  expect(container.querySelector('[aria-pressed]')).toBeNull();
  await act(async () => button('Retry ratings').click());
  vi.mocked(decideSuggestionInline).mockResolvedValue({ ok: true });
  await act(async () => button('No thanks').click());
  const receipt = container.querySelector('details');
  if (!receipt) throw new Error('Missing receipt');
  receipt.open = true;
  await act(async () => button('Not useful').click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('retry');
  expect(button('Useful').getAttribute('aria-pressed')).toBe('true');
  await act(async () => button('Not useful').click());
  expect(button('Not useful').getAttribute('aria-pressed')).toBe('true');
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
  expect(decideSuggestionInline).toHaveBeenCalledTimes(1);
  expect(rate).toHaveBeenCalledTimes(2);
});

it('hides controls for absent or hidden targets and withdraws them when verification is lost', async () => {
  await mount('ordinary');
  await mount(messageId, []);
  await mount(messageId, [part], '');
  expect(read).not.toHaveBeenCalled();
  read.mockResolvedValueOnce([]).mockResolvedValue([{ suggestionId, verdict: null }]);
  await mount();
  expect(container.querySelector('[aria-pressed]')).toBeNull();
  await mount(`${messageId.slice(0, -1)}8`);
  rate.mockResolvedValue(null);
  await act(async () => button('Useful').click());
  expect(container.querySelector('[aria-pressed]')).toBeNull();
  expect(button('No thanks').disabled).toBe(false);
});

it('ignores late reads and writes after moving to another publication or conversation', async () => {
  const staleRead =
    Promise.withResolvers<Awaited<ReturnType<typeof readMorningSuggestionRatings>>>();
  const staleWrite = Promise.withResolvers<Awaited<ReturnType<typeof rateMorningSuggestion>>>();
  read.mockReturnValueOnce(staleRead.promise).mockResolvedValue([{ suggestionId, verdict: null }]);
  rate.mockReturnValueOnce(staleWrite.promise);
  await mount();
  const other = `${messageId.slice(0, -1)}9`;
  await mount(other);
  await act(async () => staleRead.resolve([{ suggestionId, verdict: 'not_useful' }]));
  expect(container.querySelector('[aria-pressed="true"]')).toBeNull();
  await act(async () => button('Useful').click());
  expect(button('Not useful').disabled).toBe(true);
  await mount(other, [part], secondId);
  await act(async () => staleWrite.resolve({ suggestionId, verdict: 'useful' }));
  expect(button('Useful').disabled).toBe(false);
  expect(container.querySelector('[aria-pressed="true"]')).toBeNull();
  expect(read).toHaveBeenCalledTimes(3);
});
