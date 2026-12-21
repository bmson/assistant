import {
  MORNING_COMMITMENT_SECTION,
  type MorningStackCandidateCounts,
  type NewsBriefingStory,
} from '@assistant/persistence';
import {
  collapseWhitespace,
  ownerDate,
  ownerEventWhen,
  ownerTime,
  truncateAtBoundary,
} from '../owner-text.js';
import type { EventSalience } from '../proactive/calendar-salience.js';
import type { BriefingCalendarEvent, CalendarConflict } from './briefing.js';
import {
  calendarRelationshipNote,
  isCalendarAdvisoryRelationship,
  presentationOccurrenceGroups,
  probableCalendarMatchEvidence,
} from './calendar-relationship.js';
import { hasVerifiedEventStart } from './outdoor-event-weather.js';

/**
 * The daily briefing as sections rather than prose.
 *
 * The briefing used to be one model-phrased text block, which on a phone read
 * as a wall. Every item in it already came from a structured row, so the
 * sections are built here, deterministically, from those rows; the model only
 * writes the one-sentence lead. The same sections render twice: as a
 * `briefing` card for clients that know it, and as bold-labelled markdown
 * lists in the message text for clients that do not.
 *
 * The card includes owner-local text for clients that display these values
 * directly and instant bounds for clients that format the text themselves.
 */

export interface BriefingAgendaItem {
  /** "Today", "Tomorrow", or "Thu, Sep 24". */
  day: string;
  /** A local clock range, a date-aware multi-day range, or "All day". */
  time: string;
  start?: string;
  end?: string;
  title: string;
  location?: string;
  /** Why this event deserves a second look, when it does. */
  flag?: 'conflict' | 'salient';
  note?: string;
}

export interface BriefingListItem {
  title: string;
  /** Occurrence identity for a row backed by a publication receipt. */
  publishedMomentKey?: string;
  commitmentAction?: import('@assistant/persistence').MorningCommitmentRowAction;
  source?: { href: string; label?: 'Open booking email' | 'Open bill email' | 'Review invitation' };
  invitationEmailReply?: import('@assistant/persistence').InvitationEmailReplyAnchor;
  invitationProviderRsvp?: import('@assistant/persistence').InvitationReminder['providerRsvp'];
  birthdaySource?: { calendarId: string; eventId: string; start: string };
  detail?: string;
  /** A short right-aligned tag: an approval code, a date, a count. */
  meta?: string;
}

export type BriefingSection =
  | {
      type: 'news';
      title: string;
      items: (NewsBriefingStory & { detail: string })[];
    }
  | {
      type: 'agenda';
      title: string;
      complete: boolean;
      omittedCount?: number;
      items: BriefingAgendaItem[];
    }
  | {
      type: 'weather';
      title: string;
      location: string;
      temperature: string;
      condition: string;
      symbol?: string;
      range?: string;
      rain?: string;
    }
  | {
      type: 'attention' | 'mail' | 'upcoming' | 'goals' | 'watches';
      title: string;
      items: BriefingListItem[];
    };

export interface BriefingCard {
  kind: 'briefing';
  modelDispatch?: 'briefing-model-not-dispatched-v1';
  householdCalendarLink?: string;
  id: string;
  /** The day the briefing is for, as the owner reads it. */
  date: string;
  timeZone: string;
  lead: string;
  morningStackCount?: number;
  morningStackActivity?: MorningStackCandidateCounts;
  sections: BriefingSection[];
}

const MAX_AGENDA = 10;
const DETAIL_LIMIT = 160;

const tidy = (value: string | null | undefined): string => collapseWhitespace(value ?? '');
const brief = (value: string | null | undefined): string =>
  truncateAtBoundary(tidy(value), DETAIL_LIMIT);

function eventKey(event: BriefingCalendarEvent): string {
  return event.eventId ?? `${event.calendar}|${event.start}|${event.summary}`;
}

function eventTime(event: BriefingCalendarEvent, timeZone: string, now: Date): string {
  if (event.allDay) return 'All day';
  const start = ownerTime(event.start, timeZone);
  if (!event.end) return start;
  // A clock range only reads as one when both ends fall on the same day.
  const sameDay =
    ownerDate(event.start, timeZone, new Date(event.start)) ===
    ownerDate(event.end, timeZone, new Date(event.start));
  return sameDay
    ? `${start} – ${ownerTime(event.end, timeZone)}`
    : ownerEventWhen({ start: event.start, end: event.end }, timeZone, now);
}

