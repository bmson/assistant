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
          latest: { date: '2026-12-10', summary: { kind: 'sleepWake', asleepMinutes: 325 } },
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
