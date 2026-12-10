import { hasSensitiveFact } from '@assistant/persistence';
import type { ModelMessage } from 'ai';
import type { PersonalReadRequest } from './read-intent.js';

const HEALTH =
  /\b(?:health|medical|diagnos(?:is|ed)|prescriptions?|medication|glucose|insulin|lab (?:visit|test|results?|follow[- ]?up)|therapy|therapist|clinic|doctor|surgery|asthma|fertility|oncology)\b/i;
const INTIMATE =
  /\b(?:intimate|sexual\w*|couples? (?:counsel(?:l)?ing|therapy|appointment)|relationship counsel(?:l)?ing|sex|private partner)\b/i;
const FINANCIAL =
  /\b(?:financ(?:es|ial)|bank (?:account|loan|balance|consultation)|debt|mortgage|salary|credit (?:card|balance)|account balance|tax (?:return|appointment)|invoice amount)\b|[$€£¥]\s*\d/i;

const TITLE_FIELDS = ['summary', 'title'] as const;
const PRIVATE_FIELDS = [
  ...TITLE_FIELDS,
  'description',
  'location',
  'calendar',
  'calendarName',
  'organizer',
  'attendees',
  'links',
  'subjectAttribution',
  'sourceVariants',
  'notes',
  'meetingLink',
] as const;
const TIMING_FIELDS = [
  'start',
  'end',
  'allDay',
  'eventId',
  'calendarId',
  'iCalUID',
  'providerExternalIdentifier',
  'recurringEventId',
  'originalStartTime',
  'calendarTimeZone',
  'startTimeZone',
  'endTimeZone',
  'status',
  'blocksTime',
  'ownerParticipation',
  'ownerResponse',
  'calendarPurpose',
] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function hasPrivateCalendarTopic(text: string): boolean {
  return hasSensitiveFact(text) || HEALTH.test(text) || INTIMATE.test(text) || FINANCIAL.test(text);
}

function hasPrivateText(value: unknown): boolean {
  if (typeof value === 'string') return hasPrivateCalendarTopic(value);
  if (Array.isArray(value)) return value.some(hasPrivateText);
  const row = record(value);
  return row !== undefined && Object.values(row).some(hasPrivateText);
}

function identity(event: Record<string, unknown>): string {
  const providerId = event.iCalUID || event.providerExternalIdentifier || event.eventId;
  if (typeof providerId !== 'string' || !providerId) return '';
  return JSON.stringify([
    providerId,
    event.originalStartTime ?? (event.recurringEventId ? event.start : ''),
  ]);
}

function privateEvent(event: Record<string, unknown>): boolean {
  return (
    event.visibility === 'private' ||
    event.visibility === 'confidential' ||
    PRIVATE_FIELDS.some((field) => hasPrivateText(event[field]))
  );
}

function showTime(event: Record<string, unknown>, title = 'Busy'): Record<string, unknown> {
  const projected: Record<string, unknown> = { summary: title, calendar: 'Calendar' };
  for (const key of TIMING_FIELDS) {
    if (event[key] !== undefined) projected[key] = event[key];
  }
  if (event.title !== undefined) projected.title = title;
  return projected;
}

/** Use original identity and timing to protect every copy of a private occurrence. */
export function calendarDisplayProjection<T extends object>(events: readonly T[]) {
  const privateIds = new Set(
    events.flatMap((event) => {
      const row = event as Record<string, unknown>;
      const id = identity(row);
      return id && privateEvent(row) ? [id] : [];
    }),
  );
  const isPrivate = (event: T) => {
    const row = event as Record<string, unknown>;
    return privateEvent(row) || privateIds.has(identity(row));
  };
  return {
    isPrivate,
    display: (event: T): T =>
      isPrivate(event) ? (showTime(event as Record<string, unknown>) as T) : event,
  };
}

export interface CalendarDisclosure {
  ownerText: string;
  namedTime: boolean;
}

export function calendarDisclosureForRead(
  request: PersonalReadRequest | null | undefined,
  ownerText: string,
): CalendarDisclosure | undefined {
  if (
    !request ||
    request.sourceReads ||
    request.calendarEventAnalysis ||
    request.personCalendar ||
    request.weeklyCalendarPlan ||
    request.answerFocus ||
    request.compoundTripDiscovery ||
    request.upcomingFlightDiscovery ||
    request.schoolRead ||
    request.datedSourceRead
  )
    return undefined;
  if (
    request.firstToolName !== 'calendar.list_events' &&
    request.firstToolName !== 'calendar.search_events'
  )
    return undefined;

  const namedTime = /\b(?:when|what time)\b/i.test(ownerText);
  if (
    request.kind !== 'calendar' &&
    !(request.kind === 'calendar_email' && namedTime && /\bcalendar\b/i.test(ownerText))
  )
    return undefined;
  return { ownerText, namedTime };
}

function titleKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function requestedTitle(event: Record<string, unknown>, ownerText: string): string | undefined {
  const source = TITLE_FIELDS.map((key) => event[key]).find(
    (value): value is string => typeof value === 'string',
  );
  const title = source?.split(/[,;\n]|\s+[–—-]\s+/, 1)[0]?.trim();
  if (event.status === 'cancelled' || typeof event.start !== 'string') return undefined;
  const key = title ? titleKey(title) : '';
  const phrase = /\b(?:when|what time) (?:is|does|will) (?:(?:my|the|our) )?(.+)$/.exec(
    titleKey(ownerText),
  )?.[1];
  return key.split(' ').length >= 2 && `${phrase ?? ''} `.startsWith(`${key} `) ? title : undefined;
}

function projectCalendarLabels(value: unknown): unknown {
  if (typeof value === 'string') return hasPrivateText(value) ? 'Calendar' : value;
  if (Array.isArray(value)) return value.map(projectCalendarLabels);
  const row = record(value);
  if (!row) return value;
  return Object.fromEntries(
    Object.entries(row).map(([key, field]) => [
      key,
      ['calendar', 'name', 'candidates', 'reason'].includes(key)
        ? projectCalendarLabels(field)
        : field,
    ]),
  );
}

function projectResult(result: unknown, disclosure: CalendarDisclosure): unknown {
  const payload = record(result);
  if (!payload) return result;
  if (typeof payload.preview === 'string') return { truncated: true };
  if (!Array.isArray(payload.events)) return result;
  const events = (payload.events as unknown[]).flatMap((event) => {
    const row = record(event);
    return row ? [row] : [];
  });
  const projection = calendarDisplayProjection(events);
  const matching =
    disclosure.namedTime &&
    payload.complete === true &&
    !payload.hasMore &&
    !payload.continuation &&
    !payload.nextPageToken &&
    (!Array.isArray(payload.unavailable) || payload.unavailable.length === 0)
      ? events.filter((event) => requestedTitle(event, disclosure.ownerText))
      : [];
  const candidate = matching.length === 1 ? matching[0] : undefined;
  return {
    ...payload,
    ...Object.fromEntries(
      ['calendarsRequested', 'calendarsResolved', 'calendarsSearched', 'unavailable']
        .filter((key) => key in payload)
        .map((key) => [key, projectCalendarLabels(payload[key])]),
    ),
    ...(hasPrivateText(payload.note) ? { note: 'Check calendar coverage for more details.' } : {}),
    events: (candidate && projection.isPrivate(candidate) ? [candidate] : events).map((event) => {
      if (!projection.isPrivate(event)) return event;
      return event === candidate
        ? showTime(event, requestedTitle(event, disclosure.ownerText))
        : projection.display(event);
    }),
  };
}

export function isCalendarDisclosureTool(toolName: string): boolean {
  return /^calendar\.(?:list_events|search_events)$/.test(toolName);
}

export function calendarDisclosureEvidence<T extends { toolName: string; result?: unknown }>(
  row: T,
  disclosure: CalendarDisclosure,
): T {
  if (row.toolName === 'tools.read_result')
    return { ...row, result: { error: 'Use the structured calendar result.' } };
  return isCalendarDisclosureTool(row.toolName)
    ? { ...row, result: projectResult(row.result, disclosure) }
    : row;
}

export function calendarDisclosureWindow(
  window: ModelMessage[],
  disclosure: CalendarDisclosure,
): ModelMessage[] {
  const latestUser = window.findLastIndex((message) => message.role === 'user');
  return window.map((message, index) => {
    if (message.role !== 'tool') return message;
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== 'tool-result' || part.output.type !== 'json') return part;
        const activeDisclosure =
          index < latestUser ? { ...disclosure, namedTime: false } : disclosure;
        return {
          ...part,
          output: {
            ...part.output,
            value: calendarDisclosureEvidence(
              { toolName: part.toolName, result: part.output.value },
              activeDisclosure,
            ).result,
          },
        } as typeof part;
      }),
    };
  });
}
