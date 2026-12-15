// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DerivedHealthPanel } from './derived-health-panel';

async function exerciseSuggestionExpiry(identity: 'scope' | 'zone') {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date('2026-12-11T07:59:59.000Z'));
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let loseResponse = false;
  let changedIdentity = false;
  let suggestionExpiresAt = '2026-12-11T08:00:00.000Z';
  let sharing = {
    ownerId: 'synthetic-owner',
    scope: 'synthetic-scope',
    timeZone: 'America/Los_Angeles',
    revision: null as string | null,
    kinds: [
      {
        kind: 'sleepWake',
        enabled: false,
        briefingEnabled: false,
        operationId: null as string | null,
        latest: null,
      },
    ],
  };
  const fetch = vi.fn(async (_route: string, options?: RequestInit) => {
    if (_route.endsWith('?view=controls')) return Response.json(sharing);
    if (options?.method !== 'POST') {
      expect(options?.cache).toBe('no-store');
      return Response.json({
        ...sharing,
        ...(changedIdentity && identity === 'scope' ? { scope: 'replacement' } : {}),
        ...(changedIdentity && identity === 'zone' ? { timeZone: 'UTC' } : {}),
        kinds: sharing.kinds.map((item) => ({
          ...item,
          latest: {
            date: '2026-12-10',
            expiresAt: '2027-01-09T08:00:00.000Z',
            summary: { kind: 'sleepWake', asleepMinutes: 325 },
          },
        })),
        suggestLighterDay: true,
        suggestionExpiresAt,
      });
    }
    const body = JSON.parse(String(options.body));
    expect(body).toMatchObject({
      ownerId: sharing.ownerId,
      scope: sharing.scope,
      revision: sharing.revision,
      kind: 'sleepWake',
    });
    sharing = {
      ...sharing,
      revision: body.operationId,
      kinds: [
        {
          kind: 'sleepWake',
          latest: null,
          enabled: body.enabled,
          briefingEnabled: body.briefingEnabled === true,
          operationId: body.operationId,
        },
      ],
    };
    if (loseResponse) throw new Error('Synthetic response lost after commit');
    return Response.json({ operationId: body.operationId, revision: sharing.revision });
  });
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((item) => item.textContent === label);
  const click = async (label: string) => {
    const item = button(label);
    if (!item) throw new Error(`Missing button: ${label}`);
    await act(async () => item.click());
  };
  try {
    await act(async () => root.render(<DerivedHealthPanel />));
    expect(button('Use wake summary for Daily Briefing')).toBeUndefined();
    await click('Share Sleep & wake');
    expect(button('Use wake summary for Daily Briefing')?.getAttribute('aria-pressed')).toBe(
      'false',
    );
    await click('Use wake summary for Daily Briefing');
    expect(button('Use wake summary for Daily Briefing')?.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(
      fetch.mock.calls.filter(([url, options]) => !url.includes('?') && options?.method !== 'POST'),
    ).toHaveLength(0);
    expect(container.textContent).not.toContain('325 min');
    await click('View health summaries');
    expect(container.textContent).toContain('325 min');
    expect(container.textContent).toContain('Consider moving one flexible item');
    const readsBeforeExpiry = fetch.mock.calls.length;
    await act(async () => vi.advanceTimersByTime(999));
    expect(container.textContent).toContain('Consider moving one flexible item');
    await act(async () => vi.advanceTimersByTime(1));
    expect(container.textContent).not.toContain('Consider moving one flexible item');
    expect(container.textContent).toContain('325 min');
    expect(fetch).toHaveBeenCalledTimes(readsBeforeExpiry);
    await click('Hide health summaries');
    await click('View health summaries');
    expect(container.textContent).not.toContain('Consider moving one flexible item');
    await click('Hide health summaries');
    suggestionExpiresAt = '2026-12-12T08:00:00.000Z';
    await click('View health summaries');
    expect(container.textContent).toContain('Consider moving one flexible item');
    vi.setSystemTime(new Date(suggestionExpiresAt));
    const readsBeforeReturn = fetch.mock.calls.length;
    await act(async () => window.dispatchEvent(new Event('pageshow')));
    expect(container.textContent).not.toContain('Consider moving one flexible item');
    expect(fetch).toHaveBeenCalledTimes(readsBeforeReturn);
    await click('Hide health summaries');
    expect(container.textContent).not.toContain('325 min');
    await click('View health summaries');
    loseResponse = true;
    await click('Stop sharing Sleep & wake');
    expect(button('Use wake summary for Daily Briefing')).toBeUndefined();
    expect(container.querySelector('[role=status]')?.textContent).toBe('Sharing settings saved.');
    expect(fetch.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(3);
    expect(container.textContent).not.toContain('325 min');
    await click('Share Sleep & wake');
    suggestionExpiresAt = '2026-12-13T08:00:00.000Z';
    await click('View health summaries');
    expect(container.textContent).toContain('325 min');
    expect(container.textContent).not.toContain('Consider moving one flexible item');
    await click('Hide health summaries');
    changedIdentity = true;
    await click('View health summaries');
    expect(container.textContent).not.toContain('325 min');
    expect(container.querySelector('[role=status]')?.textContent).toContain('Sharing changed');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}

it.each(['scope', 'zone'] as const)(
  'expires a private suggestion and rejects a changed %s',
  exerciseSuggestionExpiry,
);

const stepsExpiry = '2026-12-11T08:00:00.000Z';
const workoutsExpiry = '2027-01-09T08:00:00.000Z';

async function withSummaries(
  expiresAt: string | undefined,
  check: (container: HTMLElement) => Promise<void>,
  summaryKind = 'steps',
) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date(Date.parse(stepsExpiry) - 1000));
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const controls = {
    ownerId: 'synthetic-owner',
    scope: 'synthetic-scope',
    timeZone: 'America/Los_Angeles',
    revision: 'current',
    kinds: ['steps', 'workouts'].map((kind) => ({
      kind,
      enabled: true,
      operationId: kind,
      revision: kind,
    })),
  };
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('?view=controls')) return Response.json(controls);
    return Response.json({
      ...controls,
      kinds: controls.kinds.map((item) => ({
        ...item,
        latest:
          item.kind === 'steps'
            ? { date: '2026-11-11', expiresAt, summary: { kind: summaryKind, count: 723 } }
            : {
                date: '2026-12-10',
                expiresAt: workoutsExpiry,
                summary: { kind: 'workouts', count: 2, minutes: 56 },
              },
      })),
    });
  });
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () => root.render(<DerivedHealthPanel />));
    const view = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'View health summaries',
    );
    if (!view) throw new Error('Missing private view button');
    await act(async () => view.click());
    expect(container.textContent).toContain('2 workouts · 56 min');
    await check(container);
    expect(container.textContent).toContain('Stop sharing Steps');
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}

