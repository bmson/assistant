// @vitest-environment jsdom
import type { UIMessage } from 'ai';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  decideSuggestionInline,
  rateSuggestionInline,
  readSuggestionRatings,
  snoozeSuggestionInline,
} from '@/app/suggestions/actions';
import { ChatLog } from './chat-log';
import { type InlineSuggestionPart, SuggestionCard } from './inline-suggestion';

vi.mock('@/app/suggestions/actions', () => ({
  decideSuggestionInline: vi.fn(),
  snoozeSuggestionInline: vi.fn(),
  readSuggestionRatings: vi.fn(),
  rateSuggestionInline: vi.fn(),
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
const read = vi.mocked(readSuggestionRatings);
const rate = vi.mocked(rateSuggestionInline);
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

function mountChat(id: string, parts: unknown[], channelMessageId?: string, role = 'assistant') {
  return act(async () =>
    root.render(
      <ChatLog
        log={[{ id, role, metadata: { channelMessageId }, parts }] as unknown as UIMessage[]}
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

it('reserves the last watch row while checking the receipt and removes it when unverified', async () => {
  const message = '00000000-0000-4000-8000-000000000006';
  const channel = 'watch-suggest:00000000-0000-4000-8000-000000000007';
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof readSuggestionRatings>>>();
  read.mockReturnValueOnce(pending.promise);
  await mountChat(message, [part], channel);
  expect(container.textContent).toContain('Checking ratings…');
  expect(container.querySelector('[aria-pressed]')).toBeNull();
  await act(async () => pending.resolve([]));
  expect(container.textContent).not.toContain('Checking ratings…');
  expect(container.querySelector('[aria-pressed]')).toBeNull();
});

it('reads an exact watch channel only, confirms its vote on reopen and keeps dismissal separate', async () => {
  const message = '00000000-0000-4000-8000-000000000006';
  const channel = 'watch-suggest:00000000-0000-4000-8000-000000000007';
  const parts = [{ type: 'text', text: 'One more thing from a watch.' }, dismissed];
  const watch = { conversationId, messageId: message };
  const saved = { suggestionId: secondId, verdict: 'not_useful' as const };
  read
    .mockResolvedValueOnce([{ suggestionId: secondId, verdict: null }])
    .mockResolvedValueOnce([saved])
    .mockResolvedValue([]);
  rate.mockResolvedValueOnce(saved).mockResolvedValueOnce(null);
  await mountChat(message, parts);
  await mountChat(message, parts, 'chat-reply:ordinary');
  await mountChat(message, parts, channel.slice(0, -1));
  await mountChat(message, parts, channel, 'user');
  await mountChat(message, [...parts, part], channel);
  await mountChat('invalid', parts, channel);
  expect(read).not.toHaveBeenCalled();
  expect(container.querySelector('[aria-pressed]')).toBeNull();
  await mountChat(message, parts, channel);
  const receipt = container.querySelector('details');
  if (!receipt) throw new Error('Missing watch decision');
  receipt.open = true;
  await act(async () => button('Not useful', receipt).click());
  expect(rate.mock.calls).toEqual([[{ ...watch, ...saved }]]);
  expect(button('Not useful').getAttribute('aria-pressed')).toBe('true');
  await mountChat(message, parts);
  expect(container.querySelector('[aria-pressed]')).toBeNull();
  await mountChat(message, parts, channel);
  expect(button('Not useful').getAttribute('aria-pressed')).toBe('true');
  await act(async () => button('Useful').click());
  expect(container.querySelector('[aria-pressed]')).toBeNull();
  await mountChat(message, parts, 'watch-suggest:00000000-0000-4000-8000-000000000008');
  expect(read.mock.calls).toEqual([[watch], [watch], [watch]]);
  expect(container.querySelector('[aria-pressed]')).toBeNull();
  expect(container.textContent).toContain('Dismissed');
  expect(decideSuggestionInline).not.toHaveBeenCalled();
  expect(snoozeSuggestionInline).not.toHaveBeenCalled();
});

it('reads once for the briefing and lets the owner revise votes independently of decisions and receipts', async () => {
  read.mockResolvedValue([
    { suggestionId, verdict: null },
    { suggestionId: secondId, verdict: 'useful' },
  ]);
  rate.mockImplementation(async ({ suggestionId, verdict }) => ({ suggestionId, verdict }));
  const unrelated = { ...part, suggestionId: '00000000-0000-5000-8000-000000000005' };
  await mountChat(messageId, [part, dismissed, unrelated]);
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
  const staleRead = Promise.withResolvers<Awaited<ReturnType<typeof readSuggestionRatings>>>();
  const staleWrite = Promise.withResolvers<Awaited<ReturnType<typeof rateSuggestionInline>>>();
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
