import {
  morningStackCandidateCounts,
  type PulseCandidateObservation,
  pulseActivityEvidence,
  pulseDeliveryReadLimit,
  savedMorningStackActivity,
} from '@assistant/persistence';
import { expect, it } from 'vitest';
import {
  morningStackCandidateActivityView,
  pulseCandidateActivityView,
  savedPulseDeliveriesView,
} from './pulse-deliveries.js';

const now = new Date('2026-12-03T12:00:00Z');
const upcoming = { momentKey: 'event-lead:test', kind: 'event-lead', hasSavedNotice: true };

it('keeps birthday limits and eligibility changes separate from ranking holds', () => {
  const legacy = { kind: 'gift-ship-by', produced: 1, capacityHeld: 0, scoreHeld: 0 } as const;
  const shipping = {
    ...legacy,
    produced: 8,
    birthdayLimitHeld: 2,
    publicationHeld: 1,
    priorReceiptHeld: 1,
  };
  const occasion = { ...legacy, kind: 'occasion-lead', publicationHeld: 1 } as const;
  expect(morningStackCandidateActivityView([[legacy]])).toStrictEqual([
    {
      label: 'Gift shipping reminders',
      produced: 1,
      capacityHeld: 0,
      scoreHeld: 0,
      authorityHeld: 0,
    },
  ]);
  expect(
    morningStackCandidateActivityView([
      [legacy],
      [shipping],
      [{ ...shipping, produced: 7, capacityHeld: 1, scoreHeld: 1 }, occasion],
    ]),
  ).toStrictEqual([
    {
      label: 'Gift shipping reminders',
      produced: 16,
      capacityHeld: 1,
      scoreHeld: 1,
      birthdayLimitHeld: 4,
      priorReceiptHeld: 2,
      publicationHeld: 2,
      authorityHeld: 0,
    },
    {
      label: 'Occasion reminders',
      produced: 1,
      capacityHeld: 0,
      scoreHeld: 0,
      publicationHeld: 1,
      authorityHeld: 0,
    },
  ]);
});

it('reopens only Morning counts whose remaining candidates match the saved ranked cards', () => {
  const counts = [
    {
      kind: 'occasion-lead',
      produced: 7,
      capacityHeld: 2,
      scoreHeld: 1,
      birthdayLimitHeld: 2,
      publicationHeld: 1,
    },
    { kind: 'gift-ship-by', produced: 1, capacityHeld: 0, scoreHeld: 0, publicationHeld: 1 },
  ];
  const saved = (morningStackActivity: unknown) =>
    savedMorningStackActivity(
      [
        {
          type: 'data-card',
          data: {
            kind: 'briefing',
            id: 'briefing-task',
            timeZone: 'UTC',
            morningStackCount: 1,
            morningStackActivity,
          },
        },
        { type: 'data-card', data: { kind: 'proactive-alert', id: 'occasion' } },
      ],
      'task',
    );
  expect(saved(counts)).toStrictEqual(counts);
  expect(saved([{ ...counts[0], produced: 8 }, counts[1]])).toBeUndefined();
  expect(saved([{ ...counts[0], produced: 5 }, counts[1]])).toBeUndefined();
  const legacy = { kind: 'morning-calendar', produced: 1, capacityHeld: 0, scoreHeld: 0 } as const;
  expect(saved([legacy])).toStrictEqual([legacy]);
  const held = {
    ...legacy,
    kind: 'delivery-today',
    produced: 5,
    priorReceiptHeld: 2,
    publicationHeld: 2,
  };
  expect(saved([held])).toStrictEqual([held]);
  expect(saved([{ ...held, priorReceiptHeld: 1 }])).toBeUndefined();
  expect(saved([{ ...held, priorReceiptHeld: 3 }])).toBeUndefined();
  const priorCalendar = { ...legacy, produced: 2, priorReceiptHeld: 1 };
  expect(saved([priorCalendar])).toStrictEqual([priorCalendar]);
  expect(saved([{ ...priorCalendar, produced: 1 }])).toBeUndefined();
  expect(morningStackCandidateActivityView([[priorCalendar]])).toStrictEqual([
    {
      label: 'Morning calendar cards',
      produced: 2,
      capacityHeld: 0,
      scoreHeld: 0,
      priorReceiptHeld: 1,
      authorityHeld: 0,
    },
  ]);
  expect(
    morningStackCandidateCounts.safeParse([
      { ...legacy, kind: 'morning-calendar-birthday', priorReceiptHeld: 1 },
    ]).success,
  ).toBe(false);
  for (const key of ['birthdayLimitHeld', 'publicationHeld', 'priorReceiptHeld']) {
    if (key !== 'priorReceiptHeld')
      expect(morningStackCandidateCounts.safeParse([{ ...legacy, [key]: 1 }]).success).toBe(false);
    for (const value of [-1, 0, 0.5, 2, '1']) {
      const invalid = { ...legacy, kind: 'gift-ship-by', [key]: value };
      expect(morningStackCandidateCounts.safeParse([invalid]).success).toBe(false);
    }
  }
});

