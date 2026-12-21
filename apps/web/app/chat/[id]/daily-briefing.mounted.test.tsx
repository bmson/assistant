// @vitest-environment jsdom
import type { UIMessage } from 'ai';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decideSuggestionInline } from '@/app/suggestions/actions';
import { newsStoryFeedbackAction } from '../news-feedback-actions';
import { dismissPulseCardAction, pulseCardRatingAction } from '../pulse-rating-actions';
import { openBriefing } from './briefing-dialog.fixture';
import { ChatLog } from './chat-log';
import { ResponseCards } from './response-card';

vi.mock('@/app/cards/actions', () => ({ refreshSavedCardInline: vi.fn() }));
vi.mock('@/app/tasks/actions', () => ({ cancelTask: vi.fn(), raiseTaskBudgetAndRetry: vi.fn() }));
vi.mock('@/app/suggestions/actions', () => ({
  decideSuggestionInline: vi.fn(),
  snoozeSuggestionInline: vi.fn(),
}));
vi.mock('@/app/approvals/actions', () => ({ resolveApprovalInline: vi.fn() }));
vi.mock('../actions', () => ({ recordRecallFeedbackAction: vi.fn() }));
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
  [
    ...(container.querySelector('dialog[open]') ?? container).querySelectorAll(
      'li, [data-briefing-highlight]',
    ),
  ]
    .filter((row) => !row.closest('[hidden], dialog:not([open]), details:not([open])'))
    .map((row) => row.textContent)
    .join(' ');
function control(name: string) {
  const button = [...container.querySelectorAll<HTMLElement>('summary, button')].find(
    (el) => !el.closest('[hidden], dialog:not([open])') && el.textContent?.startsWith(name),
  );
  if (!button) throw new Error(`Missing ${name}`);
  return button;
}
const click = (name: string) => act(async () => control(name).click());

const preview = () => container.querySelector('[data-briefing-preview]')?.textContent;
const count = () => container.querySelectorAll('[data-briefing-highlight]').length;

it('shows conflicts, uncertain times and the first appointment before the full saved schedule', async () => {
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
  expect(preview()).toContain('Daily briefing');
  expect(preview()).toContain('12°C · Cloudy');
  expect(count()).toBe(3);
  expect(rows()).toMatch(/Pickup.*Schedule conflict.*Train.*Time uncertain.*Check-in/);
  expect(rows()).not.toMatch(/Class|Lunch/);
  expect(preview()).not.toMatch(/not shown|Show full|more event/);
  expect(preview()).toContain('Some calendars could not be read');
  expect(preview()).not.toContain('A long morning');
  const button = control('Daily briefing');
  const panel = container.querySelector('dialog');
  expect(button.hasAttribute('aria-expanded')).toBe(false);
  expect(panel?.open).toBe(false);
  expect(panel?.getAttribute('aria-label')).toBe('Daily briefing details');
  await openBriefing(container);
  expect(panel?.open).toBe(true);
  expect(rows()).toMatch(/Check-in.*Class.*Lunch.*Pickup.*Train/);
  expect(panel?.textContent).toContain('Rain at noon');
  expect(panel?.textContent).toContain('Leave early.');
  await click('Close');
  expect(panel?.open).toBe(false);
  expect(rows()).not.toContain('Lunch');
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
  expect(count()).toBe(4);
  expect(rows()).toMatch(/Approve invoice.*Confirm report.*Appointment.*Bookshop/);
  expect(rows()).not.toMatch(/Try sketching|Follow up|Trip|Drawing|Price change|Museum/);
  await openBriefing(container);
  expect(rows()).toMatch(
    /Try sketching.*Follow up.*Birthday.*Trip.*Drawing.*Price change.*Bookshop.*Museum/,
  );
  expect(rows()).not.toMatch(/Suggestion|Open commitment|Still open in your records/);
  expect(rows()).toContain('No update for at least 7 days. Still needed?');
});

it('preserves the exact story targets and section dismissal when news is shown alongside email', async () => {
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
      {
        type: 'news',
        title: 'Personal news',
        items: [
          { title: 'Local news', detail: 'Parks', url: 'https://example.test/story' },
          { title: 'Arts news', detail: 'Gallery' },
        ],
      },
      mail,
    ],
  };
  await act(async () => root.render(<ResponseCards {...target} cards={[card]} timeZone="UTC" />));
  expect(count()).toBe(2);
  expect(rows()).toMatch(/Bookshop.*Local news/);
  expect(rows()).not.toContain('Parks');
  expect(container.textContent?.match(/Parks/g)).toHaveLength(1);
  await openBriefing(container);
  expect(rows()).toMatch(/Local news.*Parks.*Arts news.*Gallery/);
  expect(container.querySelector('a[href="https://example.test/story"]')).toBeTruthy();
  expect(newsStoryFeedbackAction).toHaveBeenCalledWith({ ...target, index: 1 });
  await click('Close');
  await openBriefing(container);
  expect(newsStoryFeedbackAction).toHaveBeenCalledTimes(2);
  await click('Dismiss card');
  expect(dismissPulseCardAction).toHaveBeenCalledWith(
    { ...target, cardId: 'news-1' },
    expect.any(String),
  );
  expect(container.textContent).toContain('Card dismissed in Chat');
  await click('Close');
  expect(rows()).not.toContain('Local news');
  expect(rows()).toContain('Bookshop');
});

