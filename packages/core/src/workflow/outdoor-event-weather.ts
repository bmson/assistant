import type {
  ActiveSavedPlace,
  BriefingInputs,
  EveningWeatherEvidence,
  OutdoorCalendarAuthority,
  SavedPlacesRepository,
} from '@assistant/persistence';
import { appleGeocodeVenue, type MapKitCredentials, type Point } from '../maps/apple.js';
import { fetchVenueHours } from '../memory/ambient.js';
import { collapseWhitespace } from '../owner-text.js';
import {
  bookingMailTitle,
  bookingReference,
  calendarTextHasBookingIdentity,
} from './booking-disclosure.js';
import type { BriefingCalendarEvent } from './briefing.js';
import { zonedParts } from './schedule-time.js';
import { fetchVenueRain, type VenueRainEstimate, venueRainAt } from './venue-rain.js';

const HOUR_MS = 3_600_000;
const WEATHER_READ_BUDGET_MS = 12_000;
const RAIN_OBSERVATION_MAX_AGE_MS = 10 * 60_000;
const MAX_CONCURRENT_EVENT_FORECASTS = 4;
const OFFSET = /(?:Z|[+-]\d{2}:\d{2})$/i;
const ADDRESS_LIKE = /\d.*[,]|^\d+\s/;

export const OUTDOOR_FORECAST_HOURS = 72;

// Calendar titles can label the event directly. Descriptions need an explicit
// statement or marker because they can also mention directions or equipment.
const OUTDOOR_MARKER = /\[outdoor\]/i;
const OUTDOOR_TITLE =
  /\boutdoors\b|\boutdoor (?:(?:morning|afternoon|evening|night|sunrise|sunset|riverside|seaside|woodland) )?(?:event|market|concert|festival|class|practice|game|rehearsal|exhibition|cleanup|walk|meeting|ceremony|picnic|workshop|training)\b/i;
const INDOOR_EVIDENCE =
  /\[indoor\]|\bindoors\b|\b(?:not|never) (?:(?:be|held) )?outdoor(?:s)?\b|\bindoor (?:event|venue|location)\b/i;
const OPEN_AIR_VENUE =
  /\b(?:meet|gather|take place|be held|be hosted) (?:in|at|on) (?:the |an? )?(?:open[- ]air|outdoor)\b/i;
const OUTDOOR_LOCATION =
  /\b(?:held|hosted|taking place|takes place|meet(?:ing)?|is|are|be) outdoors\b/i;

function isExplicitlyOutdoor(event: BriefingCalendarEvent): boolean {
  const description = collapseWhitespace((event.description ?? '').replace(/<[^>]*>/g, ' '));
  if ([event.summary, description].some((text) => INDOOR_EVIDENCE.test(text))) return false;
  return (
    OUTDOOR_MARKER.test(event.summary) ||
    OUTDOOR_TITLE.test(event.summary) ||
    OUTDOOR_MARKER.test(description) ||
    OUTDOOR_LOCATION.test(description) ||
    OPEN_AIR_VENUE.test(description) ||
    /\b(?:this|the) (?:is an outdoor event|event is outdoor(?:s)?)\b/i.test(description) ||
    /^outdoor event\b/i.test(description)
  );
}

export function hasVerifiedEventStart(event: BriefingCalendarEvent): boolean {
  return !event.allDay && OFFSET.test(event.start) && Number.isFinite(Date.parse(event.start));
}

export interface OutdoorCalendarEvent extends BriefingCalendarEvent {
  isAuthorized(): Promise<boolean>;
  calendarAuthority?: OutdoorCalendarAuthority;
}

export type OutdoorCalendarReader = (window: {
  timeMin: Date;
  timeMax: Date;
  agentId: string;
  /** Limit an owner-requested agenda to the source calendars present in its checked rows. */
  calendarIds?: ReadonlySet<string>;
}) => Promise<{ events: OutdoorCalendarEvent[]; complete: boolean } | null>;