/**
 * The owner's calendar day for an event, as a sortable key. Ordering by raw
 * start instant is wrong for all-day events: their date is midnight UTC, which
 * is the previous evening in California, so tomorrow's paycheck sorted ahead of
 * tonight's practice and the brief read "Tomorrow" above "Today". Events keep
 * their incoming order within a day (the sort is stable).
 */
function localDayOrder(event: BriefingCalendarEvent, timeZone: string): string {
  if (!Number.isFinite(Date.parse(event.start))) return '~';
  const day = event.allDay
    ? event.start.slice(0, 10)
    : new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(event.start));
  return day;
}

function eventDay(event: BriefingCalendarEvent, timeZone: string, now: Date): string {
  if (!event.allDay) return ownerDate(event.start, timeZone, now);
  // Compare civil dates in UTC after resolving the owner's current civil day.
  // Noon UTC itself crosses into tomorrow at UTC+12/+13/+14.
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  return ownerDate(`${event.start.slice(0, 10)}T12:00:00Z`, 'UTC', new Date(`${today}T12:00:00Z`));
}

export function outdoorForecastRows(
  events: BriefingCalendarEvent[],
  forecasts: ReadonlyMap<BriefingCalendarEvent, string>,
  now: Date,
  timeZone: string,
) {
  const section = agendaSection({
    events,
    complete: true,
    conflicts: [],
    salient: [],
    outdoorForecasts: forecasts,
    forecastFirst: true,
    timeZone,
    now,
  });
  return section?.type === 'agenda'
    ? section.items.map((item) => ({
        title: item.title,
        detail: [item.day, item.time, item.note, item.location].filter(Boolean).join(' · '),
      }))
    : [];
}

