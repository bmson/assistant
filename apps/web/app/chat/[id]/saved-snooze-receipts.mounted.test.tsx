// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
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