export function outdoorForecastEvents<T extends BriefingCalendarEvent>(
  events: T[],
  now: Date,
): T[] {
  const start = now.getTime();
  const end = start + OUTDOOR_FORECAST_HOURS * HOUR_MS;
  return events.filter((event) => {
    if (event.status === 'cancelled' || !isExplicitlyOutdoor(event)) return false;
    const begins = Date.parse(event.start);
    // Retain date-only entries returned by the calendar reader, but they
    // cannot prove an hour. Timed events have an exclusive upper boundary.
    return !hasVerifiedEventStart(event) || (begins >= start && begins < end);
  });
}

/** Mail-derived booking references and private copies never authorize a venue lookup. */
export function visibleOutdoorForecastEvents<T extends BriefingCalendarEvent>(
  events: T[],
  now: Date,
  isPrivate: (event: T) => boolean,
  bookings: BriefingInputs['bookings'],
): T[] {
  const protectedIds = bookings.flatMap(({ dates }) =>
    (Array.isArray(dates) ? dates : []).flatMap((date) => {
      const id = typeof date?.bookingIdentity === 'string' ? date.bookingIdentity.trim() : '';
      return id && bookingReference(id) ? [id.toLowerCase()] : [];
    }),
  );
  return outdoorForecastEvents(events, now).filter(
    (event) =>
      !isPrivate(event) &&
      !bookingMailTitle(event.summary) &&
      !protectedIds.some((id) =>
        calendarTextHasBookingIdentity(`${event.summary}\n${event.description ?? ''}`, id),
      ),
  );
}

export interface OutdoorVenueDependencies {
  places?: Pick<SavedPlacesRepository, 'list'>;
  credentials?: MapKitCredentials;
}

const normalized = (value: string) =>
  collapseWhitespace(value.normalize('NFKC').replace(/,/g, ' ')).toLowerCase();

function matchesVenue(place: ActiveSavedPlace, venue: string): boolean {
  const label = normalized(venue);
  return [place.details.label, place.details.address].some((value) => normalized(value) === label);
}

