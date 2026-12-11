import type { BriefingInputs } from '@assistant/persistence';
import { collapseWhitespace } from '../owner-text.js';
import { outdoorForecastRows } from './briefing-card.js';
import { calendarDisplayProjection } from './calendar-disclosure.js';
import { calendarSourceInstant, calendarSourceInterval } from './calendar-read-window.js';
import {
  OUTDOOR_FORECAST_HOURS,
  type OutdoorCalendarReader,
  type OutdoorVenueDependencies,
  outdoorForecastNotes,
  visibleOutdoorForecastEvents,
} from './outdoor-event-weather.js';

type Row = Record<string, unknown>;

function rows(value: unknown): Row[] {
  return Array.isArray(value)
    ? value.filter((row): row is Row => row !== null && typeof row === 'object')
    : [];
}

function place(value: unknown) {
  return typeof value === 'string' ? collapseWhitespace(value).toLowerCase() : '';
}

function time(value: unknown) {
  if (typeof value !== 'string') return '';
  const instant = calendarSourceInstant(value);
  return instant === undefined ? value : new Date(instant).toISOString();
}

function occurrence(source: {
  calendarId?: unknown;
  eventId?: unknown;
  start?: unknown;
  end?: unknown;
}) {
  const { calendarId, eventId } = source;
  const start = time(source.start);
  const end = time(source.end);
  if (
    typeof calendarId !== 'string' ||
    !calendarId ||
    typeof eventId !== 'string' ||
    !eventId ||
    !start ||
    !end
  )
    return;
  return JSON.stringify([calendarId, eventId, start, end]);
}

/** The read scope belongs to the delivery checkpoint only. */
export function publishedAgendaCards(cards?: Row[]) {
  return cards?.map((card) => {
    if (card.presentation !== 'calendar-agenda' || !card.outdoorForecastRead) return card;
    const { outdoorForecastRead: _scope, ...visible } = card;
    return visible;
  });
}

/** Annotate checked rows and recover missing outdoor rows for an unfinished calendar list.
 * Recheck authority at delivery on every attempt until the original reply has been saved. */
export async function withOutdoorAgendaWeather(
  cards: Row[],
  deps: {
    agentId: string;
    now: Date;
    read: OutdoorCalendarReader;
    venue?: OutdoorVenueDependencies;
    bookings: () => Promise<BriefingInputs['bookings']>;
  },
): Promise<Row[]> {
  const copy = structuredClone(cards);
  const agendas = copy.filter(
    (card) => card.kind === 'briefing' && card.presentation === 'calendar-agenda',
  );
  const items = agendas.flatMap((card) =>
    rows(card.sections)
      .filter((section) => section.type === 'agenda')
      .flatMap((section) =>
        rows(section.items).map((item) => ({ item, sources: rows(item.sourceVariants) })),
      ),
  );
  const sources = items.flatMap(({ sources }) => sources);
  const scope = agendas[0]?.outdoorForecastRead as
    | { timeMin?: string; timeMax?: string; remainingCalendarIds?: unknown }
    | undefined;
  const outstanding = scope?.remainingCalendarIds;
  const remaining = new Set<string>(
    Array.isArray(outstanding) ? outstanding.filter((id) => typeof id === 'string') : [],
  );
  const calendarIds = new Set(remaining);
  const checked = new Map<string, Row>();
  for (const source of sources) {
    const key = occurrence(source);
    if (!key || typeof source.calendarId !== 'string') continue;
    calendarIds.add(source.calendarId);
    checked.set(key, source);
  }
  if (!calendarIds.size) return cards;
  // The original agenda bounds are checkpointed with the card. A delayed delivery
  // may only narrow that read to the still-upcoming part of the 72-hour horizon.
  const from = calendarSourceInstant(scope?.timeMin ?? '');
  const until = calendarSourceInstant(scope?.timeMax ?? '');
  if (from === undefined || until === undefined) return cards;
  const timeMin = new Date(Math.max(+deps.now, from));
  const timeMax = new Date(Math.min(+deps.now + OUTDOOR_FORECAST_HOURS * 3_600_000, until));
  if (+timeMax <= +timeMin) return cards;
  const markPartial = () => {
    const sections = agendas[0]?.sections;
    if (Array.isArray(sections))
      sections.push({
        type: 'attention',
        title: 'Outdoor forecasts',
        items: [
          {
            title: 'Outdoor calendar coverage is incomplete. Some forecasts could not be checked.',
          },
        ],
      });
    return copy;
  };
  try {
    const read = await deps.read({ agentId: deps.agentId, timeMin, timeMax, calendarIds });
    if (!read) return cards;
    const privacy = calendarDisplayProjection<object>([
      ...sources.map((source) =>
        source.summary === 'Busy' ? { ...source, visibility: 'private' } : source,
      ),
      ...read.events,
    ]);
    const matched = read.events.filter((event) => {
      const key = occurrence(event);
      if (!key) return false;
      const source = checked.get(key);
      if (!source) {
        if (!event.calendarId || !remaining.has(event.calendarId)) return false;
        const interval = calendarSourceInterval({ ...event });
        return interval && interval.start < +timeMax && interval.end > +timeMin;
      }
      return (
        source.summary !== 'Busy' &&
        !privacy.isPrivate(source) &&
        source.status !== 'cancelled' &&
        (!source.location || place(source.location) === place(event.location))
      );
    });
    if (!matched.length) return read.complete ? cards : markPartial();
    const events = visibleOutdoorForecastEvents(
      matched,
      deps.now,
      privacy.isPrivate,
      await deps.bookings(),
    );
    if (events.length) {
      const zone = agendas.find((card) => typeof card.timeZone === 'string')?.timeZone;
      const project = await outdoorForecastNotes(
        events,
        deps.agentId,
        typeof zone === 'string' ? zone : 'UTC',
        deps.venue,
      );
      const { visible, revoked } = await project();
      const notes = new Map(visible.map(({ source, note }) => [occurrence(source), note]));
      const extra = visible.filter(({ source }) => {
        const key = occurrence(source);
        return key && !checked.has(key);
      });
      const sections = agendas[0]?.sections;
      if (extra.length && Array.isArray(sections)) {
        const forecasts = new Map(extra.map(({ event, note }) => [event, note]));
        sections.push({
          type: 'upcoming',
          title: 'Outdoor events from remaining calendar pages',
          items: outdoorForecastRows(
            [...forecasts.keys()],
            forecasts,
            deps.now,
            typeof zone === 'string' ? zone : 'UTC',
          ),
        });
      }
      for (const { item, sources } of items) {
        const evidence = sources.flatMap((source) => notes.get(occurrence(source)) ?? []);
        if (!evidence.length || sources.some((source) => privacy.isPrivate(source))) continue;
        const locations = new Set(sources.map((source) => place(source.location)));
        const starts = new Set(sources.map((source) => time(source.start)));
        const forecast =
          locations.size > 1
            ? 'Event location unconfirmed'
            : starts.size > 1
              ? 'Event time unconfirmed'
              : new Set(evidence).size === 1
                ? evidence[0]
                : undefined;
        if (forecast) item.note = [item.note, forecast].filter(Boolean).join(' · ');
      }
      if (revoked) return markPartial();
    }
    return read.complete ? copy : markPartial();
  } catch {
    return markPartial();
  }
}
