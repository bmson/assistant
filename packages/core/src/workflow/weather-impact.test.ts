import { expect, it } from 'vitest';
import type { OutdoorCalendarEvent } from './outdoor-event-weather.js';
import type { VenueRainEstimate } from './venue-rain.js';
import { currentWeatherImpact } from './weather-impact.js';

const now = new Date('2030-10-14T07:45:00Z');
const window = {
  agentId: 'synthetic-owner',
  timeMin: now,
  timeMax: new Date('2030-10-15T07:45:00Z'),
};

it.each(['current', 'cancelled', 'moved', 'withdrawn', 'incomplete'] as const)(
  'requires the same current event at publication (%s)',
  async (scenario) => {
    let authorized = true;
    const event: OutdoorCalendarEvent = {
      calendarId: 'synthetic-activities',
      eventId: 'synthetic-lesson',
      calendar: 'Activities',
      summary: 'Outdoor lesson',
      start: '2030-10-14T12:15:00Z',
      end: '2030-10-14T13:00:00Z',
      location: 'Example Practice Court',
      status: 'confirmed',
      allDay: false,
      isAuthorized: async () => authorized,
    };
    const rain: VenueRainEstimate = {
      model: 'ukmo_global_ensemble_20km',
      timeZone: 'UTC',
      intervalStart: '2030-10-14T12:00:00Z',
      intervalEnd: '2030-10-14T13:00:00Z',
      rainyMembers: 11,
      memberCount: 18,
      measurableRainMm: 0.1,
      thresholdPercent: 60,
    };

    const { items } = await currentWeatherImpact(
      async () => {
        if (scenario === 'withdrawn') authorized = false;
        return {
          complete: scenario !== 'incomplete',
          events: [
            {
              ...event,
              ...(scenario === 'cancelled' ? { status: 'cancelled' } : {}),
              ...(scenario === 'moved' ? { start: '2030-10-14T12:45:00Z' } : {}),
            },
          ],
        };
      },
      async () => ({
        visible: authorized ? [{ event, source: event, note: '', rain }] : [],
        revoked: !authorized,
      }),
      window,
      'morning',
      () => now,
      'UTC',
    );
    expect(items).toHaveLength(scenario === 'current' ? 1 : 0);
  },
);
