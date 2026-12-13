// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { pulseCardRatingAction } from '../pulse-rating-actions';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

it.each([
  { action: 'Mark done', savedStatus: 'done', payload: {}, readbackLabel: 'Done', ordinary: false },
  {
    action: 'Snooze 1 hour',
    savedStatus: 'snoozed',
    payload: { action: 'snooze' },
    readbackLabel: 'Reminder snoozed until',
    ordinary: true,
  },
])(
  'reopens the Morning commitment $savedStatus receipt without reposting',
  async ({ action, savedStatus, payload, readbackLabel, ordinary }) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    let status = 'active';
    const conversationId = '00000000-0000-4000-8000-000000000001';
    const messageId = 'briefing:00000000-0000-4000-8000-000000000002';
    const binding = {
      id: '00000000-0000-4000-8000-000000000003',
      dueAt: '2037-05-03T19:00:00.000Z',
      expectedUpdatedAt: '2037-05-02T19:00:00.000Z',
    };
    const id = `morning-commitment:${binding.id}:${Date.parse(binding.dueAt)}`;
    const fetchFixture = vi.fn(async (url: string, options?: RequestInit) => {
      const request = new URL(url, 'http://localhost');
      expect(request.pathname).toBe('/api/mobile/v1/chat/commitment-card');
      expect(Object.fromEntries(request.searchParams)).toEqual({
        conversationId,
        messageId,
        cardId: id,
      });
      if (options?.method === 'POST') {
        expect(JSON.parse(String(options.body))).toEqual(payload);
        status = savedStatus;
        throw new Error('Synthetic lost response');
      }
      return Response.json(
        status === 'snoozed'
          ? { status, canDone: true, receipt: { snoozedUntil: '2037-05-02T21:00:00.000Z' } }
          : { status, canSnooze: true },
      );
    });
    vi.stubGlobal('fetch', fetchFixture);
    const element = document.createElement('div');
    const root = createRoot(element);
    async function mount(key: string) {
      await act(async () =>
        root.render(
          <ResponseCards
            key={key}
            conversationId={conversationId}
            messageId={messageId}
            timeZone="UTC"
            cards={[
              ordinary
                ? {
                    kind: 'briefing',
                    id: 'morning',
                    date: '2037-05-03',
                    sections: [
                      {
                        type: 'attention',
                        title: 'Commitments to follow through',
                        items: [
                          {
                            title: 'Finish the fictional form',
                            commitmentAction: { ...binding, cardId: id },
                          },
                        ],
                      },
                    ],
                  }
                : {
                    kind: 'proactive-alert',
                    category: 'commitment',
                    title: 'Finish the fictional form',
                    id,
                    dueAt: binding.dueAt,
                    commitmentAction: binding,
                  },
              {
                kind: 'proactive-alert',
                category: 'event',
                title: 'Other saved calendar notice',
                id: 'fixture-event',
              },
            ]}
          />,
        ),
      );
    }
    try {
      await mount('first');
      const button = [...element.querySelectorAll('button')].find(
        (item) => item.textContent === action,
      );
      expect(button).toBeDefined();
      await act(async () => button?.click());
      expect(element.textContent).toContain(readbackLabel);
      expect(element.textContent).toContain('Other saved calendar notice');
      await mount('reopened');
      expect(element.textContent).toContain(readbackLabel);
      if (ordinary) expect(element.textContent).toContain('Mark done');
      else expect(element.textContent).not.toContain('Mark done');
      expect(
        fetchFixture.mock.calls.filter(([, options]) => options?.method === 'POST'),
      ).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it('opens private reason feedback only on the newly marked ordinary row after Done', async () => {
  const conversationId = '00000000-0000-4000-8000-000000000001';
  const taskId = '00000000-0000-4000-8000-000000000002';
  const messageId = `briefing:${taskId}`;
  const ids = [
    'morning-commitment:00000000-0000-4000-8000-000000000003:1893456000000',
    'morning-commitment:00000000-0000-4000-8000-000000000004:1893456000000',
  ];
  const target = { conversationId, messageId, cardId: ids[0]! };
  const rating = vi.mocked(pulseCardRatingAction);
  rating.mockReset();
  let saved: Awaited<ReturnType<typeof pulseCardRatingAction>> = {
    receipt: { revision: 0, verdict: null },
    conflict: false,
  };
  rating.mockImplementation(async (_, choice) => {
    if (choice?.reason)
      saved = {
        receipt: { revision: 1, verdict: choice.verdict },
        feedback: { reason: choice.reason, operationId: choice.operationId, savedAt: new Date() },
        conflict: false,
      };
    return saved;
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetchFixture = vi.fn(async (url: string) =>
    Response.json(
      new URL(url, 'http://localhost').searchParams.get('cardId') === target.cardId
        ? { status: 'done' }
        : { status: 'active', canSnooze: true },
    ),
  );
  vi.stubGlobal('fetch', fetchFixture);
  const element = document.createElement('div');
  const root = createRoot(element);
  const mount = (key: string, marker?: string[]) =>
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
              date: '2030-01-01',
              ordinaryCommitmentRatingIds: marker,
              sections: [
                {
                  type: 'attention',
                  title: 'Commitments to follow through',
                  items: ids.map((cardId, index) => ({
                    title: index === 0 ? 'Return the studio pass' : 'Bring the library map',
                    commitmentAction: { cardId },
                  })),
                },
              ],
            },
          ]}
        />,
      ),
    );
  try {
    await mount('legacy');
    await mount('duplicate-marker', [target.cardId, target.cardId]);
    expect(rating).not.toHaveBeenCalled();
    await mount('issued', [target.cardId]);
    expect(rating.mock.calls).toEqual([[target]]);
    const [exact, neighbor] = [...element.querySelectorAll('li')];
    expect(exact?.textContent).toContain('Done');
    expect(neighbor?.textContent).toContain('Mark done');
    expect(neighbor?.textContent).not.toContain('Not useful');
    const click = (label: string) =>
      act(async () =>
        [...(exact?.querySelectorAll('button') ?? [])]
          .find((button) => button.textContent === label)
          ?.click(),
      );
    await click('Not useful');
    const select = exact?.querySelector<HTMLSelectElement>('select[aria-label="Feedback reason"]');
    if (!select) throw new Error('Missing private reason control');
    await act(async () => {
      select.value = 'already_knew';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('Save feedback');
    expect(rating).toHaveBeenLastCalledWith(target, {
      expectedRevision: 0,
      verdict: 'not_useful',
      reason: 'already_knew',
      operationId: expect.any(String),
    });
    await mount('reopened', [target.cardId]);
    expect(rating).toHaveBeenLastCalledWith(target);
    expect(rating.mock.calls.filter(([, choice]) => choice)).toHaveLength(1);
    expect(element.querySelector('button[aria-pressed="true"]')?.textContent).toBe('Not useful');
    expect(element.textContent).toContain('Reason saved');
    expect(fetchFixture.mock.calls.every(([url]) => url.includes('/commitment-card?'))).toBe(true);
  } finally {
    await act(async () => root.unmount());
    rating.mockReset();
    vi.unstubAllGlobals();
  }
});