it('removes only the due summary at each deadline, including beyond the browser timer limit', () =>
  withSummaries(stepsExpiry, async (container) => {
    await act(async () => vi.advanceTimersByTime(999));
    expect(container.textContent).toContain('723 steps');
    await act(async () => vi.advanceTimersByTime(1));
    expect(container.textContent).not.toContain('723 steps');
    expect(container.textContent).toContain('Steps · No summary available');
    expect(container.textContent).toContain('2 workouts · 56 min');
    await act(async () => vi.advanceTimersByTime(Date.parse(workoutsExpiry) - Date.now() - 1));
    expect(container.textContent).toContain('2 workouts · 56 min');
    await act(async () => vi.advanceTimersByTime(1));
    expect(container.textContent).not.toContain('2 workouts · 56 min');
    expect(container.textContent).toContain('Workouts · No summary available');
  }));

it('rechecks a restored page without resurrecting cleared data after a clock rollback', () =>
  withSummaries(stepsExpiry, async (container) => {
    expect(container.textContent).toContain('723 steps');
    vi.setSystemTime(new Date(stepsExpiry));
    await act(async () => window.dispatchEvent(new Event('pageshow')));
    expect(container.textContent).not.toContain('723 steps');
    expect(container.textContent).toContain('2 workouts · 56 min');
    vi.setSystemTime(new Date(Date.parse(stepsExpiry) - 1000));
    await act(async () => window.dispatchEvent(new Event('pageshow')));
    expect(container.textContent).not.toContain('723 steps');
    expect(container.textContent).toContain('2 workouts · 56 min');
    vi.setSystemTime(new Date(workoutsExpiry));
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(container.textContent).not.toContain('2 workouts · 56 min');
  }));

it.each([undefined, 'invalid', '2027-02-30T08:00:00.000Z', '2026-12-11T07:59:59.000Z'])(
  'withholds a missing, malformed or expired deadline on arrival (%s)',
  (deadline) =>
    withSummaries(deadline, async (container) => {
      expect(container.textContent).not.toContain('723 steps');
      expect(container.textContent).toContain('Steps · No summary available');
    }),
);

it('withholds a summary under a different consent kind', () =>
  withSummaries(
    stepsExpiry,
    async (container) => {
      expect(container.textContent).toContain('Steps · No summary available');
      expect(container.textContent).not.toContain('723');
    },
    'workouts',
  ));
