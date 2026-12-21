// @vitest-environment jsdom
import type { UIMessage } from 'ai';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dismissPulseCardAction, pulseCardRatingAction } from '../pulse-rating-actions';
import { ChatLog } from './chat-log';

vi.mock('@/app/cards/actions', () => ({ refreshSavedCardInline: vi.fn() }));
vi.mock('@/app/suggestions/actions', () => ({
  decideSuggestionInline: vi.fn(),
  snoozeSuggestionInline: vi.fn(),
  readSuggestionRatings: vi.fn(),
  rateSuggestionInline: vi.fn(),
}));
vi.mock('@/app/tasks/actions', () => ({ cancelTask: vi.fn(), raiseTaskBudgetAndRetry: vi.fn() }));
vi.mock('@/app/approvals/actions', () => ({ resolveApprovalInline: vi.fn() }));
vi.mock('../actions', () => ({ recordRecallFeedbackAction: vi.fn() }));
vi.mock('../pulse-rating-actions', () => ({
  pulseCardRatingAction: vi.fn(),
  dismissPulseCardAction: vi.fn(),
}));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

const conversationId = '00000000-0000-4000-8000-000000000001';
const messageId = '00000000-0000-5000-8000-000000000002';
const taskId = '00000000-0000-4000-8000-000000000003';
const target = { conversationId, messageId, cardId: `curiosity:${messageId}` };
const question = { type: 'text', text: 'Would you like me to remember where Robin works?' };
const marker = { type: 'data-curiosity-notice', data: { id: messageId } };
const rate = vi.mocked(pulseCardRatingAction);
const dismiss = vi.mocked(dismissPulseCardAction);
let root: Root;
let container: HTMLDivElement;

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

