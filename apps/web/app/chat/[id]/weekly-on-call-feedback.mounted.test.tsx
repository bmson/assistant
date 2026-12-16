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

it('keeps each saved on-call rating and dismissal separate from neighboring logistics', async () => {
  const owner = '00000000-0000-4000-8000-000000000001';
  const conversationId = '00000000-0000-4000-8000-000000000002';
  const messageId = '00000000-0000-4000-8000-000000000003';
  const first = `weekly-on-call:${'a'.repeat(64)}`;
  const second = `weekly-on-call:${'b'.repeat(64)}`;
  const school = `school-closure:${'c'.repeat(64)}`;
  const target = (cardId: string) => ({ conversationId, messageId, cardId });
  const rate = vi.mocked(pulseCardRatingAction);
  const dismiss = vi.mocked(dismissPulseCardAction);
  const state = new Map<string, Awaited<ReturnType<typeof pulseCardRatingAction>>>();
  rate.mockImplementation(async ({ cardId }, choice) => {
    if (choice)
      state.set(cardId, {
        conflict: false,
        receipt: { revision: 1, verdict: choice.verdict },
        ...(choice.reason && {
          feedback: { reason: choice.reason, operationId: choice.operationId, savedAt: new Date() },
        }),
      });
    return state.get(cardId) ?? { receipt: { revision: 0, verdict: null }, conflict: false };
  });
  dismiss.mockImplementation(async ({ cardId }, operationId) => {
    const dismissal = { operationId, dismissedAt: new Date() };
    const prior = state.get(cardId);
    if (prior) state.set(cardId, { ...prior, dismissal });
    return dismissal;
  });
  const duty = { title: 'Primary on-call duty', detail: 'Monday', weeklyOnCallRatingId: first };
  const neighbor = {
    title: 'Secondary on-call duty',
    detail: 'Friday',
    weeklyOnCallRatingId: second,
  };
  const closure = { title: 'School closed', weeklySchoolRatingId: school };
  const ordinary = { title: 'Calendar conflict' };
  const rows = [duty, neighbor, closure, ordinary];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const mount = (key: string, items: object[], extra: object[] = []) =>
    act(async () =>
      root.render(
        <ResponseCards
          key={key}
          conversationId={conversationId}
          messageId={messageId}
          timeZone="UTC"
          cards={[
            {
              id: `weekly-review-v1:${owner}:2026-11-23`,
              kind: 'briefing',
              review: 'weekly',
              date: '2026-11-23 to 2026-11-29',
              sections: [{ type: 'attention', title: 'Week-ahead logistics', items }, ...extra],
            },
          ]}
        />,
      ),
    );
  const row = (index: number) => {
    const item = container.querySelectorAll('li')[index];
    if (!item) throw new Error('Missing logistics row');
    return item;
  };
  const click = async (index: number, name: string) => {
    const button = [...row(index).querySelectorAll('button')].find((b) => b.textContent === name);
    if (!button) throw new Error(`Missing ${name} on row ${index}`);
    await act(async () => button.click());
  };
  try {
    await mount('legacy', [{ title: duty.title, detail: duty.detail }]);
    await mount('foreign-source', [{ ...duty, source: { kind: 'occasion' } }]);
    await mount('wrong-kind', [{ ...duty, weeklyOnCallRatingId: school }]);
    await mount('mixed', [{ ...duty, weeklySchoolRatingId: school }]);
    await mount('copied-outside', [duty], [{ type: 'upcoming', title: 'Other', items: [duty] }]);
    expect(rate).not.toHaveBeenCalled();
    await mount('duplicate', [duty, { ...neighbor, weeklyOnCallRatingId: first }, closure]);
    expect(rate.mock.calls).toEqual([[target(school)]]);
    rate.mockClear();
    rate.mockResolvedValueOnce(null);
    await mount('unavailable', [duty]);
    expect(rate.mock.calls).toEqual([[target(first)]]);
    expect(row(0).querySelector('button')).toBeNull();
    rate.mockClear();
    await mount('saved', rows);
    expect(rate.mock.calls).toEqual([[target(first)], [target(second)], [target(school)]]);
    expect(row(3).querySelector('button')).toBeNull();
    await click(0, 'Useful');
    expect(rate).toHaveBeenLastCalledWith(target(first), {
      verdict: 'useful',
      expectedRevision: 0,
      operationId: expect.any(String),
    });
    await click(1, 'Not useful');
    const reason = row(1).querySelector<HTMLSelectElement>('select[aria-label="Feedback reason"]');
    if (!reason) throw new Error('Missing reason control');
    await act(async () => {
      reason.value = 'already_knew';
      reason.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click(1, 'Save feedback');
    expect(rate).toHaveBeenLastCalledWith(target(second), {
      verdict: 'not_useful',
      reason: 'already_knew',
      expectedRevision: 0,
      operationId: expect.any(String),
    });
    await click(0, 'Dismiss card');
    expect(dismiss).toHaveBeenCalledWith(target(first), expect.any(String));
    await mount('reopened', rows);
    expect(row(0).textContent).toContain('Card dismissed in Chat');
    expect(row(1).querySelector('[aria-pressed="true"]')?.textContent).toBe('Not useful');
    expect(row(1).textContent).toContain('Reason saved');
    expect(row(2).querySelector('[aria-pressed="true"]')).toBeNull();
    await click(0, 'Show card');
    expect(row(0).querySelector('[aria-pressed="true"]')?.textContent).toBe('Useful');
    expect(rate.mock.calls.filter(([, choice]) => choice)).toHaveLength(2);
    expect(dismiss).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    rate.mockReset();
    dismiss.mockReset();
    vi.unstubAllGlobals();
  }
});

it('keeps verified vehicle feedback separate from the booking link and other status cards', async () => {
  const conversationId = '00000000-0000-4000-8000-000000000002';
  const messageId = '00000000-0000-4000-8000-000000000003';
  const cardId = `vehicle-service:${'a'.repeat(64)}`;
  const target = { conversationId, messageId, cardId };
  const card = {
    id: cardId,
    kind: 'status',
    title: 'Vehicle maintenance due',
    detail: 'A dealer reminder says this service is due.',
    link: { label: 'Book dealer service', url: 'https://dealer.example.test/book' },
    pulseRatingAvailable: true,
  };
  const rate = vi.mocked(pulseCardRatingAction);
  const dismiss = vi.mocked(dismissPulseCardAction);
  rate.mockResolvedValue({ conflict: false, receipt: { revision: 0, verdict: null } });
  dismiss.mockImplementation(async (_, operationId) => ({ operationId, dismissedAt: new Date() }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const mount = (cards: Record<string, unknown>[], message = messageId) =>
    act(async () =>
      root.render(
        <ResponseCards
          cards={cards}
          conversationId={conversationId}
          messageId={message}
          timeZone="UTC"
        />,
      ),
    );
  const click = async (name: string) => {
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent === name);
    if (!button) throw new Error(`Missing ${name}`);
    await act(async () => button.click());
  };
  try {
    await mount([card], '');
    await mount([{ ...card, pulseRatingAvailable: false }]);
    await mount([
      { ...card, id: 'generic' },
      { ...card, id: `${cardId} ` },
    ]);
    await mount([{ ...card, kind: 'proactive-alert' }]);
    await mount([{ ...card, link: null }]);
    const neighbor = { kind: 'status', id: 'other', title: 'Another update', items: [card] };
    await mount([card, neighbor, { ...neighbor, id: 'third' }, { ...card }]);
    expect(rate).not.toHaveBeenCalled();
    rate.mockResolvedValueOnce(null);
    await mount([card], 'copied-message');
    expect(rate.mock.calls).toEqual([[{ ...target, messageId: 'copied-message' }]]);
    expect(container.querySelector('button')).toBeNull();
    await mount([card, neighbor]);
    expect(rate).toHaveBeenLastCalledWith(target);
    expect(container.querySelector('a')?.getAttribute('href')).toBe(card.link.url);
    rate.mockResolvedValue({ conflict: false, receipt: { revision: 1, verdict: 'useful' } });
    await click('Useful');
    expect(rate).toHaveBeenLastCalledWith(target, {
      verdict: 'useful',
      expectedRevision: 0,
      operationId: expect.any(String),
    });
    await click('Dismiss card');
    expect(dismiss).toHaveBeenCalledWith(target, expect.any(String));
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('Another update');
    const notice = container.querySelector('[role="status"]')?.closest('.paper.bg-raised');
    expect(notice?.textContent).toContain('Card dismissed in Chat');
    expect(notice?.querySelector('button')?.textContent).toBe('Show card');
    await click('Show card');
    expect(container.querySelector('a')?.getAttribute('href')).toBe(card.link.url);
    expect(container.querySelector('[aria-pressed="true"]')?.textContent).toBe('Useful');
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(rate.mock.calls.filter(([, choice]) => choice)).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    rate.mockReset();
    dismiss.mockReset();
    vi.unstubAllGlobals();
  }
});
