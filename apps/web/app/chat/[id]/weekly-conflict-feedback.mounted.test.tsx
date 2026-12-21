// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dismissPulseCardAction, pulseCardRatingAction } from '../pulse-rating-actions';
import { openBriefing } from './briefing-dialog.fixture';
import { ResponseCards } from './response-card';

vi.mock('../pulse-rating-actions', () => ({
  pulseCardRatingAction: vi.fn(),
  dismissPulseCardAction: vi.fn(),
}));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));

const conversationId = '00000000-0000-4000-8000-000000000002';
const messageId = '00000000-0000-4000-8000-000000000003';
const cardId = `weekly-calendar-conflict:${'a'.repeat(64)}`;
const target = { conversationId, messageId, cardId };
const legacy = {
  title: 'Rehearsal overlaps class',
  detail: 'Monday 3 PM – Monday 4 PM. Review both commitments.',
};
const conflict = { ...legacy, weeklyConflictRatingId: cardId };
const duty = {
  title: 'On call',
  detail: 'Tuesday',
  weeklyOnCallRatingId: `weekly-on-call:${'b'.repeat(64)}`,
};
const school = { title: 'School closed', weeklySchoolRatingId: `school-closure:${'c'.repeat(64)}` };
const logistics = (items: object[]) => ({
  type: 'attention',
  title: 'Week-ahead logistics',
  items,
});
const review = {
  kind: 'briefing',
  id: 'weekly-review-v1:00000000-0000-4000-8000-000000000001:2026-11-23',
  review: 'weekly',
  date: '2026-11-23 to 2026-11-29',
  sections: [logistics([conflict])],
};

const rate = vi.mocked(pulseCardRatingAction);
const dismiss = vi.mocked(dismissPulseCardAction);
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  root = createRoot(container);
  rate.mockResolvedValue(null);
});
afterEach(async () => {
  await act(async () => root.unmount());
  rate.mockReset();
  dismiss.mockReset();
  vi.unstubAllGlobals();
});

const mount = (
  key: string,
  sections: object[],
  patch: object = {},
  siblings: (typeof review)[] = [],
) =>
  act(async () =>
    root.render(
      <ResponseCards
        key={key}
        conversationId={conversationId}
        messageId={messageId}
        timeZone="UTC"
        cards={[{ ...review, sections, ...patch }, ...siblings]}
      />,
    ),
  );
const preview = () => container.querySelector('[data-briefing-preview]');
function row(index = 0) {
  const item = container.querySelectorAll('li')[index];
  if (!item) throw new Error('Missing logistics row');
  return item;
}
async function click(label: string) {
  const control = [...container.querySelectorAll<HTMLElement>('button, summary')].find(
    (button) =>
      button.textContent === label &&
      !button.closest('[hidden], dialog:not([open]), details:not([open]) > :not(summary)'),
  );
  if (!control) throw new Error(`Missing visible ${label}`);
  await act(async () => control.click());
}

