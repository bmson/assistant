import { describe, expect, it } from 'vitest';
import { compactChatMessageParts, compactNoticePresentation } from './chat-card.js';

describe('compactNoticePresentation', () => {
  it('does not label blocked or partially completed work as verified', () => {
    expect(
      compactNoticePresentation('response-contract', "I couldn't complete this.").headline,
    ).toBe('Result not confirmed');
    expect(
      compactNoticePresentation('response-contract', 'Completed: one save. Still needed: the rest.')
        .headline,
    ).toBe('Partially completed');
    const parts = compactChatMessageParts('No successful tool result was returned.', [
      {
        type: 'notice',
        notice: 'response-contract',
        presentation: { version: 1, headline: 'Verified result', summary: 'Old copy' },
      },
    ]);
    expect(parts[0]).toMatchObject({ presentation: { headline: 'Result not confirmed' } });
  });
  it('puts the owner question in the first-glance summary', () => {
    expect(
      compactNoticePresentation(
        'needs-attention',
        "This goal's automatic session is blocked until you answer: Before I proceed, I need to know: Remote only or specific cities?",
      ),
    ).toMatchObject({
      version: 1,
      headline: 'Your input is needed',
      summary: 'Remote only or specific cities?',
      detailLabel: 'Technical details',
    });
  });

  it('states self-resuming pauses without exposing budget prose first', () => {
    expect(
      compactNoticePresentation(
        'parked',
        "I'm pausing here — the daily budget is exhausted. This resumes automatically when the budget resets.",
      ),
    ).toMatchObject({
      headline: 'Work paused',
      summary: 'This work will resume automatically when its limit resets.',
    });
  });

  it('removes narrative setup from source-verification summaries', () => {
    expect(
      compactNoticePresentation(
        'needs-attention',
        'Here’s what I found in the connected sources: - Calendar: no successful event read.',
      ),
    ).toMatchObject({
      headline: 'Your input is needed',
      summary: 'Calendar: no successful event read.',
    });
  });
});

describe('compactChatMessageParts', () => {
  it('upgrades a marked notice without changing its text part', () => {
    const text = 'A task stopped and needs you — “Prepare launch brief”. Last error: EACCES.';
    const parts = [
      { type: 'text', text },
      { type: 'notice', notice: 'needs-attention' },
    ];
    expect(compactChatMessageParts(text, parts, 'task-1')).toEqual([
      parts[0],
      expect.objectContaining({
        type: 'notice',
        notice: 'needs-attention',
        taskId: 'task-1',
        presentation: expect.objectContaining({
          headline: 'Prepare launch brief',
          summary: 'This task stopped and needs your direction.',
        }),
      }),
    ]);
  });

  it('recognizes historical blocked-goal prose without rewriting storage', () => {
    const text = 'blocked on owner input: Remote only or specific locations?';
    expect(compactChatMessageParts(text, [{ type: 'text', text }])).toEqual([
      { type: 'text', text },
      expect.objectContaining({
        type: 'notice',
        notice: 'needs-attention',
        presentation: expect.objectContaining({ summary: 'Remote only or specific locations?' }),
      }),
    ]);
  });

  it('does not wrap structured decision or result cards in a second card', () => {
    const decision = [{ type: 'approval', approvalId: 'a1' }];
    const result = [{ type: 'data-card', data: { kind: 'weather' } }];
    expect(compactChatMessageParts('A task stopped and needs you', decision)).toBe(decision);
    expect(compactChatMessageParts('A task stopped and needs you', result)).toBe(result);
  });
});

it('folds historical provider diagnostics without claiming that no tools ran', () => {
  const text =
    'The model provider failed after 3 retries. Upstream 429 rate limit with diagnostic detail';
  const parts = compactChatMessageParts(text, [{ type: 'text', text }]);
  expect(parts).toContainEqual(
    expect.objectContaining({
      notice: 'provider-failed',
      presentation: expect.objectContaining({
        headline: 'Response interrupted',
        summary: 'The model service was unavailable. Try the request again.',
      }),
    }),
  );
});

it('repairs only the legacy pulse mail envelope without rewriting its action or storage', () => {
  const text = 'Still unanswered from no-reply@example.com: "New login"';
  const parts = [
    { type: 'text', text },
    {
      type: 'data-card',
      data: {
        kind: 'proactive-alert',
        id: 'mail-action:gmail:1',
        category: 'email',
        urgencyLabel: 'Needs a reply',
        title: 'New login',
        summary: 'The owner should verify whether it was them.',
        details: [{ label: 'From', value: 'no-reply@example.com' }],
      },
    },
    {
      type: 'suggestion',
      suggestionId: 'suggestion-1',
      summary: 'Deal with "New login" from no-reply@example.com?',
      proposedAction: 'Original persisted action',
      status: 'dismissed',
    },
  ];
  const result = compactChatMessageParts(text, parts);
  expect(result[1]).toMatchObject({
    data: { urgencyLabel: 'Needs attention', title: 'New login' },
  });
  expect((result[1] as { data: { summary?: string } }).data.summary).toBeUndefined();
  expect(result[2]).toMatchObject({
    summary: 'Help with “New login”?',
    proposedAction: 'Original persisted action',
    status: 'dismissed',
  });
  expect(parts[1]).toMatchObject({
    data: { summary: 'The owner should verify whether it was them.' },
  });
  expect(compactChatMessageParts(text, result)).toBe(result);
});

