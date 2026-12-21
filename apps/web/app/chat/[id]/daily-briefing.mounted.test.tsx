// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { newsStoryFeedbackAction } from '../news-feedback-actions';
import { dismissPulseCardAction, pulseCardRatingAction } from '../pulse-rating-actions';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({
  pulseCardRatingAction: vi.fn(),
  dismissPulseCardAction: vi.fn(),
}));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const mail = {
  type: 'mail',
  title: 'Mail worth reading (2 of 9)',
  items: [{ title: 'Bookshop' }, { title: 'Museum' }],
};
const daily = { kind: 'briefing', id: 'briefing-demo', date: '2030-04-25' };
const rows = () =>
  [...container.querySelectorAll('li')]
    .filter((row) => !row.closest('details:not([open])'))
    .map((row) => row.textContent)
    .join(' ');
function control(name: string) {
  const button = [...container.querySelectorAll<HTMLElement>('summary, button')].find((el) =>
    el.textContent?.startsWith(name),
  );
  if (!button) throw new Error(`Missing ${name}`);
  return button;
}
const click = (name: string) => act(async () => control(name).click());

it('shows the first two appointments plus all saved warnings and expands in original order', async () => {
  const card = {
    ...daily,
    lead: 'A long morning.\nLeave early.',
    sections: [
      {
        type: 'agenda',
        title: 'Schedule',
        complete: false,
        omittedCount: 2,
        items: ['Check-in', 'Class', 'Lunch', 'Pickup', 'Train'].map((title, index) => ({
          title,
          day: 'Today',
          time: `${10 + index}:00`,
          ...(index === 3 ? { flag: 'conflict' } : index === 4 ? { note: 'Time uncertain' } : {}),
        })),
      },
      {
        type: 'weather',
        title: 'Weather',
        temperature: '12°C',
        condition: 'Cloudy',
        location: 'Park',
        rain: 'Rain at noon',
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  expect(container.textContent).toContain('Daily briefing');
  expect(rows()).toMatch(/Check-in.*Class.*Pickup.*Schedule conflict.*Train.*Time uncertain/);
  expect(rows()).not.toContain('Lunch');
  expect(container.textContent).toContain('2 additional events are not shown');
  expect(container.textContent).toContain('Some calendars could not be read');
  expect(control('Schedule').getAttribute('aria-expanded')).toBe('false');
  expect(control('Schedule').textContent).toContain('5 events');
  await click('Schedule');
  expect(control('Schedule').getAttribute('aria-expanded')).toBe('true');
  expect(rows()).toMatch(/Check-in.*Class.*Lunch.*Pickup.*Train/);
  await click('Schedule');
  expect(rows()).not.toContain('Lunch');
  expect(container.querySelector('.line-clamp-3')).toBeTruthy();
  await click('A long morning');
  expect(container.querySelector('.line-clamp-3')).toBeNull();
  const weather = control('12°C').closest('details');
  expect(weather?.open).toBe(false);
  await click('12°C');
  expect(weather?.open).toBe(true);
  expect(weather?.textContent).toContain('Rain at noon · Park');
});

it('separates optional items from approvals, actions, dates and urgent work', async () => {
  const idle = {
    meta: 'Open commitment',
    detail: 'Still open in your records; no update for at least 7 days.',
  };
  const card = {
    ...daily,
    sections: [
      {
        type: 'attention',
        title: 'Needs you',
        items: [
          { title: 'Approve invoice', meta: 'A12' },
          { title: 'Try sketching', meta: 'Suggestion' },
        ],
      },
      {
        type: 'attention',
        title: 'Commitments to follow through',
        items: [
          { title: 'Due Friday', meta: 'Tomorrow' },
          { title: 'Follow up', ...idle },
          { title: 'Confirm report', ...idle, commitmentAction: { cardId: 'report' } },
        ],
      },
      { type: 'upcoming', title: 'People and important dates', items: [{ title: 'Birthday' }] },
      {
        type: 'upcoming',
        title: 'Coming up',
        items: [
          { title: 'Trip', meta: 'Monday' },
          { title: 'Appointment', meta: 'Today' },
        ],
      },
      { type: 'goals', title: 'Goals that moved', items: [{ title: 'Drawing' }] },
      { type: 'watches', title: 'Watches', items: [{ title: 'Price change' }] },
      mail,
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  expect(rows()).toMatch(/Approve invoice.*Due Friday.*Confirm report.*Birthday.*Appointment/);
  expect(rows()).not.toMatch(/Try sketching|Follow up|Trip|Drawing|Price change|Bookshop/);
  expect(control('Mail worth reading').textContent).toBe(mail.title);
  for (const label of [
    'Suggestions',
    'Open commitments',
    'Coming up',
    'Goals that moved',
    'Watches',
  ]) {
    expect(control(label).textContent).toContain('1');
    await click(label);
  }
  await click('Mail worth reading');
  expect(rows()).toMatch(/Try sketching.*Follow up.*Trip.*Drawing.*Price change.*Bookshop.*Museum/);
});

it('preserves the exact story targets and section dismissal when news is folded', async () => {
  vi.mocked(newsStoryFeedbackAction).mockResolvedValue(null);
  vi.mocked(pulseCardRatingAction).mockResolvedValue({
    receipt: { revision: 0, verdict: null },
    conflict: false,
  });
  vi.mocked(dismissPulseCardAction).mockImplementation(async (_, operationId) => ({
    operationId,
    dismissedAt: new Date(),
  }));
  const target = { conversationId: 'chat', messageId: 'message' };
  const card = {
    ...daily,
    newsDigestRatingId: 'news-1',
    sections: [
      mail,
      {
        type: 'news',
        title: 'Personal news',
        items: [
          { title: 'Local news', detail: 'Parks', url: 'https://example.test/story' },
          { title: 'Arts news', detail: 'Gallery' },
        ],
      },
    ],
  };
  await act(async () => root.render(<ResponseCards {...target} cards={[card]} timeZone="UTC" />));
  expect(rows()).not.toContain('Local news');
  await click('Personal news');
  expect(rows()).toMatch(/Local news.*Arts news/);
  expect(container.querySelector('a[href="https://example.test/story"]')).toBeTruthy();
  expect(newsStoryFeedbackAction).toHaveBeenCalledWith({ ...target, index: 1 });
  await click('Personal news');
  await click('Personal news');
  expect(newsStoryFeedbackAction).toHaveBeenCalledTimes(2);
  await click('Dismiss card');
  expect(dismissPulseCardAction).toHaveBeenCalledWith(
    { ...target, cardId: 'news-1' },
    expect.any(String),
  );
  expect(container.textContent).toContain('Card dismissed in Chat');
  expect(control('Mail worth reading')).toBeTruthy();
});

it.each([
  { ...daily, review: 'weekly', sections: [mail] },
  { ...daily, id: 'historical', sections: [mail] },
  {
    ...daily,
    sections: [
      {
        type: 'attention',
        title: 'Weather impact tomorrow',
        items: [{ title: 'Outdoor practice' }],
      },
    ],
  },
])('leaves dedicated and legacy briefings expanded (%#)', async (card) => {
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  expect(container.textContent).not.toContain('Daily briefing');
  expect(container.querySelector('summary.disclosure')).toBeNull();
  expect(rows()).toMatch(/Bookshop|Outdoor practice/);
});