const booking = { kind: 'morning-booking-suggestion', produced: 2, publicationHeld: 1 } as const;
const cancellation = {
  kind: 'morning-cancellation-suggestion',
  produced: 1,
  publicationHeld: 1,
} as const;
const payment = { kind: 'morning-payment-suggestion', produced: 1 } as const;

it('bounds all Morning proposals together without admitting ranking or source fields', () => {
  const ranked = { kind: 'morning-calendar', produced: 9, capacityHeld: 2, scoreHeld: 0 };
  const batch = [ranked, booking, cancellation, { ...payment, produced: 61 }];
  expect(morningStackCandidateCounts.parse(batch)).toStrictEqual(batch);
  for (const invalid of [
    [booking, cancellation, { ...payment, produced: 62, publicationHeld: 62 }],
    [booking, booking],
    [{ ...booking, produced: 65 }],
    [{ ...booking, produced: 0 }],
    [{ ...payment, produced: 0 }],
    [{ ...payment, produced: 1.5 }],
    [{ ...booking, publicationHeld: 0 }],
    [{ ...booking, publicationHeld: -1 }],
    [{ ...booking, publicationHeld: 0.5 }],
    [{ ...booking, publicationHeld: 3 }],
    [{ ...booking, capacityHeld: 0, scoreHeld: 0 }],
    [{ ...booking, priorReceiptHeld: 1 }],
    [{ ...booking, birthdayLimitHeld: 1 }],
    [{ ...booking, authorityHeld: 1 }],
    [{ ...booking, source: 'query' }],
    [{ ...booking, reason: 'changed' }],
    [{ ...booking, suggestionId: 'private' }],
    [{ ...booking, kind: 'unrecognized-suggestion' }],
  ]) {
    expect(morningStackCandidateCounts.safeParse(invalid).success).toBe(false);
  }
});

it('counts one new linked proposal per kind outside the ordinary proposal batch', () => {
  const handoff = { kind: 'household-handoff', produced: 1 } as const;
  const gift = { kind: 'birthday-gift-plan', produced: 1 } as const;
  const fullBatch = { ...booking, produced: 64 };
  const saved = morningStackCandidateCounts.parse([fullBatch, handoff, gift]);
  expect(morningStackCandidateActivityView([saved, [gift]])).toEqual([
    { label: 'Birthday gift plans', produced: 2 },
    { label: 'Booking suggestions', produced: 64, publicationHeld: 1 },
    { label: 'Household driving handoffs', produced: 1 },
  ]);
  for (const invalid of [
    [gift, gift],
    [{ ...handoff, produced: 2 }],
    [{ ...gift, publicationHeld: 1 }],
    [{ ...gift, sourceRef: 'private' }],
    [fullBatch, payment, gift],
  ])
    expect(morningStackCandidateCounts.safeParse(invalid).success).toBe(false);
});

it('preserves proposals on replay without counting them as ranked cards or depending on news', () => {
  const proposals = [booking, cancellation, payment];
  const ranked = { kind: 'morning-calendar', produced: 1, capacityHeld: 0, scoreHeld: 0 };
  const news = { kind: 'news-digest', source: 'feed', produced: 1, authorityHeld: 0 };
  const section = { type: 'news', items: [{ title: 'Synthetic update' }] };
  const saved = (
    morningStackActivity: unknown[],
    morningStackCount: number,
    sections?: unknown[],
  ) =>
    savedMorningStackActivity(
      [
        {
          type: 'data-card',
          data: {
            kind: 'briefing',
            id: 'briefing-task',
            timeZone: 'UTC',
            morningStackCount,
            morningStackActivity,
            sections,
          },
        },
        ...(morningStackCount
          ? [{ type: 'data-card', data: { kind: 'proactive-alert', id: 'calendar' } }]
          : []),
      ],
      'task',
    );
  expect(saved(proposals, 0)).toStrictEqual(proposals);
  expect(saved([cancellation], 0)).toStrictEqual([cancellation]);
  expect(saved([payment], 1)).toBeUndefined();
  expect(saved([ranked, ...proposals], 0)).toBeUndefined();
  const mixed = [ranked, ...proposals];
  expect(saved(mixed, 1)).toStrictEqual(mixed);
  expect(saved([...mixed, news], 1)).toStrictEqual(mixed);
  expect(saved([...mixed, news], 1, [])).toStrictEqual(mixed);
  expect(saved([...mixed, { ...news, authorityHeld: 1 }], 1, [section])).toStrictEqual(mixed);
  expect(saved([...mixed, news], 1, [section])).toStrictEqual([...mixed, news]);
});

