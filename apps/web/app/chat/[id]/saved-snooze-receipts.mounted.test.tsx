// @vitest-environment jsdom
import type { PulseCardRatingResult } from '@assistant/persistence';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { savedBillNoticeAction } from '../bill-notice-actions';
import { pulseCardRatingAction } from '../pulse-rating-actions';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({ pulseCardRatingAction: vi.fn() }));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

const ownerZone = 'America/Los_Angeles';
const alert = {
  kind: 'proactive-alert',
  timeZone: 'Europe/Paris',
  urgencyLabel: 'Worth your attention',
};
const cards = [
  {
    ...alert,
    id: 'delivery-today:gmail:fictional',
    category: 'email',
    title: 'Fictional delivery',
  },
  {
    ...alert,
    id: 'mail-action:fictional',
    category: 'email',
    title: 'Fictional mail',
    pulseMailSource: 'gmail:fictional',
  },
  {
    ...alert,
    id: 'commitment-due:fictional',
    category: 'commitment',
    title: 'Fictional commitment',
    commitmentAction: { key: 'fictional' },
  },
];

async function readReceipts(instant: string, timezone: string) {
  const delivery = {
    status: 'snoozed',
    version: 2,
    canSnooze: false,
    operationId: 'fictional-operation',
    snoozedUntil: instant,
    timeZone: timezone,
  };
  const mail = {
    state: { status: 'snoozed', version: 2, lastDecision: 'snooze', snoozedUntil: instant },
    confirmed: true,
  };
  const commitment = { status: 'snoozed', receipt: { snoozedUntil: instant } };
  const fetchReceipt = vi.fn(async (url: string, init?: RequestInit) => {
    expect(init?.method ?? 'GET').toBe('GET');
    const path = new URL(url, 'https://synthetic.invalid').pathname;
    if (path.endsWith('/delivery-notice')) return Response.json(delivery);
    if (path.endsWith('/mail-obligation')) return Response.json(mail);
    if (path.endsWith('/commitment-card')) return Response.json(commitment);
    throw new Error(`Unexpected read: ${path}`);
  });
  vi.stubGlobal('fetch', fetchReceipt);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(Date.parse(instant) - 10 * 60_000));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ResponseCards
          cards={cards}
          timeZone={timezone}
          conversationId="fictional-chat"
          messageId="fictional-message"
        />,
      ),
    );
    expect(fetchReceipt).toHaveBeenCalledTimes(3);
    return [...container.querySelectorAll('[role=status]')].map(
      (node) => node.lastElementChild?.textContent ?? node.textContent,
    );
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

it.each([
  ['2026-11-26T07:45:00Z', 'Nov 25, 2026, 11:45 PM GMT-8'],
  ['2026-11-01T08:30:00Z', 'Nov 1, 2026, 1:30 AM GMT-7'],
  ['2026-11-01T01:30:00-08:00', 'Nov 1, 2026, 1:30 AM GMT-8'],
])(
  'renders saved action receipts for %s with the owner date and offset',
  async (instant, expected) => {
    expect(await readReceipts(instant, ownerZone)).toEqual([
      `Snoozed until ${expected}`,
      `Snoozed until ${expected}`,
      `Reminder snoozed until ${expected}`,
    ]);
  },
);

