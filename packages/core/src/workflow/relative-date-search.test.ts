import { describe, expect, it } from 'vitest';
import {
  buildReadToolInput,
  detectPersonalReadRequest,
  nextRequiredReadTool,
  resolveSelectedHoliday,
  resolveTemporalIntent,
} from './read-intent.js';

const timeZone = 'America/Los_Angeles';
const options = { now: new Date('2026-11-18T08:00:00Z'), timeZone, locale: 'en-US' };
const turn = (content: string) => [{ role: 'user', content }];

describe('F7 relative dates', () => {
  it.each([
    ['2026-11-18T07:59:59.999Z', '2026-11-17T08:00:00.000Z', '2026-12-01T08:00:00.000Z'],
    ['2026-11-18T08:00:00.000Z', '2026-11-18T08:00:00.000Z', '2026-12-02T08:00:00.000Z'],
    ['2026-10-28T17:00:00.000Z', '2026-10-28T07:00:00.000Z', '2026-11-11T08:00:00.000Z'],
  ])('uses owner-local civil midnights at %s', (now, start, endExclusive) => {
    expect(
      resolveTemporalIntent('next two weeks', 'calendar', false, { now: new Date(now), timeZone }),
    ).toMatchObject({ kind: 'resolved', intent: { interval: { start, endExclusive } } });
  });

  it.each([
    ['What is on my calendar this Thanksgiving?', 'calendar.list_events'],
    ['What is on the "Maple" calendar this Thanksgiving?', 'calendar.list_events'],
    ['Am I free this Thanksgiving?', 'calendar.availability'],
    ['Find my dentist appointment this Thanksgiving.', 'calendar.search_events'],
  ])('grounds %s in the same holiday day', (text, tool) => {
    const read = detectPersonalReadRequest(turn(text), options);
    expect(read?.firstToolName).toBe(tool);
    if (!read) throw new Error('Missing holiday intent');
    expect(buildReadToolInput(read, tool, [])).toMatchObject({
      timeMin: '2026-11-26T08:00:00.000Z',
      timeMax: '2026-11-27T08:00:00.000Z',
    });
  });

  it('uses the explicit region and explicit year independently of the owner time zone', () => {
    expect(
      resolveTemporalIntent('this Thanksgiving', 'calendar', false, {
        ...options,
        locale: 'en-CA',
      }),
    ).toMatchObject({
      kind: 'resolved',
      intent: { interval: { start: '2026-10-12T07:00:00.000Z' } },
    });
    expect(
      resolveTemporalIntent('this Thanksgiving 2027', 'calendar', false, options),
    ).toMatchObject({
      kind: 'resolved',
      intent: { interval: { start: '2027-11-25T08:00:00.000Z' } },
    });
  });

  it.each([
    ['this Thanksgiving', 'en', 'region or date'],
    ['this Canadian Thanksgiving', 'en-US', 'references disagree'],
    ['this Thanksgiving 2026 or 2027', 'en-US', 'which year'],
    ['What is on my calendar this Thanksgiving?', 'en-CA', 'which year'],
  ])('asks before widening ambiguous %s', (text, locale, message) => {
    expect(resolveTemporalIntent(text, 'calendar', false, { ...options, locale })).toMatchObject({
      kind: 'unsupported',
      message: expect.stringMatching(new RegExp(message, 'i')),
    });
  });

  it('uses only a unique complete occurrence on the selected calendar', () => {
    const request = detectPersonalReadRequest(turn('Am I free this Thanksgiving?'), {
      ...options,
      locale: 'en',
      holidayCalendarId: 'holiday-123',
    });
    if (!request) throw new Error('Missing holiday preflight');
    const args = buildReadToolInput(request, 'calendar.search_events', []);
    expect(args).toMatchObject({
      calendarIds: ['holiday-123'],
      calendarIdsOnly: true,
      query: 'Thanksgiving',
    });
    const occurrence = {
      calendarId: 'holiday-123',
      start: '2026-11-26',
      allDay: true,
      summary: 'Thanksgiving Day',
    };
    const row = {
      toolName: 'calendar.search_events',
      status: 'succeeded',
      fromCurrentTask: true,
      args,
      result: { complete: true, events: [occurrence] },
    };
    const resolved = resolveSelectedHoliday(request, [row]);
    expect(nextRequiredReadTool(resolved, [row])).toBe('calendar.availability');
    expect(resolved.timeWindow?.timeMin).toBe('2026-11-26T08:00:00.000Z');
    const conflicting = resolveSelectedHoliday(request, [
      {
        ...row,
        result: { complete: true, events: [occurrence, { ...occurrence, start: '2026-10-12' }] },
      },
    ]);
    expect(conflicting.temporalIssue).toMatch(/one matching day/i);
    expect(nextRequiredReadTool(conflicting, [row])).toBeUndefined();
  });

  it.each([
    [
      'Search my email for notices received this Thanksgiving.',
      '2026-11-26T08:00:00.000Z',
      '2026-11-27T08:00:00.000Z',
    ],
    [
      'Search my email for notices received in the next two weeks.',
      '2026-11-18T08:00:00.000Z',
      '2026-12-02T08:00:00.000Z',
    ],
    [
      'Search my email for notices received in the past two weeks.',
      '2026-11-04T08:00:00.000Z',
      '2026-11-18T08:00:00.000Z',
    ],
  ])('binds receipt dates in %s', (text, start, endExclusive) => {
    const request = detectPersonalReadRequest(turn(text), options);
    if (!request) throw new Error('Missing mail intent');
    expect(buildReadToolInput(request, 'gmail.search', [])).toMatchObject({
      query: expect.stringContaining(
        `after:${Date.parse(start) / 1000 - 1} before:${Date.parse(endExclusive) / 1000}`,
      ),
      received: { start, endExclusive },
    });
  });

  it.each(['next two weeks', 'this Thanksgiving'])(
    'binds both requested sources for %s',
    (phrase) => {
      const request = detectPersonalReadRequest(
        turn(`Check my calendar and email for Maple school over ${phrase}.`),
        options,
      );
      expect(request?.sourceReads).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ explicitSource: 'calendar', timeWindow: expect.any(Object) }),
          expect.objectContaining({
            explicitSource: 'mail',
            mailEventWindow: expect.any(Object),
            mailQuery: expect.stringMatching(/maple school/i),
          }),
        ]),
      );
      expect(
        request?.sourceReads?.find((child) => child.explicitSource === 'mail')?.mailReceived,
      ).toBeUndefined();
    },
  );
  it.each([
    [
      'Review outstanding requests in my email this Thanksgiving and prepare an action brief.',
      '2026-11-26T08:00:00.000Z',
      '2026-11-27T08:00:00.000Z',
    ],
    [
      'Review outstanding requests in my email over the next two weeks and prepare an action brief.',
      '2026-11-18T08:00:00.000Z',
      '2026-12-02T08:00:00.000Z',
    ],
  ])('uses the same receipt interval in inbox review for %s', (text, start, endExclusive) => {
    const request = detectPersonalReadRequest(turn(text), options);
    expect(request?.emailReview).toMatchObject({ startAt: start, endAt: endExclusive });
    expect(request?.mailReceived).toEqual({ start, endExclusive });
  });
});
