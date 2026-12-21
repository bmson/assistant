// @vitest-environment jsdom
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { dismissPulseCardAction, pulseCardRatingAction } from '../pulse-rating-actions';
import { type InlineSuggestionPart, SuggestionCard } from './inline-suggestion';
import { cardsReplaceProse, ResponseCards, responseCardPayloads } from './response-card';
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

// JSDOM can check DOM state and computed styles, but does not lay out the page.
function isVisible(node: Element) {
  if (!node.isConnected) return false;
  for (let ancestor: Element | null = node; ancestor; ancestor = ancestor.parentElement) {
    if (
      ancestor.matches('[hidden], [inert], [aria-hidden="true"]') ||
      (ancestor.matches('details:not([open])') &&
        !ancestor.querySelector(':scope > summary')?.contains(node))
    )
      return false;
    const style = getComputedStyle(ancestor);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse' ||
      style.opacity === '0'
    )
      return false;
  }
  return true;
}

function visibleEnabledControls(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>('button,a[href],select')).filter(
    (node) =>
      !node.matches(':disabled') && !node.closest('[aria-disabled="true"]') && isVisible(node),
  );
}

// ActionButton also renders hidden sizing copies of the resting and pending labels.
function controlLabel(control: HTMLElement) {
  const label = control.getAttribute('aria-label');
  if (label) return label.trim();
  const text = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
  let value = '';
  for (let node = text.nextNode(); node; node = text.nextNode()) {
    if (node.parentElement && isVisible(node.parentElement)) value += node.textContent;
  }
  return value.trim();
}

async function offersReason(root: HTMLElement, button: HTMLElement) {
  await act(async () => button.click());
  const picker = visibleEnabledControls(root).find((node): node is HTMLSelectElement =>
    node.matches('select[aria-label="Feedback reason"]'),
  );
  const option =
    picker &&
    Array.from(picker.options).find(
      (item) =>
        item.value &&
        !item.matches(':disabled') &&
        !item.closest('optgroup[disabled]') &&
        isVisible(item),
    );
  if (!picker || !option) return false;
  await act(async () => {
    picker.value = option.value;
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const editor = picker.closest('fieldset');
  return (
    !!editor &&
    visibleEnabledControls(editor).some(
      (node) => node.matches('button') && controlLabel(node) === 'Save feedback',
    )
  );
}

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
    document.body.append(element);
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
                <SuggestionCard
                  parts={
                    record.kind === 'delivery-today' && unit.kind === 'briefing' ? [] : suggestions
                  }
                />
              </div>,
            ),
          );
          const visible = visibleEnabledControls(element);
          const controls = visible
            .filter((node) => node.matches('button,a[href]'))
            .map(controlLabel)
            .filter(Boolean);
          const decision = visible.some(
            (node) =>
              node.matches('button') &&
              /^(Snooze( .+)?|Done|Mark done|Start task)$/.test(controlLabel(node)),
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
          // Mail has a separate, pre-existing feedback path outside this reason metric.
          const ratingButton = visible.find(
            (node) =>
              node.matches('fieldset button[aria-pressed]') && controlLabel(node) === 'Not useful',
          );
          const offersNewReason =
            unit.kind !== 'mail-action' &&
            !!ratingButton &&
            (await offersReason(element, ratingButton));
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
      element.remove();
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  ['sweep-recovery:1794988800000', 'Scheduled checks resumed', 'Catch-up'],
  ['watchdog-outage:1794988800000', 'Scheduled checks', 'Service alert'],
])('reopens saved feedback for %s', async (cardId, title, urgencyLabel) => {
  const messageId = '00000000-0000-4000-8000-000000000002';
  const rate = vi.mocked(pulseCardRatingAction);
  rate.mockClear();
  let saved = false;
  let dismissal: { operationId: string; dismissedAt: Date } | undefined;
  const dismiss = vi.mocked(dismissPulseCardAction);
  dismiss.mockClear();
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
          title,
          urgencyLabel,
          accompaniesProse: true,
          id: cardId,
          ...(enabled ? { pulseRatingAvailable: true } : {}),
        },
      },
    ]);
    expect(cardsReplaceProse(cards)).toBe(false);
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
    expect(element.textContent).toContain(title);
    await render(true);
    const button = [...element.querySelectorAll('button')].find(
      (item) => item.textContent === 'Useful',
    );
    if (!button) throw new Error('Missing feedback control');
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
    expect(element.textContent).not.toContain(title);
    await act(async () => root.render(null));
    await render(true);
    expect(element.textContent).toContain('Card dismissed in Chat');
    await click('Show card');
    expect(element.textContent).toContain(title);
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