it('withholds conflict controls for unmarked, mixed, copied and ambiguous rows', async () => {
  const sections = review.sections;
  await mount('legacy', [logistics([legacy])]);
  await mount('other-review', sections, { review: 'daily' });
  await mount('other-layout', sections, { presentation: 'ranked' });
  await mount('two-reviews', sections, {}, [{ ...review, id: review.id.replace('23', '30') }]);
  await mount('two-sections', [...sections, logistics([legacy])]);
  await mount('wrong-section', [{ ...logistics([conflict]), type: 'upcoming' }]);
  await mount('copy', [...sections, { ...logistics([conflict]), title: 'Other' }]);
  await mount('too-many', [
    logistics([conflict, ...Array.from({ length: 7 }, (_, i) => ({ title: `Other ${i}` }))]),
  ]);
  for (const [i, patch] of [
    { weeklyConflictRatingId: cardId.slice(0, -1) },
    { weeklyConflictRatingId: cardId.toUpperCase() },
    { weeklyConflictRatingId: duty.weeklyOnCallRatingId },
    { weeklyConflictRatingId: ` ${cardId}` },
    { source: { kind: 'occasion' } },
    { title: '  ' },
    { detail: '' },
    { weeklySchoolRatingId: school.weeklySchoolRatingId },
    { weeklyOnCallRatingId: duty.weeklyOnCallRatingId },
    { weeklyRenewalRatingId: `renewal:weekly-t3:${'d'.repeat(64)}` },
  ].entries()) {
    await mount(`invalid-${i}`, [logistics([{ ...conflict, ...patch }])]);
  }
  expect(rate).not.toHaveBeenCalled();
  await mount('duplicate', [logistics([conflict, { ...conflict, title: 'Other overlap' }, duty])]);
  expect(rate.mock.calls).toEqual([[{ ...target, cardId: duty.weeklyOnCallRatingId }]]);
  rate.mockClear();
  await mount('unverified', sections);
  expect(rate.mock.calls).toEqual([[target]]);
  await openBriefing(container);
  expect(row().textContent).toContain(conflict.title);
  expect(row().querySelector('summary, button')).toBeNull();
  expect(dismiss).not.toHaveBeenCalled();
});

it('offers feedback only in the details dialog and respects the saved dismissal in highlights', async () => {
  const empty = { conflict: false, receipt: { revision: 0, verdict: null } };
  let saved: NonNullable<Awaited<ReturnType<typeof pulseCardRatingAction>>> = empty;
  rate.mockImplementation(async (input, choice) => {
    if (input.cardId !== cardId) return empty;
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
  const neighbor = {
    title: 'Pickup overlaps lesson',
    detail: 'Thursday 3 PM – Thursday 4 PM. Review both commitments.',
    weeklyConflictRatingId: `weekly-calendar-conflict:${'e'.repeat(64)}`,
  };
  const sections = [logistics([conflict, duty, school, neighbor])];
  await mount('saved', sections);
  expect(preview()?.textContent).toContain(conflict.title);
  expect(preview()?.textContent).not.toMatch(/Feedback|useful|Dismiss/i);
  expect(
    container.querySelectorAll(
      'button:not([hidden] *, dialog:not([open]) *), summary:not([hidden] *, dialog:not([open]) *)',
    ),
  ).toHaveLength(1);
  await openBriefing(container);
  expect(row().querySelector('details')?.open).toBe(false);
  expect(row(1).querySelector('details')).toBeNull();
  expect(row(2).querySelector('details')).toBeNull();
  expect(row(3).querySelector('details')?.open).toBe(false);
  await click('Feedback');
  expect(row().querySelector('legend')?.textContent).toBe('Was this calendar conflict useful?');
  await click('Useful');
  expect(rate).toHaveBeenLastCalledWith(target, {
    verdict: 'useful',
    expectedRevision: 0,
    operationId: expect.any(String),
  });
  await click('Not useful');
  const reason = row().querySelector<HTMLSelectElement>('select[aria-label="Feedback reason"]');
  if (!reason) throw new Error('Missing conflict feedback reason');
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
  await click('Close');
  expect(preview()?.textContent).not.toContain(conflict.title);
  expect(preview()?.textContent).toContain(duty.title);
  expect(preview()?.textContent).toContain(neighbor.title);
  await mount('reopened', sections);
  expect(preview()?.textContent).not.toContain(conflict.title);
  await openBriefing(container);
  expect(row().textContent).toContain('Card dismissed in Chat');
  await click('Show card');
  await click('Feedback');
  expect(row().querySelector('[aria-pressed="true"]')?.textContent).toBe('Not useful');
  expect(row().textContent).toContain('Reason saved');
  expect(row(1).querySelector('[aria-pressed="true"]')).toBeNull();
  expect(row(2).querySelector('[aria-pressed="true"]')).toBeNull();
  expect(row(3).querySelector('[aria-pressed="true"]')).toBeNull();
  expect(rate.mock.calls.filter(([, choice]) => choice)).toHaveLength(2);
  expect(dismiss).toHaveBeenCalledTimes(1);
});