it('aggregates proposals by kind without crediting rank, delivery, dismissal or a rating', () => {
  expect(
    morningStackCandidateActivityView([
      [booking, cancellation, payment],
      [booking, payment],
      [{ kind: 'morning-calendar', produced: 2, capacityHeld: 1, scoreHeld: 0 }],
    ]),
  ).toStrictEqual([
    { label: 'Booking cancellation suggestions', produced: 1, publicationHeld: 1 },
    { label: 'Booking suggestions', produced: 4, publicationHeld: 2 },
    {
      label: 'Morning calendar cards',
      produced: 2,
      capacityHeld: 1,
      scoreHeld: 0,
      authorityHeld: 0,
    },
    { label: 'Payment reminder suggestions', produced: 2 },
  ]);
});

it('groups verified Morning News candidates by source without creating zero rows', () => {
  expect(morningStackCandidateActivityView([[]])).toEqual([]);
  expect(
    morningStackCandidateActivityView([
      [{ kind: 'news-digest', source: 'query', produced: 1, authorityHeld: 1 }],
      [{ kind: 'news-digest', source: 'feed', produced: 1, authorityHeld: 0 }],
      [{ kind: 'news-digest', source: 'query', produced: 1, authorityHeld: 0 }],
    ]),
  ).toEqual([
    {
      label: 'Personal news from feed',
      produced: 1,
      authorityHeld: 0,
      capacityHeld: 0,
      scoreHeld: 0,
    },
    {
      label: 'Personal news from saved search',
      produced: 2,
      authorityHeld: 1,
      capacityHeld: 0,
      scoreHeld: 0,
    },
  ]);
});

it('counts exact Pulse dispositions and excludes duplicates and legacy unverified holds', () => {
  const candidate = (
    id: number,
    evidence: Pick<PulseCandidateObservation, 'hold' | 'outcome'>,
  ): PulseCandidateObservation => ({
    key: id.toString(16).padStart(64, '0'),
    kind: 'event-lead',
    ...evidence,
  });
  const evidence = (elapsed: number, candidates: PulseCandidateObservation[]) =>
    pulseActivityEvidence.parse({ version: 1, recordedAt: new Date(+now + elapsed), candidates });
  const first = evidence(0, [
    candidate(1, { hold: 'min-gap' }),
    candidate(2, { hold: 'min-gap' }),
    candidate(3, { hold: null, outcome: 'invalid' }),
    candidate(4, { hold: 'ranking-score' }),
    candidate(5, { hold: null }),
    candidate(6, { hold: 'another-pulse-card' }),
    candidate(7, { hold: 'daily-cap' }),
    candidate(8, { hold: 'daily-cap' }),
  ]);
  const later = evidence(1, [
    candidate(1, { hold: null, outcome: 'saved' }),
    candidate(2, { hold: null, outcome: 'already-said' }),
    candidate(7, { hold: null, outcome: 'unresolved' }),
  ]);
  const latest = evidence(2, [
    candidate(1, { hold: null, outcome: 'already-said' }),
    candidate(4, { hold: 'ranking-score' }),
  ]);
  expect(pulseCandidateActivityView([latest, first, later])).toEqual([
    {
      label: 'Upcoming events',
      produced: 7,
      invalid: 1,
      unresolved: 3,
      held: [
        { label: 'Ranking score', count: 1 },
        { label: 'Daily Pulse limit', count: 1 },
      ],
    },
  ]);
  expect(() => evidence(0, [candidate(1, { hold: 'daily-cap', outcome: 'saved' })])).toThrow();
});

