// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { pulseCardRatingAction } from '../pulse-rating-actions';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

it('mounts reason ratings for only the exact saved source-backed Morning rows', async () => {
  const conversationId = '00000000-0000-4000-8000-000000000001';
  const taskId = '00000000-0000-4000-8000-000000000002';
  const messageId = `briefing:${taskId}`;
  const school = `school-form-deadline:${'a'.repeat(64)}`;
  const rsvp = `rsvp-pending:first:${'b'.repeat(64)}`;
  const shipping = 'gift-ship-by:advance:00000000-0000-4000-8000-000000000003:2030-04-24';
  const order = 'occasion-lead:gift-order:00000000-0000-4000-8000-000000000004:2030-04-25';
  const delivery = 'delivery-today:gmail:fictional-delivery';
  const fixtures = [
    { type: 'attention', title: 'School deadlines', id: school },
    { type: 'attention', title: 'RSVP reminders', id: rsvp },
    { type: 'upcoming', title: 'People and important dates', id: shipping },
    { type: 'upcoming', title: 'Other deliveries today', id: delivery },
  ];
  const rate = vi.mocked(pulseCardRatingAction);
  rate.mockImplementation(async (_, choice) => ({
    receipt: { revision: choice ? 1 : 0, verdict: choice?.verdict ?? null },
    conflict: false,
    ...(choice?.reason
      ? {
          feedback: { operationId: choice.operationId, reason: choice.reason, savedAt: new Date() },
        }
      : {}),
  }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const mount = (key: string, ids?: string[]) =>
    act(async () =>
      root.render(
        <ResponseCards
          key={key}
          conversationId={conversationId}
          messageId={messageId}
          timeZone="UTC"
          cards={[
            {
              kind: 'briefing',
              id: `briefing-${taskId}`,
              date: '2030-04-15',
              morningSourceRatingIds: ids,
              sections: fixtures.map(({ type, title, id }) => ({
                type,
                title,
                items: (id === shipping ? [shipping, order] : [id]).map((publishedMomentKey) => ({
                  title: publishedMomentKey === order ? 'Order a gift' : title,
                  publishedMomentKey,
                })),
              })),
            },
          ]}
        />,
      ),
    );
  try {
    await mount('legacy');
    await mount('duplicate', [school, school]);
    expect(rate).not.toHaveBeenCalled();
    const issued = [school, rsvp, shipping, order, delivery];
    await mount('issued', issued);
    expect(rate.mock.calls).toEqual(
      issued.map((cardId) => [{ conversationId, messageId, cardId }]),
    );
    const row = [...container.querySelectorAll('li')].find(({ textContent }) =>
      textContent?.includes('Other deliveries today'),
    );
    if (!row) throw new Error('Missing overflow delivery row');
    const click = (name: string) =>
      act(async () =>
        [...row.querySelectorAll('button')]
          .find(({ textContent }) => textContent === name)
          ?.click(),
      );
    await click('Not useful');
    const reason = row.querySelector<HTMLSelectElement>('select[aria-label="Feedback reason"]');
    if (!reason) throw new Error('Missing exact reason');
    await act(async () => {
      reason.value = 'already_knew';
      reason.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('Save feedback');
    expect(rate).toHaveBeenLastCalledWith(
      { conversationId, messageId, cardId: delivery },
      {
        verdict: 'not_useful',
        expectedRevision: 0,
        operationId: expect.any(String),
        reason: 'already_knew',
      },
    );
    expect(rate.mock.calls.filter(([, choice]) => choice)).toHaveLength(1);
    expect(container.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    rate.mockReset();
    vi.unstubAllGlobals();
  }
});