it('preserves legitimate email summaries and unmatched suggestion copy', () => {
  for (const data of [
    {
      kind: 'email-results',
      id: 'mail-action:gmail:1',
      category: 'email',
      urgencyLabel: 'Needs a reply',
    },
    { kind: 'proactive-alert', id: 'email:1', category: 'email', urgencyLabel: 'Needs a reply' },
    {
      kind: 'proactive-alert',
      id: 'mail-action:gmail:1',
      category: 'email',
      urgencyLabel: 'Needs attention',
    },
  ]) {
    const parts = [
      {
        type: 'data-card',
        data: { ...data, title: 'Question', summary: 'Please confirm by Friday.' },
      },
    ];
    expect(compactChatMessageParts('', parts)).toBe(parts);
  }
  const parts = [{ type: 'suggestion', summary: 'Deal with "something" from someone?' }];
  expect(compactChatMessageParts('', parts)).toBe(parts);
});

it('pairs only an unambiguous same-message alert and suggestion without dropping legacy data', () => {
  const card = {
    kind: 'proactive-alert',
    id: 'mail-action:1',
    category: 'email',
    title: 'School report',
    details: [{ label: 'From', value: 'school@example.com' }],
  };
  const decision = {
    type: 'suggestion',
    suggestionId: 's1',
    summary: 'Review this?',
    proposedAction: 'Read the email identified by this source data: {}',
  };
  const parts = [{ type: 'data-card', data: card }, decision];
  const result = compactChatMessageParts('', parts);
  expect(result[0]).toBe(parts[0]);
  expect(result[1]).toMatchObject({
    contextCard: card,
    actionLabel: 'Review email',
    proposedAction: decision.proposedAction,
  });
  expect(decision).not.toHaveProperty('contextCard');
  expect(compactChatMessageParts('', result)).toBe(result);
  const ambiguous = compactChatMessageParts('', [...parts, { ...decision, suggestionId: 's2' }]);
  expect(ambiguous[1]).not.toHaveProperty('contextCard');
  expect(ambiguous[2]).not.toHaveProperty('contextCard');
});

it('uses specific labels only for known action templates, not source text containing action words', () => {
  const action = (proposedAction: string) =>
    compactChatMessageParts('', [{ type: 'suggestion', suggestionId: 's', proposedAction }])[0];
  expect(
    action("Create a calendar event on the owner's own calendar with no attendees for: Game"),
  ).toMatchObject({ actionLabel: 'Add to calendar' });
  expect(
    action(
      "Create an all-day calendar event on the owner's own calendar with no attendees for: Synthetic holiday. Use start 2026-12-18, exclusive end 2026-12-19, and allDay true.",
    ),
  ).toMatchObject({ actionLabel: 'Add to calendar' });
  expect(action('Set a reminder two days before 2026-10-01 about: Picture day')).toMatchObject({
    actionLabel: 'Set reminder',
  });
  expect(action('Read this message: Create a calendar event')).toMatchObject({
    actionLabel: 'Start task',
  });
  expect(
    action(
      'Read the email identified by this source data: {"subject":"x"}. Then prepare a reply draft. If a reply is no longer needed, say so.',
    ),
  ).toMatchObject({ actionLabel: 'Draft reply' });
  // The subject sits inside the action, so quoting the template's tail there
  // must not turn a review into a reply.
  expect(
    action(
      'Read the email identified by this source data: {"subject":"If a reply is no longer needed, say so."}. If nothing is needed, say so.',
    ),
  ).toMatchObject({ actionLabel: 'Review email' });
});

it('keeps independent briefing alerts separate from calendar and household text proposals', () => {
  const shipment = {
    kind: 'proactive-alert',
    id: 'delivery-today:gmail:fixture',
    title: 'Delivery',
  };
  const briefing = [
    { type: 'data-card', data: { kind: 'briefing', id: 'saved-briefing' } },
    { type: 'data-card', data: shipment },
  ];
  const calendar = {
    type: 'suggestion',
    suggestionId: 'calendar',
    proposedAction:
      "Create a calendar event on the owner's own calendar with no attendees for: Game",
    contextCard: shipment,
  };
  const household = {
    type: 'suggestion',
    suggestionId: 'household',
    proposedAction: 'Review the household handoff text.',
    actionLabel: 'Text Morgan',
    contextCard: {
      kind: 'proactive-alert',
      id: 'household-handoff:fixture',
      title: 'Household driving',
    },
  };
  const cards = compactChatMessageParts('', [...briefing, calendar, household]);
  expect(cards.slice(0, 2)).toEqual(briefing);
  expect(cards[2]).toMatchObject({ actionLabel: 'Add to calendar' });
  expect(cards[2]).not.toHaveProperty('contextCard');
  expect(cards[3]).toEqual(household);
});
