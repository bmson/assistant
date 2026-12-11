// @vitest-environment jsdom

import { webcrypto } from 'node:crypto';
import type {
  EstimatedCostBudgetTracking,
  EstimatedCostDecision,
  EstimatedCostQuote,
} from '@assistant/persistence';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  costQuoteRefreshId,
  readCostDecision,
  retainCostDecision,
} from './estimated-cost-decision';
import type { EstimatedCostTransport } from './estimated-cost-transport';
import { InlineEstimatedCostRequest } from './inline-estimated-cost-request';

const session = 'synthetic-owner-session';
function quote(operationId = 'request-a'): EstimatedCostQuote {
  return {
    type: 'estimated-cost-approval',
    operationId,
    taskId: `task-${operationId}`,
    requestText: `Synthetic ${operationId}`,
    quoteId: `quote-${operationId}`,
    quoteVersion: 'v1',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    nextAttemptMicros: 17_500,
    allowanceMicros: 200_000,
    recordedDailyMicros: 270_000,
    recordedMonthlyMicros: 2_710_000,
    totalHeldMicros: 5_760_000,
    eligibleHistoricalUnknownMicros: 5_760_000,
    pendingApprovalMicros: 200_000,
    dailyCeilingMicros: 6_000_000,
    monthlyCeilingMicros: 50_000_000,
    dailyProjectedGrossMicros: 6_230_000,
    monthlyProjectedGrossMicros: 8_670_000,
    complete: true,
    canApprove: true,
  };
}
function tracking(
  overrides: Partial<EstimatedCostBudgetTracking> = {},
): EstimatedCostBudgetTracking {
  return {
    observedAt: new Date().toISOString(),
    complete: true,
    recordedDailyMicros: 270_000,
    recordedMonthlyMicros: 2_710_000,
    totalHeldMicros: 5_760_000,
    historicalUnknownMicros: 5_760_000,
    pendingApprovalMicros: 200_000,
    dailyPlannedExposureMicros: 6_230_000,
    monthlyPlannedExposureMicros: 8_670_000,
    ...overrides,
  };
}
function transport(): EstimatedCostTransport {
  return {
    read: vi.fn<EstimatedCostTransport['read']>(async (operationId) => ({
      ok: true,
      tracking: tracking(),
      request: { status: 'pending', operationId, quote: quote(operationId) },
    })),
    refresh: vi.fn<EstimatedCostTransport['refresh']>(async ({ operationId }) => ({
      ok: true,
      tracking: tracking(),
      request: {
        status: 'pending',
        operationId,
        quote: { ...quote(operationId), quoteId: 'refreshed' },
      },
    })),
    decide: vi.fn<EstimatedCostTransport['decide']>(async () => {
      throw new Error('Response lost');
    }),
    receipt: vi.fn<EstimatedCostTransport['receipt']>(async (operationId, decisionId) => ({
      ok: false,
      outcome: 'unconfirmed',
      operationId,
      decisionId,
      message: 'Still checking',
    })),
  };
}
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('crypto', webcrypto);
  window.sessionStorage.clear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function findButton(label: string, scope: ParentNode = container) {
  return [...scope.querySelectorAll('button')].find((node) => node.textContent?.includes(label));
}
async function click(label: string, scope: ParentNode = container) {
  const button = findButton(label, scope);
  expect(button).toBeDefined();
  await act(async () => button?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
}
async function clickRefreshEstimate(whileDigestPending?: () => void) {
  const computeDigest = crypto.subtle.digest.bind(crypto.subtle);
  const pending = Promise.withResolvers<ArrayBuffer>();
  const digest = vi.spyOn(crypto.subtle, 'digest').mockReturnValueOnce(pending.promise);
  try {
    await click('Refresh estimate');
    expect(digest).toHaveBeenCalledTimes(1);
    const [input] = digest.mock.calls;
    if (!input) throw new Error('Refresh did not start its digest');
    whileDigestPending?.();
    // The click handler returns void. Release its asynchronous work inside act,
    // using the real digest of the inputs supplied by the mounted component.
    await act(async () => pending.resolve(await computeDigest(...input)));
  } finally {
    digest.mockRestore();
  }
}
async function mount(api: EstimatedCostTransport, timeZone = 'America/Los_Angeles') {
  await act(async () =>
    root.render(
      <InlineEstimatedCostRequest
        part={quote()}
        formSessionScope={session}
        transport={api}
        timeZone={timeZone}
      />,
    ),
  );
}

describe('mounted request-scoped estimated spending approval', () => {
  it('shows the owner midnight and both offsets of the repeated hour', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-01T08:00:00Z'));
    const api = transport();
    const saved = { ...quote(), expiresAt: '2026-11-26T08:15:00Z' };
    vi.mocked(api.read).mockResolvedValue({
      ok: true,
      request: { status: 'pending', operationId: saved.operationId, quote: saved },
      tracking: tracking({ observedAt: '2026-11-26T07:45:00Z' }),
    });
    await mount(api);
    expect(container.textContent).toContain('Nov 26, 2026, 12:15 AM GMT-8');
    expect(container.textContent).toContain('Budget last checked Nov 25, 2026, 11:45 PM GMT-8');
    vi.mocked(api.read).mockResolvedValue({
      ok: true,
      request: {
        status: 'approved',
        operationId: saved.operationId,
        quote: saved,
        grantExpiresAt: '2026-11-01T01:30:00-08:00',
      },
      tracking: tracking({ observedAt: '2026-11-01T08:30:00Z' }),
    });
    await click('Check request');
    expect(container.textContent).toContain('Available until Nov 1, 2026, 1:30 AM GMT-8');
    expect(container.textContent).toContain('Budget last checked Nov 1, 2026, 1:30 AM GMT-7');
    expect(container.textContent).toContain('UTC periods');
    expect(api.decide).not.toHaveBeenCalled();
  });

  it.each([
    ['Not/A_TimeZone', '2026-11-26T07:45:00Z'],
    ['', '2026-11-26T07:45:00Z'],
    ['America/Los_Angeles', '2026-11-26T07:45:00'],
  ])(
    'leaves the budget clock unavailable with zone %s and timestamp %s',
    async (zone, observedAt) => {
      const api = transport();
      vi.mocked(api.read).mockResolvedValue({
        ok: true,
        request: { status: 'pending', operationId: 'request-a', quote: quote() },
        tracking: tracking({ observedAt }),
      });
      await mount(api, zone);
      expect(container.textContent).toContain('Budget check time unavailable');
      expect(container.textContent).toContain('UTC periods');
      expect(container.textContent).not.toContain('Budget last checked');
    },
  );

  it('reads current totals when another turn settles without refreshing or deciding the quote', async () => {
    const api = transport();
    const original = quote();
    const render = (key: string) =>
      root.render(
        <InlineEstimatedCostRequest
          part={original}
          formSessionScope={session}
          transport={api}
          trackingRefreshKey={key}
        />,
      );
    await act(async () => render('request-b:working'));
    api.read = vi.fn<EstimatedCostTransport['read']>(async (operationId) => ({
      ok: true,
      request: { status: 'pending', operationId, quote: original },
      tracking: tracking({
        recordedDailyMicros: 280_000,
        dailyPlannedExposureMicros: 6_240_000,
      }),
    }));
    await act(async () => render('request-b:settled'));
    expect(api.read).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('$6.24');
    expect(container.textContent).toContain('budget changed');
    expect(api.refresh).not.toHaveBeenCalled();
    expect(api.decide).not.toHaveBeenCalled();
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve'))
        ?.disabled,
    ).toBe(true);
  });

  it('removes stale approval eligibility if a foreground tracking read fails', async () => {
    const api = transport();
    await mount(api);
    api.read = vi.fn<EstimatedCostTransport['read']>(async () => {
      throw new Error('Current tracking unavailable');
    });
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(api.read).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Current budget tracking is unavailable');
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve'))
        ?.disabled,
    ).toBe(true);
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Decline'))
        ?.disabled,
    ).toBe(false);
    expect(api.decide).not.toHaveBeenCalled();
  });

  it('requires a fresh quote after a confirmed stale decision even if money totals have not changed', async () => {
    const api = transport();
    api.decide = vi.fn<EstimatedCostTransport['decide']>(async (decision) => ({
      ok: true,
      receipt: {
        operationId: decision.operationId,
        quoteId: decision.quoteId,
        decisionId: decision.decisionId,
        status: 'stale',
      },
    }));
    await mount(api);
    await click('Approve $0.20');
    await click('Approve $0.20?');
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve'))
        ?.disabled,
    ).toBe(true);
    await clickRefreshEstimate();
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve'))
        ?.disabled,
    ).toBe(false);
    expect(api.decide).toHaveBeenCalledTimes(1);
  });
  it('does not reuse an old complete balance after a newer canonical check fails', async () => {
    const api = transport();
    await mount(api);
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve'))
        ?.disabled,
    ).toBe(false);
    api.read = vi.fn<EstimatedCostTransport['read']>(async () => {
      throw new Error('Budget read unavailable');
    });
    await click('Check request');
    expect(container.textContent).toContain('Current budget tracking is unavailable');
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve'))
        ?.disabled,
    ).toBe(true);
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Decline'))
        ?.disabled,
    ).toBe(false);
    expect(api.decide).not.toHaveBeenCalled();
  });
  it('shows live B spending separately from A’s immutable quote and moves an approved A out of pending exactly once', async () => {
    const api = transport();
    const current = tracking({
      recordedDailyMicros: 280_000,
      recordedMonthlyMicros: 2_720_000,
      dailyPlannedExposureMicros: 6_240_000,
      monthlyPlannedExposureMicros: 8_680_000,
    });
    api.read = vi.fn<EstimatedCostTransport['read']>(async (operationId) => ({
      ok: true,
      request: { status: 'pending', operationId, quote: quote() },
      tracking: current,
    }));
    await mount(api);
    expect(container.textContent).toContain('budget changed');
    expect(container.textContent).toContain('$6.24');
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve'))
        ?.disabled,
    ).toBe(true);
    const revised = {
      ...quote(),
      quoteId: 'revised',
      recordedDailyMicros: 280_000,
      recordedMonthlyMicros: 2_720_000,
      dailyProjectedGrossMicros: 6_240_000,
      monthlyProjectedGrossMicros: 8_680_000,
    };
    api.refresh = vi.fn<EstimatedCostTransport['refresh']>(async ({ operationId }) => ({
      ok: true,
      request: { status: 'pending', operationId, quote: revised },
      tracking: current,
    }));
    await clickRefreshEstimate();
    const grantExpiresAt = new Date(Date.now() + 600_000).toISOString();
    api.decide = vi.fn<EstimatedCostTransport['decide']>(async (decision) => ({
      ok: true,
      receipt: {
        operationId: decision.operationId,
        quoteId: decision.quoteId,
        decisionId: decision.decisionId,
        status: 'approved',
        allowanceMicros: 200_000,
        expiresAt: grantExpiresAt,
      },
    }));
    let finishRead!: (result: Awaited<ReturnType<EstimatedCostTransport['read']>>) => void;
    const readback = new Promise<Awaited<ReturnType<EstimatedCostTransport['read']>>>((resolve) => {
      finishRead = resolve;
    });
    api.read = vi.fn<EstimatedCostTransport['read']>(() => readback);
    await click('Approve $0.20');
    await click('Approve $0.20?');
    expect(api.decide).toHaveBeenCalledTimes(1);
    expect(api.decide).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: 'request-a',
        quoteId: 'revised',
        decision: 'approve',
      }),
    );
    expect(api.read).toHaveBeenCalledOnce();
    expect(api.read).toHaveBeenCalledWith('request-a');
    expect(container.textContent).toContain('Your approval of $0.20 was confirmed.');
    expect(container.textContent).toContain('Updating request status');
    expect(container.textContent).toContain('Current budget tracking is unavailable');
    expect(container.textContent).not.toContain('Awaiting approval · planned');
    expect(container.textContent).not.toContain('Reserved or unresolved');

    await act(async () => {
      finishRead({
        ok: true,
        request: {
          status: 'approved',
          operationId: 'request-a',
          quote: revised,
          grantExpiresAt,
        },
        tracking: { ...current, totalHeldMicros: 5_960_000, pendingApprovalMicros: 0 },
      });
      await readback;
    });
    expect(container.textContent).toContain('Allowance approved');
    const pendingRow = [...container.querySelectorAll('tr')].find((row) =>
      row.textContent?.includes('Awaiting approval'),
    );
    expect(pendingRow?.textContent).toBe('Awaiting approval · planned$0.00$0.00');
    const heldRow = [...container.querySelectorAll('tr')].find((row) =>
      row.textContent?.includes('Reserved or unresolved'),
    );
    expect(heldRow?.textContent).toBe('Reserved or unresolved$5.96$5.96');
    expect(container.textContent).toContain('$6.24');
    expect(api.decide).toHaveBeenCalledTimes(1);
  });

  it('never replaces missing live tracking or a null amount with a historical quote balance or zero', async () => {
    const api = transport();
    api.read = vi.fn<EstimatedCostTransport['read']>(async (operationId) => ({
      ok: true,
      request: { status: 'pending', operationId, quote: quote() },
      tracking: null,
    }));
    await mount(api);
    expect(container.textContent).toContain('Current budget tracking is unavailable');
    expect(container.textContent).not.toContain('Planned total');
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve'))
        ?.disabled,
    ).toBe(true);
    api.read = vi.fn<EstimatedCostTransport['read']>(async (operationId) => ({
      ok: true,
      request: { status: 'pending', operationId, quote: quote() },
      tracking: tracking({
        complete: false,
        recordedDailyMicros: null,
        dailyPlannedExposureMicros: null,
      }),
    }));
    await click('Check request');
    const row = [...container.querySelectorAll('tr')].find((row) =>
      row.textContent?.includes('Recorded spending'),
    );
    expect(row?.textContent).toBe('Recorded spendingUnavailable$2.71');
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve'))
        ?.disabled,
    ).toBe(true);
  });
  it('stops presenting unused approved authority as available when its clock expires without a refresh', async () => {
    vi.useFakeTimers();
    const api = transport();
    api.read = vi.fn<EstimatedCostTransport['read']>(async (operationId) => ({
      ok: true,
      tracking: tracking(),
      request: {
        status: 'approved',
        operationId,
        quote: quote(),
        grantExpiresAt: new Date(Date.now() + 1_000).toISOString(),
      },
    }));
    await mount(api);
    expect(container.textContent).toContain('Available until');
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(container.textContent).toContain('Unused allowance expired');
    expect(container.textContent).not.toContain('Available until');
    expect(container.textContent).toContain('Budget last checked');
    expect(api.read).toHaveBeenCalledTimes(1);
    expect(api.decide).not.toHaveBeenCalled();
  });
  it('leaves another request and a newer composer draft usable while A is pending or unconfirmed', async () => {
    const api = transport();
    await act(async () =>
      root.render(
        <>
          <InlineEstimatedCostRequest part={quote()} formSessionScope={session} transport={api} />
          <InlineEstimatedCostRequest
            part={quote('request-b')}
            formSessionScope={session}
            transport={api}
          />
          <input aria-label="Draft" defaultValue="Newer draft for B" />
          <button type="button">Send B</button>
        </>,
      ),
    );
    const cards = container.querySelectorAll('section');
    expect(cards[0]?.textContent).toContain('Awaiting approval · planned');
    expect(cards[0]?.textContent).toContain('$6.23');
    expect(cards[0]?.textContent).toContain('included once');
    await click('Approve $0.20', cards[0]);
    await click('Approve $0.20?', cards[0]);
    expect(api.decide).toHaveBeenCalledTimes(1);
    expect(container.querySelector('input')?.value).toBe('Newer draft for B');
    expect(
      [...cards[1].querySelectorAll('button')].find((b) => b.textContent?.includes('Approve'))
        ?.disabled,
    ).toBe(false);
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent === 'Send B')?.disabled,
    ).toBe(false);
    expect(cards[0]?.textContent).toContain('not been confirmed');
  });

  it('persists before POST and recovers through the exact receipt without retrying the mutation', async () => {
    const api = transport();
    let sent: EstimatedCostDecision | undefined;
    api.decide = vi.fn<EstimatedCostTransport['decide']>(async (decision) => {
      sent = decision;
      expect(
        readCostDecision(window.sessionStorage, { session, operationId: 'request-a' }),
      ).toEqual(decision);
      throw new Error('Response lost');
    });
    await mount(api);
    await click('Approve $0.20');
    await click('Approve $0.20?');
    expect(sent).toBeDefined();
    // A generic approved read is not a receipt for this client's decision.
    api.read = vi.fn<EstimatedCostTransport['read']>(async (operationId) => ({
      ok: true,
      tracking: tracking(),
      request: {
        status: 'approved',
        operationId,
        quote: quote(),
        grantExpiresAt: new Date(Date.now() + 1_000_000).toISOString(),
      },
    }));
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount(api);
    expect(api.receipt).toHaveBeenCalledWith('request-a', sent?.decisionId);
    expect(api.decide).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.length).toBe(1);
    api.receipt = vi.fn<EstimatedCostTransport['receipt']>(async () => ({
      ok: true,
      receipt: {
        ...(sent as EstimatedCostDecision),
        status: 'approved',
        allowanceMicros: 200_000,
        expiresAt: new Date(Date.now() + 1_000_000).toISOString(),
      },
    }));
    await click('Check decision result');
    expect(window.sessionStorage.length).toBe(0);
    expect(api.decide).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Allowance approved');
  });

  it('does not post when local intent storage is unavailable', async () => {
    const api = transport();
    await act(async () =>
      root.render(
        <InlineEstimatedCostRequest
          part={quote()}
          formSessionScope={session}
          transport={api}
          storage={{
            getItem: () => null,
            setItem: () => {
              throw new Error('Storage blocked');
            },
            removeItem: () => {},
          }}
        />,
      ),
    );
    await click('Approve $0.20');
    await click('Approve $0.20?');
    expect(api.decide).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Storage blocked');
  });

  it('keeps a confirmed decision separate from later current state and a new estimate for the same request', async () => {
    const api = transport();
    api.decide = vi.fn<EstimatedCostTransport['decide']>(async (decision) => ({
      ok: true,
      receipt: {
        operationId: decision.operationId,
        quoteId: decision.quoteId,
        decisionId: decision.decisionId,
        status: 'approved',
        allowanceMicros: 200_000,
        expiresAt: new Date(Date.now() + 1_000_000).toISOString(),
      },
    }));
    await mount(api);
    // This is a later canonical lifecycle, not proof of the decision POST itself.
    api.read = vi.fn<EstimatedCostTransport['read']>(async (operationId) => ({
      ok: true,
      tracking: null,
      request: { status: 'cancelled', operationId, quote: quote() },
    }));
    await click('Approve $0.20');
    await click('Approve $0.20?');
    expect(container.textContent).toContain('Your approval of $0.20 was confirmed.');
    expect(container.textContent).toContain('Request cancelled');
    expect(container.textContent).not.toContain('Planned total');
    const next = { ...quote(), quoteId: 'next-quote', quoteVersion: 'v2' };
    api.read = vi.fn<EstimatedCostTransport['read']>(async (operationId) => ({
      ok: true,
      tracking: tracking(),
      request: { status: 'pending', operationId, quote: next },
    }));
    await act(async () =>
      root.render(
        <InlineEstimatedCostRequest part={next} formSessionScope={session} transport={api} />,
      ),
    );
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve'))
        ?.disabled,
    ).toBe(false);
    expect(api.decide).toHaveBeenCalledTimes(1);
  });

  it('does not treat a missing receipt as proof of failure or allow another decision', async () => {
    const api = transport();
    const decision: EstimatedCostDecision = {
      operationId: 'request-a',
      quoteId: 'quote-request-a',
      quoteVersion: 'v1',
      decisionId: 'earlier-decision',
      decision: 'decline',
    };
    retainCostDecision(window.sessionStorage, { session, operationId: 'request-a' }, decision);
    api.receipt = vi.fn<EstimatedCostTransport['receipt']>(async () => ({
      ok: false,
      outcome: 'not_found',
      message: 'Not found',
    }));
    await mount(api);
    await click('Check decision result');
    expect(api.decide).not.toHaveBeenCalled();
    expect(api.refresh).not.toHaveBeenCalled();
    expect(readCostDecision(window.sessionStorage, { session, operationId: 'request-a' })).toEqual(
      decision,
    );
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve'))
        ?.disabled,
    ).toBe(true);
  });

  it('ignores a late response from an old session and never clears the new session draft', async () => {
    const api = transport();
    let resolveOld!: (value: Awaited<ReturnType<EstimatedCostTransport['read']>>) => void;
    api.read = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockImplementation(async (operationId) => ({
        ok: true,
        tracking: tracking(),
        request: { status: 'pending', operationId, quote: quote(operationId) },
      }));
    await mount(api);
    await act(async () =>
      root.render(
        <>
          <InlineEstimatedCostRequest
            part={quote('request-b')}
            formSessionScope="new-owner-session"
            transport={api}
          />
          <input defaultValue="Preserved B draft" />
        </>,
      ),
    );
    await act(async () =>
      resolveOld({
        ok: true,
        tracking: tracking(),
        request: { status: 'declined', operationId: 'request-a', quote: quote() },
      }),
    );
    expect(container.textContent).toContain('Synthetic request-b');
    expect(container.textContent).not.toContain('Request declined');
    expect(container.querySelector('input')?.value).toBe('Preserved B draft');
  });

  it('offers no approval for expired quotes and does not mint a quote on mount, including Strict Mode', async () => {
    const api = transport();
    const expiredQuote = { ...quote(), expiresAt: new Date(Date.now() - 1_000).toISOString() };
    const refreshId = await costQuoteRefreshId(expiredQuote);
    api.read = vi.fn<EstimatedCostTransport['read']>(async (operationId) => ({
      ok: true,
      tracking: tracking(),
      request: {
        status: 'pending',
        operationId,
        quote: expiredQuote,
      },
    }));
    await act(async () =>
      root.render(
        <StrictMode>
          <InlineEstimatedCostRequest part={quote()} formSessionScope={session} transport={api} />
        </StrictMode>,
      ),
    );
    expect(
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Approve'))
        ?.disabled,
    ).toBe(true);
    expect(api.refresh).not.toHaveBeenCalled();
    expect(api.decide).not.toHaveBeenCalled();
    await clickRefreshEstimate(() => {
      expect(findButton('Refresh estimate')?.disabled).toBe(true);
      expect(findButton('Approve')?.disabled).toBe(true);
      expect(api.refresh).not.toHaveBeenCalled();
      expect(api.decide).not.toHaveBeenCalled();
    });
    expect(api.refresh).toHaveBeenCalledExactlyOnceWith({
      operationId: expiredQuote.operationId,
      quoteRequestId: refreshId,
    });
    expect(findButton('Approve')?.disabled).toBe(false);
    expect(api.decide).not.toHaveBeenCalled();
  });
});
