// @vitest-environment jsdom
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { dismissPulseCardAction, pulseCardRatingAction } from '../pulse-rating-actions';
import { type InlineSuggestionPart, SuggestionCard } from './inline-suggestion';
import { ResponseCards, responseCardPayloads } from './response-card';
import { standaloneResponseCards } from './suggestion-context';

vi.mock('../pulse-rating-actions', () => ({
  dismissPulseCardAction: vi.fn(),
  pulseCardRatingAction: vi.fn(async () => ({
    receipt: { revision: 0, verdict: null },
    conflict: false,
  })),
}));
vi.mock('../news-feedback-actions', () => ({ newsStoryFeedbackAction: vi.fn() }));
vi.mock('../bill-notice-actions', () => ({ savedBillNoticeAction: vi.fn() }));
vi.mock('@/app/suggestions/actions', () => ({
  decideSuggestionInline: vi.fn(),
  snoozeSuggestionInline: vi.fn(),
}));

// Use a fresh directory populated by the scoped agent replay on both stores.
const directory = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
const conversationId = '00000000-0000-4000-8000-000000000001';

type SavedRecord = { caseId: string; tick: string; kind: string; parts: unknown[] };

it.each([
  ['briefing:00000000-0000-4000-8000-000000000002', 'morning-calendar', 'calendar'],
  [
    'evening-look-ahead:combined:00000000-0000-4000-8000-000000000003:2026-11-20',
    'evening-care',
    'event',
  ],
])('sends the reason for only the selected card in %s', async (messageId, prefix, category) => {
  const first = { conversationId, messageId, cardId: `${prefix}:first` };
  const second = { ...first, cardId: `${prefix}:second` };
  const rate = vi.mocked(pulseCardRatingAction);
  rate.mockClear();
  rate.mockImplementation(async (_, choice) => ({
    receipt: { revision: choice ? 1 : 0, verdict: choice?.verdict ?? null },
    conflict: false,
    ...(choice?.reason
      ? {
          feedback: { reason: choice.reason, operationId: choice.operationId, savedAt: new Date() },
        }
      : {}),
  }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const element = document.createElement('div');
  const root = createRoot(element);
  const cards = responseCardPayloads(
    [first, second].map(({ cardId }) => ({
      type: 'data-card',
      data: {
        id: cardId,
        kind: 'proactive-alert',
        category,
        title: cardId,
        pulseRatingAvailable: true,
      },
    })),
  );
  try {
    await act(async () =>
      root.render(
        <ResponseCards
          cards={cards}
          conversationId={conversationId}
          messageId={messageId}
          timeZone="UTC"
        />,
      ),
    );
    expect(rate.mock.calls).toEqual([[first], [second]]);
    const [button] = [...element.querySelectorAll('button')].filter(
      (item) => item.textContent === 'Not useful',
    );
    expect(element.querySelectorAll('button[aria-pressed="false"]')).toHaveLength(4);
    await act(async () => button?.click());
    const reason = element.querySelector<HTMLSelectElement>('select[aria-label="Feedback reason"]');
    if (!reason) throw new Error('Missing reason control');
    await act(async () => {
      reason.value = 'already_knew';
      reason.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const submit = [...element.querySelectorAll('button')].find(
      (item) => item.textContent === 'Save feedback',
    );
    await act(async () => submit?.click());
    expect(rate).toHaveBeenLastCalledWith(first, {
      expectedRevision: 0,
      verdict: 'not_useful',
      reason: 'already_knew',
      operationId: expect.any(String),
    });
    expect(element.querySelectorAll('button[aria-pressed="true"]')).toHaveLength(1);
    expect(element.textContent).toContain('Reason saved');
  } finally {
    await act(async () => root.unmount());
    rate.mockImplementation(async () => ({
      receipt: { revision: 0, verdict: null },
      conflict: false,
    }));
    vi.unstubAllGlobals();
  }
});

it.skipIf(!directory).each(['postgres', 'firestore'])(
  'measures the rendered controls in the fifteen saved %s cards',
  async (driver) => {
    if (!directory) throw new Error('Missing synthetic replay output directory');
    const records: SavedRecord[] = readFileSync(
      join(directory, `${driver}-saved-card-inventory.jsonl`),
      'utf8',
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(records).toHaveLength(11);
    for (const kind of ['commitment', 'trip-pack', 'thanksgiving-pack']) {
      const parts = JSON.parse(
        readFileSync(join(directory, `${driver}-${kind}-parts.json`), 'utf8'),
      );
      records.push({ caseId: kind, tick: 'saved delivery', kind, parts });
    }

    // The replay reads from the actual database. Here canonical state responses
    // are controlled to measure what the web renders when each action is eligible.
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const path = new URL(url, 'http://synthetic.invalid').pathname;
        if (path.endsWith('/mail-obligation'))
          return Response.json({
            state: { version: 0, status: 'open' },
            confirmed: true,
            feedback: null,
          });
        if (path.endsWith('/delivery-notice'))
          return Response.json({ version: 0, status: 'active', canSnooze: true });
        if (path.endsWith('/commitment-card'))
          return Response.json({ status: 'active', canSnooze: true });
        throw new Error(`Unexpected synthetic read ${path}`);
      }),
    );

    const element = document.createElement('div');
    const root = createRoot(element);
    const report = [];
    try {
      for (const [index, record] of records.entries()) {
        const suggestions = record.parts.filter(
          (part): part is InlineSuggestionPart =>
            !!part && typeof part === 'object' && 'type' in part && part.type === 'suggestion',
        );
        const cards = standaloneResponseCards(responseCardPayloads(record.parts), suggestions);
        // The saved shipment message carries two distinct units in the frozen sample.
        const units =
          record.kind === 'delivery-today'
            ? [
                { kind: 'briefing', cards: cards.filter(({ kind }) => kind === 'briefing') },
                { kind: record.kind, cards: cards.filter(({ kind }) => kind !== 'briefing') },
              ]
            : [{ kind: record.kind, cards }];

        for (const unit of units) {
          await act(async () =>
            root.render(
              <div key={`${index}-${unit.kind}`}>
                <ResponseCards
                  cards={unit.cards}
                  timeZone="UTC"
                  conversationId={conversationId}
                  messageId={`synthetic-message-${index}`}
                />
                <SuggestionCard parts={suggestions} />
              </div>,
            ),
          );
          const controls = [...element.querySelectorAll('button:not([disabled]),a[href]')]
            .filter((node) => !node.closest('details:not([open])'))
            .map((node) => node.getAttribute('aria-label') || node.textContent?.trim() || '')
            .filter(Boolean);
          const decision = controls.some((label) =>
            /^(Snooze|Done$|Mark done$|Start task)/.test(label),
          );
          const billEmail = controls.includes('Open bill email');
          expect(decision).toBe(
            [
              'mail-action',
              'delivery-today',
              'commitment',
              'trip-pack',
              'thanksgiving-pack',
            ].includes(unit.kind),
          );
          if (unit.kind === 'mail-action')
            expect(controls).toEqual(
              expect.arrayContaining(['Snooze for 1 day', 'Done', 'Not useful']),
            );
          if (unit.kind === 'delivery-today')
            expect(controls).toEqual(expect.arrayContaining(['Snooze 30 min', 'Done']));
          if (unit.kind === 'commitment')
            expect(controls).toEqual(expect.arrayContaining(['Snooze 1 hour', 'Mark done']));
          expect(billEmail).toBe(unit.kind === 'bill-due');
          expect(controls.includes('Open practice change email')).toBe(
            unit.kind === 'practice-change',
          );
          const ratingButton = Array.from(
            element.querySelectorAll<HTMLButtonElement>('fieldset button'),
          ).find(
            (button) =>
              button.textContent?.trim() === 'Not useful' && button.hasAttribute('aria-pressed'),
          );
          let offersNewReason = false;
          if (ratingButton && unit.kind !== 'mail-action') {
            await act(async () => ratingButton.click());
            offersNewReason =
              element.querySelector('select[aria-label="Feedback reason"]') !== null;
          }
          report.push({
            fixture: record.caseId,
            tick: record.tick,
            kind: unit.kind,
            controls,
            decision,
            billEmail,
            offersNewReason,
          });
        }
      }
      expect(report).toHaveLength(15);
      expect(report.filter(({ decision }) => decision)).toHaveLength(8);
      expect(report.filter(({ billEmail }) => billEmail)).toHaveLength(4);
      expect(
        report.filter(({ offersNewReason }) => offersNewReason).map(({ kind }) => kind),
      ).toEqual([
        'practice-change',
        'calendar-cancelled',
        'bill-due',
        'bill-due',
        'bill-due',
        'bill-due',
        'trip-pack',
        'thanksgiving-pack',
      ]);
      expect(
        report.filter(({ decision, offersNewReason }) => decision || offersNewReason),
      ).toHaveLength(14);
      writeFileSync(
        join(directory, `${driver}-web-inventory.json`),
        JSON.stringify(report, null, 2),
      );
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it('shows feedback only on an enabled catch-up card and reopens its saved rating', async () => {
  const messageId = '00000000-0000-4000-8000-000000000002';
  const cardId = 'sweep-recovery:1794988800000';
  const rate = vi.mocked(pulseCardRatingAction);
  rate.mockClear();
  let saved = false;
  let dismissal: { operationId: string; dismissedAt: Date } | undefined;
  const dismiss = vi.mocked(dismissPulseCardAction);
  dismiss.mockImplementation(async (target, operationId) => {
    expect(target).toEqual({ conversationId, messageId, cardId });
    dismissal = { operationId, dismissedAt: new Date() };
    throw new Error('Lost acknowledgement');
  });
  rate.mockImplementation(async (target, choice) => {
    expect(target).toEqual({ conversationId, messageId, cardId });
    if (choice) saved = true;
    return {
      conflict: false,
      receipt: { revision: saved ? 1 : 0, verdict: saved ? 'useful' : null },
      ...(dismissal && { dismissal }),
    };
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const element = document.createElement('div');
  const root = createRoot(element);
  const render = async (enabled: boolean) => {
    const cards = responseCardPayloads([
      {
        type: 'data-card',
        data: {
          kind: 'proactive-alert',
          category: 'activity',
          title: 'Scheduled checks resumed',
          urgencyLabel: 'Catch-up',
          accompaniesProse: true,
          id: cardId,
          ...(enabled ? { pulseRatingAvailable: true } : {}),
        },
      },
    ]);
    await act(async () =>
      root.render(
        <ResponseCards
          cards={cards}
          conversationId={conversationId}
          messageId={messageId}
          timeZone="UTC"
        />,
      ),
    );
  };
  try {
    await render(false);
    expect(rate).not.toHaveBeenCalled();
    expect(element.textContent).toContain('Scheduled checks resumed');
    await render(true);
    const button = [...element.querySelectorAll('button')].find(
      (item) => item.textContent === 'Useful',
    );
    if (!button) throw new Error('Missing catch-up feedback control');
    await act(async () => button.click());
    expect(rate).toHaveBeenLastCalledWith(
      { conversationId, messageId, cardId },
      { verdict: 'useful', operationId: expect.any(String), expectedRevision: 0 },
    );
    await act(async () => root.render(null));
    await render(true);
    expect(element.querySelector('button[aria-pressed="true"]')?.textContent).toBe('Useful');
    const click = async (label: string) => {
      const target = [...element.querySelectorAll('button')].find(
        (button) => button.textContent === label,
      );
      if (!target) throw new Error(`Missing ${label}`);
      await act(async () => target.click());
    };
    expect(dismiss).not.toHaveBeenCalled();
    await click('Dismiss card');
    expect(element.textContent).toContain('Card dismissed in Chat');
    expect(element.textContent).not.toContain('Scheduled checks resumed');
    await act(async () => root.render(null));
    await render(true);
    expect(element.textContent).toContain('Card dismissed in Chat');
    await click('Show card');
    expect(element.textContent).toContain('Scheduled checks resumed');
    expect(element.querySelector('button[aria-pressed="true"]')?.textContent).toBe('Useful');
    await click('Hide card');
    expect(dismiss).toHaveBeenCalledOnce();
    expect(rate.mock.calls.filter(([, choice]) => choice)).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    rate.mockImplementation(async () => ({
      receipt: { revision: 0, verdict: null },
      conflict: false,
    }));
    vi.unstubAllGlobals();
  }
});