export async function outdoorForecastNotes(
  events: OutdoorCalendarEvent[],
  agentId: string,
  displayTimeZone: string,
  deps?: OutdoorVenueDependencies,
  rainPhase?: { eligible(event: OutdoorCalendarEvent): boolean; only?: boolean },
) {
  const signal = AbortSignal.timeout(WEATHER_READ_BUDGET_MS);
  let pendingPlaces: Promise<Awaited<ReturnType<SavedPlacesRepository['list']>> | null> | undefined;
  const sourceChecks = new Map<OutdoorCalendarEvent['isAuthorized'], Promise<boolean>>();
  function readPlaces() {
    if (!deps?.places) return null;
    // Share only simultaneous reads. The next authorization still re-reads current records.
    if (!rainPhase) return deps.places.list(agentId).catch(() => null);
    pendingPlaces ??= deps.places
      .list(agentId)
      .catch(() => null)
      .finally(() => {
        pendingPlaces = undefined;
      });
    return pendingPlaces;
  }
  function checkAuthority(check: OutdoorCalendarEvent['isAuthorized']): Promise<boolean> {
    if (!rainPhase) return check();
    const current = sourceChecks.get(check);
    if (current) return current;
    const pending = check().finally(() => sourceChecks.delete(check));
    sourceChecks.set(check, pending);
    return pending;
  }
  const snapshot = await readPlaces();
  const places = new Map<string, Promise<Point | null>>();
  const forecasts = new Map<string, ReturnType<typeof fetchVenueHours>>();
  const rainForecasts = new Map<string, ReturnType<typeof fetchVenueRain>>();
  const rainEstimates = new Map<
    OutdoorCalendarEvent,
    { estimate: VenueRainEstimate; at: number }
  >();
  const usedPlaces = new Map<OutdoorCalendarEvent, ActiveSavedPlace>();
  const notes = new Map<OutdoorCalendarEvent, string>();
  function matchesCurrent(
    current: Awaited<ReturnType<typeof readPlaces>>,
    event: OutdoorCalendarEvent,
  ) {
    const place = usedPlaces.get(event);
    if (!place) return false;
    const matches = current?.places.filter((value) => matchesVenue(value, event.location ?? ''));
    return (
      current?.generation === snapshot?.generation &&
      matches?.length === 1 &&
      matches[0]?.id === place.id &&
      matches[0].revision === place.revision
    );
  }

  async function note(event: OutdoorCalendarEvent): Promise<string> {
    const timed = hasVerifiedEventStart(event);
    const venue = collapseWhitespace(event.location ?? '');
    if (!venue || venue.length > 300 || /^(?:tbd|online)$/i.test(venue) || /:\/\//.test(venue))
      return timed ? 'Event location unconfirmed' : 'Event time unconfirmed';
    const matches = snapshot?.places.filter((place) => matchesVenue(place, venue)) ?? [];
    const saved = matches.length === 1 ? matches[0] : undefined;
    if (saved) usedPlaces.set(event, saved);
    if (!timed) return 'Event time unconfirmed';
    if (!saved || !deps?.credentials) return 'Event location unconfirmed';
    if (signal.aborted) return 'Hourly forecast unavailable';
    // A check cut short by the read budget says nothing about the venue.
    const unconfirmed = () =>
      signal.aborted ? 'Hourly forecast unavailable' : 'Event location unconfirmed';
    const authorize = async () =>
      !signal.aborted &&
      matchesCurrent(await readPlaces(), event) &&
      (await checkAuthority(event.isAuthorized)) &&
      matchesCurrent(await readPlaces(), event) &&
      !signal.aborted;
    if (!(await authorize())) return unconfirmed();
    const address = saved.details.address;
    const key = normalized(address);
    let lookup = places.get(key);
    if (!lookup) {
      lookup = appleGeocodeVenue({
        address,
        credentials: deps.credentials,
        signal,
        authorize,
      }).catch(() => null);
      places.set(key, lookup);
    }
    const place = await lookup;
    if (
      !place ||
      !Number.isFinite(place.lat) ||
      !Number.isFinite(place.lng) ||
      Math.abs(place.lat) > 90 ||
      Math.abs(place.lng) > 180
    )
      return unconfirmed();
    if (!(await authorize())) return unconfirmed();

    const point = `${place.lat},${place.lng}`;
    let request = forecasts.get(point);
    if (!rainPhase?.only && !request) {
      request = fetchVenueHours(place.lat, place.lng, signal).catch(() => null);
      forecasts.set(point, request);
    }
    const observeRain = async () => {
      let rainRequest = rainForecasts.get(point);
      if (!rainRequest) {
        rainRequest = fetchVenueRain(
          place.lat,
          place.lng,
          AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
        ).catch(() => null);
        rainForecasts.set(point, rainRequest);
      }
      const estimate = venueRainAt(await rainRequest, new Date(event.start));
      const at = Date.now();
      // Projection rechecks the source and venue after the scoped provider reads finish.
      if (estimate && !signal.aborted) rainEstimates.set(event, { estimate, at });
    };
    const rain = rainPhase?.eligible(event) ? observeRain() : null;
    try {
      if (!request) return 'Hourly forecast unavailable';
      const forecast = await request;
      if (signal.aborted) return 'Hourly forecast unavailable';
      if (!(await authorize())) return unconfirmed();
      const eventStart = Date.parse(event.start);
      const rows = forecast?.hourly.filter((row) => {
        // Use the provider's absolute interval, including venues whose local
        // hour starts on a half-hour boundary in UTC.
        const sampleStart = Date.parse(`${row.time}Z`);
        return sampleStart <= eventStart && eventStart < sampleStart + HOUR_MS;
      });
      const row = rows?.length === 1 ? rows[0] : undefined;
      if (!row || !forecast?.timezone) return 'Hourly forecast unavailable';
      try {
        const sample = new Date(`${row.time}Z`);
        const venueTime = new Intl.DateTimeFormat('en-US', {
          timeZone: forecast.timezone,
          hour: 'numeric',
          minute: '2-digit',
          timeZoneName: 'short',
        }).format(sample);
        const differentDay =
          zonedParts(forecast.timezone, sample).date !==
          zonedParts(displayTimeZone, new Date(eventStart)).date;
        const venueDate = differentDay
          ? ` (${new Intl.DateTimeFormat('en-US', {
              timeZone: forecast.timezone,
              weekday: 'short',
              month: 'short',
              day: 'numeric',
            }).format(sample)} at venue)`
          : '';
        return `Forecast at ${venueTime} · ${row.description} · ${row.tempC} °C${venueDate}`;
      } catch {
        return 'Hourly forecast unavailable';
      }
    } finally {
      await rain;
    }
  }

  for (let offset = 0; offset < events.length; offset += MAX_CONCURRENT_EVENT_FORECASTS) {
    await Promise.all(
      events
        .slice(offset, offset + MAX_CONCURRENT_EVENT_FORECASTS)
        .map(async (event) => notes.set(event, await note(event))),
    );
  }
  // Recheck immediately before projection. The briefing may have awaited
  // model phrasing or a previous publication attempt since the provider read.
  return async () => {
    const sources = new Set(events.map((event) => event.isAuthorized));
    const checks = new Map(
      await Promise.all([...sources].map(async (check) => [check, await check()] as const)),
    );
    const current = usedPlaces.size ? await readPlaces() : null;
    const visible: Array<{
      event: BriefingCalendarEvent;
      note: string;
      rain?: VenueRainEstimate;
      rainEvidence?: Omit<EveningWeatherEvidence, 'occurrence'>;
      source: OutdoorCalendarEvent;
    }> = [];
    let revoked = false;
    for (const event of events) {
      if (!checks.get(event.isAuthorized)) {
        revoked = true;
        continue;
      }
      const saved = usedPlaces.get(event);
      const currentPlace = saved && matchesCurrent(current, event) ? saved : undefined;
      const label = currentPlace?.details.label;
      const venueLabel =
        currentPlace &&
        label &&
        !ADDRESS_LIKE.test(label) &&
        normalized(label) !== normalized(currentPlace.details.address)
          ? label
          : undefined;
      // The provider location stays private even if it was repeated in the title.
      const privateAddress = [event.location, saved?.details.address].find(
        (value) =>
          value &&
          ADDRESS_LIKE.test(value) &&
          normalized(event.summary).includes(normalized(value)),
      );
      const rain = currentPlace && rainEstimates.get(event);
      visible.push({
        source: event,
        ...(rain && Date.now() - rain.at <= RAIN_OBSERVATION_MAX_AGE_MS
          ? {
              rain: rain.estimate,
              ...(currentPlace &&
                event.calendarAuthority && {
                  rainEvidence: {
                    calendar: event.calendarAuthority,
                    venueId: currentPlace.id,
                    venueRevision: currentPlace.revision,
                    forecastExpiresAt: rain.at + RAIN_OBSERVATION_MAX_AGE_MS,
                    eventStartsAt: Date.parse(event.start),
                  },
                }),
            }
          : {}),
        event: {
          summary: privateAddress ? 'Outdoor event' : event.summary,
          calendar: event.calendar,
          start: event.start,
          end: event.end,
          allDay: event.allDay,
          eventId: event.eventId,
          calendarId: event.calendarId,
          calendarTimeZone: event.calendarTimeZone,
          iCalUID: event.iCalUID,
          recurringEventId: event.recurringEventId,
          originalStartTime: event.originalStartTime,
          location: venueLabel,
        },
        note:
          saved && !currentPlace
            ? 'Event location unconfirmed'
            : (notes.get(event) ?? 'Hourly forecast unavailable'),
      });
    }
    return { visible, revoked };
  };
}
