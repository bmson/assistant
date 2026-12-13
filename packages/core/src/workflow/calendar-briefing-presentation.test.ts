import { describe, expect, it } from 'vitest';
import { calendarSourceInterval, calendarWindowMembership } from './calendar-read-window.js';
import type { PersonalReadRequest } from './read-intent.js';
import { calendarResponseCards } from './response-cards.js';
import {
  enforceResponseContract,
  groundReadDraft,
  verifiedReadResponse,
} from './response-contract.js';

const request: PersonalReadRequest = {
  kind: 'calendar',
  queryTerms: [],
  requiresThreadRead: false,
  firstToolName: 'calendar.list_events',
  includeCalendarBriefing: true,
  includeCalendarOverlapSummary: true,
  timeZone: 'America/Los_Angeles',
  timeWindow: {
    label: 'tomorrow',
    timeMin: '2026-10-15T07:00:00Z',
    timeMax: '2026-10-16T07:00:00Z',
  },
};
const link = (id: string) => [
  { type: 'calendar', label: 'Open event', url: `https://calendar.google.com/event?eid=${id}` },
];
const timed = {
  eventId: 'review',
  calendar: 'Work',
  summary: 'Project review',
  start: '2026-10-15T09:00:00-07:00',
  end: '2026-10-15T10:00:00-07:00',
  links: link('review'),
};
const floating = {
  eventId: 'pay',
  calendar: 'Personal',
  summary: 'Payday',
  start: '2026-10-16',
  end: '2026-10-17',
  allDay: true,
  links: link('pay'),
};
const evidence = (
  events: Record<string, unknown>[],
  complete = true,
  readRequest: PersonalReadRequest = request,
) => [
  {
    toolName: 'calendar.list_events',
    status: 'succeeded',
    args: {
      ...readRequest.timeWindow,
      ...(readRequest.queryTerms.length > 0 ? { query: readRequest.queryTerms.join(' ') } : {}),
    },
    result: {
      events: events.map((event) =>
        event.ownerResponse === 'accepted' && event.ownerParticipation === undefined
          ? {
              ...event,
              ownerParticipation: {
                status: 'accepted',
                identityVerified: true,
                basis: 'attendee-email',
              },
              blocksTime: true,
            }
          : event,
      ),
      complete,
      calendarRosterComplete: true,
      calendarsSearched: ['Work', 'Personal'],
      unavailable: [],
    },
  },
];

