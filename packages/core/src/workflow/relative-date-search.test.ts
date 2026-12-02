import { describe, expect, it } from 'vitest';
import {
  buildReadToolInput,
  detectPersonalReadRequest,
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
});
