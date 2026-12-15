// @vitest-environment jsdom

import type { WeeklyReconnectView } from '@assistant/persistence';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WeeklyReconnect } from './weekly-reconnect';

type Suggestion = WeeklyReconnectView['suggestions'][number];
const week = '2026-03-08';
const meeting: Suggestion = {
  name: 'Avery',
  personId: '00000000-0000-4000-8000-000000000001',
  elapsedDays: 40,
  reconnectEveryDays: 30,
  sourceKind: 'calendar',
  status: 'pending',
  version: 0,
  snoozedUntil: null,
  actionable: true,
  feedbackToken: 'a'.repeat(64),
};
const text: Suggestion = {
  ...meeting,
  name: 'Casey',
  personId: '00000000-0000-4000-8000-000000000002',
  sourceKind: 'message',
  ownerReported: true,
  feedbackToken: 'b'.repeat(64),
};
function view(...suggestions: Suggestion[]): WeeklyReconnectView {
  return {
    available: true,
    enabled: true,
    consentVersion: 3,
    week,
    timeZone: 'America/Los_Angeles',
    coverage: {
      email: 'outside_permission',
      calendar: 'observed_only',
      message: 'outside_permission',
    },
    suggestions,
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const post = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', post);
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  post.mockReset();
  vi.unstubAllGlobals();
});

const open = (key: string, initial: WeeklyReconnectView) =>
  act(async () => root.render(<WeeklyReconnect key={key} initial={initial} />));
function row(index: number) {
  const item = container.querySelectorAll('li')[index];
  if (!item) throw new Error('Missing reconnect suggestion');
  return item;
}
function button(scope: HTMLElement, label: string) {
  const item = [...scope.querySelectorAll('button')].find((b) => b.textContent === label);
  if (!item) throw new Error(`Missing ${label}`);
  return item;
}
const click = (scope: HTMLElement, label: string) => act(async () => button(scope, label).click());
function command(index: number) {
  const request = post.mock.calls[index];
  expect(request?.[0]).toBe('/api/people/weekly-reconnect');
  expect(request?.[1]?.method).toBe('POST');
  return JSON.parse(String(request?.[1]?.body));
}

it('reopens the saved rating, updates it once and dismisses only this week’s suggestion', async () => {
  await open('initial', view(meeting, text));
  expect(row(0).textContent).toContain('You confirmed meeting 40 days ago');
  expect(row(1).textContent).toContain('You reported a direct text exchange 40 days ago');
  expect(container.textContent).not.toContain('email');
  expect(container.innerHTML).not.toContain(meeting.feedbackToken);
  const rated = view({ ...meeting, rating: 'useful', feedbackRevision: 1 }, text);
  post.mockResolvedValueOnce(Response.json({ view: rated }));
  await click(row(0), 'Useful');
  const target = {
    kind: 'feedback',
    week,
    personId: meeting.personId,
    token: meeting.feedbackToken,
  };
  expect(command(0)).toEqual({
    ...target,
    revision: 0,
    action: 'useful',
    operationId: expect.any(String),
  });
  expect(button(row(0), 'Useful').getAttribute('aria-pressed')).toBe('true');
  await open('reopened', rated);
  expect(button(row(0), 'Useful').disabled).toBe(true);
  await click(row(0), 'Useful');
  expect(post).toHaveBeenCalledTimes(1);
  expect(button(row(1), 'Useful').getAttribute('aria-pressed')).toBe('false');

  const changed: Suggestion = { ...meeting, rating: 'not_useful', feedbackRevision: 2 };
  post.mockResolvedValueOnce(Response.json({ view: view(changed, text) }));
  await click(row(0), 'Not useful');
  expect(command(1)).toEqual({
    ...target,
    revision: 1,
    action: 'not_useful',
    operationId: expect.any(String),
  });
  expect(button(row(0), 'Not useful').disabled).toBe(true);
  expect(button(row(0), 'Useful').disabled).toBe(false);

  const dismissed = view(
    { ...changed, dismissed: true, actionable: false, feedbackRevision: 3 },
    text,
  );
  post.mockResolvedValueOnce(Response.json({ view: dismissed }));
  await click(row(0), 'Dismiss for this week');
  expect(command(2)).toEqual({
    ...target,
    revision: 2,
    action: 'dismiss',
    operationId: expect.any(String),
  });
  expect(new Set([0, 1, 2].map((index) => command(index).operationId)).size).toBe(3);
  expect(row(0).textContent).toContain('Dismissed for this week.');
  await open('dismissed', dismissed);
  expect(row(0).textContent).toContain('Dismissed for this week.');
  expect(row(0).querySelector('button, a')).toBeNull();
  expect(row(0).textContent).not.toContain('40 days');
  expect(row(0).textContent).not.toContain('not useful');
  expect(button(row(1), 'Dismiss for this week').disabled).toBe(false);

  post.mockResolvedValueOnce(
    Response.json({ view: view({ ...text, status: 'never', actionable: false, version: 1 }) }),
  );
  await click(row(1), 'Never');
  expect(command(3)).toEqual({
    kind: 'decision',
    week,
    personId: text.personId,
    version: 0,
    decision: 'never',
  });
  expect(container.textContent).toContain('Excluded from future suggestions');
});

it('leaves unconfirmed feedback unchanged and adopts the current row on a conflict', async () => {
  await open('initial', view(meeting));
  post.mockRejectedValueOnce(new Error('Lost response'));
  await click(row(0), 'Dismiss for this week');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    'could not be confirmed',
  );
  expect(row(0).textContent).not.toContain('Dismissed');
  expect(button(row(0), 'Useful').disabled).toBe(false);
  const current = {
    ...meeting,
    feedbackToken: 'c'.repeat(64),
    rating: 'not_useful',
    feedbackRevision: 4,
  } as const;
  post.mockResolvedValueOnce(
    Response.json({ view: view(current), error: 'The suggestion changed.' }, { status: 409 }),
  );
  await click(row(0), 'Useful');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('The suggestion changed.');
  expect(button(row(0), 'Not useful').getAttribute('aria-pressed')).toBe('true');
  post.mockResolvedValueOnce(
    Response.json({ view: view({ ...current, rating: 'useful', feedbackRevision: 5 }) }),
  );
  await click(row(0), 'Useful');
  expect(command(2)).toMatchObject({ action: 'useful', revision: 4, token: current.feedbackToken });
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(button(row(0), 'Useful').disabled).toBe(true);
});

it('keeps decisions for legacy rows, withholds inactive feedback and preserves consent', async () => {
  const { feedbackToken: _token, ...legacy } = meeting;
  await open(
    'legacy',
    view(legacy, {
      ...text,
      rating: 'not_useful',
      status: 'accepted',
      actionable: false,
      version: 1,
    }),
  );
  expect(button(row(0), 'Accept').disabled).toBe(false);
  expect(row(0).querySelector('fieldset')).toBeNull();
  expect(row(1).textContent).toContain('Accepted');
  expect(row(1).textContent).toContain('You marked this suggestion as not useful.');
  expect(row(1).querySelector('button')).toBeNull();
  post.mockResolvedValueOnce(
    Response.json({ view: { ...view(), enabled: false, week: null, consentVersion: 4 } }),
  );
  await click(container, 'Turn off weekly suggestions');
  expect(command(0)).toEqual({ kind: 'consent', enabled: false, version: 3 });
  expect(container.querySelector('li')).toBeNull();
  expect(button(container, 'Turn on weekly suggestions').disabled).toBe(false);
});
