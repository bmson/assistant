// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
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
