import { afterEach, describe, expect, it, vi } from 'vitest';
import { agendaSection, briefingMarkdown, listSection, weatherSection } from './briefing-card.js';

const timeZone = 'America/Los_Angeles';
const now = new Date('2026-09-22T14:00:00Z'); // 07:00 local

describe('agendaSection', () => {
  afterEach(() => vi.useRealTimers());
  it.each(['Pacific/Kiritimati', 'Pacific/Tongatapu', 'Etc/GMT+12'])(
    'keeps an all-day civil date on its own day in %s',
    (zone) => {
      const instant = new Date('2026-09-22T12:00:00Z');
      const section = agendaSection({
        events: [
          {
            summary: 'Offsite',
            start: '2026-09-22',
            end: '2026-09-23',
            calendar: 'Work',
            allDay: true,
          },
        ],
        complete: true,
        conflicts: [],
        salient: [],
        timeZone: zone,
        now: instant,
      });
      const label = zone === 'Etc/GMT+12' ? 'Today' : 'Tue, Sep 22';
      expect(section).toMatchObject({ items: [{ day: label, time: 'All day' }] });
    },
  );
  it('keeps a salient event beyond the preview boundary and reports display omissions', () => {
    const events = Array.from({ length: 21 }, (_, i) => ({
      eventId: `e${i}`,
      summary: `Event ${i}`,
      start: '2026-09-22T16:00:00Z',
      end: '2026-09-22T17:00:00Z',
      calendar: 'Work',
      allDay: false,
    }));
    const last = events[20];
    const section = agendaSection({
      events,
      complete: true,
      conflicts: [],
      salient: [{ event: last!, score: 5, reasons: ['travel'] }],
      timeZone,
      now,
    });
    expect(section).toMatchObject({
      complete: true,
      omittedCount: 11,
      title: 'Schedule (10 of 21 activities)',
    });
    expect(
      section && 'items' in section && section.items.some((item) => item.title === 'Event 20'),
    ).toBe(true);
    expect(briefingMarkdown('Your briefing', [section!])).toContain(
      '11 other calendar activities are omitted from this briefing preview.',
    );
  });
  it('labels days and clock ranges in the owner zone and flags conflicts and salient events', () => {
    const dentist = {
      eventId: 'd',
      summary: 'Dentist',
      start: '2026-09-22T16:30:00Z',
      end: '2026-09-22T17:30:00Z',
      calendar: 'Home',
      allDay: false,
      location: 'Laugavegur 12',
    };
    const interview = { ...dentist, eventId: 'i', summary: 'Interview', location: undefined };
    const flight = {
      eventId: 'f',
      summary: 'Flight to Denver',
      start: '2026-09-23T15:00:00Z',
      end: '2026-09-23T18:00:00Z',
      calendar: 'Home',
      allDay: false,
    };
    const offsite = {
      summary: 'Offsite',
      start: '2026-09-23',
      end: '2026-09-24',
      calendar: 'Work',
      allDay: true,
    };
    const section = agendaSection({
      events: [dentist, interview, flight, offsite],
      complete: true,
      conflicts: [
        {
          a: [dentist],
          b: [interview],
          overlapStart: dentist.start,
          overlapEnd: dentist.end,
        } as never,
      ],
      salient: [{ event: flight, score: 3, reasons: ['somewhere you have to travel to'] }],
      timeZone,
      now,
    });
    expect(section).toMatchObject({
      type: 'agenda',
      items: [
        {
          day: 'Today',
          time: '9:30 AM – 10:30 AM',
          start: dentist.start,
          end: dentist.end,
          title: 'Dentist',
          location: 'Laugavegur 12',
          flag: 'conflict',
        },
        { day: 'Today', title: 'Interview', flag: 'conflict' },
        {
          day: 'Tomorrow',
          time: '8:00 AM – 11:00 AM',
          flag: 'salient',
          note: 'somewhere you have to travel to',
        },
        { day: 'Tomorrow', time: 'All day', title: 'Offsite' },
      ],
    });
  });

  it('keeps a cross-day interval date-aware instead of showing only its start clock', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-16T12:00:00Z'));
    const section = agendaSection({
      events: [
        {
          eventId: 'multi-day',
          summary: 'Extended event',
          start: '2026-10-10T13:00:00Z',
          end: '2026-10-17T09:00:00Z',
          calendar: 'Personal',
          allDay: false,
        },
      ],
      complete: true,
      conflicts: [],
      salient: [],
      timeZone,
      now,
    });
    expect(section?.type === 'agenda' ? section.items[0]?.time : '').toContain(
      'Sat, Oct 10 6:00 AM → Sat, Oct 17 2:00 AM',
    );
  });

  it('is absent for an empty calendar', () => {
    expect(
      agendaSection({ events: [], complete: true, conflicts: [], salient: [], timeZone, now }),
    ).toBeUndefined();
  });
});

