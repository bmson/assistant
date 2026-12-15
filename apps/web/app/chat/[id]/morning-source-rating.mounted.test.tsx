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

it('binds ordinary Morning birthday feedback only to unique, exactly marked rows', async () => {
  const conversationId = '00000000-0000-4000-8000-000000000001';
  const taskId = '00000000-0000-4000-8000-000000000002';
  const messageId = `briefing:${taskId}`;
  const ship = `gift-ship-by:ship:${'a'.repeat(64)}`;
  const prepare = `occasion-lead:prepare:${'b'.repeat(64)}`;
  const wish = `occasion-lead:wish:${'c'.repeat(64)}`;
  const issued = [ship, prepare, wish];
  const target = (cardId: string) => ({ conversationId, messageId, cardId });
  const rate = vi.mocked(pulseCardRatingAction);
  const dismiss = vi.mocked(dismissPulseCardAction);
  rate.mockImplementation(async (_, choice) => ({
    receipt: { revision: choice ? 1 : 0, verdict: choice?.verdict ?? null },
    conflict: false,
  }));
  dismiss.mockImplementation(async (_, operationId) => ({ operationId, dismissedAt: new Date() }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const mount = (ids?: string[], keys = issued, title = 'People and important dates') =>
    act(async () =>
      root.render(
        <ResponseCards
          conversationId={conversationId}
          messageId={messageId}
          timeZone="UTC"
          cards={[
            {
              kind: 'briefing',
              id: `briefing-${taskId}`,
              date: '2030-04-15',
              morningSourceRatingIds: ids,
              sections: [
                {
                  type: 'upcoming',
                  title,
                  items: keys.map((publishedMomentKey, index) => ({
                    title: ['Ship by April 15', 'Birthday tomorrow', 'Birthday today'][index],
                    publishedMomentKey,
                  })),
                },
              ],
            },
          ]}
        />,
      ),
    );
  try {
    await mount();
    await mount([ship, ship]);
    await mount([wish], [wish, wish]);
    await mount([prepare], [ship]);
    await mount(issued, issued, 'Other dates');
    for (const invalid of [
      ship.slice(0, -1),
      `${prepare}b`,
      `${wish.slice(0, -1)}C`,
      ` ${ship}`,
      wish.replace('wish', 'ship'),
    ])
      await mount([invalid], [invalid]);
    await mount([ship], [`${ship} `]);
    expect(rate).not.toHaveBeenCalled();
    await mount([wish]);
    expect(rate.mock.calls).toEqual([[target(wish)]]);
    await mount();
    rate.mockClear();
    await mount(issued);
    expect(rate.mock.calls).toEqual(issued.map((id) => [target(id)]));
    const rows = [...container.querySelectorAll('li')];
    const click = (index: number, label: string) =>
      act(async () => {
        const button = [...(rows[index]?.querySelectorAll('button') ?? [])].find(
          ({ textContent }) => textContent === label,
        );
        if (!button) throw new Error(`Missing ${label} on birthday row ${index}`);
        button.click();
      });
    await click(0, 'Useful');
    expect(rate).toHaveBeenLastCalledWith(target(ship), {
      verdict: 'useful',
      expectedRevision: 0,
      operationId: expect.any(String),
    });
    await click(1, 'Dismiss card');
    expect(dismiss).toHaveBeenCalledWith(target(prepare), expect.any(String));
    expect(rows[1]?.textContent).toContain('Card dismissed in Chat');
    expect(rows[0]?.querySelector('[aria-pressed="true"]')?.textContent).toBe('Useful');
    await click(2, 'Not useful');
    expect(rows[2]?.querySelector('select[aria-label="Feedback reason"]')).not.toBeNull();
    expect(rate.mock.calls.filter(([, choice]) => choice)).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    rate.mockReset();
    dismiss.mockReset();
    vi.unstubAllGlobals();
  }
});
