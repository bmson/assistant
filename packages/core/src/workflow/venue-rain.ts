// The UK Met Office global ensemble has 18 members and native hourly samples.
// Open-Meteo's JSON writer emits the control as "rain", then rain_member01…17.
const MODEL = 'ukmo_global_ensemble_20km';
const MEMBER_COUNT = 18;
const MEASURABLE_RAIN_MM = 0.1;
const HOUR_SECONDS = 3600;
export const RAIN_THRESHOLD_PERCENT = 60;

export interface VenueRainEstimate {
  model: string;
  timeZone: string;
  intervalStart: string;
  intervalEnd: string;
  rainyMembers: number;
  memberCount: number;
  measurableRainMm: number;
  thresholdPercent: number;
}

export function rainMeetsThreshold(rainyMembers: number, memberCount: number): boolean {
  return rainyMembers * 100 >= memberCount * RAIN_THRESHOLD_PERCENT;
}

export function venueRainAt(payload: unknown, eventStart: Date): VenueRainEstimate | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const {
    timezone,
    hourly,
    hourly_units: units,
  } = payload as {
    timezone?: unknown;
    hourly?: Record<string, unknown>;
    hourly_units?: Record<string, unknown>;
  };
  if (typeof timezone !== 'string' || !timezone || !Array.isArray(hourly?.time)) return null;
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    return null;
  }
  const axis = hourly.time;
  if (
    axis.length < 2 ||
    axis.some(
      (stamp, index) =>
        !Number.isSafeInteger(stamp) ||
        Math.abs(stamp) > 8_639_999_996_400 ||
        (index > 0 && stamp - axis[index - 1] !== HOUR_SECONDS),
    )
  )
    return null;

  const eventSeconds = eventStart.getTime() / 1000;
  // A provider sample timestamp is the END of the preceding hour.
  const index = axis.findIndex((end) => end - HOUR_SECONDS <= eventSeconds && eventSeconds < end);
  if (index < 0) return null;

  const memberNames = Array.from({ length: MEMBER_COUNT }, (_, member) =>
    member === 0 ? 'rain' : `rain_member${String(member).padStart(2, '0')}`,
  );
  if (
    Object.keys(hourly).filter((key) => key === 'rain' || key.startsWith('rain_member')).length !==
    MEMBER_COUNT
  )
    return null;
  let rainyMembers = 0;
  for (const name of memberNames) {
    const series = hourly[name];
    if (units?.[name] !== 'mm' || !Array.isArray(series) || series.length !== axis.length)
      return null;
    const value: unknown = series[index];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
    if (value >= MEASURABLE_RAIN_MM) rainyMembers++;
  }
  const end = axis[index] as number;
  return {
    model: MODEL,
    timeZone: timezone,
    intervalStart: new Date((end - HOUR_SECONDS) * 1000).toISOString(),
    intervalEnd: new Date(end * 1000).toISOString(),
    rainyMembers,
    memberCount: MEMBER_COUNT,
    measurableRainMm: MEASURABLE_RAIN_MM,
    thresholdPercent: RAIN_THRESHOLD_PERCENT,
  };
}

export async function fetchVenueRain(
  lat: number,
  lng: number,
  signal: AbortSignal,
): Promise<unknown> {
  const url = new URL('https://ensemble-api.open-meteo.com/v1/ensemble');
  url.search = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lng),
    models: MODEL,
    hourly: 'rain',
    temporal_resolution: 'native',
    precipitation_unit: 'mm',
    forecast_hours: '73',
    timezone: 'auto',
    timeformat: 'unixtime',
  }).toString();
  const response = await fetch(url, { signal, cache: 'no-store' });
  return response.ok ? response.json() : null;
}