describe('calendar day and practical briefing fidelity', () => {
  it('keeps a source location in compact overviews when the request asks where', () => {
    const compact = { ...request, includeCalendarLocations: true, compactCalendarBriefing: true };
    const response = verifiedReadResponse(
      compact,
      evidence([{ ...timed, location: 'Studio B, 12 Main Street' }], true, compact),
    );
    expect(response).toContain('[Project review](https://calendar.google.com/event?eid=review)');
    expect(response).toContain('**9:00 AM–10:00 AM**');
    expect(response).toContain('Studio B, 12 Main Street');
  });

  it('keeps compact day briefs concise without losing linked calendar facts', () => {
    const compact = { ...request, compactCalendarBriefing: true };
    const events = Array.from({ length: 6 }, (_, index) => ({
      ...timed,
      eventId: `brief-${index}`,
      summary: `Appointment ${index + 1}`,
      start: '2026-10-15T09:00:00-07:00',
      end: '2026-10-15T09:30:00-07:00',
      location: `Suite ${index + 1}, 123 Example Street, Example City, CA 90000, United States`,
      blocksTime: true,
      ownerResponse: 'accepted',
      links: link(`brief-${index}`),
    }));
    const response = verifiedReadResponse(compact, evidence(events, true, compact));

    for (const event of events) {
      expect(response).toContain(`event?eid=${event.eventId}`);
      expect(response).toContain(event.summary);
    }
    expect(response).toContain('Work · accepted');
    expect(response).toContain('Your accepted commitments overlap');
    expect(response).not.toContain('Next:');
    expect(response).not.toContain('Example Street');
    expect(response).not.toContain('blocks time; attendance accepted');
    expect(response.length).toBeLessThan(2200);
  });

  it('keeps short venue values by default while dropping a full postal-style address', () => {
    const compact = { ...request, compactCalendarBriefing: true };
    const events = [
      { ...timed, eventId: 'zoom', summary: 'Video call', location: 'Zoom', links: link('zoom') },
      {
        ...timed,
        eventId: 'street-venue',
        summary: 'Clinic visit',
        location: 'Laugavegur 12',
        links: link('street-venue'),
      },
      {
        ...timed,
        eventId: 'postal-address',
        summary: 'Office visit',
        location: '123 Example Street, Example City, CA 90000, United States',
        links: link('postal-address'),
      },
      {
        ...timed,
        eventId: 'long-unpunctuated-address',
        summary: 'Building visit',
        location: '123456 Example Avenue Suite 8 long road direction postal 90000 United States',
        links: link('long-unpunctuated-address'),
      },
    ];
    const response = verifiedReadResponse(compact, evidence(events, true, compact));

    expect(response).toContain(
      '[Video call](https://calendar.google.com/event?eid=zoom) (Work) — Zoom',
    );
    expect(response).toContain(
      '[Clinic visit](https://calendar.google.com/event?eid=street-venue) (Work) — Laugavegur 12',
    );
    expect(response).not.toContain('Example Street');
    expect(response).not.toContain('Example Avenue');
  });

  it('caps a long location only when the request explicitly asks for it', () => {
    const compact = { ...request, includeCalendarLocations: true, compactCalendarBriefing: true };
    const location = `Venue ${'A'.repeat(110)}`;
    const event = { ...timed, location };
    const response = verifiedReadResponse(compact, evidence([event], true, compact));

    expect(response).toContain(`${location.slice(0, 99)}…`);
    expect(response).not.toContain(location);
  });

  it('keeps explicitly requested venue details in the compact agenda', () => {
    const compact = { ...request, includeCalendarLocations: true, compactCalendarBriefing: true };
    const event = {
      ...timed,
      location: 'Studio B, 12 Main Street, Example City, CA 90000, United States',
    };
    const response = verifiedReadResponse(compact, evidence([event], true, compact));

    expect(response).toContain('Studio B, 12 Main Street, Example City, CA 90000, United States');
  });

  it('labels accepted overlapping appointments as conflicts in compact briefings', () => {
    const compact = { ...request, compactCalendarBriefing: true };
    const accepted = { ...timed, ownerResponse: 'accepted' };
    const second = {
      ...accepted,
      eventId: 'accepted-second',
      summary: 'Planning hold',
      start: '2026-10-15T09:30:00-07:00',
      end: '2026-10-15T10:30:00-07:00',
      links: link('accepted-second'),
    };
    const response = verifiedReadResponse(compact, evidence([accepted, second], true, compact));

    expect(response).toContain(
      'Your accepted commitments overlap **Thu 15 Oct 9:30 AM–10:00 AM**: Work · Project review + Work · Planning hold.',
    );
    expect(response).toContain('You accepted both invitations, and the times overlap.');
    expect(response).not.toContain('For the pairs marked unconfirmed');
  });

  it('scopes the compact attendance caveat to mixed accepted and unconfirmed pairs', () => {
    const compact = { ...request, compactCalendarBriefing: true };
    const accepted = {
      ...timed,
      ownerResponse: 'accepted',
    };
    const acceptedSecond = {
      ...accepted,
      eventId: 'accepted-second',
      summary: 'Planning hold',
      start: '2026-10-15T09:30:00-07:00',
      end: '2026-10-15T10:30:00-07:00',
    };
    const unconfirmed = {
      ...timed,
      eventId: 'shared-hold',
      summary: 'Shared hold',
      start: '2026-10-15T09:45:00-07:00',
      end: '2026-10-15T10:45:00-07:00',
      calendar: 'Shared',
    };
    const response = verifiedReadResponse(
      compact,
      evidence([accepted, acceptedSecond, unconfirmed], true, compact),
    );

    expect(response).toContain('You accepted both invitations, and the times overlap.');
    expect(response).toContain(
      'You accepted Project review (Work). Your attendance at Shared hold (Shared) isn’t confirmed.',
    );
    expect(response).toContain(
      'Some comparisons involve possible copies or entries whose attendance is unconfirmed.',
    );
  });

  it('keeps the compact uncertainty caveat accurate when unconfirmed pairs are beyond the visible preview', () => {
    const compact = { ...request, compactCalendarBriefing: true };
    const accepted = {
      ...timed,
      ownerResponse: 'accepted',
    };
    const acceptedEvents = Array.from({ length: 4 }, (_, index) => ({
      ...accepted,
      eventId: `accepted-${index}`,
      summary: `Accepted appointment ${index}`,
    }));
    const unconfirmed = {
      ...timed,
      eventId: 'unconfirmed-fourth',
      summary: 'Unconfirmed fourth appointment',
      start: '2026-10-15T09:45:00-07:00',
      end: '2026-10-15T10:45:00-07:00',
      calendar: 'Shared',
    };
    const response = verifiedReadResponse(
      compact,
      evidence([...acceptedEvents, unconfirmed], true, compact),
    );

    expect(response.match(/Your accepted commitments overlap/g)).toHaveLength(3);
    expect(response).not.toContain('Possible overlap **');
    expect(response).toContain(
      'Some comparisons involve possible copies or entries whose attendance is unconfirmed.',
    );
    expect(response).not.toContain('For the pairs marked unconfirmed');
  });

  it('keeps official event IDs but omits credentialed hotel-management links in calendar briefs', () => {
    const links = [
      {
        type: 'calendar',
        label: 'Manage hotel booking',
        url: 'https://hotel.example/manage?access_token=booking-secret#session=fragment-secret',
      },
      {
        type: 'calendar',
        label: 'Open calendar event',
        url: 'https://calendar.google.com/event?eid=hotel-event&token=query-secret#code=fragment-secret',
      },
    ];
    const event = { ...timed, summary: 'Hotel reservation', links };
    const compact = { ...request, compactCalendarBriefing: true };

    const compactResponse = verifiedReadResponse(compact, evidence([event], true, compact));
    const standardResponse = verifiedReadResponse(request, evidence([event]));

    expect(compactResponse).toContain(
      '[Hotel reservation](https://calendar.google.com/event?eid=hotel-event)',
    );
    expect(standardResponse).toContain(
      '[Open calendar event](https://calendar.google.com/event?eid=hotel-event)',
    );
    for (const response of [compactResponse, standardResponse]) {
      expect(response).not.toContain('hotel.example');
      expect(response).not.toContain('booking-secret');
      expect(response).not.toContain('query-secret');
      expect(response).not.toContain('fragment-secret');
    }
  });

  it('preserves a validated video meeting link in the standard agenda while dropping provider links', () => {
    const event = {
      ...timed,
      links: [
        {
          type: 'calendar',
          label: 'Manage booking',
          url: 'https://hotel.example/manage?token=booking-secret',
        },
        {
          type: 'video',
          label: 'Join meeting',
          url: 'https://zoom.us/j/12345?pwd=meeting-password',
        },
      ],
    };
    const response = verifiedReadResponse(request, evidence([event]));

    expect(response).toContain('[Join meeting](https://zoom.us/j/12345?pwd=meeting-password)');
    expect(response).not.toContain('hotel.example');
    expect(response).not.toContain('booking-secret');
  });

  it('keeps unknown-zone floating records dated and outside the confirmed local agenda/cards', () => {
    const rows = evidence([timed, floating]);
    const response = verifiedReadResponse(request, rows);
    expect(response).toContain('Thu 15 Oct (America/Los_Angeles)');
    expect(response).toContain('**09:00–10:00** — Project review');
    expect(response).toContain('not confirmed for the requested window');
    expect(response).toContain('Payday — source date 2026-10-16; calendar time zone unavailable');
    expect(response).toContain('event?eid=pay');
    expect(response).not.toContain('**All day** — Payday');
    expect(calendarResponseCards(rows, request).map((card) => card.title)).toEqual([
      'Project review',
    ]);
    expect(
      groundReadDraft('Tomorrow: Project review at 09:00, plus all-day Payday.', request, rows)
        .grounded,
    ).toBe(false);
  });

  it('retains offsetless timed rows as unresolved across the agenda, cards, and overlap check', () => {
    const offsetless = {
      ...timed,
      eventId: 'floating-meeting',
      summary: 'Floating meeting',
      start: '2026-10-15T09:00:00',
      end: '2026-10-15T10:00:00',
      calendarTimeZone: 'America/Los_Angeles',
    };
    const rows = evidence([offsetless]);

    expect(calendarSourceInterval(offsetless)).toBeUndefined();
    expect(calendarWindowMembership(offsetless, request)).toBe('source-date-only');
    const response = verifiedReadResponse(request, rows);
    expect(response).toContain('Floating meeting');
    expect(response).toContain(
      'raw source time: 2026\\-10\\-15T09:00:00 – 2026\\-10\\-15T10:00:00',
    );
    expect(response).toContain('Could not compare **Floating meeting**');
    expect(response).toContain('Its overlap status is unknown.');
    expect(response).not.toContain('Nothing on the calendar');
    expect(response).not.toContain('No unresolved overlaps between timed calendar entries');
    expect(calendarResponseCards(rows, request)).toEqual([]);
    expect(calendarResponseCards(rows, request, { includeUnresolvedDates: true })[0]?.time).toBe(
      'Local time unresolved · 2026-10-15T09:00:00 – 2026-10-15T10:00:00',
    );
    const groundingRequest = { ...request, includeCalendarBriefing: false };
    const groundingRows = evidence([offsetless], true, groundingRequest);
    expect(
      groundReadDraft('Floating meeting is at 9:00 AM.', groundingRequest, groundingRows).grounded,
    ).toBe(false);
  });

  it('keeps a timed row without an end unresolved and omits its default event card', () => {
    const missingEnd = {
      eventId: 'missing-end',
      calendar: 'Work',
      summary: 'Missing end review',
      start: '2026-10-15T09:00:00-07:00',
      links: link('missing-end'),
    };
    const rows = evidence([missingEnd]);

    expect(calendarSourceInterval(missingEnd)).toBeUndefined();
    expect(calendarWindowMembership(missingEnd, request)).toBe('source-date-only');
    const response = verifiedReadResponse(request, rows);
    expect(response).toContain('Missing end review');
    expect(response).toContain(
      'raw source time: 2026\\-10\\-15T09:00:00\\-07:00 – end unavailable',
    );
    expect(response).toContain('Could not compare **Missing end review**');
    expect(response).toContain('Its overlap status is unknown.');
    expect(response).not.toContain('Nothing on the calendar');
    expect(response).not.toContain('No unresolved overlaps between timed calendar entries');
    expect(calendarResponseCards(rows, request)).toEqual([]);

    const explicitlyIncluded = calendarResponseCards(rows, request, {
      includeUnresolvedDates: true,
    });
    expect(explicitlyIncluded).toHaveLength(1);
    expect(explicitlyIncluded[0]?.time).toBe(
      'Local time unresolved · 2026-10-15T09:00:00-07:00 – end unavailable',
    );
    expect(JSON.stringify(explicitlyIncluded)).not.toMatch(/\b(?:duration|minutes?|hours?)\b/i);
    expect(JSON.stringify(explicitlyIncluded)).not.toContain('9:00 AM');
  });

  it('uses the actual source zone to classify cross-zone all-day dates without changing their civil dates', () => {
    const tokyo = { ...floating, calendarTimeZone: 'Asia/Tokyo' };
    const losAngeles = { ...floating, calendarTimeZone: 'America/Los_Angeles' };
    expect(calendarWindowMembership(tokyo, request)).toBe('confirmed');
    expect(calendarSourceInterval(tokyo)).toEqual({
      start: Date.parse('2026-10-15T15:00:00Z'),
      end: Date.parse('2026-10-16T15:00:00Z'),
    });
    expect(calendarWindowMembership(losAngeles, request)).toBe('outside');
    const response = verifiedReadResponse(request, evidence([tokyo]));
    expect(response).toContain(
      'All-day record · Thu 15 Oct 8:00 AM–Fri 16 Oct 12:00 AM within requested window (source all-day 2026-10-16 (Asia/Tokyo); continues until Fri, Oct 16, 2026, 8:00 AM)',
    );
    expect(response).not.toContain('Thu 15 Oct · All day');
    expect(calendarResponseCards(evidence([losAngeles]), request)).toEqual([]);
    expect(verifiedReadResponse(request, evidence([losAngeles]))).not.toContain('Payday');
  });

  it('renders UTC and Berlin all-day entries by their local-day intersection and source dates', () => {
    const utc = {
      ...floating,
      eventId: 'utc-day',
      summary: 'UTC day entry',
      calendarTimeZone: 'UTC',
    };
    const berlin = {
      ...floating,
      eventId: 'berlin-day',
      summary: 'Berlin day entry',
      calendarTimeZone: 'Europe/Berlin',
    };
    const response = verifiedReadResponse(request, evidence([utc, berlin]));

    expect(response).toContain(
      'All-day record · Thu 15 Oct 5:00 PM–Fri 16 Oct 12:00 AM within requested window (source all-day 2026-10-16 (UTC); continues until Fri, Oct 16, 2026, 5:00 PM)',
    );
    expect(response).toContain(
      'All-day record · Thu 15 Oct 3:00 PM–Fri 16 Oct 12:00 AM within requested window (source all-day 2026-10-16 (Europe/Berlin); continues until Fri, Oct 16, 2026, 3:00 PM)',
    );
    expect(response).not.toContain('Fri 16 Oct · All day');
    expect(response).toContain('(Personal)');
  });

  it('handles exclusive ends and daylight-saving source civil midnight correctly', () => {
    expect(
      calendarSourceInterval({
        start: '2026-11-01',
        end: '2026-11-02',
        calendarTimeZone: 'America/Los_Angeles',
      }),
    ).toEqual({
      start: Date.parse('2026-11-01T07:00:00Z'),
      end: Date.parse('2026-11-02T08:00:00Z'),
    });
    expect(
      calendarSourceInterval({ ...floating, calendarTimeZone: 'invented/zone' }),
    ).toBeUndefined();
  });

  it('retains an ongoing stay without treating the span as an appointment conflict', () => {
    const stay = {
      ...timed,
      eventId: 'stay',
      summary: 'Hotel stay',
      description: 'Check-in: Oct 10. Check-out: Oct 17.',
      start: '2026-10-10T06:00:00-07:00',
      end: '2026-10-17T02:00:00-07:00',
      blocksTime: true,
    };
    const response = verifiedReadResponse(request, evidence([stay, timed]));
    expect(response).toContain('**Ongoing through Sat 17 Oct 02:00** — Hotel stay');
    expect(response).toContain('**09:00–10:00** — Project review');
    expect(response).toContain('No unresolved overlaps between timed calendar entries');
    expect(response).not.toContain('Possible overlap: **Hotel stay**');
    expect(response).not.toContain('Sat, Oct 10');
  });

  it('explains provider-busy lodging exclusions and supplies practical guidance without an overlap request', () => {
    const dayRequest = { ...request, includeCalendarOverlapSummary: false };
    const stay = {
      ...timed,
      eventId: 'stay',
      summary: 'Hotel reservation',
      blocksTime: true,
      description: 'Hotel stay. Check-in: Oct 10. Check-out: Oct 17.',
      start: '2026-10-10T06:00:00-07:00',
      end: '2026-10-17T02:00:00-07:00',
      links: link('stay'),
    };
    const appointment = { ...timed, blocksTime: true, location: 'Office' };
    const rows = evidence([stay, appointment], true, dayRequest);
    const output = enforceResponseContract('Here are the events.', rows, {
      readRequest: dayRequest,
    });
    expect(output.text).toContain('Lodging context: **Hotel reservation**');
    expect(output.text).toContain('excluded from timed appointment overlaps');
    expect(output.text).toContain('still marks this stay as busy');
    expect(output.text).toContain(
      'Next step: Check whether you need to attend **Project review**, then review its source details for preparation and travel.',
    );
    expect(output.text).not.toMatch(
      /I (?:booked|changed|created)|you must attend|your .* is free/i,
    );
    expect(output.text).toContain('event?eid=review');
    expect(output.text).toContain('event?eid=stay');
  });

  it('keeps an explicitly compact day briefing complete while removing optional commentary', () => {
    const compactRequest = {
      ...request,
      compactCalendarBriefing: true,
      includeCalendarOverlapSummary: true,
    };
    const stay = {
      ...timed,
      eventId: 'stay',
      summary: 'Hotel stay',
      description: 'Check-in: Oct 10. Check-out: Oct 17.',
      start: '2026-10-10T06:00:00-07:00',
      end: '2026-10-17T02:00:00-07:00',
      blocksTime: true,
      links: link('stay'),
    };
    const second = {
      ...timed,
      eventId: 'second',
      summary: 'Planning hold',
      start: '2026-10-15T09:50:00-07:00',
      end: '2026-10-15T10:30:00-07:00',
      links: link('second'),
    };
    const rows = evidence([stay, timed, second], true, compactRequest);
    const response = verifiedReadResponse(compactRequest, rows);

    expect(response).toContain('Timed appointments:');
    expect(response).toContain('**9:00 AM–10:00 AM** — [Project review]');
    expect(response).toContain('**9:50 AM–10:30 AM** — [Planning hold]');
    expect(response).toContain('(Work)');
    expect(response).toContain('event?eid=review');
    expect(response).toContain('event?eid=second');
    expect(response).toContain('event?eid=stay');
    expect(response).toContain(
      'Possible overlap **Thu 15 Oct 9:50 AM–10:00 AM**: Work · Project review + Work · Planning hold.',
    );
    expect(response).toContain(
      'Some comparisons involve possible copies or entries whose attendance is unconfirmed.',
    );
    expect(response).not.toContain('Next:');
    expect(response).not.toContain('Lodging context:');
    expect(response).toContain(
      'A lodging stay marked busy is shown as context, not timed appointments.',
    );
  });

  it('groups all-day entries and keeps source zones and clipped local windows readable', () => {
    const compactRequest = {
      ...request,
      compactCalendarBriefing: true,
      timeWindow: {
        label: 'tomorrow',
        timeMin: '2026-10-16T07:00:00Z',
        timeMax: '2026-10-17T07:00:00Z',
      },
    };
    const berlin = {
      eventId: 'berlin-day',
      calendar: 'Personal',
      summary: 'Payday',
      start: '2026-10-16',
      end: '2026-10-17',
      allDay: true,
      calendarTimeZone: 'Europe/Berlin',
      blocksTime: true,
      ownerResponse: 'accepted',
      links: link('berlin-day'),
    };
    const utc = {
      ...berlin,
      eventId: 'utc-day',
      summary: 'Team offsite',
      calendar: 'Work',
      calendarTimeZone: 'UTC',
      links: link('utc-day'),
    };
    const losAngeles = {
      ...berlin,
      eventId: 'la-day',
      summary: 'Local holiday',
      calendar: 'Family',
      calendarTimeZone: 'America/Los_Angeles',
      links: [],
    };
    const multiDay = {
      ...berlin,
      eventId: 'multi-day',
      summary: 'Berlin festival',
      calendar: 'Travel',
      start: '2026-10-15',
      end: '2026-10-18',
      links: link('multi-day'),
    };
    const response = verifiedReadResponse(
      compactRequest,
      evidence([berlin, utc, losAngeles, multiDay], true, compactRequest),
    );

    expect(response).toContain('All-day records (source date and local intersection):');
    expect(response).toContain('- [Payday]');
    expect(response).toContain('(Personal · accepted)');
    expect(response).toContain('[Team offsite]');
    expect(response).toContain('Local holiday (Family · accepted)');
    expect(response).not.toContain('[Local holiday](');
    expect(response).toContain('[Berlin festival]');
    expect(response).toContain('event?eid=berlin-day');
    expect(response).toContain('event?eid=utc-day');
    expect(response).toContain('event?eid=multi-day');
    expect(response).toContain('Europe/Berlin');
    expect(response).toContain('UTC');
    expect(response).toContain('America/Los_Angeles');
    expect(response).toContain('local Fri 16 Oct 12:00 AM–3:00 PM');
    expect(response).toContain('local Fri 16 Oct 12:00 AM–5:00 PM');
    expect(response).toContain('local all of Fri 16 Oct');
    expect(response).toContain('2026\\-10\\-15–2026\\-10\\-17 \\(Europe/Berlin\\)');
    expect(response.match(/All-day record ·/g)).toBeNull();
    expect(response.match(/Open in Google Calendar/g)).toBeNull();
  });

  it('escapes untrusted event titles before using them as compact source-link labels', () => {
    const compactRequest = { ...request, compactCalendarBriefing: true };
    const injectedTitle = {
      ...floating,
      eventId: 'injected-title',
      summary: 'Danger ](javascript:alert(1))',
      start: '2026-10-15',
      end: '2026-10-16',
      calendarTimeZone: 'America/Los_Angeles',
      links: link('safe-event'),
    };
    const response = verifiedReadResponse(
      compactRequest,
      evidence([injectedTitle], true, compactRequest),
    );

    expect(response).toContain(
      '[Danger \\]\\(javascript:alert\\(1\\)\\)](https://calendar.google.com/event?eid=safe-event)',
    );
    expect(response).not.toContain('](javascript:');
    expect(response).toContain('event?eid=safe-event');
  });

  it('computes compact source-day intersections across the local DST fallback day', () => {
    const dstRequest = {
      ...request,
      compactCalendarBriefing: true,
      timeWindow: {
        label: 'Sunday, November 1',
        timeMin: '2026-11-01T07:00:00Z',
        timeMax: '2026-11-02T08:00:00Z',
      },
    };
    const berlinDay = {
      eventId: 'dst-berlin-day',
      calendar: 'Travel',
      summary: 'Berlin observance',
      start: '2026-11-01',
      end: '2026-11-02',
      allDay: true,
      calendarTimeZone: 'Europe/Berlin',
      links: link('dst-berlin-day'),
    };
    const response = verifiedReadResponse(dstRequest, evidence([berlinDay], true, dstRequest));

    expect(response).toContain('2026\\-11\\-01 \\(Europe/Berlin\\)');
    expect(calendarSourceInterval(berlinDay)).toEqual({
      start: Date.parse('2026-10-31T23:00:00Z'),
      end: Date.parse('2026-11-01T23:00:00Z'),
    });
    expect(response).toContain('local Sun 1 Nov 12:00 AM GMT\\-7–3:00 PM GMT\\-8');
    expect(response).toContain('event?eid=dst-berlin-day');
  });

  it('dates both ends of an overnight appointment in a compact single-day agenda', () => {
    const compactRequest = { ...request, compactCalendarBriefing: true };
    const flight = {
      ...timed,
      summary: 'Overnight flight',
      start: '2026-10-15T21:10:00-07:00',
      end: '2026-10-16T08:15:00-07:00',
    };
    const response = verifiedReadResponse(compactRequest, evidence([flight], true, compactRequest));
    expect(response).toContain('Thu 15 Oct 9:10 PM–Fri 16 Oct 8:15 AM');
    expect(response).not.toContain('21:10–08:15');
    expect(response).toContain('[Overnight flight]');
  });

  it('keeps an ongoing multi-day record distinct and preserves busy and attendance state', () => {
    const compactRequest = { ...request, compactCalendarBriefing: true };
    const stay = {
      ...timed,
      eventId: 'stay',
      summary: 'Hotel stay',
      start: '2026-10-10T06:00:00-07:00',
      end: '2026-10-17T02:00:00-07:00',
      blocksTime: true,
      ownerResponse: 'accepted',
      links: link('stay'),
    };
    const response = verifiedReadResponse(compactRequest, evidence([stay], true, compactRequest));

    expect(response).toContain('Ongoing context (full interval):');
    expect(response).toContain(
      '- [Hotel stay](https://calendar.google.com/event?eid=stay) (Work · accepted) — **Sat 10 Oct 6:00 AM through Sat 17 Oct 2:00 AM**',
    );
    expect(response).toContain('(Work · accepted)');
    expect(response).not.toContain('Timed appointments:');
    expect(response).not.toContain('Possible overlap: **Hotel stay**');
    expect(response).toContain('event?eid=stay');
  });

  it('shows a lodging and flight busy-interval overlap as calendar context, never an attendance conflict', () => {
    const compactRequest = {
      ...request,
      compactCalendarBriefing: true,
      timeWindow: {
        label: 'tomorrow',
        timeMin: '2026-10-17T07:00:00Z',
        timeMax: '2026-10-18T07:00:00Z',
      },
    };
    const stay = {
      ...timed,
      eventId: 'stay',
      summary: 'Hotel stay',
      calendar: 'Travel',
      description: 'Hotel stay. Check-in: Oct 10. Check-out: Oct 17.',
      start: '2026-10-10T06:00:00-07:00',
      end: '2026-10-17T02:00:00-07:00',
      blocksTime: true,
      links: link('stay'),
    };
    const flight = {
      ...timed,
      eventId: 'flight',
      summary: 'BER → SFO flight',
      calendar: 'Travel',
      start: '2026-10-16T21:10:00-07:00',
      end: '2026-10-17T08:15:00-07:00',
      links: link('flight'),
    };
    const unresolved = {
      ...timed,
      eventId: 'unresolved',
      summary: 'Unresolved appointment',
      start: '2026-10-17T11:00:00',
      end: '2026-10-17T12:00:00',
      calendarTimeZone: 'America/Los_Angeles',
      links: link('unresolved'),
    };
    const response = verifiedReadResponse(
      compactRequest,
      evidence([stay, flight, unresolved], true, compactRequest),
    );

    expect(response).toContain('Ongoing context (full interval):');
    expect(response).toContain('Sat 10 Oct 6:00 AM through Sat 17 Oct 2:00 AM');
    expect(response).toContain('Fri 16 Oct 9:10 PM through Sat 17 Oct 8:15 AM');
    expect(response).toContain(
      'Travel context overlap **Sat 17 Oct 12:00 AM–2:00 AM**: Hotel stay + BER → SFO flight (busy stay block).',
    );
    expect(response).not.toContain('attendance is not confirmed');
    expect(response).not.toMatch(
      /^\s*-\s*(?:Possible overlap|Scheduling conflict|Conflict)(?::|\s)/m,
    );
    expect(response).not.toContain('Check whether you need to attend both.');
    expect(response).toContain('Travel context overlap **Sat 17 Oct 12:00 AM–2:00 AM**');
    expect(response).toContain('Unresolved appointment');
    expect(response).toContain('Its overlap status is unknown.');
    expect(response).not.toContain('No unresolved overlaps between timed calendar entries');
    expect(response).toContain('event?eid=stay');
    expect(response).toContain('event?eid=flight');
  });

  it('retains source-date-only reminders and explicit partial coverage in a compact view', () => {
    const compactRequest = { ...request, compactCalendarBriefing: true };
    const sourceDateOnly = {
      eventId: 'outside-day',
      calendar: 'Travel',
      summary: 'Berlin day hold',
      start: '2026-10-16',
      end: '2026-10-17',
      allDay: true,
    };
    const response = verifiedReadResponse(
      compactRequest,
      evidence([sourceDateOnly], false, compactRequest),
    );

    expect(response).toContain(
      'Unresolved calendar entries (not confirmed for this local day or time)',
    );
    expect(response).toContain('Berlin day hold (Travel)');
    expect(response).not.toContain('[Berlin day hold](');
    expect(response).toContain('source date 2026-10-16; calendar time zone unavailable');
    expect(response).toContain('coverage was incomplete');
    expect(response).not.toContain('Nothing on the calendar');
  });

  it('sanitizes source-date-only titles and only links validated calendar sources', () => {
    const compactRequest = { ...request, compactCalendarBriefing: true };
    const sourceDateOnly = {
      eventId: 'unresolved-date',
      calendar: 'Travel',
      summary: 'Clinic\n\nConsultation',
      start: '2026-10-16',
      end: '2026-10-17',
      allDay: true,
      links: [
        {
          type: 'calendar',
          label: 'Open event',
          url: 'https://calendar.google.com/event?eid=doctor-visit',
        },
        {
          type: 'calendar',
          label: 'Manage booking',
          url: 'https://hotel.example/manage?token=private',
        },
      ],
    };
    const response = verifiedReadResponse(
      compactRequest,
      evidence([sourceDateOnly], false, compactRequest),
    );

    expect(response).toContain(
      '[Clinic Consultation](https://calendar.google.com/event?eid=doctor-visit)',
    );
    expect(response).not.toContain('Clinic\n');
    expect(response).not.toContain('hotel.example');
    expect(response).not.toContain('token=private');
  });

  it('keeps each all-day source date, zone, local intersection, status and event link in a compact row', () => {
    const compactRequest = { ...request, compactCalendarBriefing: true };
    const event = {
      ...floating,
      calendarTimeZone: 'Europe/Berlin',
      blocksTime: true,
      ownerResponse: 'accepted',
    };
    const response = verifiedReadResponse(compactRequest, evidence([event], true, compactRequest));
    const row = response.split('\n').find((line) => line.includes('[Payday]')) ?? '';

    expect(row).toContain('2026\\-10\\-16 \\(Europe/Berlin\\)');
    expect(row).toContain('local');
    expect(row).toContain('accepted');
    expect(row).not.toContain('busy');
    expect(row).toContain('event?eid=pay');
    expect(row.length).toBeLessThan(260);
  });

  it('does not infer lodging context from an unverified title or incomplete source', () => {
    const stay = {
      ...timed,
      summary: 'Hotel conference',
      blocksTime: true,
      start: '2026-10-10T06:00:00-07:00',
      end: '2026-10-17T02:00:00-07:00',
    };
    for (const [event, complete] of [
      [stay, true],
      [{ ...stay, description: 'Check-in Oct 10; Check-out Oct 17' }, false],
    ] as const) {
      const text = verifiedReadResponse(
        request,
        evidence([event, { ...timed, eventId: 'meeting' }], complete),
      );
      expect(text).not.toContain('Lodging context:');
      expect(text).toContain('Possible overlap:');
    }
  });

  it('names additional overlap pairs without repeating the shared attendance caveat', () => {
    const events = Array.from({ length: 4 }, (_, index) => ({
      ...timed,
      eventId: `event-${index}`,
      summary: `Appointment ${index}`,
    }));
    const response = verifiedReadResponse(request, evidence(events));
    expect(response.match(/Possible overlap:/g)).toHaveLength(3);
    expect(response).toContain(
      '- 6 calendar-entry pairs overlap in time; further pair details are not expanded.',
    );
    expect(response).not.toContain('additional overlapping pairs were found');
    expect(
      response.match(
        /Some comparisons involve possible copies or entries whose attendance is unconfirmed\./g,
      ),
    ).toHaveLength(1);
  });

  it('dates events in short windows that cross local midnight', () => {
    const overnightRequest: PersonalReadRequest = {
      ...request,
      timeWindow: {
        label: 'overnight',
        timeMin: '2026-10-16T06:00:00Z', // Thu 15 Oct, 23:00 in Los Angeles
        timeMax: '2026-10-16T08:00:00Z', // Fri 16 Oct, 01:00; exclusive
      },
    };
    const afterMidnight = {
      ...timed,
      eventId: 'after-midnight',
      summary: 'Overnight review',
      start: '2026-10-16T00:30:00-07:00',
      end: '2026-10-16T00:45:00-07:00',
    };
    const response = verifiedReadResponse(
      overnightRequest,
      evidence([afterMidnight], true, overnightRequest),
    );
    expect(response).toContain('**Fri 16 Oct · 00:30–00:45** — Overnight review');
    expect(response).not.toContain('Thu 15 Oct (America/Los_Angeles)');
  });

  it('bounds additional overlap names for a full 50-event result and reports omissions', () => {
    const events = Array.from({ length: 50 }, (_, index) => ({
      ...timed,
      eventId: `appointment-${index}`,
      summary: `Appointment ${index}`,
    }));
    const response = verifiedReadResponse(request, evidence(events));
    expect(response.match(/Possible overlap:/g)).toHaveLength(3);
    expect(response).toContain(
      '- 1,225 calendar-entry pairs overlap in time; further pair details are not expanded.',
    );
    expect(response).not.toContain('Appointment 49**');
    expect(
      response.match(
        /Some comparisons involve possible copies or entries whose attendance is unconfirmed\./g,
      ),
    ).toHaveLength(1);
  });

  it('does not imply hidden overlap pairs were classified after the detail cap', () => {
    const compact = { ...request, compactCalendarBriefing: true };
    const acceptedEvents = Array.from({ length: 15 }, (_, index) => ({
      ...timed,
      eventId: `accepted-${index}`,
      summary: `Accepted appointment ${index}`,
      ownerResponse: 'accepted',
      links: link(`accepted-${index}`),
    }));
    const unconfirmedEvents = Array.from({ length: 2 }, (_, index) => ({
      ...timed,
      eventId: `unconfirmed-${index}`,
      summary: `Unconfirmed appointment ${index}`,
      start: '2026-10-15T11:00:00-07:00',
      end: '2026-10-15T12:00:00-07:00',
      calendar: 'Shared',
      links: link(`unconfirmed-${index}`),
    }));
    const response = verifiedReadResponse(
      compact,
      evidence([...acceptedEvents, ...unconfirmedEvents], true, compact),
    );

    expect(response).toContain(
      '- 106 calendar-entry pairs overlap in time; further pair details are not expanded.',
    );
    expect(response).toContain(
      'Additional calendar-entry comparisons were not expanded; copy and attendance status were not verified for those pairs.',
    );
    expect(response).not.toContain('Some comparisons involve possible copies');
    expect(response).not.toContain('Possible overlap **');
  });

  it('checks appended practical advice without permitting fake free-time or executed actions', () => {
    const rows = evidence([timed]);
    const projection = verifiedReadResponse(request, rows);
    const opts = {
      readRequest: request,
      groundingCorpus: 'Review preparation before summarizing.',
    };
    const useful = `${projection}\n\nNext step: Review preparation for Project review.`;
    expect(enforceResponseContract(useful, rows, opts)).toMatchObject({
      text: useful,
      blocked: false,
    });
    for (const suggestion of [
      'Your afternoon is free.',
      'I cancelled Project review.',
      'Project review is at 15:00.',
      'Project review is at Imaginary Hall.',
      'Prepare for your yoga session tomorrow.',
    ]) {
      expect(
        enforceResponseContract(`${projection}\n\nNext step: ${suggestion}`, rows, opts).text,
      ).not.toContain(`Next step: ${suggestion}`);
    }
  });

  it('keeps partial coverage explicit and does not infer working hours or free blocks', () => {
    const response = verifiedReadResponse(request, evidence([timed], false));
    expect(response).toContain('coverage was incomplete');
    expect(response).not.toMatch(/free|working hours|09:00–17:00/i);
  });

  it('keeps similar-looking all-day entries separate and reports only timed appointment overlap', () => {
    const events = [
      {
        eventId: 'stay',
        calendarId: 'travel',
        calendar: 'Travel',
        summary: 'Berlin hotel stay',
        description: 'Check-in: Oct 10. Check-out: Oct 17.',
        start: '2026-10-10T06:00:00-07:00',
        end: '2026-10-17T02:00:00-07:00',
        links: link('stay'),
      },
      {
        eventId: 'pay-personal',
        calendarId: 'personal',
        calendar: 'Personal',
        summary: 'Paycheck',
        start: '2026-10-16',
        end: '2026-10-17',
        allDay: true,
        calendarTimeZone: 'Europe/Berlin',
        links: link('pay-personal'),
      },
      {
        eventId: 'pay-family',
        calendarId: 'family',
        calendar: 'Family',
        summary: 'Paycheck from Zendesk',
        start: '2026-10-16',
        end: '2026-10-17',
        allDay: true,
        calendarTimeZone: 'UTC',
        links: link('pay-family'),
      },
      {
        ...timed,
        eventId: 'field-trip',
        calendarId: 'family',
        calendar: 'Family',
        summary: 'Library field trip',
        start: '2026-10-15T16:50:00-07:00',
        end: '2026-10-15T19:00:00-07:00',
        links: link('field-trip'),
      },
      {
        ...timed,
        eventId: 'soccer',
        calendarId: 'soccer',
        calendar: 'Soccer',
        summary: 'Soccer practice',
        start: '2026-10-15T17:00:00-07:00',
        end: '2026-10-15T18:30:00-07:00',
        links: link('soccer'),
      },
    ];
    const rows = evidence(events);
    const requestWithOverlap = { ...request, includeCalendarOverlapSummary: true };
    const unsupportedDraft =
      'The Personal and Family paycheck records are duplicates, and the Icelandic title is the same thing. The hotel conflicts with both appointments.';

    expect(groundReadDraft(unsupportedDraft, requestWithOverlap, rows).grounded).toBe(false);
    const checked = enforceResponseContract(unsupportedDraft, rows, {
      requestText: 'What is on my calendar tomorrow? Give me a short practical briefing.',
      readRequest: requestWithOverlap,
    });
    expect(checked.groundingFallback).toContain(
      'calendar briefing is rendered from checked event rows',
    );
    for (const event of events) expect(checked.text).toContain(stringLink(event.eventId));
    expect(checked.text).toContain('Berlin hotel stay');
    expect(checked.text).toContain('Paycheck from Zendesk');
    expect(checked.text).toContain('Library field trip');
    expect(checked.text).toContain('Soccer practice');
    expect(checked.text).toContain(
      'Possible overlap: **Family · Library field trip** and **Soccer · Soccer practice**',
    );
    expect(checked.text).not.toContain('Possible overlap: **Berlin hotel stay**');
    expect(checked.text).not.toContain('Possible overlap: **Paycheck');
    expect(checked.text).not.toMatch(/duplicates?|same thing/i);
  });

  it('keeps an unexplained multi-day timed block in overlap review', () => {
    const longBlock = {
      ...timed,
      eventId: 'conference-hold',
      summary: 'Conference hold',
      start: '2026-10-10T06:00:00-07:00',
      end: '2026-10-17T02:00:00-07:00',
      description: 'Reserved time.',
    };
    const response = verifiedReadResponse(request, evidence([longBlock, timed]));

    expect(response).toContain('**Conference hold**');
    expect(response).toContain(
      'Possible overlap: **Work · Conference hold** and **Work · Project review**',
    );
    expect(response).toContain(
      'Your attendance at Conference hold (Work) and Project review (Work) isn’t confirmed.',
    );
  });
});