function mount(
  parts: unknown[],
  notificationMode: boolean,
  role = 'assistant',
  chat = conversationId,
  id = messageId,
  channelMessageId?: string,
) {
  return act(async () =>
    root.render(
      <ChatLog
        log={[{ id, role, parts, metadata: { channelMessageId } }] as unknown as UIMessage[]}
        conversationId={chat}
        busy={false}
        streaming={false}
        notificationMode={notificationMode}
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

it.each([false, true])(
  'rates, dismisses and reopens a saved question with notification mode %s',
  async (notificationMode) => {
    const parts = [
      question,
      notificationMode
        ? { ...marker, data: { id: messageId, noModelDispatchTaskId: taskId } }
        : marker,
    ];
    let state: NonNullable<Awaited<ReturnType<typeof pulseCardRatingAction>>> = {
      conflict: false,
      receipt: { revision: 0, verdict: null },
    };
    rate.mockImplementation(async (_, choice) => {
      if (choice)
        state = {
          ...state,
          receipt: { revision: state.receipt.revision + 1, verdict: choice.verdict },
        };
      return state;
    });
    dismiss.mockImplementation(async (_, operationId) => {
      const dismissal = { operationId, dismissedAt: new Date() };
      state = { ...state, dismissal };
      return dismissal;
    });

    await mount(parts, notificationMode);
    expect(rate.mock.calls).toEqual([[target]]);
    expect(container.textContent).toContain('Was this question useful?');
    expect(button('Useful').closest('.bg-surface')?.textContent).toContain(question.text);
    await act(async () => button('Not useful').click());
    expect(rate).toHaveBeenLastCalledWith(target, {
      verdict: 'not_useful',
      expectedRevision: 0,
      operationId: expect.any(String),
    });
    expect(container.querySelector('select')).toBeNull();
    await act(async () => button('Useful').click());
    expect(button('Useful').getAttribute('aria-pressed')).toBe('true');
    expect(dismiss).not.toHaveBeenCalled();
    await act(async () => button('Dismiss card').click());
    expect(dismiss).toHaveBeenCalledWith(target, expect.any(String));
    expect(container.textContent).not.toContain(question.text);
    expect(button('Show card').closest('.bg-surface')).toBeTruthy();
    await act(async () => root.render(null));
    await mount(parts, notificationMode);
    expect(container.textContent).not.toContain(question.text);
    await act(async () => button('Show card').click());
    expect(container.textContent).toContain(question.text);
    expect(button('Useful').getAttribute('aria-pressed')).toBe('true');
    await act(async () => button('Hide card').click());
    expect(dismiss).toHaveBeenCalledOnce();

    rate.mockResolvedValueOnce(null);
    await mount(parts, notificationMode, 'assistant', taskId);
    expect(rate).toHaveBeenLastCalledWith({ ...target, conversationId: taskId });
    expect(container.textContent).toContain(question.text);
    expect(container.querySelector('fieldset')).toBeNull();
    expect(container.textContent).not.toContain('Show card');
  },
);

it('leaves ordinary, ambiguous and mismatched messages alone', async () => {
  rate.mockResolvedValue(null);
  for (const parts of [
    [question],
    [marker],
    [question, marker, marker],
    [question, question, marker],
    [question, { ...marker, data: { id: taskId } }],
    [question, { ...marker, data: { id: messageId, noModelDispatchTaskId: 3 } }],
    [question, { ...marker, data: { id: messageId, unrelated: 1 } }],
    [{ type: 'text', text: ' ' }, marker],
  ])
    await mount(parts, true);
  await mount([question, marker], false, 'user');
  await mount([question, marker], true, 'assistant', '');
  await mount(
    [question, { ...marker, data: { id: 'invalid' } }],
    true,
    'assistant',
    conversationId,
    'invalid',
  );
  expect(rate).not.toHaveBeenCalled();
  expect(container.textContent).toContain(question.text);
});

it('keeps Calendar reconnect feedback optional and the instruction visible after dismissal', async () => {
  const notice = {
    type: 'text',
    text: 'Google Calendar access expired. Reconnect in Google Calendar settings.',
  };
  const channel = `calendar-reconnect:${conversationId}:${taskId}`;
  const reconnect = { conversationId, messageId, cardId: `calendar-reconnect:${messageId}` };
  await mount([notice], true);
  await mount([notice], true, 'user', conversationId, messageId, channel);
  await mount([notice], false, 'assistant', conversationId, messageId, channel);
  expect(rate).not.toHaveBeenCalled();
  rate.mockResolvedValueOnce(null);
  await mount([notice], true, 'assistant', conversationId, taskId, channel);
  expect(container.querySelector('summary')).toBeNull();
  rate.mockResolvedValue({ receipt: { revision: 0, verdict: null }, conflict: false });
  await mount([notice], true, 'assistant', conversationId, messageId, channel);
  expect(rate).toHaveBeenLastCalledWith(reconnect);
  const feedback = button('Useful').closest('details');
  expect(feedback?.open).toBe(false);
  expect(feedback?.querySelector('summary')?.textContent).toBe('Feedback');
  expect(feedback?.textContent).not.toContain(notice.text);
  expect(container.textContent).toContain(notice.text);
  await act(async () => feedback?.querySelector('summary')?.click());
  expect(feedback?.open).toBe(true);
  rate.mockResolvedValue({ receipt: { revision: 1, verdict: 'useful' }, conflict: false });
  await act(async () => button('Useful').click());
  expect(rate).toHaveBeenLastCalledWith(
    reconnect,
    expect.objectContaining({ verdict: 'useful', expectedRevision: 0 }),
  );
  dismiss.mockImplementation(async (_, operationId) => ({ operationId, dismissedAt: new Date() }));
  await act(async () => button('Dismiss card').click());
  expect(dismiss).toHaveBeenCalledWith(reconnect, expect.any(String));
  expect(container.textContent).toContain('Reconnect in Google Calendar settings.');
  await act(async () => button('Show card').click());
  expect(button('Useful').getAttribute('aria-pressed')).toBe('true');
  expect(container.textContent).toContain(notice.text);
});