export function agendaSection(input: {
  events: BriefingCalendarEvent[];
  complete: boolean;
  conflicts: CalendarConflict[];
  salient: EventSalience[];
  displayEvent?: (event: BriefingCalendarEvent) => BriefingCalendarEvent;
  outdoorForecasts?: ReadonlyMap<BriefingCalendarEvent, string>;
  forecastFirst?: boolean;
  timeZone: string;
  now: Date;
}): BriefingSection | undefined {
  if (!input.events.length && input.complete) return undefined;
  const displayEvent = input.displayEvent ?? ((event) => event);
  const conflicting = new Set(
    input.conflicts
      .filter((conflict) => !isCalendarAdvisoryRelationship(conflict.relationship))
      .flatMap((conflict) => [...conflict.a, ...conflict.b].map(eventKey)),
  );
  const notes = new Map(
    input.salient.map((scored) => [eventKey(scored.event), tidy(scored.reasons.join('; '))]),
  );
  const groups = presentationOccurrenceGroups(input.events, input.timeZone)
    .map((events) => {
      const ordered = [...events].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
      return { events: ordered, representative: ordered[0] };
    })
    .filter(
      (
        group,
      ): group is { events: BriefingCalendarEvent[]; representative: BriefingCalendarEvent } =>
        group.representative !== undefined,
    );
  const conflictNotes = new Map<string, string>();
  const addConflictNote = (event: BriefingCalendarEvent | undefined, note: string) => {
    if (!event) return;
    const key = eventKey(event);
    if (!conflictNotes.has(key)) conflictNotes.set(key, note);
  };
  for (const { events, representative } of groups) {
    if (
      !events.some((event, index) =>
        events
          .slice(index + 1)
          .some((other) => probableCalendarMatchEvidence(event, other, input.timeZone)),
      )
    )
      continue;
    const sourceTimes = [
      ...new Set(
        events.map(
          (event) =>
            `${tidy(displayEvent(event).calendar) || 'Calendar'} ${ownerTime(event.start, input.timeZone)}${new Set(events.map((source) => Date.parse(source.end))).size > 1 ? `–${ownerTime(event.end, input.timeZone)}` : ''}`,
        ),
      ),
    ];
    const locations = [
      ...new Set(events.map((event) => tidy(displayEvent(event).location)).filter(Boolean)),
    ];
    addConflictNote(
      representative,
      `Likely the same event: ${sourceTimes.join('; ')}${locations.length > 1 ? '; source locations differ' : ''}.`,
    );
  }
  for (const conflict of input.conflicts) {
    if (conflict.relationship === 'possible_duplicate') {
      for (const event of [...conflict.a, ...conflict.b])
        addConflictNote(event, calendarRelationshipNote(conflict.relationship, 'unresolved'));
    }
    if (conflict.relationship === 'compatible_time_roles') {
      addConflictNote(
        conflict.a[0],
        calendarRelationshipNote(conflict.relationship, conflict.attendance ?? 'unresolved'),
      );
    }
  }
  const important = (events: BriefingCalendarEvent[]) =>
    events.some((event) => conflicting.has(eventKey(event)) || notes.has(eventKey(event)));
  const forecastGroup = (events: BriefingCalendarEvent[]) =>
    events.some((event) => input.outdoorForecasts?.has(event));
  const selected = [...groups]
    .sort((a, b) => Number(important(b.events)) - Number(important(a.events)))
    .filter(({ events }, index) => index < MAX_AGENDA || forecastGroup(events))
    .sort(
      (a, b) =>
        localDayOrder(a.representative, input.timeZone).localeCompare(
          localDayOrder(b.representative, input.timeZone),
        ) || input.events.indexOf(a.representative) - input.events.indexOf(b.representative),
    );
  const omittedCount = groups.length - selected.length;
  return {
    type: 'agenda',
    title:
      omittedCount > 0
        ? `Schedule (${selected.length} of ${groups.length} activities)`
        : 'Schedule',
    complete: input.complete,
    ...(omittedCount > 0 ? { omittedCount } : {}),
    items: selected.map(({ events, representative }) => {
      const key = eventKey(representative);
      const display = displayEvent(representative);
      const note =
        conflictNotes.get(key) ?? events.map((event) => notes.get(eventKey(event))).find(Boolean);
      const flag = events.some((event) => conflicting.has(eventKey(event)))
        ? 'conflict'
        : note
          ? 'salient'
          : undefined;
      const end = events.reduce(
        (latest, event) => (Date.parse(event.end) > Date.parse(latest) ? event.end : latest),
        representative.end,
      );
      const forecastNote = forecastGroup(events)
        ? events.some((event) => tidy(event.location) !== tidy(representative.location))
          ? 'Event location unconfirmed'
          : events.some(
                (event) =>
                  event.allDay !== representative.allDay ||
                  (event.allDay
                    ? event.start !== representative.start
                    : Date.parse(event.start) !== Date.parse(representative.start)),
              )
            ? 'Event time unconfirmed'
            : events.map((event) => input.outdoorForecasts?.get(event)).find(Boolean)
        : undefined;
      const calendarNote = note ? truncateAtBoundary(note, DETAIL_LIMIT) : undefined;
      const details = (
        input.forecastFirst ? [forecastNote, calendarNote] : [calendarNote, forecastNote]
      )
        .filter(Boolean)
        .join(' · ');
      const timeUnconfirmed =
        !representative.allDay &&
        forecastNote !== undefined &&
        !hasVerifiedEventStart(representative);
      return {
        day: timeUnconfirmed
          ? 'Date unconfirmed'
          : eventDay(representative, input.timeZone, input.now),
        time: timeUnconfirmed
          ? 'Time unconfirmed'
          : eventTime({ ...representative, end }, input.timeZone, input.now),
        ...(!representative.allDay && !timeUnconfirmed ? { start: representative.start, end } : {}),
        title: tidy(display.summary) || 'Untitled event',
        ...(display.location ? { location: tidy(display.location) } : {}),
        ...(flag ? { flag } : {}),
        ...(details ? { note: details } : {}),
      };
    }),
  };
}