function stringLink(id: string): string {
  return `event?eid=${id}`;
}

it('does not present two provider copies with one occurrence UID as a scheduling conflict', () => {
  const original = {
    ...timed,
    calendarId: 'google-work',
    iCalUID: 'invitation-123',
    ownerResponse: 'accepted',
    summary: 'Review',
  };
  const copy = {
    ...original,
    calendarId: 'iphone:work',
    eventId: 'phone-copy',
    summary: 'Review invitation',
  };
  const text = verifiedReadResponse(request, evidence([original, copy]) as never);
  expect(text).not.toContain('Scheduling conflict');
  expect(text).not.toContain('Possible overlap');
});

it('treats a matching phone mirror as a duplicate and retains a distinct accepted overlap', () => {
  const original = { ...timed, calendarId: 'google-work', ownerResponse: 'accepted' };
  const copy = { ...original, calendarId: 'iphone:work', eventId: 'phone-copy' };
  const other = {
    ...original,
    calendarId: 'personal',
    eventId: 'dentist',
    summary: 'Dentist appointment',
  };
  const text = verifiedReadResponse(request, evidence([original, copy, other]) as never);
  expect(text).not.toMatch(/Scheduling conflict[^\n]*Project review[^\n]*and[^\n]*Project review/);
  expect(text).toContain('Dentist appointment');
  expect(text).toContain('Your accepted commitments overlap');
});
