import { savedMorningStackActivity } from '@assistant/persistence';
import { expect, it } from 'vitest';
import { salientEvents } from '../proactive/calendar-salience.js';
import type { BriefingCalendarEvent } from './briefing.js';
import { selectMorningStack } from './morning-stack.js';

it('replays unique candidate counts across the seven-card limit without exposing sources', () => {
  const invitations = Array.from({ length: 9 }, (_, i) => ({
    signalId: `signal-${i}`,
    momentKey: `rsvp-pending:${i}`,
    title: 'Reply to the invitation',
    providerMessageId: `mail-${i}`,
    eventDate: null,
    deadline: '2026-03-09',
  }));
  const input: Parameters<typeof selectMorningStack>[0] = {
    now: new Date('2026-03-08T08:00:00Z'),
    timeZone: 'UTC',
    rankingV2: true,
    invitations: [...invitations, ...invitations],
    deliveries: [],
    groundedBill: null,
    commitments: [],
    calendar: [],
    calendarLeadKeys: new Map(),
    alreadyLedCalendar: new Set(),
    schoolPickups: [],
    schoolCare: [],
    morningWeather: [],
    birthdayReminders: [],
    calendarBirthdays: [],
    schoolDeadlines: [],
    displayEvent: (event) => event,
  };
  const stack = selectMorningStack(input);
  expect(stack.cards).toHaveLength(7);
  const data = {
    kind: 'briefing',
    id: 'briefing-task',
    timeZone: 'UTC',
    morningStackCount: stack.cards.length,
    morningStackActivity: stack.activity,
  };
  const envelope = { type: 'data-card', data };
  const parts = [envelope, ...stack.cards];
  expect(savedMorningStackActivity(parts, 'task')).toEqual([
    { kind: 'rsvp-pending', produced: 9, capacityHeld: 2, scoreHeld: 0 },
  ]);
  expect(savedMorningStackActivity(parts, 'other-task')).toBeUndefined();
  expect(savedMorningStackActivity(parts.slice(0, -1), 'task')).toBeUndefined();
  expect(savedMorningStackActivity([...parts, envelope], 'task')).toBeUndefined();
  expect(savedMorningStackActivity([...parts.slice(0, -1), parts[1]], 'task')).toBeUndefined();
  const news = { kind: 'news-digest', source: 'query', produced: 1, authorityHeld: 0 };
  const withNews = {
    ...data,
    morningStackActivity: [...stack.activity, news],
    sections: [{ type: 'news', items: [{ source: 'query', title: 'Synthetic result' }] }],
  };
  expect(
    savedMorningStackActivity([{ ...envelope, data: withNews }, ...stack.cards], 'task'),
  ).toEqual([...stack.activity, news]);
  expect(
    savedMorningStackActivity(
      [{ ...envelope, data: { ...withNews, sections: [] } }, ...stack.cards],
      'task',
    ),
  ).toEqual(stack.activity);

  // A rejected save removes one ranked and one overflow occurrence. The
  // remaining seven can all be selected, regardless of their previous ranks.
  const rebuilt = selectMorningStack({
    ...input,
    rejectedCandidates: stack.publicationCandidates,
    invitations: invitations.slice(1, 8),
  });
  expect(rebuilt.cards).toHaveLength(7);
  expect(rebuilt.activity).toStrictEqual([
    { kind: 'rsvp-pending', produced: 9, capacityHeld: 0, scoreHeld: 0, publicationHeld: 2 },
  ]);
  expect(
    savedMorningStackActivity(
      [
        { ...envelope, data: { ...data, morningStackActivity: rebuilt.activity } },
        ...rebuilt.cards,
      ],
      'task',
    ),
  ).toStrictEqual(rebuilt.activity);
  const retry = selectMorningStack({
    ...input,
    rejectedCandidates: rebuilt.publicationCandidates,
    invitations: invitations.slice(1, 8).reverse(),
  });
  expect(retry.activity).toStrictEqual(rebuilt.activity);
  const restored = selectMorningStack({ ...input, rejectedCandidates: retry.publicationHolds });
  expect(restored.activity).toStrictEqual(stack.activity);
  expect(restored.publicationHolds.size).toBe(0);

  const history = selectMorningStack({
    ...input,
    priorReceiptHolds: new Map([
      ['delivery-today:seen', 'delivery-today'],
      ['change-digest:seen', 'change-digest'],
      ['bill-due:rechecked', 'bill-due'],
    ]),
    rejectedCandidates: new Map([['bill-due:rechecked', 'bill-due']]),
  });
  expect(history.cards).toEqual(stack.cards);
  expect(history.publicationCandidates.has('delivery-today:seen')).toBe(false);
  expect(history.activity).toStrictEqual([
    ...stack.activity,
    { kind: 'bill-due', produced: 1, capacityHeld: 0, scoreHeld: 0, publicationHeld: 1 },
    { kind: 'delivery-today', produced: 1, capacityHeld: 0, scoreHeld: 0, priorReceiptHeld: 1 },
    { kind: 'change-digest', produced: 1, capacityHeld: 0, scoreHeld: 0, priorReceiptHeld: 1 },
  ]);

  for (const weight of [0, -1, 1.1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const held = selectMorningStack({
      ...input,
      rejectedCandidates: stack.publicationCandidates,
      preferenceWeights: new Map([['rsvp-pending', weight]]),
    });
    expect(held.cards).toEqual([]);
    expect(held.activity).toEqual([
      { kind: 'rsvp-pending', produced: 9, capacityHeld: 0, scoreHeld: 9 },
    ]);
  }
});

it('counts one prior Calendar alert only when every eligible copy was already covered', () => {
  const input: Parameters<typeof selectMorningStack>[0] = {
    now: new Date('2026-03-08T08:00:00Z'),
    timeZone: 'UTC',
    rankingV2: true,
    invitations: [],
    deliveries: [],
    groundedBill: null,
    commitments: [],
    calendar: [],
    calendarLeadKeys: new Map(),
    alreadyLedCalendar: new Set(),
    schoolPickups: [],
    schoolCare: [],
    morningWeather: [],
    birthdayReminders: [],
    calendarBirthdays: [],
    schoolDeadlines: [],
    displayEvent: (event) => event,
  };
  const event: BriefingCalendarEvent = {
    eventId: 'studio',
    iCalUID: 'studio@example.test',
    calendarId: 'synth',
    calendar: 'Schedule',
    summary: 'Rehearsal',
    start: '2026-03-08T08:05:00Z',
    end: '2026-03-08T09:00:00Z',
    allDay: false,
    blocksTime: true,
    status: 'confirmed',
    calendarPurpose: 'commitments',
  };
  const key = `event-lead:v2:${'a'.repeat(64)}`;
  const copy = { ...event, calendarId: 'shared', eventId: 'studio-copy' };
  const calendar = [event, copy].map((event) => ({ event, score: 3, reasons: ['appointment'] }));
  const heldCalendar = selectMorningStack({
    ...input,
    calendar,
    calendarLeadKeys: new Map([
      [event, key],
      [copy, key],
    ]),
    alreadyLedCalendar: new Set([key]),
  });
  expect(heldCalendar.cards).toHaveLength(0);
  expect(heldCalendar.activity).toStrictEqual([
    { kind: 'morning-calendar', produced: 1, capacityHeld: 0, scoreHeld: 0, priorReceiptHeld: 1 },
  ]);
  expect(heldCalendar.publicationCandidates.size).toBe(0);
  expect(
    selectMorningStack({
      ...input,
      calendar: [],
      calendarLeadKeys: new Map([
        [event, key],
        [copy, key],
      ]),
      alreadyLedCalendar: new Set([key]),
    }).activity,
  ).toStrictEqual([]);
  expect(
    selectMorningStack({
      ...input,
      calendar,
      calendarLeadKeys: new Map([
        [event, key],
        [copy, key],
      ]),
      alreadyLedCalendar: new Set(['event-lead:old']),
    }).activity,
  ).toStrictEqual([{ kind: 'morning-calendar', produced: 1, capacityHeld: 0, scoreHeld: 0 }]);
  const revised = { ...copy, location: 'New room' };
  const current = selectMorningStack({
    ...input,
    calendar: [event, revised].map((event) => ({ event, score: 3, reasons: ['appointment'] })),
    calendarLeadKeys: new Map([
      [event, key],
      [revised, `event-lead:v2:${'b'.repeat(64)}`],
    ]),
    alreadyLedCalendar: new Set([key]),
  });
  expect(current.cards).toHaveLength(1);
  expect(current.activity).toStrictEqual([
    { kind: 'morning-calendar', produced: 1, capacityHeld: 0, scoreHeld: 0 },
  ]);
});

it('ranks shared household commitments ahead of work only with a complete Calendar read', () => {
  const now = new Date('2026-03-04T06:00:00Z');
  const event = (summary: string, start: string): BriefingCalendarEvent => ({
    eventId: summary,
    calendarId: 'fixture-calendar',
    calendar: 'Fixture Calendar',
    summary,
    start,
    end: '2026-03-04T17:00:00Z',
    allDay: false,
    blocksTime: true,
    calendarPurpose: 'commitments',
    status: 'confirmed',
  });
  const subjectAttribution = {
    state: 'attributed',
    people: [{ id: 'fixture-person', label: 'Family member' }],
    basis: ['calendar'],
  };
  const events = [
    event('Work review', '2026-03-04T06:30:00Z'),
    { ...event('Library pickup', '2026-03-04T07:00:00Z'), subjectAttribution },
    { ...event('Family appointment', '2026-03-04T07:30:00Z'), subjectAttribution },
  ];
  const titles = (complete: boolean) =>
    selectMorningStack({
      now,
      timeZone: 'UTC',
      rankingV2: true,
      calendar: salientEvents(events, {
        timeZone: 'UTC',
        selfEmails: [],
        verifiedSubjectConflicts: complete,
      }),
      calendarLeadKeys: new Map(),
      alreadyLedCalendar: new Set(),
      deliveries: [],
      groundedBill: null,
      commitments: [],
      schoolPickups: [],
      schoolCare: [],
      morningWeather: [],
      birthdayReminders: [],
      calendarBirthdays: [],
      schoolDeadlines: [],
      invitations: [],
      displayEvent: (source) => source,
    }).cards.map(({ data }) => data.title);

  expect(titles(false)).toEqual(['Work review', 'Library pickup', 'Family appointment']);
  expect(titles(true)).toEqual(['Library pickup', 'Family appointment', 'Work review']);
});

it.each([
  ['spring forward', '2026-03-08T14:45:00Z', '2026-03-09T03:00:00Z', '2026-03-09'],
  ['fall back', '2026-11-01T15:45:00Z', '2026-11-02T04:00:00Z', '2026-11-02'],
])(
  'ranks civil deadlines after an earlier timed event on %s',
  (_, morning, appointment, deadline) => {
    const now = new Date(morning);
    const input: Parameters<typeof selectMorningStack>[0] = {
      now,
      timeZone: 'America/Los_Angeles',
      rankingV2: true,
      deliveries: [],
      groundedBill: null,
      commitments: [],
      calendar: [
        {
          event: {
            calendar: 'Appointments',
            calendarId: 'appointments-calendar',
            eventId: 'evening-appointment',
            summary: 'Evening appointment',
            start: appointment,
            end: new Date(Date.parse(appointment) + 3_600_000).toISOString(),
            allDay: false,
            blocksTime: true,
            calendarPurpose: 'commitments',
            status: 'confirmed',
          },
          score: 3,
          reasons: ['in-person appointment'],
        },
      ],
      calendarLeadKeys: new Map(),
      alreadyLedCalendar: new Set(),
      schoolPickups: [],
      schoolCare: [],
      morningWeather: [],
      birthdayReminders: [],
      calendarBirthdays: [],
      invitations: [
        {
          signalId: 'invitation-signal',
          momentKey: 'rsvp-pending:fixture',
          title: 'Reply to the invitation',
          providerMessageId: 'invitation-mail',
          eventDate: null,
          deadline,
        },
      ],
      schoolDeadlines: [
        {
          cutoff: {
            kind: 'school-notice',
            noticeType: 'form-deadline',
            formName: 'Activity form',
            iso: deadline,
            precision: 'date',
            what: 'School form deadline',
            dateEvidence: `Please submit the activity form by ${deadline}.`,
          },
          ingestId: 'school-ingest',
          channelMessageId: 'gmail:school-mail',
          messageId: 'school-message',
          conversationId: 'school-conversation',
          providerMessageId: 'school-mail',
          sender: 'newsletter@school.example.test',
          mailbox: 'owner@example.test',
          threadId: 'school-thread',
          receivedAt: now,
          admittedAt: now,
          revision: 0,
          bodyHash: 'school-body',
          cleared: false,
          snoozedUntil: null,
        },
      ],
      displayEvent: (event) => event,
    };
    const stack = selectMorningStack(input);
    const withRatings = selectMorningStack({
      ...input,
      rejectedCandidates: stack.publicationCandidates,
      preferenceWeights: new Map([['morning-calendar', 5 / 6]]),
    });
    expect(withRatings.cards.map(({ data }) => data.category)).toEqual([
      'invitation',
      'school',
      'calendar',
    ]);
    expect(withRatings.activity).toHaveLength(stack.activity.length);
    expect(withRatings.activity).toEqual(expect.arrayContaining(stack.activity));

    expect(stack.cards.map(({ data }) => data.category)).toEqual([
      'calendar',
      'invitation',
      'school',
    ]);
    expect(stack.cards[1]?.data.details).toEqual([{ label: 'Reply by', value: deadline }]);
    expect(stack.cards[2]?.data).toMatchObject({
      date: deadline,
      precision: 'date',
      source: { messageId: 'school-message' },
    });
  },
);