/** The ambient weather card, reduced to one glanceable line for the briefing. */
export function weatherSection(
  card: Record<string, unknown> | undefined,
): BriefingSection | undefined {
  if (card?.kind !== 'weather') return undefined;
  const temperature = typeof card.temperature === 'string' ? card.temperature : '';
  const condition = typeof card.condition === 'string' ? card.condition : '';
  if (!temperature || !condition) return undefined;
  const current = (card.current ?? {}) as Record<string, unknown>;
  const low = typeof current.lowC === 'number' ? current.lowC : undefined;
  const high = typeof current.highC === 'number' ? current.highC : undefined;
  const rain = typeof current.precipPct === 'number' ? current.precipPct : undefined;
  return {
    type: 'weather',
    title: 'Weather',
    location: typeof card.location === 'string' ? card.location : '',
    temperature,
    condition,
    ...(typeof card.symbol === 'string' ? { symbol: card.symbol } : {}),
    ...(low !== undefined && high !== undefined ? { range: `${low}–${high}°C` } : {}),
    // Only a chance worth planning around earns a mention.
    ...(rain !== undefined && rain >= 30 ? { rain: `${rain}% chance of rain` } : {}),
  };
}

export function listSection(
  type: 'attention' | 'mail' | 'upcoming' | 'goals' | 'watches',
  title: string,
  items: BriefingListItem[],
): BriefingSection | undefined {
  const kept = items
    .map((item) => ({
      title: tidy(item.title),
      ...(item.detail && tidy(item.detail) ? { detail: brief(item.detail) } : {}),
      ...(item.meta && tidy(item.meta) ? { meta: tidy(item.meta) } : {}),
      ...(item.source ? { source: item.source } : {}),
      ...(item.birthdaySource ? { birthdaySource: item.birthdaySource } : {}),
      ...(item.commitmentAction ? { commitmentAction: item.commitmentAction } : {}),
      ...(item.publishedMomentKey ? { publishedMomentKey: item.publishedMomentKey } : {}),
    }))
    .filter((item) => item.title);
  return kept.length ? { type, title, items: kept } : undefined;
}

/**
 * The same briefing as markdown: the lead, then one bold label per section
 * followed by its list. It is the message text, so it is also what an older
 * client, a search, and the model's own history see.
 */
export function briefingMarkdown(lead: string, sections: BriefingSection[]): string {
  const blocks = [lead.trim()];
  for (const section of sections) {
    // Feed content is view-only. Persist it in card parts, outside model history.
    if (section.type === 'news') continue;
    if (section.type === 'weather') {
      const reading = [
        `${section.temperature}, ${section.condition.toLowerCase()}`,
        section.range,
        section.rain,
      ]
        .filter(Boolean)
        .join(' · ');
      blocks.push(
        `**${section.title}**\n- ${reading}${section.location ? ` — ${section.location}` : ''}`,
      );
      continue;
    }
    if (section.type === 'agenda') {
      const days: string[] = [];
      for (const item of section.items) if (!days.includes(item.day)) days.push(item.day);
      for (const day of days) {
        const rows = section.items
          .filter((item) => item.day === day)
          .map((item) =>
            [
              `- **${item.time}** — ${item.title}`,
              item.location ? ` — ${item.location}` : '',
              item.note ? ` · ${item.note}` : '',
            ].join(''),
          );
        blocks.push(`**${day}**\n${rows.join('\n')}`);
      }
      if (!section.complete)
        blocks.push('Some calendars could not be read, so this may be incomplete.');
      if (section.omittedCount)
        blocks.push(
          `${section.omittedCount} other calendar activities are omitted from this briefing preview.`,
        );
      continue;
    }
    // Keep the wire labels clients use to find actions. Readers of the plain
    // text only need the label once, above the group of related rows.
    const commitments =
      section.type === 'attention' && section.title === MORNING_COMMITMENT_SECTION;
    const rows: string[] = [];
    const suggestions: string[] = [];
    for (const item of section.items) {
      const suggestion =
        section.type === 'attention' && section.title === 'Needs you' && item.meta === 'Suggestion';
      const prefix = item.meta && !commitments && !suggestion ? `**${item.meta}** — ` : '';
      const detail = item.detail ? ` — ${item.detail}` : '';
      const source = item.source?.href ? ` · [Open source message](${item.source.href})` : '';
      (suggestion ? suggestions : rows).push(`- ${prefix}${item.title}${detail}${source}`);
    }
    if (rows.length)
      blocks.push(`**${commitments ? 'Open commitments' : section.title}**\n${rows.join('\n')}`);
    if (suggestions.length) blocks.push(`**Suggestions**\n${suggestions.join('\n')}`);
  }
  return blocks.filter(Boolean).join('\n\n');
}