it('counts distinct handoff and gift plan deliveries once across both briefing readers', async () => {
  const handoff = {
    kind: 'household-handoff',
    momentKey: 'household-handoff:one',
    hasSavedNotice: true,
  };
  const plan = {
    kind: 'birthday-gift-plan',
    momentKey: 'birthday-gift-plan:two',
    hasSavedNotice: true,
  };
  expect(
    await savedPulseDeliveriesView(async () => [handoff], 'owner', now, [handoff, plan]),
  ).toEqual({
    delivered: 2,
    recordOnly: 0,
    byKind: [
      { label: 'Household driving handoffs', delivered: 1, recordOnly: 0 },
      { label: 'Birthday gift plans', delivered: 1, recordOnly: 0 },
    ],
  });
});

it('separates record-only claims and deduplicates occurrences backed by Chat', async () => {
  const rows = [
    { ...upcoming, hasSavedNotice: false },
    upcoming,
    upcoming,
    { momentKey: 'watchdog', kind: 'watchdog-outage', hasSavedNotice: false },
    { momentKey: 'weekly-overlap', kind: 'weekly-calendar-conflict', hasSavedNotice: true },
    { momentKey: 'legacy', kind: 'unknown-kind', hasSavedNotice: false },
    { momentKey: 'still-saved', kind: 'unknown-kind', hasSavedNotice: true },
    { momentKey: 'trip', kind: 'trip-pack', hasSavedNotice: true },
    { momentKey: 'thanksgiving', kind: 'thanksgiving-pack', hasSavedNotice: true },
    { momentKey: 'school', kind: 'school-form-deadline', hasSavedNotice: false },
    { momentKey: 'invitation', kind: 'rsvp-pending', hasSavedNotice: true },
  ];
  expect(await savedPulseDeliveriesView(async () => rows, 'owner', now)).toEqual({
    delivered: 6,
    recordOnly: 3,
    byKind: [
      { label: 'School form deadlines', delivered: 0, recordOnly: 1 },
      { label: 'RSVP reminders', delivered: 1, recordOnly: 0 },
      { label: 'Upcoming events', delivered: 1, recordOnly: 0 },
      { label: 'Thanksgiving plans', delivered: 1, recordOnly: 0 },
      { label: 'Trip plans', delivered: 1, recordOnly: 0 },
      { label: 'Watchdog outage', delivered: 0, recordOnly: 1 },
      { label: 'Weekly calendar conflicts', delivered: 1, recordOnly: 0 },
      { label: 'Other proactive kinds', delivered: 1, recordOnly: 1 },
    ],
  });
});

it('returns zero for a complete empty read and rejects incomplete or contradictory reads', async () => {
  expect(await savedPulseDeliveriesView(async () => [], 'owner', now)).toEqual({
    delivered: 0,
    recordOnly: 0,
    byKind: [],
  });
  await expect(
    savedPulseDeliveriesView(
      async () => [upcoming, { ...upcoming, kind: 'mail-action' }],
      'owner',
      now,
    ),
  ).rejects.toThrow('Conflicting Pulse kinds');
  await expect(
    savedPulseDeliveriesView(
      async () => Array(pulseDeliveryReadLimit + 1).fill(upcoming),
      'owner',
      now,
    ),
  ).rejects.toThrow('exceeded its bound');
});

it('joins bounded delivery readers at 500 distinct occurrences and rejects contradictory evidence', async () => {
  const rows = Array.from({ length: pulseDeliveryReadLimit }, (_, i) => ({
    ...upcoming,
    momentKey: `event-lead:${i}`,
    hasSavedNotice: false,
  }));
  const scheduled = rows.map((row) => ({ ...row, hasSavedNotice: true }));
  const view = (extra: typeof scheduled) =>
    savedPulseDeliveriesView(async () => rows, 'owner', now, extra);
  expect(await view(scheduled)).toEqual({
    delivered: pulseDeliveryReadLimit,
    recordOnly: 0,
    byKind: [{ label: 'Upcoming events', delivered: pulseDeliveryReadLimit, recordOnly: 0 }],
  });
  const overlap = { ...upcoming, momentKey: 'event-lead:0' };
  await expect(view([upcoming])).rejects.toThrow('exceeded its bound');
  await expect(view(Array(pulseDeliveryReadLimit + 1).fill(overlap))).rejects.toThrow(
    'exceeded its bound',
  );
  await expect(view([{ ...overlap, kind: 'bill-due' }])).rejects.toThrow('Conflicting Pulse kinds');
  await expect(view([{ ...overlap, momentKey: ' ' }])).rejects.toThrow('Invalid Pulse delivery');
  await expect(view([{ ...overlap, hasSavedNotice: false }])).rejects.toThrow(
    'Invalid Pulse delivery',
  );
});