it.each([
  { family: 'shipment', action: 'Done', status: 'done', receiptLabel: 'Done' },
  { family: 'shipment', action: 'Snooze 30 min', status: 'snoozed', receiptLabel: 'Snoozed until' },
  {
    family: 'invoice',
    action: 'Snooze for 1 day',
    status: 'snoozed',
    receiptLabel: 'Snoozed until',
  },
])(
  'keeps the same $family feedback editor through $action',
  async ({ family, action, status, receiptLabel }) => {
    const isInvoice = family === 'invoice';
    const target = {
      conversationId: '00000000-0000-4000-8000-000000000001',
      messageId: isInvoice
        ? '00000000-0000-4000-8000-000000000002'
        : 'briefing:00000000-0000-4000-8000-000000000003',
      cardId: isInvoice ? `bill-due:${'a'.repeat(64)}` : 'delivery-today:gmail:fictional',
    };
    const wake = isInvoice ? '2027-01-13T19:30:00.000Z' : '2027-01-12T20:00:00.000Z';
    const rating = vi.mocked(pulseCardRatingAction);
    const bill = vi.mocked(savedBillNoticeAction);
    let savedRating: PulseCardRatingResult = {
      receipt: { revision: 0, verdict: null },
      conflict: false,
    };
    rating.mockReset().mockImplementation(async (requested, choice) => {
      expect(requested).toEqual(target);
      if (choice?.reason) {
        savedRating = {
          receipt: { revision: 1, verdict: 'not_useful' },
          feedback: { reason: choice.reason, operationId: choice.operationId, savedAt: new Date() },
          conflict: false,
        };
      }
      return savedRating;
    });
    let state = 'active';
    let savedAction: { operationId: string; expectedVersion: number } | undefined;
    bill.mockReset().mockImplementation(async (requested, choice) => {
      expect(requested).toEqual(target);
      if (choice) {
        if (
          typeof choice !== 'object' ||
          !('operationId' in choice) ||
          typeof choice.operationId !== 'string' ||
          !('expectedVersion' in choice) ||
          choice.expectedVersion !== 0
        )
          throw new Error('Expected an exact version-zero invoice Snooze');
        savedAction = { operationId: choice.operationId, expectedVersion: choice.expectedVersion };
        state = status;
      }
      return savedAction
        ? {
            version: 1,
            status: 'snoozed',
            remainingMs: 24 * 60 * 60_000,
            receipt: { ...savedAction, snoozedUntil: wake },
          }
        : { version: 0, status: 'active', remainingMs: 0, receipt: null };
    });
    const fetchReceipt = vi.fn(async (url: string, init?: RequestInit) => {
      const request = new URL(url, 'http://localhost');
      expect(request.pathname).toBe('/api/mobile/v1/chat/delivery-notice');
      expect(Object.fromEntries(request.searchParams)).toEqual(target);
      if (init?.method === 'POST') {
        const payload = JSON.parse(String(init.body));
        expect(payload.decision).toBe(status === 'done' ? 'done' : 'snooze');
        expect(payload.expectedVersion).toBe(0);
        savedAction = payload;
        state = status;
      }
      return Response.json({
        status: state,
        version: savedAction ? 1 : 0,
        canSnooze: !savedAction,
        operationId: savedAction?.operationId ?? null,
        snoozedUntil: state === 'snoozed' ? wake : null,
        timeZone: 'UTC',
      });
    });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', fetchReceipt);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-12T19:30:00.000Z'));
    const element = document.createElement('div');
    const root = createRoot(element);
    const buttons = (label: string) =>
      [...element.querySelectorAll('button')].filter((button) => button.textContent === label);
    const mount = (key: string) =>
      act(async () =>
        root.render(
          <ResponseCards
            key={key}
            cards={[
              {
                ...alert,
                id: target.cardId,
                category: 'email',
                title: 'Venue print order',
                pulseRatingAvailable: true,
                ...(isInvoice
                  ? { billSourceURL: 'https://mail.google.com/mail/u/0/#all/synthetic' }
                  : {}),
              },
              { ...alert, id: 'neighbor', title: 'Other notice', category: 'event' },
            ]}
            conversationId={target.conversationId}
            messageId={target.messageId}
            timeZone="UTC"
          />,
        ),
      );
    try {
      await mount('active');
      expect(buttons('Not useful')).toHaveLength(1);
      expect(buttons(action)).toHaveLength(1);
      await act(async () => buttons('Not useful')[0]?.click());
      const reason = element.querySelector('select[aria-label="Feedback reason"]');
      expect(reason).toBeInstanceOf(HTMLSelectElement);
      await act(async () => {
        if (reason instanceof HTMLSelectElement) reason.value = 'wrong_or_outdated';
        reason?.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => buttons(action)[0]?.click());
      expect(element.textContent).toContain(receiptLabel);
      expect(buttons('Not useful')).toHaveLength(1);
      expect(element.querySelector('select[aria-label="Feedback reason"]')).toBe(reason);
      expect(rating.mock.calls).toEqual([[target]]);
      await act(async () => buttons('Save feedback')[0]?.click());
      expect(element.textContent).toContain('Reason saved · Wrong or outdated');
      await mount('reopened');
      expect(element.textContent).toContain(receiptLabel);
      expect(element.textContent).toContain('Reason saved · Wrong or outdated');
      expect(element.textContent).toContain('Other notice');
      expect(buttons('Not useful')).toHaveLength(1);
      expect(rating.mock.calls).toEqual([
        [target],
        [
          target,
          expect.objectContaining({
            verdict: 'not_useful',
            reason: 'wrong_or_outdated',
            expectedRevision: 0,
            operationId: savedRating.feedback?.operationId,
          }),
        ],
        [target],
      ]);
      expect(
        isInvoice
          ? bill.mock.calls.filter(([, choice]) => choice).length
          : fetchReceipt.mock.calls.filter(([, init]) => init?.method === 'POST').length,
      ).toBe(1);
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  ['2026-11-01T08:30:00', ownerZone],
  ['2026-11-01T08:30:00Z', ''],
  ['2026-11-01T08:30:00Z', 'Invalid/Zone'],
])(
  'keeps the saved status readable when the clock or owner zone is unresolved',
  async (instant, timezone) => {
    expect(await readReceipts(instant, timezone)).toEqual([
      'Snoozed',
      'Snoozed',
      'Reminder snoozed',
    ]);
  },
);