describe('weatherSection', () => {
  it('reduces the ambient card to one line and mentions only a plannable rain chance', () => {
    const card = {
      kind: 'weather',
      location: 'San Francisco',
      temperature: '18°C',
      condition: 'overcast',
      symbol: 'cloudy',
      current: { lowC: 14, highC: 21, precipPct: 10 },
    };
    expect(weatherSection(card)).toEqual({
      type: 'weather',
      title: 'Weather',
      location: 'San Francisco',
      temperature: '18°C',
      condition: 'overcast',
      symbol: 'cloudy',
      range: '14–21°C',
    });
    expect(weatherSection({ ...card, current: { precipPct: 60 } })).toMatchObject({
      rain: '60% chance of rain',
    });
    expect(weatherSection(undefined)).toBeUndefined();
  });
});

describe('briefingMarkdown', () => {
  it('leads with the lead, then one bold label and list per section', () => {
    const text = briefingMarkdown('Clear morning; one approval is waiting.', [
      {
        type: 'agenda',
        title: 'Schedule',
        complete: false,
        items: [{ day: 'Today', time: '9:30 AM – 10:30 AM', title: 'Dentist', location: 'Clinic' }],
      },
      listSection('attention', 'Needs you', [
        { title: 'Fetch public web page', meta: 'A128DY' },
        { title: '   ' },
      ]) as never,
    ]);
    expect(text).toBe(
      [
        'Clear morning; one approval is waiting.',
        '**Today**\n- **9:30 AM – 10:30 AM** — Dentist — Clinic',
        'Some calendars could not be read, so this may be incomplete.',
        '**Needs you**\n- **A128DY** — Fetch public web page',
      ].join('\n\n'),
    );
  });

  it('groups suggestions separately from approvals and prints commitment dates just once', () => {
    const rows = listSection('attention', 'Needs you', [
      { title: 'Approve the draft', meta: 'A17' },
      { title: 'Set a reminder?', meta: 'Suggestion' },
      { title: 'Add this to your calendar?', meta: 'Suggestion' },
    ]);
    const commitments = listSection('attention', 'Commitments to follow through', [
      {
        title: 'Return the kit',
        detail: 'Was due today at 8:00 AM',
        meta: 'Past recorded due date',
      },
      { title: 'Choose a venue', detail: 'Last updated Dec 28, 2026', meta: 'Open commitment' },
    ]);
    if (!rows || !commitments) throw new Error('Expected populated briefing sections');
    expect(briefingMarkdown('', [rows, commitments])).toBe(
      [
        '**Needs you**\n- **A17** — Approve the draft',
        '**Suggestions**\n- Set a reminder?\n- Add this to your calendar?',
        '**Open commitments**\n- Return the kit — Was due today at 8:00 AM\n- Choose a venue — Last updated Dec 28, 2026',
      ].join('\n\n'),
    );
  });

  it('drops empty lists entirely', () => {
    expect(listSection('mail', 'Mail worth reading', [{ title: '' }])).toBeUndefined();
  });
});
