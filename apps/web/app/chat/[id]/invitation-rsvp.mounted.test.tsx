// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));

const conversationId = '00000000-0000-4000-8000-000000000001';
const messageId = 'briefing:00000000-0000-4000-8000-000000000002';
const signalId = 'a'.repeat(64);
const base = {
  organizer: 'events@example.test',
  mailbox: 'owner@example.test',
  threadId: 'fixture-thread',
};
const item = {
  title: 'Fixture winter party',
  detail: 'RSVP requested · no confirmed response on record',
  source: { href: 'https://mail.google.com/mail/u/0/#all/fixture-invite' },
};
const card = (reply: boolean) => ({
  kind: 'briefing',
  date: '2026-11-19',
  sections: [
    {
      type: 'attention',
      title: 'RSVP reminders',
      items: [{ ...item, ...(reply ? { invitationEmailReply: { signalId } } : {}) }],
    },
  ],
});

it('opens Review RSVP on the saved row and reads back a lost reply-request response', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let state: Record<string, unknown> = { ...base, status: 'available' };
  const fetchFixture = vi.fn(async (url: string, options?: RequestInit) => {
    expect(url).toBe(
      `/api/mobile/v1/chats/${conversationId}/messages/${encodeURIComponent(messageId)}/invitation-rsvp?signalId=${signalId}`,
    );
    if (options?.method === 'POST') {
      expect(JSON.parse(String(options.body))).toEqual({ choice: 'declined' });
      state = {
        ...base,
        choice: 'declined',
        status: 'approval_pending',
        approval: { id: 'fixture-approval', shortCode: 'R157', status: 'pending' },
        receipt: null,
      };
      throw new Error('Synthetic lost response after durable admission');
    }
    return Response.json(state);
  });
  vi.stubGlobal('fetch', fetchFixture);
  const element = document.createElement('div');
  const root = createRoot(element);
  const mount = async (reply: boolean) =>
    act(async () =>
      root.render(
        <ResponseCards
          key={String(reply)}
          cards={[card(reply)]}
          timeZone="UTC"
          conversationId={conversationId}
          messageId={messageId}
        />,
      ),
    );
  const click = async (label: string) => {
    const button = [...element.querySelectorAll('button')].find(
      (entry) => entry.textContent === label,
    );
    expect(button).toBeDefined();
    await act(async () => button?.click());
  };
  try {
    await mount(false);
    expect(element.textContent).toContain('Open source message');
    expect(element.textContent).not.toContain('Review RSVP');
    expect(fetchFixture).not.toHaveBeenCalled();
    await mount(true);
    await click('Review RSVP');
    expect(element.textContent).toContain('From owner@example.test to events@example.test');
    await click('Cancel');
    expect(
      fetchFixture.mock.calls.filter(([, options]) => options?.method === 'POST'),
    ).toHaveLength(0);
    await click('Review RSVP');
    await click('Decline');
    expect(element.textContent).toContain('Awaiting approval');
    expect(element.textContent).toContain('Approval R157 · pending');
    expect(element.querySelector('a[href="#approval-fixture-approval"]')).not.toBeNull();
    expect(
      fetchFixture.mock.calls.filter(([, options]) => options?.method === 'POST'),
    ).toHaveLength(1);
    state = {
      ...state,
      status: 'declined',
      approval: { id: 'fixture-approval', shortCode: 'R157', status: 'approved' },
      receipt: { messageId: 'fixture-receipt', threadId: 'fixture-thread' },
    };
    await mount(false);
    await mount(true);
    expect(element.textContent).toContain('Declined');
    expect(element.textContent).toContain('Gmail receipt fixture-receipt');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
