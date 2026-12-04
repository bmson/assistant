import { describe, expect, it } from 'vitest';
import { rainMeetsThreshold, venueRainAt } from './venue-rain.js';

const time = ['2030-08-01T08:30:00Z', '2030-08-01T09:30:00Z', '2030-08-01T10:30:00Z'].map(
  (iso) => Date.parse(iso) / 1000,
);
const event = new Date('2030-08-01T08:30:00Z');

function providerResponse(rainyMembers: number) {
  const members: Record<string, Array<number | null>> = {};
  const units: Record<string, string> = {};
  for (let n = 0; n < 18; n++) {
    const name = n === 0 ? 'rain' : `rain_member${String(n).padStart(2, '0')}`;
    // Rain at both neighboring hours cannot qualify this hour.
    members[name] = [5, n < rainyMembers ? 0.1 : 0, 5];
    units[name] = 'mm';
  }
  return {
    timezone: 'Asia/Kolkata',
    hourly_units: units,
    hourly: { ...members, time: [...time] },
  };
}

describe('venue rain evidence', () => {
  it('counts the complete documented member set and uses the preceding interval', () => {
    expect(venueRainAt(providerResponse(11), event)).toEqual({
      model: 'ukmo_global_ensemble_20km',
      timeZone: 'Asia/Kolkata',
      intervalStart: '2030-08-01T08:30:00.000Z',
      intervalEnd: '2030-08-01T09:30:00.000Z',
      rainyMembers: 11,
      memberCount: 18,
      measurableRainMm: 0.1,
      thresholdPercent: 60,
    });
    expect(venueRainAt(providerResponse(10), event)?.rainyMembers).toBe(10);
  });

  it('compares the exact fraction and includes 60%', () => {
    expect(rainMeetsThreshold(59, 100)).toBe(false);
    expect(rainMeetsThreshold(60, 100)).toBe(true);
    expect(rainMeetsThreshold(119, 200)).toBe(false);
    expect(rainMeetsThreshold(10, 18)).toBe(false);
    expect(rainMeetsThreshold(11, 18)).toBe(true);
  });

  it.each([
    'missing member',
    'missing interval',
    'wrong unit',
    'unknown member value',
    'extra member',
  ] as const)('declines %s', (issue) => {
    const response = providerResponse(18);
    const hourlies: Record<string, unknown> = response.hourly;
    if (issue === 'missing member') delete hourlies.rain_member03;
    if (issue === 'missing interval') response.hourly.time.splice(1, 1);
    if (issue === 'wrong unit') response.hourly_units.rain_member03 = 'inch';
    if (issue === 'unknown member value') hourlies.rain_member03 = [5, null, 5];
    if (issue === 'extra member') hourlies.rain_member18 = [5, 5, 5];
    expect(venueRainAt(response, event)).toBeNull();
  });

  it('keeps snow-only data and a missing target hour out of the alert', () => {
    const response = providerResponse(0);
    const estimate = venueRainAt(
      { ...response, hourly: { ...response.hourly, snowfall: [1, 6, 1] } },
      event,
    );
    expect(estimate?.rainyMembers).toBe(0);
    expect(venueRainAt(response, new Date('2030-08-01T12:30:00Z'))).toBeNull();
  });
});