it('excludes disabled and hidden candidates from action credit', () => {
  const element = document.createElement('div');
  element.innerHTML = [
    '<button disabled>Done</button>',
    '<fieldset disabled><button>Snooze 30 min</button></fieldset>',
    '<div hidden><button>Start task</button></div>',
    '<details><summary>Details</summary><button>Not useful</button></details>',
    '<div aria-disabled="true"><a href="/unavailable">Open email</a></div>',
    '<div style="display: none"><button>Useful</button></div>',
    '<div inert><button>Start task</button></div>',
    '<div aria-hidden="true"><button>Done</button></div>',
    '<div style="visibility: hidden"><button>Done</button></div>',
    '<div style="opacity: 0"><button>Done</button></div>',
    '<details><details><summary><button>Inner</button></summary></details></details>',
    '<details><summary><button>Show</button></summary></details>',
    '<button><span aria-hidden="true">Start task</span>Review</button>',
  ].join('');
  document.body.append(element);
  try {
    expect(visibleEnabledControls(element).map(controlLabel)).toEqual(['Show', 'Review']);
  } finally {
    element.remove();
  }
});

it('keeps a saved shipment readable when its canonical action is unavailable', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const read = vi.fn(async (_url: string) => new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', read);
  const element = document.createElement('div');
  const root = createRoot(element);
  const messageId = '00000000-0000-4000-8000-000000000009';
  const cardId = 'delivery-today:gmail:synthetic-revised-shipment';
  document.body.append(element);
  try {
    await act(async () =>
      root.render(
        <ResponseCards
          cards={[
            {
              kind: 'proactive-alert',
              category: 'email',
              title: 'Synthetic shipment expected today',
              id: cardId,
            },
          ]}
          conversationId={conversationId}
          messageId={messageId}
          timeZone="UTC"
        />,
      ),
    );
    expect(read).toHaveBeenCalledOnce();
    const [request] = read.mock.lastCall ?? [];
    const target = new URL(String(request), 'https://synthetic.invalid');
    expect(target.pathname).toBe('/api/mobile/v1/chat/delivery-notice');
    expect(Object.fromEntries(target.searchParams)).toEqual({ conversationId, messageId, cardId });
    expect(element.textContent).toContain('Synthetic shipment expected today');
    expect(visibleEnabledControls(element)).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
  }
});

it('requires an available reason and an enabled save control in the same editor', async () => {
  const element = document.createElement('div');
  element.innerHTML = [
    '<button>Not useful</button>',
    '<fieldset><select aria-label="Feedback reason"><option value="">Choose</option>',
    '<option value="already_knew">Already knew</option></select>',
    '<button disabled>Save feedback</button></fieldset>',
    '<button>Save feedback</button>',
  ].join('');
  document.body.append(element);
  try {
    const button = element.querySelector('button');
    const save = element.querySelector<HTMLButtonElement>('fieldset button');
    const select = element.querySelector('select');
    if (!button || !save || !select) throw new Error('Missing fixture controls');
    expect(await offersReason(element, button)).toBe(false);
    save.disabled = false;
    select.hidden = true;
    expect(await offersReason(element, button)).toBe(false);
    select.hidden = false;
    select.options[1].disabled = true;
    expect(await offersReason(element, button)).toBe(false);
    select.options[1].disabled = false;
    expect(await offersReason(element, button)).toBe(true);
  } finally {
    element.remove();
  }
});
