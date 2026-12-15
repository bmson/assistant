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

it('binds holiday shipping feedback and dismissal to one marked Weekly Review row', async () => {
  const owner = '00000000-0000-4000-8000-000000000001';
  const conversationId = '00000000-0000-4000-8000-000000000002';
  const messageId = '00000000-0000-4000-8000-000000000003';
  const cardId = `weekly-holiday-shipping:${'a'.repeat(64)}`;
  const birthdayId = `weekly-birthday-shipping:${'b'.repeat(64)}`;
  const target = { conversationId, messageId, cardId };
  const legacy = {
    title: 'Example National Day',
    detail: 'International shipping cutoff on December 10.',
    source: {
      kind: 'holiday-shipping',
      holiday: { calendarId: 'holidays', eventId: 'day', start: '2026-12-13' },
      cutoff: { calendarId: 'household', eventId: 'cutoff', start: '2026-12-10T12:00:00Z' },
    },
  };
  const marked = { ...legacy, weeklyHolidayShippingRatingId: cardId };
  const holiday = { title: 'Holiday shipping', type: 'upcoming', items: [marked] };
  const birthday = {
    title: 'Birthday shipping',
    type: 'upcoming',
    items: [{ title: 'Birthday parcel', weeklyBirthdayShippingRatingId: birthdayId }],
  };
  const rate = vi.mocked(pulseCardRatingAction);
  const dismiss = vi.mocked(dismissPulseCardAction);
  const unrated = { conflict: false, receipt: { revision: 0, verdict: null } };
  let saved: NonNullable<Awaited<ReturnType<typeof pulseCardRatingAction>>> = unrated;
  rate.mockImplementation(async (row, choice) => {
    if (row.cardId !== cardId) return unrated;
    if (choice)
      saved = {
        conflict: false,
        receipt: { revision: choice.expectedRevision + 1, verdict: choice.verdict },
        ...(choice.reason && {
          feedback: { reason: choice.reason, operationId: choice.operationId, savedAt: new Date() },
        }),
      };
    return saved;
  });
  dismiss.mockImplementation(async (_, operationId) => {
    const dismissal = { operationId, dismissedAt: new Date() };
    saved = { ...saved, dismissal };
    return dismissal;
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const mount = (key: string, sections: object[], patch: object = {}) =>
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
              sections,
              ...patch,
            },
          ]}
        />,
      ),
    );
  const row = (index: number) => {
    const item = container.querySelectorAll('li')[index];
    if (!item) throw new Error('Missing shipping row');
    return item;
  };
  const click = async (label: string) => {
    const button = [...row(0).querySelectorAll('button')].find((b) => b.textContent === label);
    if (!button) throw new Error(`Missing ${label} on the holiday row`);
    await act(async () => button.click());
  };

  try {
    await mount('legacy', [{ ...holiday, items: [legacy] }]);
    expect(row(0).textContent).toContain(legacy.title);
    await mount('wrong-review', [holiday], { review: 'daily' });
    await mount('wrong-publication', [holiday], { id: `weekly-renewal:${owner}:2026-11-23` });
    await mount('wrong-section', [{ ...holiday, type: 'attention' }]);
    await mount('extra-row', [{ ...holiday, items: [marked, { title: 'Unrelated parcel' }] }]);
    await mount('duplicate-section', [holiday, { ...holiday, items: [legacy] }]);
    await mount('copied-marker', [holiday, { ...holiday, title: 'Another section' }]);
    await mount('wrong-source', [
      { ...holiday, items: [{ ...marked, source: { kind: 'occasion' } }] },
    ]);
    await mount('mixed-markers', [
      { ...holiday, items: [{ ...marked, weeklyBirthdayShippingRatingId: birthdayId }] },
    ]);
    for (const invalid of [birthdayId, cardId.toUpperCase(), cardId.slice(0, -1), ` ${cardId}`]) {
      await mount(invalid, [
        { ...holiday, items: [{ ...marked, weeklyHolidayShippingRatingId: invalid }] },
      ]);
    }
    expect(rate).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();

    rate.mockResolvedValueOnce(null);
    await mount('unavailable', [holiday]);
    expect(rate.mock.calls).toEqual([[target]]);
    expect(row(0).querySelector('button')).toBeNull();
    rate.mockClear();
    await mount('saved', [holiday, birthday]);
    expect(rate.mock.calls).toEqual([[target], [{ ...target, cardId: birthdayId }]]);
    await click('Useful');
    expect(rate).toHaveBeenLastCalledWith(target, {
      verdict: 'useful',
      expectedRevision: 0,
      operationId: expect.any(String),
    });
    await click('Not useful');
    const reason = row(0).querySelector<HTMLSelectElement>('select[aria-label="Feedback reason"]');
    if (!reason) throw new Error('Missing holiday feedback reason');
    await act(async () => {
      reason.value = 'already_knew';
      reason.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('Save feedback');
    expect(rate).toHaveBeenLastCalledWith(target, {
      verdict: 'not_useful',
      reason: 'already_knew',
      expectedRevision: 1,
      operationId: expect.any(String),
    });
    await click('Dismiss card');
    expect(dismiss).toHaveBeenCalledWith(target, expect.any(String));
    expect(saved.dismissal?.operationId).not.toBe(saved.feedback?.operationId);
    await mount('reopened', [holiday, birthday]);
    expect(row(0).textContent).toContain('Card dismissed in Chat');
    expect(row(1).textContent).toContain('Birthday parcel');
    expect(row(1).querySelector('[aria-pressed="true"]')).toBeNull();
    await click('Show card');
    expect(row(0).querySelector('[aria-pressed="true"]')?.textContent).toBe('Not useful');
    expect(row(0).textContent).toContain('Reason saved');
    expect(rate.mock.calls.filter(([, choice]) => choice)).toHaveLength(2);
    expect(dismiss).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    rate.mockReset();
    dismiss.mockReset();
    vi.unstubAllGlobals();
  }
});