it.each([
  { ...daily, id: 'weekly-renewal:example', review: 'weekly', sections: [mail] },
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
  expect(preview()).toBeUndefined();
  expect(rows()).toMatch(/Bookshop|Outdoor practice/);
});

it('keeps Sunday coverage limits and leaves secondary actions in details', async () => {
  const card = {
    ...daily,
    id: 'weekly-review-v1:00000000-0000-4000-8000-000000000001:2030-04-29',
    review: 'weekly',
    lead: 'Some care coverage could not be verified.',
    sections: [
      {
        type: 'attention',
        title: 'Week-ahead logistics',
        items: [
          { title: 'Early pickup', detail: 'Tuesday at 12 PM.' },
          { title: 'School closed', detail: 'Friday. Care coverage is unverified.' },
          { title: 'Class overlaps practice', detail: 'Monday, 3 PM – 4 PM.' },
          { title: 'Care coverage needed', detail: 'Thursday.' },
        ],
      },
      {
        type: 'upcoming',
        title: 'Renewing in three days',
        items: [{ title: 'Annual pass', detail: 'Wednesday.' }],
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  expect(count()).toBe(3);
  expect(preview()).toContain('Weekly review');
  expect(preview()).toContain(card.lead);
  expect(preview()).not.toContain('2 more items need attention');
  expect(rows()).toMatch(/Early pickup.*Class overlaps practice.*Care coverage needed/);
  expect(rows()).not.toContain('Annual pass');
  await openBriefing(container);
  expect(rows()).toMatch(
    /Early pickup.*School closed.*Class overlaps practice.*Care coverage needed.*Annual pass/,
  );
});

it('shortens repeated dates only in Sunday highlights and prioritizes early dismissal', async () => {
  const conflict = 'Tue, Dec 22, 4:00 PM – Tue, Dec 22, 4:30 PM. Review both commitments.';
  const gap = 'Wed, Dec 23, 11:30 AM – Wed, Dec 23, 2:00 PM. Confirm who can cover this time.';
  const pickup = 'Early dismissal all week, pickups at 1:00 PM PST';
  const card = {
    ...daily,
    review: 'weekly',
    sections: [
      {
        type: 'attention',
        title: 'Week-ahead logistics',
        items: [
          { title: 'Routine update' },
          { title: 'Piano overlaps swim class', detail: conflict },
          { title: 'Care coverage needed', detail: gap },
          { title: pickup, detail: 'Student' },
        ],
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="Pacific/Honolulu" />));
  expect(rows()).toContain('Tue, Dec 22 · 4:00 PM–4:30 PM');
  expect(rows()).toContain('Wed, Dec 23 · 11:30 AM–2:00 PM');
  expect(rows()).toContain(pickup);
  expect(rows()).not.toContain('Routine update');
  await openBriefing(container);
  expect(rows()).toContain(conflict);
  expect(rows()).toContain(gap);
  const overnight = 'Tue, Dec 22, 11:30 PM – Wed, Dec 23, 1:00 AM. Review both commitments.';
  const changed = {
    ...card,
    sections: [
      {
        type: 'attention',
        title: 'Week-ahead logistics',
        items: [
          { title: 'Shift overlaps practice', detail: overnight },
          { title: 'Piano overlaps swim class', detail: conflict + ' Check the venue.' },
        ],
      },
    ],
  };
  await act(async () =>
    root.render(<ResponseCards key="other" cards={[changed]} timeZone="UTC" />),
  );
  expect(rows()).toContain(overnight);
  expect(rows()).toContain(conflict + ' Check the venue.');
});

it('refreshes saved wording without shifting a wall time, dropping uncertainty, or repeating metadata', async () => {
  const card = {
    ...daily,
    sections: [
      {
        type: 'attention',
        title: 'Needs you',
        items: [
          {
            title:
              'Utility invoice due 2026-12-31T14:30:00 America/Los_Angeles, from City Power — want a reminder beforehand?',
            meta: 'Suggestion',
          },
          { title: 'A booking may have changed', meta: 'Suggestion' },
        ],
      },
      {
        type: 'attention',
        title: 'Commitments to follow through',
        items: [
          {
            title: 'Send draft',
            detail: 'Still open in your records; due yesterday.',
            meta: 'Past recorded due date',
          },
          { title: 'Phone call', detail: 'Last updated Dec 28, 2026', meta: 'Open commitment' },
          {
            title: 'Message',
            detail:
              'Still open in your records; no update for at least 2 days. Check whether this still needs follow-through.',
            meta: 'Open commitment',
          },
        ],
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="Pacific/Auckland" />));
  expect(rows()).toContain('Was due yesterday');
  expect(count()).toBe(1);
  expect(rows()).not.toMatch(/Utility invoice|Phone call|A booking may have changed/);
  await openBriefing(container);
  expect(rows()).toContain(
    'Utility invoiceDue Dec 31, 2026 at 14:30 America/Los_Angeles · From City PowerSet an advance reminder?',
  );
  expect(rows()).toContain('A booking may have changed');
  expect(rows()).toContain('Last updated Dec 28, 2026');
  expect(rows()).toContain('No update for at least 2 days. Still needed?');
  expect(rows()).not.toMatch(
    /Suggestion|Open commitment|Past recorded due date|Still open in your records/,
  );
});

it('uses one dialog for the whole Chat message and keeps the original suggestion target', async () => {
  const saved = vi.mocked(decideSuggestionInline);
  saved.mockResolvedValue({ ok: true });
  const log = [
    {
      id: 'assistant-1',
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Synonymous prose from the digest.' },
        { type: 'data-card', data: { ...daily, sections: [mail] } },
        ...['First', 'Second', 'Third', 'Fourth'].map((title, index) => ({
          type: 'data-card',
          data: {
            kind: 'proactive-alert',
            id: `alert-${index}`,
            category: 'email',
            title,
            summary: 'Check the original notice.',
            urgencyLabel: 'Today',
          },
        })),
        {
          type: 'suggestion',
          suggestionId: 'suggestion-1',
          status: 'pending',
          summary: 'Workshop on 2026-12-31, from School — add or update your calendar?',
          proposedAction: 'Add workshop',
        },
        {
          type: 'suggestion',
          suggestionId: 'suggestion-2',
          status: 'pending',
          summary: 'Remove the cancelled flight on Dec 31, 2026, 9:15 PM PST from your calendar?',
          proposedAction: 'Remove flight',
        },
      ],
    },
  ] as unknown as UIMessage[];
  await act(async () =>
    root.render(
      <ChatLog
        log={log}
        notificationMode={true}
        busy={false}
        streaming={false}
        agentTimezone="UTC"
        renderedNow={new Date('2026-09-22T12:01:00Z')}
        initialMessageIds={new Set(['assistant-1'])}
        onSend={() => {}}
        onRunForReal={() => {}}
      />,
    ),
  );
  expect(count()).toBe(4);
  expect(preview()).not.toContain('1 more item needs attention');
  expect(preview()).not.toContain('Includes suggested next steps');
  expect(container.textContent).not.toContain('Synonymous prose');
  expect(
    container.querySelectorAll('[data-response-card]:not([hidden] *, dialog:not([open]) *)'),
  ).toHaveLength(0);
  expect(container.querySelectorAll('button:not([hidden] *, dialog:not([open]) *)')).toHaveLength(
    1,
  );
  await openBriefing(container);
  expect(container.textContent).toContain('Fourth');
  const lines = [...container.querySelectorAll('li p')].map((p) => p.textContent);
  expect(lines).toEqual(
    expect.arrayContaining([
      'Workshop',
      'Dec 31, 2026 · From School',
      'Add or update this event?',
      'Cancelled flight',
      'Dec 31, 2026, 9:15 PM PST',
      'Remove from your calendar?',
    ]),
  );
  await click('Start task');
  expect(saved).toHaveBeenCalledWith('suggestion-1', 'accepted');
  await click('Close');
  await openBriefing(container);
  expect(saved).toHaveBeenCalledTimes(1);
});

it('leaves saved dismissals out of the highlights without losing the Show card control', async () => {
  vi.mocked(pulseCardRatingAction).mockResolvedValue({
    receipt: { revision: 0, verdict: null },
    conflict: false,
    dismissal: { operationId: 'already-dismissed', dismissedAt: new Date() },
  });
  const alert = {
    kind: 'proactive-alert',
    id: 'alert-1',
    title: 'Suppressed headline',
    category: 'email',
    summary: 'Check the original notice.',
    urgencyLabel: 'Today',
    pulseRatingAvailable: true,
  };
  await act(async () =>
    root.render(
      <ResponseCards
        conversationId="chat"
        messageId="message"
        cards={[{ ...daily, sections: [mail] }, alert]}
        timeZone="UTC"
      />,
    ),
  );
  expect(preview()).not.toContain(alert.title);
  expect(preview()).toContain('Bookshop');
  await openBriefing(container);
  await click('Show card');
  expect(container.textContent).toContain(alert.title);
});

it.each(['daily', 'weekly'])(
  'keeps a quiet %s message to one fallback, with all optional questions in the full view',
  async (kind) => {
    const card = {
      ...daily,
      review: kind === 'weekly' ? 'weekly' : undefined,
      sections: [
        {
          type: 'attention',
          title: 'Needs you',
          items: ['Try sketching', 'Review book list', 'Plan a walk'].map((title) => ({
            title,
            meta: 'Suggestion',
          })),
        },
      ],
    };
    await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
    expect(count()).toBe(1);
    expect(rows()).toBe('Try sketching');
    expect(preview()).not.toContain('need attention');
    await openBriefing(container);
    expect(rows()).toMatch(/Try sketching.*Review book list.*Plan a walk/);
  },
);

it.each(['Leave by', 'Leave at', 'Depart by', 'Head out by'])(
  'keeps a %s instruction alongside selected mail and a personal follow-up',
  async (phrase) => {
    const instruction = `${phrase} 8:15 AM for rehearsal`;
    const card = {
      ...daily,
      lead: `${instruction}. You also have new mail.`,
      sections: [
        {
          type: 'agenda',
          title: 'Schedule',
          complete: false,
          items: [{ title: 'Rehearsal', time: '9 AM', day: 'Today' }],
        },
        {
          type: 'news',
          title: 'Personal news',
          items: [{ title: 'Park update', detail: 'Saved interest' }],
        },
        {
          type: 'attention',
          title: 'Needs you',
          items: [{ title: 'Try sketching', meta: 'Suggestion' }],
        },
        {
          type: 'attention',
          title: 'Commitments to follow through',
          items: [
            { title: 'Order books', meta: 'Open commitment', detail: 'Last updated Dec 28, 2026' },
          ],
        },
        mail,
      ],
    };
    await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
    expect(count()).toBe(4);
    expect(rows()).toContain(instruction);
    expect(rows()).toContain('Rehearsal');
    expect(preview()).toContain('Some calendars could not be read.');
    expect(rows()).toMatch(/Rehearsal.*Bookshop.*Order books/);
    expect(preview()).not.toMatch(/new mail|Try sketching|Park update/);
    await openBriefing(container);
    expect(container.textContent).toContain(card.lead);
    expect(rows()).toMatch(/Park update.*Try sketching.*Order books.*Bookshop/);
  },
);

it('counts repeated urgent alerts only once, including beyond the preview', async () => {
  const alerts = ['A', 'B', 'A', 'C', 'D', 'D'].map((name, index) => ({
    kind: 'proactive-alert',
    category: 'security',
    id: `alert-${index}`,
    title: `Check ${name}`,
    urgencyLabel: 'Today',
    summary: 'Review notice',
  }));
  const card = {
    ...daily,
    review: 'weekly',
    lead: 'Some calendars could not be checked.',
    sections: [mail],
  };
  const service = {
    kind: 'status',
    id: `vehicle-service:${'b'.repeat(64)}`,
    title: 'Maintenance due',
    detail: 'Check service date',
  };
  await act(async () =>
    root.render(<ResponseCards cards={[card, ...alerts, service]} timeZone="UTC" />),
  );
  expect(count()).toBe(3);
  expect(rows()).toMatch(/Check A.*Check B.*Check C/);
  expect(preview()).toContain(card.lead);
  expect(preview()).not.toContain('1 more item needs attention');
  await openBriefing(container);
  expect(container.querySelector('dialog')?.textContent?.match(/Check A/g)).toHaveLength(2);
  expect(container.querySelector('dialog')?.textContent?.match(/Check D/g)).toHaveLength(2);
  expect(container.textContent).toContain('Maintenance due');
});

it('keeps local deadlines ahead of older records without changing the saved list', async () => {
  const card = {
    ...daily,
    sections: [
      {
        type: 'attention',
        title: 'Commitments to follow through',
        items: [
          ...['One', 'Two', 'Three'].map((title) => ({
            title,
            meta: 'Past recorded due date',
            detail: 'Was due Dec 1, 2026 at 11:30 AM',
          })),
          { title: 'School form', meta: 'Open commitment', detail: 'Due tomorrow at 8:00 AM' },
          { title: 'Call back', meta: 'Open commitment', detail: 'Due today at 5:00 PM' },
        ],
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  expect(count()).toBe(3);
  expect(rows()).toMatch(/Call back.*Due today.*School form.*Due tomorrow.*One/);
  expect(preview()).not.toContain('2 more items need attention');
  await openBriefing(container);
  expect(rows()).toMatch(/One.*Two.*Three.*School form.*Call back/);
});

it('separates the current subject, saved time, source and proposed action', async () => {
  const card = {
    ...daily,
    sections: [
      {
        type: 'attention',
        title: 'Needs you',
        items: [
          {
            meta: 'Suggestion',
            title:
              '“Field trip” from School is due Dec 26, 2026 at 2:30 PM PST. Set a reminder two days before?',
          },
          {
            meta: 'Suggestion',
            title: 'Add or update “Music lesson” for Jan 3, 2027 on your calendar?',
          },
          {
            meta: 'Suggestion',
            title: 'Add or update “Lesson “New”” for Jan 3, 2027 on your calendar?',
          },
        ],
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="Pacific/Auckland" />));
  expect(count()).toBe(1);
  await openBriefing(container);
  const lines = [...container.querySelectorAll('li span')].map((span) => span.textContent);
  expect(lines).toEqual(
    expect.arrayContaining([
      'Field trip',
      'Due Dec 26, 2026 at 2:30 PM PST · From School',
      'Set a reminder two days before?',
      'Music lesson',
      'Jan 3, 2027',
      'Add or update this event?',
      'Add or update “Lesson “New”” for Jan 3, 2027 on your calendar?',
    ]),
  );
});

it('keeps unverified care visible when it is below the weekly cutoff', async () => {
  const card = {
    ...daily,
    id: 'weekly-review-v1:00000000-0000-4000-8000-000000000001:2030-04-29',
    review: 'weekly',
    sections: [
      {
        type: 'attention',
        title: 'Week-ahead logistics',
        items: [
          ...['Piano', 'Art', 'Swimming'].map((title) => ({ title: title + ' overlaps practice' })),
          { title: 'Early pickup', detail: 'Friday. Care after pickup is unverified.' },
        ],
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  expect(rows()).not.toContain('Early pickup');
  expect(preview()).toContain('Care after pickup is unverified.');
});

it.each([
  ['2026-12-21 to 2026-12-27', 'Dec 21–27, 2026'],
  ['2026-11-30 to 2026-12-06', 'Nov 30–Dec 6, 2026'],
  ['2026-12-28 to 2027-01-03', 'Dec 28, 2026–Jan 3, 2027'],
  ['2028-02-29 to 2028-03-06', 'Feb 29–Mar 6, 2028'],
  ['2026-02-29 to 2026-03-07', '2026-02-29 to 2026-03-07'],
  ['2026-03-01 to 2026-02-28', '2026-03-01 to 2026-02-28'],
  ['2026-04-25 to 2026-04-31', '2026-04-25 to 2026-04-31'],
  ['Later this week', 'Later this week'],
])('keeps the review range %s on its original civil dates', async (date, label) => {
  const card = { ...daily, review: 'weekly', date, sections: [mail] };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="Pacific/Honolulu" />));
  expect(preview()).toContain(`Weekly review · ${label}`);
  await openBriefing(container);
  expect(container.textContent).toContain(date);
});

it('keeps one care warning after dismissing a weekly row and across a saved dismissal', async () => {
  const schoolId = `school-closure:${'a'.repeat(64)}`;
  const rating = vi.mocked(pulseCardRatingAction);
  const initial = { receipt: { revision: 0, verdict: null }, conflict: false };
  rating.mockResolvedValue(initial);
  vi.mocked(dismissPulseCardAction).mockImplementation(async (_, operationId) => ({
    operationId,
    dismissedAt: new Date(),
  }));
  const warning = 'Care after pickup is unverified.';
  const row = {
    title: 'Early pickup',
    detail: `Thursday. ${warning}`,
    weeklySchoolRatingId: schoolId,
  };
  const card = {
    ...daily,
    id: 'weekly-review-v1:00000000-0000-4000-8000-000000000001:2030-04-29',
    review: 'weekly',
    sections: [{ type: 'attention', title: 'Week-ahead logistics', items: [row] }],
  };
  const mount = (key: string, lead = '') =>
    act(async () =>
      root.render(
        <ResponseCards
          key={key}
          cards={[{ ...card, lead }]}
          timeZone="UTC"
          conversationId="chat"
          messageId="review"
        />,
      ),
    );
  await mount('initial');
  expect(rows()).toContain('Early pickup');
  expect(preview()?.split(warning)).toHaveLength(2);
  await openBriefing(container);
  expect(rows()).toContain(row.detail);
  await click('Dismiss card');
  expect(dismissPulseCardAction).toHaveBeenCalledWith(
    { conversationId: 'chat', messageId: 'review', cardId: schoolId },
    expect.any(String),
  );
  await click('Close');
  expect(preview()).not.toContain('Early pickup');
  expect(preview()?.split(warning)).toHaveLength(2);
  rating.mockResolvedValue({
    ...initial,
    dismissal: { operationId: 'dismissed', dismissedAt: new Date() },
  });
  await mount('reopen');
  expect(preview()).not.toContain('Early pickup');
  expect(preview()?.split(warning)).toHaveLength(2);
  const limitation = 'Some care coverage could not be verified.';
  await mount('lead', `Some calendars could not be checked. ${limitation}`);
  expect(preview()?.split(limitation)).toHaveLength(2);
  expect(preview()).not.toContain(warning);
  await openBriefing(container);
  await click('Show card');
  expect(rows()).toContain(row.detail);
});

it('accepts saved ICU clock separators and only valid dates for quoted proposals', async () => {
  const invalid = [
    'Add or update “Party” for later on your calendar?',
    'Add or update “Leap day” for Feb 29, 2026 on your calendar?',
    'Add or update “Meeting” for Apr 31, 2026 at 1:20 PM PDT on your calendar?',
    'Add or update “Meeting” for Oct 28, 2026 at 13:20 PM PDT on your calendar?',
    'Add or update “Details” for Dec 20, 2026 at 1:60 PM PST on your calendar?',
    'Add or update “Course” for Dec 23, 2026 at 2:00 PM on your calendar?',
    'Add or update “Lesson” for Dec 23, 2026 at 2:00 PM UNKNOWN on your calendar?',
    'Add or update “Tour” for Dec 23, 2026 at 2:00 PM GMT+99 on your calendar?',
    '“Books” from A is due B is due Dec 23, 2026. Set a reminder two days before?',
    '“Room” from Club is due soon. Set a reminder two days before?',
    '“Trip” from  is due Feb 29, 2028. Set a reminder two days before?',
    '“Payment “one”” is due Feb 29, 2028. Set a reminder two days before?',
  ];
  const titles = [
    'Add or update “Dance class” for Dec 21, 2026, 1:38 AM PST on your calendar?',
    '“Booking” is due Feb 29, 2028. Set a reminder two days before?',
    '“Invoice” from Studio is due Feb 29, 2028 at 4:00 PM GMT+5:30. Set a reminder two days before?',
    ...invalid,
  ];
  const card = {
    ...daily,
    sections: [
      {
        type: 'attention',
        title: 'Needs you',
        items: titles.map((title) => ({ meta: 'Suggestion', title })),
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="Pacific/Auckland" />));
  await openBriefing(container);
  const lines = [...container.querySelectorAll('li span')].map((span) => span.textContent);
  expect(lines).toEqual(
    expect.arrayContaining([
      'Dance class',
      'Dec 21, 2026, 1:38 AM PST',
      'Booking',
      'Due Feb 29, 2028',
      'Invoice',
      'Due Feb 29, 2028 at 4:00 PM GMT+5:30 · From Studio',
      ...invalid,
    ]),
  );
});

it('splits exact booking proposals without guessing a source or shifting the saved date', async () => {
  const titles = [
    'Flight',
    'Hotel check-in',
    'Hotel check-out',
    'Booking departure',
    'Booking arrival',
    'Booking',
  ];
  const day = 'Feb 29, 2028';
  const timed = 'Dec 31, 2026 at 11:30 PM GMT+5:30';
  const invalid = [
    'Add or update your flight AC123 for Feb 29, 2028 on your calendar?',
    'Remove the cancelled train on Feb 29, 2028 from your calendar?',
    'Add or update your flight for Dec 31, 2026 for Jan 1, 2027 on your calendar?',
    'Remove the cancelled hotel check-in on Feb 29, 2026 from your calendar?',
    'Add or update your hotel check-out for Dec 31, 2026 at 2:00 PM UNKNOWN on your calendar?',
    'Remove the cancelled flight on Dec 31, 2026, 13:30 PM PST from your calendar?',
    'Remove the cancelled booking on Dec 31, 2026 from your calendar? Keep the return trip.',
  ];
  const proposals = titles.flatMap((title) => [
    `Add or update your ${title.toLowerCase()} for ${day} on your calendar?`,
    `Remove the cancelled ${title.toLowerCase()} on ${timed} from your calendar?`,
  ]);
  const card = {
    ...daily,
    sections: [
      {
        type: 'attention',
        title: 'Needs you',
        items: [...proposals, ...invalid].map((title) => ({ meta: 'Suggestion', title })),
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="Pacific/Auckland" />));
  await openBriefing(container);
  const lines = [...container.querySelectorAll('li')].map((row) =>
    [...row.querySelectorAll('span')].map((span) => span.textContent),
  );
  for (const title of titles) {
    expect(lines).toContainEqual([title, day, 'Add or update this event?']);
    expect(lines).toContainEqual([
      `Cancelled ${title.toLowerCase()}`,
      timed,
      'Remove from your calendar?',
    ]);
  }
  for (const summary of invalid) expect(lines).toContainEqual([summary]);
});

it('shows one routine appointment and one copy of a ranked deadline', async () => {
  const card = {
    ...daily,
    sections: [
      {
        title: 'Schedule',
        type: 'agenda',
        complete: true,
        items: ['Studio', 'Practice', 'Class'].map((title) => ({
          day: 'Today',
          time: '10 AM',
          title,
        })),
      },
      {
        type: 'attention',
        title: 'Commitments to follow through',
        items: [{ title: 'Return form', detail: 'Due tomorrow at 2 PM', meta: 'Open commitment' }],
      },
    ],
  };
  const alert = {
    kind: 'proactive-alert',
    id: 'due',
    category: 'commitment',
    urgencyLabel: 'Upcoming',
    title: 'Return form',
    summary: 'Due tomorrow at 2 PM',
  };
  await act(async () => root.render(<ResponseCards cards={[card, alert]} timeZone="UTC" />));
  expect(count()).toBe(2);
  expect(rows()).toMatch(/Return formDue tomorrow at 2 PM.*Studio/);
  expect(rows()).not.toMatch(/Upcoming|Practice|Class/);
  await openBriefing(container);
  expect(rows()).toMatch(/Studio.*Practice.*Class/);
});

it('keeps routine Sunday logistics behind the early pickup', async () => {
  const card = {
    ...daily,
    id: 'weekly-review-v1:00000000-0000-4000-8000-000000000001:2030-04-29',
    review: 'weekly',
    sections: [
      {
        type: 'attention',
        title: 'Week-ahead logistics',
        items: ['Trip', 'Studio', 'Practice', 'Early pickup'].map((title) => ({ title })),
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  expect(rows()).toBe('Early pickup');
  expect(preview()).not.toContain('need attention');
  await openBriefing(container);
  expect(rows()).toMatch(/Trip.*Studio.*Practice.*Early pickup/);
});

it('puts the subject and date before the suggestion question', async () => {
  const card = {
    ...daily,
    sections: [
      {
        type: 'attention',
        title: 'Needs you',
        items: [
          {
            meta: 'Suggestion',
            title: '“Trip form” from School is due Dec 24, 2026. Set a reminder two days before?',
          },
        ],
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  expect(rows()).toBe('Trip formDue Dec 24, 2026 · From School · Set a reminder two days before?');
});

it('keeps observances below two timed plans, a deadline and the partial-calendar warning', async () => {
  const card = {
    ...daily,
    lead: 'Briefing: 3 events worth a look.',
    sections: [
      {
        type: 'agenda',
        title: 'Schedule',
        complete: false,
        items: [
          { day: 'Today', time: 'All day', title: 'Winter festival' },
          { day: 'Today', time: 'All day', title: 'Museum day' },
          { day: 'Today', time: '9 AM', title: 'Rehearsal', location: 'Studio 4' },
          { day: 'Today', time: '3 PM', title: 'Pickup' },
        ],
      },
      {
        type: 'weather',
        title: 'Weather',
        temperature: '14°C',
        condition: 'Cloudy',
        rain: '40% chance of rain',
      },
      {
        type: 'attention',
        title: 'Commitments to follow through',
        items: [{ title: 'Return form', detail: 'Due today at 4 PM', meta: 'Open commitment' }],
      },
      mail,
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  expect(rows()).toMatch(/Return form.*Rehearsal.*Studio 4.*Pickup/);
  expect(preview()).toContain('Some calendars could not be read.');
  expect(preview()).toContain('All day · Winter festival');
  expect(preview()).not.toMatch(/\+1|Museum day/);
  expect(rows()).toMatch(/Studio 4.*Bookshop.*Pickup/);
  expect(preview()).toContain('40% chance of rain');
  expect(preview()).not.toContain('2 emails');
  expect(preview()).not.toContain(card.lead);
  await openBriefing(container);
  expect(container.textContent).toContain('Museum day');
});

it('shows the saved takeaway and upcoming date on an all-day schedule', async () => {
  const card = {
    ...daily,
    lead: 'The venue changed overnight.',
    sections: [
      {
        type: 'agenda',
        title: 'Schedule',
        complete: false,
        items: [{ day: 'Today', time: 'All day', title: 'Winter festival' }],
      },
      {
        type: 'upcoming',
        title: 'Coming up',
        items: [{ title: 'Workshop', meta: 'Dec 22, 2026', detail: 'From Studio' }],
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  expect(rows()).toMatch(/Workshop.*Dec 22, 2026/);
  expect(preview()).toContain(card.lead);
  expect(preview()).toContain('All day · Winter festival');
});

it('does not imply free time when incomplete calendars only list an observance', async () => {
  const card = {
    ...daily,
    lead: 'Your briefing is ready.',
    sections: [
      {
        type: 'agenda',
        title: 'Schedule',
        complete: false,
        items: [{ day: 'Today', time: 'All day', title: 'Winter festival' }],
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  expect(count()).toBe(0);
  expect(preview()).not.toContain('No timed events listed in this briefing.');
  expect(preview()).toContain('Some calendars could not be read.');
  expect(preview()).toContain('All day · Winter festival');
  expect(preview()).not.toContain(card.lead);
});

it('leads with a saved subject and a watched change before a second appointment', async () => {
  const card = {
    ...daily,
    sections: [
      {
        type: 'agenda',
        title: 'Schedule',
        complete: true,
        items: [
          { title: 'Check-in', day: 'Today', time: '9 AM' },
          { title: 'Practice', day: 'Today', time: '3 PM' },
        ],
      },
      {
        type: 'mail',
        title: 'Mail worth reading (2 of 8)',
        items: [
          { title: 'Studio', detail: 'Re: Fwd:  Room change' },
          { title: 'Library', detail: 'New books' },
        ],
      },
      {
        type: 'watches',
        title: 'Watches that fired',
        items: [{ title: 'Gallery passes', detail: 'Saturday tickets available' }],
      },
      { type: 'upcoming', title: 'Coming up', items: [{ title: 'Concert', meta: 'Friday' }] },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  expect(count()).toBe(4);
  expect(rows()).toMatch(
    /Check-in.*Room changeEmail · Studio.*Gallery passesSaturday tickets available.*Concert/,
  );
  expect(preview()).not.toMatch(/Re:|Fwd:|New books|Practice|2 of 8|Show full/);
  await openBriefing(container);
  expect(rows()).toMatch(/Practice.*Re: Fwd:.*Room change.*New books/);
});

it('keeps the saved goal action, skips a duplicate subject and hides the census', async () => {
  const card = {
    ...daily,
    lead: 'Briefing: 3 items.',
    sections: [
      {
        type: 'agenda',
        title: 'Schedule',
        complete: true,
        items: [{ title: 'Workshop', time: '10 AM', day: 'Today' }],
      },
      {
        type: 'mail',
        title: 'Mail worth reading',
        items: [
          { title: 'Studio', detail: 'Re: Workshop' },
          { title: 'Library', detail: 'Reading list' },
        ],
      },
      {
        type: 'goals',
        title: 'Goals that moved',
        items: [{ title: 'First draft', detail: 'active — next: Outline the last chapter' }],
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  expect(rows()).toMatch(
    /Workshop.*Reading listEmail · Library.*First draftGoal · Outline the last chapter/,
  );
  expect(preview()).not.toMatch(/active — next|Briefing:|Studio/);
  await act(async () =>
    root.render(
      <ResponseCards cards={[{ ...daily, lead: card.lead, sections: [] }]} timeZone="UTC" />,
    ),
  );
  expect(preview()).toContain('Daily briefing');
  expect(preview()).not.toContain(card.lead);
});

it('keeps a specific calendar outage visible and gives a generic warning a quiet label', async () => {
  const card = {
    ...daily,
    sections: [
      {
        type: 'attention',
        title: 'Calendar coverage',
        items: [{ title: 'Some calendars could not be read' }],
      },
      {
        type: 'attention',
        title: 'Weather impact',
        items: [{ title: 'Outdoor calendar coverage is incomplete' }],
      },
    ],
  };
  await act(async () => root.render(<ResponseCards cards={[card]} timeZone="UTC" />));
  const header = container.querySelector('[data-briefing-preview]');
  expect(
    header?.querySelector('[title="Some calendars could not be read"] .sr-only')?.textContent,
  ).toBe('Some calendars could not be read');
  expect(header?.querySelector('p:not(.sr-only)')?.textContent).toBe(
    'Outdoor calendar coverage is incomplete',
  );
});
