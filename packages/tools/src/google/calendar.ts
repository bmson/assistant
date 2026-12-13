import { createHash, randomBytes } from 'node:crypto';
import {
  type CalendarDigestOccurrence,
  type CalendarOwnerParticipation,
  type CalendarOwnerParticipationStatus,
  type CalendarPurpose,
  type CalendarRosterContact,
  calendarEventMatchEvidence,
  calendarSourceSubject,
  type HouseholdCalendarSettings,
  isOnCallCalendarPurpose,
  type PhoneCalendarCache,
  type PhoneCalendarSnapshot,
  phoneCalendarCoverage,
  probablePhoneCalendarDuplicate,
  readPhoneCalendars,
  resolveCalendarUsualDriver,
  sameCalendarOccurrence,
  selectHouseholdCalendarSources,
} from '@assistant/persistence';
import { z } from 'zod';
import type { ToolRegistry } from '../registry.js';
import type { AssistantTool, ToolFlags } from '../types.js';
import { GoogleApiError, GoogleClient } from './client.js';

const CAL = 'https://www.googleapis.com/calendar/v3';

/**
 * How many calendars a single read will fan out across. A Google account
 * typically carries a handful, but subscribed holiday/birthday calendars can
 * push the list up, and every extra calendar is another HTTP round trip.
 */
const MAX_CALENDAR_FANOUT = 50;
const MAX_CALENDAR_ROSTER_PAGES = 10;
const MAX_CALENDAR_CURSOR_BYTES = 2_000_000;
const MAX_EVENT_PAGES_PER_CALENDAR_PER_CALL = 20;

export async function assertBookingCurrent(
  ctx: Parameters<AssistantTool['execute']>[1],
): Promise<void> {
  if (!ctx.bookingOccurrence) return;
  if (!ctx.assertBookingOccurrenceCurrent || !(await ctx.assertBookingOccurrenceCurrent())) {
    throw new Error(
      'This booking changed after the suggestion was accepted. Review the latest email before changing the calendar.',
    );
  }
}

async function cancelBoundBooking(
  deps: CalendarToolDeps,
  args: { eventId: string; ownerOnly?: boolean },
  ctx: Parameters<AssistantTool['execute']>[1],
): Promise<{ cancelled: string }> {
  const booking = ctx.bookingOccurrence;
  if (
    booking?.operation !== 'cancel_existing' ||
    !booking.calendarEventId ||
    !booking.bookingIdentity ||
    args.eventId !== booking.calendarEventId
  )
    throw new Error('This cancellation is not bound to the exact approved booking event.');
  await assertBookingCurrent(ctx);
  const event = await deps.client.api<CalendarEventSnapshot>(
    `${CAL}/calendars/primary/events/${encodeURIComponent(booking.calendarEventId)}?fields=id,etag,status,summary,description,attendees`,
  );
  if (
    event.id !== booking.calendarEventId ||
    event.status === 'cancelled' ||
    !hasExactBookingMarker(
      `${event.summary ?? ''}\n${event.description ?? ''}`,
      booking.bookingIdentity,
    )
  )
    throw new Error(
      'The calendar event no longer matches this cancelled booking. Review it before making a change.',
    );
  const attendees = event.attendees ?? [];
  if (args.ownerOnly && attendees.length > 0) {
    throw new Error(
      `Cannot cancel event ${args.eventId} as owner-only: it has ${attendees.length} attendee(s) who would be notified. Retry without ownerOnly so the owner can approve it.`,
    );
  }
  const etag = requireEventEtag(event, args.eventId);
  // Recheck after the provider read so reinstatement during that read cannot
  // authorize deletion of a now-current booking.
  await assertBookingCurrent(ctx);
  await deps.client.api(
    `${CAL}/calendars/primary/events/${encodeURIComponent(args.eventId)}?sendUpdates=${args.ownerOnly ? 'none' : 'all'}`,
    { method: 'DELETE', headers: { 'If-Match': etag } },
  );
  return { cancelled: args.eventId };
}

/** freeBusy accepts at most 50 items per request. */
const MAX_FREEBUSY_ITEMS = 50;

export interface CalendarToolDeps {
  client: GoogleClient;
  botEmail: string;
  ownerEmail: string;
  /** iPhone RSVP identity stays tied to the installation owner across Google account selection. */
  phoneOwnerEmail?: string;
  googleAvailable?: boolean;
  household?: {
    settings: HouseholdCalendarSettings;
    connectionId?: string;
    contacts(): Promise<CalendarRosterContact[]>;
  };
  /** Only data whose provider proves ownership may enter an unscoped legacy read. */
  verifiedOwnedOnly?: boolean;
  phoneCalendars?: (agentId: string) => Promise<PhoneCalendarSnapshot | null>;
}

interface CalendarEntry {
  id: string;
  name: string;
  primary: boolean;
  dataOwner?: string;
  accessRole: string;
  timeZone?: string;
  purpose?: CalendarPurpose;
}

interface RawEvent {
  visibility?: string;
  id: string;
  iCalUID?: string;
  providerExternalIdentifier?: string;
  recurringEventId?: string;
  originalStartTime?: { dateTime?: string; date?: string };
  /** 'confirmed' | 'tentative' | 'cancelled'. Not every provider populates it. */
  status?: string;
  transparency?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  hangoutLink?: string;
  organizer?: { email?: string; displayName?: string };
  conferenceData?: {
    entryPoints?: Array<{ entryPointType?: string; uri?: string; label?: string }>;
  };
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  attendees?: Array<{
    email: string;
    displayName?: string;
    responseStatus?: string;
    self?: boolean;
  }>;
}

function phoneRoster(snapshot: PhoneCalendarSnapshot | null): CalendarEntry[] {
  return (
    snapshot?.calendars.map((calendar) => ({
      id: `iphone:${calendar.id}`,
      name: `${calendar.name} (iPhone)`,
      primary: false,
      accessRole: 'reader',
      ...(calendar.timeZone ? { timeZone: calendar.timeZone } : {}),
      purpose: calendar.purpose ?? 'unspecified',
    })) ?? []
  );
}

function phoneEvents(
  snapshot: PhoneCalendarSnapshot,
  calendar: CalendarEntry,
  query: string,
  ownerEmail: string,
) {
  const params = new URL(query).searchParams;
  const min = params.get('timeMin');
  const max = params.get('timeMax');
  const q = params.get('q')?.toLocaleLowerCase();
  const overlapsUnknownAllDaySourceDate = (event: PhoneCalendarSnapshot['events'][number]) => {
    if (!event.allDay || event.calendarTimeZone || calendar.timeZone) return false;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(event.start) || !/^\d{4}-\d{2}-\d{2}$/.test(event.end))
      return true;
    const minDay = min?.slice(0, 10);
    const maxDay = max?.slice(0, 10);
    return (!minDay || event.end > minDay) && (!maxDay || event.start < maxDay);
  };
  const events = snapshot.events
    .filter(
      (event) =>
        `iphone:${event.calendarId}` === calendar.id &&
        (overlapsUnknownAllDaySourceDate(event) ||
          !min ||
          startedAt({
            start: event.end,
            startTimeZone: event.calendarTimeZone ?? calendar.timeZone,
          }) > Date.parse(min)) &&
        (overlapsUnknownAllDaySourceDate(event) ||
          !max ||
          startedAt({
            start: event.start,
            startTimeZone: event.calendarTimeZone ?? calendar.timeZone,
          }) < Date.parse(max)) &&
        (!q || `${event.summary} ${event.location}`.toLocaleLowerCase().includes(q)),
    )
    .map((event) => ({
      ...normalizeEvent(
        {
          id: event.eventId,
          iCalUID: event.iCalUID,
          providerExternalIdentifier: event.providerExternalIdentifier,
          status: event.status,
          ...(event.originalStartTime
            ? {
                originalStartTime: event.allDay
                  ? { date: event.originalStartTime }
                  : { dateTime: event.originalStartTime },
              }
            : {}),
          summary: event.summary,
          location: event.location,
          start: event.allDay
            ? { date: event.start, timeZone: event.calendarTimeZone ?? calendar.timeZone }
            : { dateTime: event.start, timeZone: event.calendarTimeZone ?? calendar.timeZone },
          end: event.allDay ? { date: event.end } : { dateTime: event.end },
          transparency: event.blocksTime ? 'opaque' : 'transparent',
        },
        calendar,
      ),
      ownerResponse: event.ownerResponse,
      ownerParticipation: phoneOwnerParticipation(event, ownerEmail),
      calendarPurpose: calendar.purpose ?? 'unspecified',
    }));
  events.sort((left, right) => startedAt(left) - startedAt(right));
  const offsetText = params.get('pageToken') ?? '0';
  if (!/^\d+$/.test(offsetText)) throw new Error('Invalid iPhone calendar page token');
  const offset = Number(offsetText);
  const count = Number(params.get('maxResults'));
  return {
    events: events.slice(offset, offset + count),
    nextPageToken: offset + count < events.length ? String(offset + count) : undefined,
  };
}

function phoneOwnerParticipation(
  event: PhoneCalendarSnapshot['events'][number],
  ownerEmail: string,
): CalendarOwnerParticipation {
  const configuredOwner = ownerEmail.trim().toLocaleLowerCase();
  const participantEmail = event.ownerParticipant?.email.trim().toLocaleLowerCase();
  return configuredOwner && participantEmail === configuredOwner
    ? {
        status: normalizeParticipationStatus(event.ownerParticipant?.responseStatus),
        identityVerified: true,
        basis: 'attendee-email',
      }
    : { status: 'unknown', identityVerified: false, basis: 'unverified' };
}

function unavailablePhoneSources(
  snapshot: PhoneCalendarSnapshot,
  coverage: ReturnType<typeof phoneCalendarCoverage>,
) {
  const names = new Map(phoneRoster(snapshot).map((calendar) => [calendar.id, calendar.name]));
  const unavailable = (coverage.sources ?? [])
    .filter((source) => source.status !== 'available' || !source.complete)
    .map((source) => ({
      calendar: names.get(`iphone:${source.calendarId}`) ?? `${source.calendarId} (iPhone)`,
      reason:
        source.reason ??
        (source.status === 'available'
          ? 'The iPhone calendar source returned incomplete coverage.'
          : `The iPhone calendar source is ${source.status}.`),
    }));
  if (!coverage.complete && unavailable.length === 0 && coverage.note) {
    return [{ calendar: 'iPhone calendars', reason: coverage.note }];
  }
  return unavailable;
}

function urlsIn(text: string): string[] {
  return (text.match(/https?:\/\/[^\s<>'"`]+/gi) ?? []).map((url) =>
    url.replace(/[.,;:!?)\]]+$/, ''),
  );
}

function isVideoConferenceURL(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return ['zoom.us', 'meet.google.com', 'teams.microsoft.com', 'webex.com'].some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    );
  } catch {
    return false;
  }
}

/** Only expose provider links that identify the selected event. */
function isSpecificCalendarURL(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return false;
    const path = parsed.pathname.toLowerCase();
    const query = parsed.search.toLowerCase();
    return path.includes('/event') || query.includes('eid=') || query.includes('eventid=');
  } catch {
    return false;
  }
}

function register<S extends z.ZodType, Out>(
  registry: ToolRegistry,
  tool: AssistantTool<S, Out>,
  flags: ToolFlags = {},
) {
  registry.register(tool as unknown as AssistantTool, flags);
}

/**
 * Every calendar this account can read — its own plus any the owner (or anyone
 * else) has shared with it. `calendar.readonly` already covers shared
 * calendars; before this the tools only ever addressed `calendars/primary`, so
 * a calendar shared with the bot was invisible no matter how it was shared.
 */
interface CalendarRoster {
  excluded?: boolean;
  calendars: CalendarEntry[];
  /** Provider page left unread when the bounded roster walk reaches its limit. */
  nextPageToken?: string;
}

async function fetchCalendarPage(
  client: GoogleClient,
  pageToken?: string,
  minAccessRole = 'reader',
): Promise<CalendarRoster> {
  const params = new URLSearchParams({
    minAccessRole,
    maxResults: '250',
    showDeleted: 'false',
  });
  if (pageToken) params.set('pageToken', pageToken);
  const res = await client.api<{
    items?: Array<{
      id?: string;
      summary?: string;
      summaryOverride?: string;
      primary?: boolean;
      dataOwner?: string;
      accessRole?: string;
      timeZone?: string;
      deleted?: boolean;
    }>;
    nextPageToken?: string;
  }>(`${CAL}/users/me/calendarList?${params.toString()}`);
  return {
    calendars: (res.items ?? [])
      .filter((c): c is typeof c & { id: string } => Boolean(c.id) && c.deleted !== true)
      .map((c) => ({
        id: c.id,
        name: c.summaryOverride || c.summary || c.id,
        primary: c.primary === true,
        ...(typeof c.dataOwner === 'string' ? { dataOwner: c.dataOwner } : {}),
        accessRole: c.accessRole ?? (minAccessRole === 'reader' ? 'reader' : 'unknown'),
        ...(c.timeZone ? { timeZone: c.timeZone } : {}),
      })),
    ...(res.nextPageToken ? { nextPageToken: res.nextPageToken } : {}),
  };
}

/** Include free/busy-only calendars in setup without changing the normal read roster. */
export async function fetchHouseholdCalendarRoster(client: GoogleClient) {
  const { calendars, nextPageToken } = await fetchCalendarPage(client, undefined, 'freeBusyReader');
  const visible = calendars.filter(({ id }) => id.length <= 512);
  const distinct = new Map(visible.map((entry) => [entry.id, entry]));
  return {
    calendars: [...distinct.values()].slice(0, 50),
    complete: !nextPageToken && distinct.size === calendars.length && distinct.size <= 50,
  };
}

export async function fetchHouseholdCalendarDetails(
  client: GoogleClient,
  calendar: Pick<CalendarEntry, 'id' | 'name' | 'accessRole' | 'timeZone'>,
  window: { timeMin: string; timeMax: string },
  includeAttendees = false,
  preserveCivilDates = false,
) {
  const params = new URLSearchParams({
    ...window,
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: '100',
    fields: `nextPageToken,items(id,summary,start,end,status${includeAttendees ? ',attendees(email)' : ''})`,
  });
  const page = await client.api<{ items?: RawEvent[]; nextPageToken?: string }>(
    `${CAL}/calendars/${encodeURIComponent(calendar.id)}/events?${params}`,
  );
  const events = (page.items ?? []).filter(({ status }) => status !== 'cancelled');
  const rows = events.flatMap((raw) => {
    const event = normalizeEvent(raw, { ...calendar, primary: false });
    const start =
      preserveCivilDates && event.allDay
        ? raw.start?.date
        : dateFor(raw.start, event.start, event.startTimeZone);
    const end =
      preserveCivilDates && event.allDay
        ? raw.end?.date
        : dateFor(raw.end, event.end, raw.end?.timeZone ?? event.startTimeZone);
    if (!raw.id || !start || !end || start >= end) return [];
    return [
      {
        id: JSON.stringify([calendar.id, raw.id]),
        title: raw.summary?.trim() || 'Untitled event',
        calendar: calendar.name,
        start,
        end,
        allDay: event.allDay,
        ...(includeAttendees
          ? { attendeeEmails: event.attendeeDetails.map(({ email }) => email) }
          : {}),
      },
    ];
  });
  return { rows, complete: !page.nextPageToken && rows.length === events.length };
}

/** Metadata only. This request never reads an unverified source's events. */
export async function fetchOutdoorCalendarSource(
  client: GoogleClient,
  calendarId: string,
  signal: AbortSignal,
) {
  const fields = new URLSearchParams({
    fields: 'id,summary,primary,dataOwner,accessRole,timeZone,deleted',
  });
  return client.api<{
    id?: string;
    summary?: string;
    primary?: boolean;
    dataOwner?: string;
    accessRole?: string;
    timeZone?: string;
    deleted?: boolean;
  }>(`${CAL}/users/me/calendarList/${encodeURIComponent(calendarId)}?${fields}`, { signal });
}

export async function fetchOutdoorCalendarPage(
  client: GoogleClient,
  calendar: Pick<CalendarEntry, 'id' | 'name' | 'accessRole' | 'timeZone'>,
  input: { timeMin: Date; timeMax: Date; pageToken?: string; signal: AbortSignal },
) {
  const params = new URLSearchParams({
    timeMin: input.timeMin.toISOString(),
    timeMax: input.timeMax.toISOString(),
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: '50',
    fields:
      'nextPageToken,items(id,summary,start,end,status,visibility,location,description,iCalUID,recurringEventId,originalStartTime)',
  });
  if (input.pageToken) params.set('pageToken', input.pageToken);
  const page = await client.api<{
    items?: Array<RawEvent & { visibility?: string }>;
    nextPageToken?: string;
  }>(`${CAL}/calendars/${encodeURIComponent(calendar.id)}/events?${params}`, {
    signal: input.signal,
  });
  return {
    nextPageToken: page.nextPageToken,
    events: (page.items ?? [])
      .filter((event) => event.id && event.status !== 'cancelled')
      .map((raw) => {
        const event = normalizeEvent(raw, { ...calendar, primary: false });
        // Carry the identity of a private occurrence so its other copies stay
        // private too. No title, venue or description from it leaves this read.
        const hidden = raw.visibility === 'private' || raw.visibility === 'confidential';
        return {
          summary: hidden ? 'Busy' : event.summary,
          ...(hidden ? { visibility: raw.visibility } : {}),
          start: event.start,
          end: event.end,
          calendar: event.calendar,
          allDay: event.allDay,
          status: event.status,
          eventId: event.eventId,
          calendarId: event.calendarId,
          iCalUID: event.iCalUID,
          recurringEventId: event.recurringEventId,
          originalStartTime: event.originalStartTime,
          calendarTimeZone: event.calendarTimeZone,
          location: hidden ? undefined : event.location,
          description: hidden ? undefined : event.description,
        };
      }),
  };
}

type CalendarDigestProviderEvent = RawEvent & {
  updated?: string;
  etag?: string;
  visibility?: string;
};

const DIGEST_EVENT_FIELDS =
  'id,updated,etag,summary,start,end,status,visibility,location,recurringEventId,originalStartTime';

function calendarDigestOccurrence(
  raw: CalendarDigestProviderEvent,
  sourceId: string,
  calendarId: string,
  zone?: string,
): CalendarDigestOccurrence | null {
  const updatedAt = Date.parse(raw.updated ?? '');
  if (!raw.id || !raw.etag || !Number.isFinite(updatedAt)) return null;
  const original = dateFor(
    raw.originalStartTime,
    raw.originalStartTime?.dateTime ?? raw.originalStartTime?.date ?? '',
    zone,
  );
  const occurrenceId =
    raw.recurringEventId && original ? JSON.stringify([raw.recurringEventId, original]) : raw.id;
  const base = {
    sourceId,
    calendarId,
    occurrenceId,
    providerEventId: raw.id,
    revision: raw.etag,
    updatedAt,
  };
  if (raw.visibility === 'private' || raw.visibility === 'confidential')
    return { ...base, event: null, redacted: true };
  if (raw.status === 'cancelled') return { ...base, event: null };
  const start = dateFor(
    raw.start,
    raw.start?.dateTime ?? raw.start?.date ?? '',
    raw.start?.timeZone ?? zone,
  );
  const end = dateFor(raw.end, raw.end?.dateTime ?? raw.end?.date ?? '', raw.end?.timeZone ?? zone);
  if (!start || !end || start >= end) return null;
  return {
    ...base,
    event: {
      title: raw.summary?.trim().slice(0, 160) || 'Untitled event',
      start,
      end,
      location: raw.location?.trim().slice(0, 240) || null,
    },
  };
}

/** A single selected source. Its verified roster entry gates every event read. */
export async function readCalendarDigestSource(
  client: GoogleClient,
  input: {
    sourceId: string;
    ownerEmail: string;
    calendarId: string;
    timeMin: Date;
    timeMax: Date;
    previous: readonly CalendarDigestOccurrence[];
    signal: AbortSignal;
  },
): Promise<{
  authorized: boolean;
  complete: boolean;
  observations: CalendarDigestOccurrence[];
  positiveObservations: CalendarDigestOccurrence[];
}> {
  const { calendarId, signal } = input;
  const isAuthorized = async () => {
    if (calendarId === 'primary' || calendarId === '.' || calendarId === '..') return null;
    try {
      const calendar = await client.api<{
        id?: string;
        deleted?: boolean;
        accessRole?: string;
        primary?: boolean;
        dataOwner?: string;
        timeZone?: string;
      }>(
        `${CAL}/users/me/calendarList/${encodeURIComponent(calendarId)}?fields=id,deleted,accessRole,primary,dataOwner,timeZone`,
        { signal },
      );
      return calendar.id === calendarId &&
        calendar.deleted !== true &&
        hasVerifiedCalendarOwner(calendar, input.ownerEmail)
        ? calendar
        : null;
    } catch (error) {
      if (error instanceof GoogleApiError && [404, 410].includes(error.status)) return null;
      throw error;
    }
  };
  const calendar = await isAuthorized();
  if (!calendar)
    return { authorized: false, complete: false, observations: [], positiveObservations: [] };

  const endpoint = `${CAL}/calendars/${encodeURIComponent(calendarId)}/events`;
  const observations: CalendarDigestOccurrence[] = [];
  const positiveObservations: CalendarDigestOccurrence[] = [];
  const observe = (row: CalendarDigestOccurrence, status: string | undefined) => {
    observations.push(row);
    if (!row.redacted && (status === 'confirmed' || status === 'cancelled'))
      positiveObservations.push(row);
  };
  const observedIds = new Set<string>();
  const knownOccurrences = new Map(
    input.previous
      .filter((row) => row.calendarId === calendarId && row.sourceId === input.sourceId)
      .map((row) => [row.providerEventId, row.occurrenceId]),
  );
  const params = new URLSearchParams({
    timeMin: input.timeMin.toISOString(),
    // Google treats timeMax as exclusive. Its API ignores fractional seconds.
    timeMax: new Date(input.timeMax.getTime() + 1000).toISOString(),
    singleEvents: 'true',
    showDeleted: 'true',
    orderBy: 'startTime',
    maxResults: '50',
    fields: `nextPageToken,items(${DIGEST_EVENT_FIELDS})`,
  });
  let complete = true;
  const accept = (raw: CalendarDigestProviderEvent) => {
    const row = calendarDigestOccurrence(raw, input.sourceId, calendarId, calendar.timeZone);
    if (!row) {
      complete = false;
      return;
    }
    observedIds.add(raw.id);
    // A cancellation stub may omit recurrence metadata.
    const occurrenceId = knownOccurrences.get(raw.id) ?? row.occurrenceId;
    observe({ ...row, occurrenceId }, raw.status);
  };
  for (let pageNumber = 0; pageNumber < MAX_EVENT_PAGES_PER_CALENDAR_PER_CALL; pageNumber++) {
    const page = await client.api<{
      items?: CalendarDigestProviderEvent[];
      nextPageToken?: string;
    }>(`${endpoint}?${params}`, { signal });
    for (const raw of page.items ?? []) accept(raw);
    if (!page.nextPageToken) break;
    params.set('pageToken', page.nextPageToken);
    if (pageNumber === MAX_EVENT_PAGES_PER_CALENDAR_PER_CALL - 1) complete = false;
  }

  // A moved occurrence may fall outside the list window. An absent point read
  // supplies no evidence of cancellation.
  const missing = input.previous.filter(
    (row) =>
      row.calendarId === calendarId &&
      row.sourceId === input.sourceId &&
      row.event &&
      Date.parse(row.event.start) >= input.timeMin.getTime() &&
      Date.parse(row.event.start) <= input.timeMax.getTime() &&
      !observedIds.has(row.providerEventId),
  );
  if (missing.length > 50) complete = false;
  for (const row of missing.slice(0, 50)) {
    if (signal.aborted) {
      complete = false;
      break;
    }
    if (row.providerEventId === '.' || row.providerEventId === '..') {
      complete = false;
      continue;
    }
    const query = new URLSearchParams({ fields: DIGEST_EVENT_FIELDS });
    try {
      const raw = await client.api<CalendarDigestProviderEvent>(
        `${endpoint}/${encodeURIComponent(row.providerEventId)}?${query}`,
        { signal },
      );
      if (raw.id === row.providerEventId) {
        // Cancellation stubs may omit recurrence metadata. The exact point
        // read still binds the tombstone to the previously verified occurrence.
        const observed = calendarDigestOccurrence(
          raw,
          input.sourceId,
          calendarId,
          calendar.timeZone,
        );
        if (observed) observe({ ...observed, occurrenceId: row.occurrenceId }, raw.status);
        else complete = false;
      } else complete = false;
    } catch {
      complete = false;
    }
  }

  if (!(await isAuthorized()))
    return { authorized: false, complete: false, observations: [], positiveObservations: [] };
  return { authorized: true, complete, observations, positiveObservations };
}

function dateFor(raw: RawEvent['start'], value: string, timeZone?: string) {
  const ms = startedAt({
    start: raw?.date && !raw.dateTime ? `${raw.date}T00:00:00` : value,
    startTimeZone: timeZone,
  });
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export async function fetchHouseholdCalendarBusy(
  client: GoogleClient,
  calendars: Array<Pick<CalendarEntry, 'id' | 'name'>>,
  window: { timeMin: string; timeMax: string },
  beforeRequest?: () => Promise<void>,
) {
  const response = await client.api<{
    calendars?: Record<
      string,
      { busy?: Array<{ start: string; end: string }>; errors?: unknown[] }
    >;
  }>(
    `${CAL}/freeBusy`,
    {
      method: 'POST',
      body: JSON.stringify({ ...window, items: calendars.map(({ id }) => ({ id })) }),
    },
    beforeRequest,
  );
  let complete = true;
  const rows = calendars.flatMap(({ id, name }) => {
    const result = response.calendars?.[id];
    if (
      !Array.isArray(result?.busy) ||
      (result.errors !== undefined && (!Array.isArray(result.errors) || result.errors.length > 0))
    ) {
      complete = false;
      return [];
    }
    return result.busy.flatMap((slot) => {
      if (!slot || typeof slot.start !== 'string' || typeof slot.end !== 'string') {
        complete = false;
        return [];
      }
      const start = startedAt({ start: slot.start });
      const end = startedAt({ start: slot.end });
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
        complete = false;
        return [];
      }
      return [
        {
          id: JSON.stringify([id, start, end]),
          title: 'Busy',
          calendar: name,
          start: new Date(start).toISOString(),
          end: new Date(end).toISOString(),
          allDay: false,
        },
      ];
    });
  });
  return { rows, complete };
}

async function fetchCalendars(client: GoogleClient): Promise<CalendarRoster> {
  const calendars: CalendarEntry[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  while (pages < MAX_CALENDAR_ROSTER_PAGES) {
    const res = await fetchCalendarPage(client, pageToken);
    calendars.push(...res.calendars);
    pages += 1;
    pageToken = res.nextPageToken;
    if (!pageToken) break;
  }
  return { calendars, ...(pageToken ? { nextPageToken: pageToken } : {}) };
}

function hasVerifiedCalendarOwner(
  calendar: { accessRole?: string; dataOwner?: string; primary?: boolean },
  email: string,
): boolean {
  return (
    calendar.accessRole === 'owner' &&
    !!email &&
    (calendar.dataOwner
      ? calendar.dataOwner.toLowerCase() === email.toLowerCase()
      : calendar.primary === true)
  );
}

function restrictCalendarRoster(roster: CalendarRoster, deps: CalendarToolDeps): CalendarRoster {
  if (!deps.verifiedOwnedOnly) return roster;
  const account = deps.botEmail || deps.ownerEmail;
  const calendars = roster.calendars.filter((calendar) =>
    hasVerifiedCalendarOwner(calendar, account),
  );
  return { ...roster, calendars, excluded: roster.calendars.length !== calendars.length };
}

export async function isVerifiedOwnedGoogleCalendar(
  client: GoogleClient,
  email: string,
  calendarId: string,
  signal?: AbortSignal,
) {
  if (calendarId === '.' || calendarId === '..') return false;
  const calendar = await client.api<{
    id?: string;
    deleted?: boolean;
    accessRole?: string;
    primary?: boolean;
    dataOwner?: string;
  }>(
    `${CAL}/users/me/calendarList/${encodeURIComponent(calendarId)}?fields=id,deleted,accessRole,primary,dataOwner`,
    { signal },
  );
  return (
    calendar.id === calendarId &&
    calendar.deleted !== true &&
    hasVerifiedCalendarOwner(calendar, email)
  );
}

async function assertVerifiedCalendarSource(deps: CalendarToolDeps, id: string) {
  if (
    deps.verifiedOwnedOnly &&
    !(await isVerifiedOwnedGoogleCalendar(deps.client, deps.botEmail || deps.ownerEmail, id))
  )
    throw new Error('Calendar source authority is unavailable.');
}

function localDateTimeInZone(value: string, timeZone: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/.exec(
    value,
  );
  if (!match) return Number.NaN;
  const [, year, month, day, hour = '0', minute = '0', second = '0', fraction = '0'] = match;
  const parts = {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour: Number(hour),
    minute: Number(minute),
    second: Number(second),
    millisecond: Number(fraction.padEnd(3, '0')),
  };
  if (
    parts.month < 1 ||
    parts.month > 12 ||
    parts.day < 1 ||
    parts.hour > 23 ||
    parts.minute > 59 ||
    parts.second > 59
  )
    return Number.NaN;
  const target = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.millisecond,
  );
  const targetDate = new Date(target);
  if (
    targetDate.getUTCFullYear() !== parts.year ||
    targetDate.getUTCMonth() + 1 !== parts.month ||
    targetDate.getUTCDate() !== parts.day
  )
    return Number.NaN;
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      calendar: 'iso8601',
      numberingSystem: 'latn',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const offsetAt = (instant: number) => {
      const wholeSecond = Math.floor(instant / 1000) * 1000;
      const formatted = Object.fromEntries(
        formatter.formatToParts(new Date(wholeSecond)).map((part) => [part.type, part.value]),
      );
      const localAsUtc = Date.UTC(
        Number(formatted.year),
        Number(formatted.month) - 1,
        Number(formatted.day),
        Number(formatted.hour),
        Number(formatted.minute),
        Number(formatted.second),
      );
      return localAsUtc - wholeSecond;
    };
    const offsets = new Set<number>();
    const sampleWindow = 36 * 60 * 60 * 1000;
    const sampleStep = 6 * 60 * 60 * 1000;
    for (let delta = -sampleWindow; delta <= sampleWindow; delta += sampleStep)
      offsets.add(offsetAt(target + delta));

    const matchingInstants = new Set<number>();
    for (const offset of offsets) {
      const instant = target - offset;
      const formatted = Object.fromEntries(
        formatter.formatToParts(new Date(instant)).map((part) => [part.type, part.value]),
      );
      if (
        Number(formatted.year) === parts.year &&
        Number(formatted.month) === parts.month &&
        Number(formatted.day) === parts.day &&
        Number(formatted.hour) === parts.hour &&
        Number(formatted.minute) === parts.minute &&
        Number(formatted.second) === parts.second
      )
        matchingInstants.add(instant);
    }
    return matchingInstants.size === 1 ? ([...matchingInstants][0] ?? Number.NaN) : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

function validTimeZone(value: string | undefined): value is string {
  if (!value) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function startedAt(event: { start: string; startTimeZone?: string }): number {
  if (/T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(event.start)) {
    const ms = Date.parse(event.start);
    return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
  }
  const ms = event.startTimeZone
    ? localDateTimeInZone(event.start, event.startTimeZone)
    : Number.NaN;
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

function normalizeEvent(raw: RawEvent, calendar: CalendarEntry, ownerEmail = '') {
  const links: Array<{ type: string; label: string; url: string }> = [];
  const addLink = (type: string, label: string, url?: string) => {
    if (!url || !/^https?:\/\//i.test(url) || links.some((link) => link.url === url)) return;
    links.push({ type, label, url });
  };
  if (raw.htmlLink && isSpecificCalendarURL(raw.htmlLink)) {
    addLink('calendar', 'Open in Google Calendar', raw.htmlLink);
  }
  addLink('video', 'Video meeting', raw.hangoutLink);
  for (const entry of raw.conferenceData?.entryPoints ?? []) {
    addLink(entry.entryPointType ?? 'conference', entry.label ?? 'Conference link', entry.uri);
  }
  for (const url of urlsIn(raw.location ?? '')) {
    addLink(
      isVideoConferenceURL(url) ? 'video' : 'location',
      isVideoConferenceURL(url) ? 'Video meeting' : 'Location link',
      url,
    );
  }
  for (const url of urlsIn(raw.description ?? '')) addLink('description', 'Event link', url);

  const ownerAddress = ownerEmail.trim().toLocaleLowerCase();
  const ownerAttendee = ownerAddress
    ? raw.attendees?.find((attendee) => attendee.email.trim().toLocaleLowerCase() === ownerAddress)
    : undefined;
  const ownerIsOrganizer = Boolean(
    ownerAddress && raw.organizer?.email?.trim().toLocaleLowerCase() === ownerAddress,
  );
  const ownerParticipation: CalendarOwnerParticipation = ownerAttendee
    ? {
        status: normalizeParticipationStatus(ownerAttendee.responseStatus),
        identityVerified: true,
        basis: 'attendee-email' as const,
      }
    : ownerIsOrganizer
      ? {
          status: 'unknown' as const,
          identityVerified: true,
          basis: 'organizer-email' as const,
        }
      : {
          status: 'unknown' as const,
          identityVerified: false,
          basis: 'unverified' as const,
        };

  return {
    ...(raw.visibility ? { visibility: raw.visibility } : {}),
    eventId: raw.id,
    iCalUID: raw.iCalUID,
    providerExternalIdentifier: raw.providerExternalIdentifier,
    recurringEventId: raw.recurringEventId,
    originalStartTime: raw.originalStartTime?.dateTime ?? raw.originalStartTime?.date,
    // Carried through verbatim so a caller can tell a merely-tentative hold
    // from a firm booking, and — the reason this was added — so a change-diff
    // downstream can recognize an explicit cancellation when the provider
    // sends one, rather than inferring it purely from the event's absence.
    status: raw.status,
    blocksTime: raw.transparency !== 'transparent',
    ownerResponse: raw.attendees?.find((attendee) => attendee.self === true)?.responseStatus,
    ownerParticipation,
    calendarPurpose: calendar.purpose ?? 'unspecified',
    // Which calendar this came from — without it a merged list can't say
    // whether something is on the work calendar or the family one.
    calendar: calendar.name,
    calendarId: calendar.id,
    startTimeZone: raw.start?.timeZone ?? calendar.timeZone,
    ...((raw.start?.timeZone ?? calendar.timeZone)
      ? { calendarTimeZone: raw.start?.timeZone ?? calendar.timeZone }
      : {}),
    summary: raw.summary ?? '',
    location: raw.location ?? '',
    description: (raw.description ?? '').slice(0, 4000),
    start: raw.start?.dateTime ?? raw.start?.date ?? '',
    end: raw.end?.dateTime ?? raw.end?.date ?? '',
    organizer: raw.organizer?.email
      ? raw.organizer.displayName
        ? `${raw.organizer.displayName} <${raw.organizer.email}>`
        : raw.organizer.email
      : '',
    allDay: Boolean(raw.start?.date && !raw.start.dateTime),
    attendees: (raw.attendees ?? []).map((a) => `${a.email} (${a.responseStatus ?? '?'})`),
    attendeeDetails: (raw.attendees ?? []).map((attendee) => ({
      email: attendee.email,
      ...(attendee.displayName ? { displayName: attendee.displayName } : {}),
      ...(attendee.responseStatus ? { responseStatus: attendee.responseStatus } : {}),
    })),
    links,
  };
}

function normalizeParticipationStatus(
  status: string | undefined,
): CalendarOwnerParticipationStatus {
  switch (status) {
    case 'accepted':
    case 'declined':
    case 'tentative':
    case 'needsAction':
      return status;
    default:
      return 'unknown';
  }
}

/**
 * Read across several calendars at once and merge the results into one
 * chronological list.
 *
 * A single calendar failing (revoked share, transient 5xx) must not blank the
 * whole answer, so failures are collected per calendar and returned alongside
 * the events rather than thrown — the caller can then say what it did and
 * didn't see instead of silently under-reporting.
 */
async function collectEvents(
  deps: CalendarToolDeps,
  opts: {
    calendarIds?: string[];
    calendarIdsOnly?: boolean;
    excludeCalendarIds?: readonly string[];
    agentId: string;
    timeMin?: string;
    timeMax?: string;
    maxResults: number;
    pageToken?: string;
    queryKey: string;
    includeHouseholdBusy?: boolean;
    query: (calendarId: string, maxResults: number, pageToken?: string) => string;
  },
) {
  const household = deps.household;
  const householdRoster = household ? await fetchHouseholdCalendarRoster(deps.client) : undefined;
  const selectedSources =
    household && householdRoster?.complete
      ? selectHouseholdCalendarSources(
          householdRoster.calendars,
          household.settings,
          deps.ownerEmail,
          true,
        )
      : undefined;
  const phone =
    household || deps.verifiedOwnedOnly
      ? null
      : ((await deps.phoneCalendars?.(opts.agentId)) ?? null);
  let googleUnavailable = false;
  const googleRoster = household
    ? { calendars: selectedSources ? [...selectedSources.details, ...selectedSources.busy] : [] }
    : deps.googleAvailable === false
      ? { calendars: [] }
      : await fetchCalendars(deps.client).catch((error) => {
          if (!phone) throw error;
          googleUnavailable = true;
          return { calendars: [] };
        });
  const roster: CalendarRoster = {
    ...googleRoster,
    calendars: [...googleRoster.calendars, ...phoneRoster(phone)],
  };
  const exclusions = new Set(opts.excludeCalendarIds);
  const available = restrictCalendarRoster(roster, deps).calendars.filter(
    ({ id }) => !exclusions.has(id),
  );
  const explicit = opts.calendarIdsOnly === true || Boolean(opts.calendarIds?.length);
  const requestedNames = opts.calendarIds ?? [];
  const resolved: CalendarEntry[] = [];
  const unresolved: Array<{ requested: string; reason: string; candidates?: string[] }> = [];
  if (explicit) {
    for (const requested of requestedNames) {
      const byId = available.filter((calendar) => calendar.id === requested);
      const matches =
        byId.length > 0
          ? byId
          : opts.calendarIdsOnly
            ? []
            : available.filter(
                (calendar) =>
                  calendar.name.normalize('NFKC').toLowerCase() ===
                    requested.normalize('NFKC').toLowerCase() ||
                  (calendar.id.startsWith('iphone:') &&
                    calendar.name.endsWith(' (iPhone)') &&
                    calendar.name.slice(0, -' (iPhone)'.length).normalize('NFKC').toLowerCase() ===
                      requested.normalize('NFKC').toLowerCase()),
              );
      if (matches.length === 1) {
        const match = matches[0];
        if (match && !resolved.some((calendar) => calendar.id === match.id)) resolved.push(match);
      } else if (matches.length > 1) {
        unresolved.push({
          requested,
          reason: 'calendar name is ambiguous; select by calendar ID',
          candidates: matches.map((calendar) => calendar.id),
        });
      } else {
        unresolved.push({
          requested,
          reason: roster.nextPageToken
            ? 'calendar was not found in the readable roster pages inspected'
            : 'calendar was not found in the readable roster',
        });
      }
    }
  } else {
    resolved.push(...available);
  }
  const busyIds = new Set(selectedSources?.busy.map(({ id }) => id));
  const busyTargets = resolved.filter(({ id }) => busyIds.has(id));
  const detailTargets = resolved.filter(({ id }) => !busyIds.has(id));
  const targets = explicit
    ? detailTargets.slice(0, MAX_CALENDAR_FANOUT)
    : selectDefaultCalendarTargets(detailTargets);
  if (targets.length === 0 && !explicit && !household)
    throw new Error(
      'No readable calendars are connected. On the iPhone, choose calendars and enable assistant access.',
    );
  if (opts.includeHouseholdBusy && opts.timeMin && opts.timeMax)
    await Promise.all(busyTargets.map(({ id }) => assertVerifiedCalendarSource(deps, id)));
  const busyResult =
    opts.includeHouseholdBusy && busyTargets.length && opts.timeMin && opts.timeMax
      ? await fetchHouseholdCalendarBusy(deps.client, busyTargets, {
          timeMin: opts.timeMin,
          timeMax: opts.timeMax,
        }).catch(() => ({ rows: [], complete: false }))
      : undefined;
  const choicesById = new Map(household?.settings.choices.map((choice) => [choice.id, choice]));
  if (busyResult)
    await Promise.all(busyTargets.map(({ id }) => assertVerifiedCalendarSource(deps, id)));
  // A dedicated rota has a separate, title-free reader. Its selection does
  // not contribute to detail or free/busy coverage for an ordinary agenda.
  const selectedIds = new Set((explicit ? roster.calendars : available).map(({ id }) => id));
  const householdCoverageComplete =
    !household ||
    (householdRoster?.complete === true &&
      household.settings.choices.every(
        ({ id, purpose }) =>
          purpose === 'ignore' || isOnCallCalendarPurpose(purpose) || selectedIds.has(id),
      ) &&
      (busyTargets.length === 0 || busyResult?.complete === true));

  const queryKey = createHash('sha256')
    .update(
      JSON.stringify({
        query: opts.queryKey,
        ...(deps.verifiedOwnedOnly ? { verifiedOwnedOnly: true } : {}),
        householdRevision: household?.settings.revision,
        phoneSyncedAt: phone?.syncedAt,
        phoneCapturedAt: phone?.capturedAt,
        phoneSelectionRevision: phone?.selectionRevision,
        phoneSnapshotComplete: phone?.complete,
        phoneSnapshotTruncated: phone?.truncated,
        phoneSourceAvailability: phone?.sourceAvailability,
        requested: requestedNames,
        calendars: targets.map((calendar) => calendar.id),
        maxResults: opts.maxResults,
      }),
    )
    .digest('hex');
  const cursorSchema = z
    .object({
      version: z.literal(1),
      queryKey: z.string().regex(/^[a-f0-9]{64}$/),
      calendars: z.array(
        z
          .object({
            id: z.string().min(1).max(512),
            token: z.string().max(4096).nullable(),
            buffered: z.array(z.record(z.string(), z.unknown())).max(50),
          })
          .strict(),
      ),
    })
    .strict();
  type Event = ReturnType<typeof normalizeEvent>;
  type PageCursor = { id: string; token: string | null; buffered: Event[] };
  let priorCursors: PageCursor[] | undefined;
  if (opts.pageToken) {
    if (opts.pageToken.length > MAX_CALENDAR_CURSOR_BYTES)
      throw new Error('Calendar page token is too large');
    let decoded: unknown;
    try {
      const verified = deps.client.verifyOpaqueToken(opts.pageToken);
      if (!verified) throw new Error('signature mismatch');
      decoded = JSON.parse(verified);
    } catch {
      throw new Error('Invalid calendar page token');
    }
    const parsed = cursorSchema.safeParse(decoded);
    if (!parsed.success || parsed.data.queryKey !== queryKey)
      throw new Error('Calendar page token does not match this request');
    const currentIds = targets.map((calendar) => calendar.id).sort();
    const cursorIds = parsed.data.calendars.map((calendar) => calendar.id).sort();
    if (
      currentIds.length !== cursorIds.length ||
      currentIds.some((id, index) => id !== cursorIds[index])
    )
      throw new Error('Calendar roster changed; restart the calendar search');
    priorCursors = parsed.data.calendars.map((cursor) => ({
      id: cursor.id,
      token: cursor.token,
      buffered: cursor.buffered as Event[],
    }));
  }

  if (deps.verifiedOwnedOnly && priorCursors)
    await Promise.all(targets.map(({ id }) => assertVerifiedCalendarSource(deps, id)));

  const cursorById = new Map(priorCursors?.map((cursor) => [cursor.id, cursor]));
  const queryIndexes = targets
    .map((calendar, index) => ({ calendar, index, prior: cursorById.get(calendar.id) }))
    .filter(
      ({ prior }) => !prior || (prior.token !== null && prior.buffered.length < opts.maxResults),
    )
    .map(({ index }) => index);

  const settled = await Promise.allSettled(
    queryIndexes.map(async (index) => {
      const calendar = targets[index];
      if (!calendar) throw new Error('Calendar page target was lost');
      const prior = cursorById.get(calendar.id);
      let token: string | null = prior?.token ?? '';
      const buffered = [...(prior?.buffered ?? [])];
      let pages = 0;
      while (
        buffered.length < opts.maxResults &&
        token !== null &&
        pages < MAX_EVENT_PAGES_PER_CALENDAR_PER_CALL
      ) {
        const pageSize = opts.maxResults - buffered.length;
        const query = opts.query(calendar.id, pageSize, token || undefined);
        if (phone && phoneRoster(phone).some((entry) => entry.id === calendar.id)) {
          const page = phoneEvents(phone, calendar, query, deps.phoneOwnerEmail ?? deps.ownerEmail);
          buffered.push(...page.events);
          token = page.nextPageToken ?? null;
        } else {
          await assertVerifiedCalendarSource(deps, calendar.id);
          const page: { items?: RawEvent[]; nextPageToken?: string } = await deps.client.api(query);
          await assertVerifiedCalendarSource(deps, calendar.id);
          buffered.push(
            ...(page.items ?? []).map((raw: RawEvent) =>
              normalizeEvent(raw, calendar, deps.ownerEmail),
            ),
          );
          token = page.nextPageToken ?? null;
        }
        pages += 1;
      }
      return { id: calendar.id, token, buffered };
    }),
  );

  const unavailable: Array<{ calendar: string; reason: string; candidates?: string[] }> = [];
  const nextCursorById = new Map<string, PageCursor>();
  for (const calendar of targets)
    nextCursorById.set(
      calendar.id,
      cursorById.get(calendar.id) ?? { id: calendar.id, token: '', buffered: [] },
    );
  settled.forEach((result, index) => {
    const targetIndex = queryIndexes[index];
    const calendar = targetIndex === undefined ? undefined : targets[targetIndex];
    if (!calendar) return;
    if (result.status === 'fulfilled') nextCursorById.set(calendar.id, result.value);
    else {
      if (deps.verifiedOwnedOnly) nextCursorById.delete(calendar.id);
      unavailable.push({
        calendar: calendar.name,
        reason: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  });

  const candidates = [...nextCursorById.values()].flatMap((cursor) => cursor.buffered);
  candidates.sort((a, b) => startedAt(a) - startedAt(b));
  const events = candidates.slice(0, opts.maxResults);
  const lastReturnedEvent = events.at(-1);
  const selected = new Set(
    events.map((event) => `${event.calendarId}\0${event.eventId}\0${event.start}`),
  );
  for (const [calendarId, cursor] of nextCursorById) {
    nextCursorById.set(calendarId, {
      ...cursor,
      buffered: cursor.buffered.filter(
        (event) => !selected.has(`${event.calendarId}\0${event.eventId}\0${event.start}`),
      ),
    });
  }

  // `orderBy=startTime` makes each provider cursor a chronological stream.
  // A returned prefix is proven only when every non-exhausted stream has a
  // known buffered event strictly after the last returned event. If a stream
  // has no such buffer, its next provider page could still contain an earlier
  // event, so callers must retain the ordinary incomplete-coverage caveat.
  const lastReturnedMs = lastReturnedEvent ? startedAt(lastReturnedEvent) : Number.NaN;
  const chronologicalPrefixThrough =
    Number.isFinite(lastReturnedMs) &&
    [...nextCursorById.values()].every((cursor) => {
      if (cursor.token === null && cursor.buffered.length === 0) return true;
      if (cursor.token !== null) {
        const calendar = targets.find((item) => item.id === cursor.id);
        if (!validTimeZone(calendar?.timeZone)) return false;
      }
      const firstBuffered = cursor.buffered[0];
      const firstBufferedMs = firstBuffered ? startedAt(firstBuffered) : Number.NaN;
      return Number.isFinite(firstBufferedMs) && firstBufferedMs > lastReturnedMs;
    })
      ? new Date(lastReturnedMs).toISOString()
      : undefined;

  unavailable.push(
    ...unresolved.map(({ requested, reason, candidates }) => ({
      calendar: requested,
      reason,
      ...(candidates ? { candidates } : {}),
    })),
  );
  const searchedIds = new Set([
    ...(priorCursors ?? []).map((cursor) => cursor.id),
    ...queryIndexes.map((index) => targets[index]?.id).filter(Boolean),
  ]);
  const calendarsSearched = targets
    .filter((calendar) => searchedIds.has(calendar.id))
    .map((calendar) => calendar.name);
  const fanoutTruncated = detailTargets.length > targets.length;
  const rosterTruncated = Boolean(roster.nextPageToken || householdRoster?.complete === false);
  // An explicit read can be complete for its exact approved IDs even when
  // unrelated calendars are omitted. Requested omissions remain unresolved.
  const sourcesExcluded = deps.verifiedOwnedOnly && !explicit;
  const rosterFiltered = available.length !== roster.calendars.length;
  const remainingCursors = [...nextCursorById.values()];
  const moreEvents = remainingCursors.some(
    (cursor) => cursor.token !== null || cursor.buffered.length > 0,
  );
  const signedToken = moreEvents
    ? deps.client.signOpaqueToken(
        JSON.stringify({ version: 1, queryKey, calendars: remainingCursors }),
      )
    : undefined;
  const paginationUnavailable = Boolean(
    signedToken && signedToken.length > MAX_CALENDAR_CURSOR_BYTES,
  );
  const nextPageToken = signedToken && !paginationUnavailable ? signedToken : undefined;
  const truncatedCalendars = remainingCursors
    .filter((cursor) => cursor.token !== null || cursor.buffered.length > 0)
    .map((cursor) => targets.find((calendar) => calendar.id === cursor.id)?.name)
    .filter((name): name is string => Boolean(name));
  const phoneCoverage =
    phone && targets.some((calendar) => calendar.id.startsWith('iphone:'))
      ? phoneCalendarCoverage(
          phone,
          opts.timeMin,
          opts.timeMax,
          undefined,
          targets.filter((calendar) => calendar.id.startsWith('iphone:')).map(({ id }) => id),
        )
      : undefined;
  const notes: string[] = [];
  if (phoneCoverage?.note) notes.push(phoneCoverage.note);
  if (household) {
    notes.push('Only selected personal Google calendars were checked.');
    if (!householdCoverageComplete) {
      unavailable.push({
        calendar: 'Household Calendar',
        reason: 'Some selected sources or busy intervals could not be verified.',
      });
    }
  }
  if (phone && phoneCoverage) unavailable.push(...unavailablePhoneSources(phone, phoneCoverage));
  if (googleUnavailable) {
    unavailable.push({
      calendar: 'Google Calendar',
      reason: 'Google calendars could not be read; iPhone results are still available.',
    });
  }
  if (truncatedCalendars.length > 0) {
    notes.push(
      `Additional matching events remain on: ${[...new Set(truncatedCalendars)].join(', ')}.`,
    );
  }
  if (unresolved.length > 0) {
    notes.push('Some requested calendars could not be resolved; their results are not covered.');
  }
  if (fanoutTruncated) {
    notes.push(
      `Searched the first ${targets.length} of ${detailTargets.length} resolved calendars.`,
    );
  }
  if (paginationUnavailable)
    notes.push(
      'The remaining event cursor exceeds the response size limit; narrow the date range.',
    );
  if (rosterTruncated) {
    notes.push(
      'The readable calendar roster is truncated; use calendar.list_calendars to continue.',
    );
  }

  const duplicateOccurrences = events.flatMap((event, index) => {
    const original = events
      .slice(0, index)
      .find((candidate) => sameCalendarOccurrence(candidate, event));
    return original
      ? [
          {
            event: { calendarId: event.calendarId, eventId: event.eventId },
            sameOccurrenceAs: { calendarId: original.calendarId, eventId: original.eventId },
          },
        ]
      : [];
  });
  const probableDuplicateOccurrences = events.flatMap((event, index) => {
    const original = events
      .slice(0, index)
      .find(
        (candidate) =>
          !sameCalendarOccurrence(candidate, event) &&
          (probablePhoneCalendarDuplicate(candidate, event) ||
            calendarEventMatchEvidence(candidate, event)?.kind === 'probable'),
      );
    return original
      ? [
          {
            event: { calendarId: event.calendarId, eventId: event.eventId },
            possibleCopyOf: { calendarId: original.calendarId, eventId: original.eventId },
            ...(calendarEventMatchEvidence(original, event)
              ? { matchEvidence: calendarEventMatchEvidence(original, event) }
              : {}),
          },
        ]
      : [];
  });
  const possibleDuplicateOccurrences = events.flatMap((event, index) => {
    const original = events
      .slice(0, index)
      .find(
        (candidate) =>
          !sameCalendarOccurrence(candidate, event) &&
          calendarEventMatchEvidence(candidate, event)?.kind === 'possible',
      );
    return original
      ? [
          {
            event: { calendarId: event.calendarId, eventId: event.eventId },
            possibleCopyOf: { calendarId: original.calendarId, eventId: original.eventId },
            matchEvidence: calendarEventMatchEvidence(original, event),
          },
        ]
      : [];
  });
  const contacts = household && events.length ? await household.contacts().catch(() => []) : [];
  return {
    events: household
      ? events.map((event) => {
          const choice = choicesById.get(event.calendarId);
          if (!choice || event.status === 'cancelled')
            return { ...event, subjectAttribution: { state: 'unknown' } };
          const subject = calendarSourceSubject({
            title: event.summary,
            attendees: event.attendeeDetails.map(({ email }) => email),
            contacts,
            choice,
            roles: household.settings.roles,
          });
          const preference =
            household.connectionId &&
            resolveCalendarUsualDriver({
              settings: household.settings,
              contacts,
              choice,
              subject,
              connectionId: household.connectionId,
            });
          return {
            ...event,
            subjectAttribution: subject,
            ...(preference ? { usualDriverPreference: preference } : {}),
          };
        })
      : events,
    ...(household ? { householdCalendarSelection: true } : {}),
    ...(busyResult
      ? {
          householdBusy: busyResult.rows.map(({ start, end }) => ({ start, end })),
          householdBusyComplete: busyResult.complete,
        }
      : {}),
    ...(possibleDuplicateOccurrences.length
      ? {
          possibleDuplicateOccurrences,
          possibleDuplicateNote:
            'These pairs are possibly the same event, but source times or details are insufficient to merge them. Keep both entries visible and verify the invitations before calling the pair a scheduling conflict. Retain overlaps with other distinct events. Similarity never authorizes editing or cancelling a source.',
        }
      : {}),
    ...(probableDuplicateOccurrences.length
      ? {
          probableDuplicateOccurrences,
          probableDuplicateNote:
            'These are probable copies based on matching event context and timing, or exact iPhone mirror listings. Do not treat the copies themselves as a scheduling conflict. Group only unambiguous, pairwise-compatible matches; preserve every source and source time. Identity is unverified; do not edit or cancel either copy based on similarity.',
        }
      : {}),
    ...(duplicateOccurrences.length
      ? {
          duplicateOccurrences,
          duplicateNote:
            'Each duplicateOccurrences pair is one event listed on multiple calendars. Do not count it twice or report a scheduling conflict between its copies. Source records are retained.',
        }
      : {}),
    ...(phoneCoverage ? { phoneCalendarCoverage: phoneCoverage } : {}),
    calendarsRequested: requestedNames,
    calendarsResolved: resolved.map(({ id, name, timeZone }) => ({
      id,
      name,
      ...(timeZone ? { timeZone } : {}),
    })),
    calendarsSearched,
    calendarsSearchedIds: targets
      .filter((calendar) => searchedIds.has(calendar.id))
      .map((calendar) => calendar.id),
    unavailable,
    calendarRosterComplete: !rosterTruncated && !sourcesExcluded && !rosterFiltered,
    ...(roster.nextPageToken ? { calendarRosterNextPageToken: roster.nextPageToken } : {}),
    ...(nextPageToken ? { nextPageToken } : {}),
    ...(chronologicalPrefixThrough && phoneCoverage?.complete !== false
      ? { chronologicalPrefixThrough }
      : {}),
    ...(paginationUnavailable ? { paginationUnavailable: true } : {}),
    complete:
      householdCoverageComplete &&
      (!opts.calendarIdsOnly || requestedNames.length > 0) &&
      phoneCoverage?.complete !== false &&
      unresolved.length === 0 &&
      unavailable.length === 0 &&
      !fanoutTruncated &&
      !sourcesExcluded &&
      !rosterTruncated &&
      truncatedCalendars.length === 0 &&
      !nextPageToken &&
      !paginationUnavailable,
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
  };
}

/** Bound default reads without allowing a large Google roster to starve phone calendars. */
function selectDefaultCalendarTargets(resolved: CalendarEntry[]): CalendarEntry[] {
  if (resolved.length <= MAX_CALENDAR_FANOUT) return resolved;
  const primary = resolved.find(
    (calendar) => !calendar.id.startsWith('iphone:') && calendar.primary,
  );
  const phones = resolved.filter((calendar) => calendar.id.startsWith('iphone:'));
  const google = resolved.filter(
    (calendar) => !calendar.id.startsWith('iphone:') && calendar !== primary,
  );
  const selected = primary ? [primary] : [];
  let googleIndex = 0;
  let phoneIndex = 0;
  let chooseGoogle = true;
  while (
    selected.length < MAX_CALENDAR_FANOUT &&
    (googleIndex < google.length || phoneIndex < phones.length)
  ) {
    if (chooseGoogle && googleIndex < google.length)
      selected.push(google[googleIndex++] as CalendarEntry);
    else if (!chooseGoogle && phoneIndex < phones.length)
      selected.push(phones[phoneIndex++] as CalendarEntry);
    else if (googleIndex < google.length) selected.push(google[googleIndex++] as CalendarEntry);
    else if (phoneIndex < phones.length) selected.push(phones[phoneIndex++] as CalendarEntry);
    chooseGoogle = !chooseGoogle;
  }
  return selected;
}

/**
 * The calendar read for NON-tool callers — the daily briefing's code job
 * composes from structured inputs and holds no tools, so it reaches the same
 * fan-out and merge through here. Only the client is used, hence the bare
 * deps. The result carries event content verbatim from Google; callers treat
 * it as data, never instructions.
 */
/**
 * Refuse an "owner only" write whose event turns out to have attendees.
 *
 * This is the enforcement half of the `ownerOnly` argument: the declared flag
 * buys the autonomous tier, and this fetch is what makes the claim true. It
 * throws rather than silently downgrading to an approval, because by the time
 * execute runs the risk decision is already made — failing loudly is the only
 * honest outcome, and it tells the model exactly how to retry.
 */
const respondSchema = z.object({
  eventId: z.string().min(1).max(1024),
  response: z.enum(['accepted', 'declined', 'tentative']),
  /**
   * The calendar the event was found on. Reads fan out across every calendar
   * the assistant can see, so an invitation frequently lives on a shared one
   * and `primary` would 404 — `list_events` and `search_events` both return
   * the calendar identity for this reason.
   */
  calendarId: z.string().min(1).max(512).default('primary'),
  comment: z.string().max(500).default(''),
});

/**
 * Identify the configured actor whose attendee row is authorized to respond.
 * Google defines `self` relative to the event's calendar copy, so a self flag
 * on an arbitrary shared calendar cannot prove that the bot or owner is the
 * responding attendee. Prefer explicit configured email identity, using the
 * selected calendar only to disambiguate when both are guests.
 *
 * Returns -1 when no row is ours, which the caller reports rather than
 * papering over: replying to an invitation and adding yourself to someone
 * else's guest list are different acts.
 */
function selfAttendeeIndex(
  attendees: ReadonlyArray<Record<string, unknown>>,
  identity: { botEmail: string; ownerEmail: string },
  calendarId: string,
): number {
  const normalize = (email: string) => email.trim().toLowerCase();
  const bot = identity.botEmail.trim() ? normalize(identity.botEmail) : '';
  const owner = identity.ownerEmail.trim() ? normalize(identity.ownerEmail) : '';
  const configured = [...new Set([bot, owner].filter(Boolean))];
  if (configured.length === 0) return -1;
  const calendar = normalize(calendarId);
  const calendarActor =
    calendar === 'primary' || (bot && calendar === bot)
      ? bot
      : owner && calendar === owner
        ? owner
        : '';
  const matchingIndexes = attendees.flatMap((attendee, index) =>
    typeof attendee.email === 'string' && configured.includes(normalize(attendee.email))
      ? [index]
      : [],
  );
  if (calendarActor) {
    const actorMatches = matchingIndexes.filter(
      (index) => normalize(String(attendees[index]?.email ?? '')) === calendarActor,
    );
    return actorMatches.length === 1 ? (actorMatches[0] ?? -1) : -1;
  }
  // A self flag is relative to the calendar copy. It cannot establish that
  // the configured owner or bot is the responding attendee on a shared one.
  return matchingIndexes.length === 1 ? (matchingIndexes[0] ?? -1) : -1;
}

interface CalendarEventSnapshot {
  id?: string;
  etag?: string;
  attendees?: Array<Record<string, unknown>>;
  summary?: string;
  description?: string;
  status?: string;
  htmlLink?: string;
  organizer?: { email?: string };
}

function hasExactBookingMarker(sourceText: string, identity: string): boolean {
  const escaped = identity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, 'iu').test(
    sourceText.normalize('NFKC'),
  );
}

function requireEventEtag(event: CalendarEventSnapshot, eventId: string): string {
  if (typeof event.etag !== 'string' || !event.etag.trim())
    throw new Error(`Google did not return an ETag for event ${eventId}; refusing an unsafe write`);
  return event.etag;
}

function mergeAttendeeRows(
  existing: ReadonlyArray<Record<string, unknown>>,
  additions: readonly string[],
): Array<Record<string, unknown>> {
  const seen = new Set<string>();
  const merged: Array<Record<string, unknown>> = [];
  for (const attendee of existing) {
    const key = typeof attendee.email === 'string' ? attendee.email.trim().toLowerCase() : '';
    if (key) seen.add(key);
    merged.push({ ...attendee });
  }
  for (const address of additions) {
    const normalized = address.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    merged.push({ email: normalized });
  }
  return merged;
}

async function assertNoAttendees(
  deps: CalendarToolDeps,
  eventId: string,
  action: 'update' | 'cancel',
  requireEmpty = true,
): Promise<{ event: CalendarEventSnapshot; etag: string }> {
  const event = await deps.client.api<CalendarEventSnapshot>(
    `${CAL}/calendars/primary/events/${encodeURIComponent(eventId)}?fields=id,etag,attendees`,
  );
  const attendees = event.attendees ?? [];
  if (requireEmpty && attendees.length > 0) {
    throw new Error(
      `Cannot ${action} event ${eventId} as owner-only: it has ${attendees.length} attendee(s) ` +
        `who would be notified. Retry without ownerOnly so the owner can approve it.`,
    );
  }
  const etag = requireEventEtag(event, eventId);
  return { event, etag };
}

/** An absent/inaccessible point read is unknown, never a cancellation receipt. */
export async function readCalendarEvent(
  client: GoogleClient,
  input: { calendarId: string; eventId: string; signal?: AbortSignal },
) {
  const raw = await client.api<RawEvent>(
    `${CAL}/calendars/${encodeURIComponent(input.calendarId)}/events/${encodeURIComponent(input.eventId)}`,
    { signal: input.signal },
  );
  if (!raw || raw.id !== input.eventId)
    throw new Error('Calendar point read returned a different identity');
  const event = normalizeEvent(raw, {
    id: input.calendarId,
    name: input.calendarId,
    primary: false,
    accessRole: 'reader',
  });
  if (
    event.status !== 'cancelled' &&
    (!event.start ||
      !event.end ||
      !Number.isFinite(Date.parse(event.start)) ||
      !Number.isFinite(Date.parse(event.end)))
  )
    throw new Error('Calendar point read lacks valid event times');
  return event;
}

/**
 * The configured owner calendar is the only source for this evening slice.
 * Request unexpanded exceptions without a start-time filter so a move out of
 * tomorrow remains discoverable from its provider-recorded original start.
 */
export function eveningCalendarChangesReader(client: GoogleClient, ownerEmail: string) {
  const calendarId = ownerEmail.trim().toLowerCase();
  async function readSource(signal: AbortSignal) {
    if (!calendarId) return null;
    const row = await fetchOutdoorCalendarSource(client, calendarId, signal);
    if (
      row.id?.toLowerCase() !== calendarId ||
      row.deleted === true ||
      !['reader', 'writer', 'owner'].includes(row.accessRole ?? '') ||
      (row.dataOwner && row.dataOwner.toLowerCase() !== calendarId)
    )
      return null;
    return {
      id: row.id,
      name: row.summary ?? 'Owner calendar',
      primary: row.primary === true,
      accessRole: row.accessRole ?? 'reader',
      timeZone: row.timeZone,
    };
  }
  return {
    async list({ updatedSince, signal }: { updatedSince: Date; signal: AbortSignal }) {
      const calendar = await readSource(signal);
      if (!calendar) return { events: [], complete: false };
      const params = new URLSearchParams({
        updatedMin: updatedSince.toISOString(),
        singleEvents: 'false',
        showDeleted: 'true',
        maxResults: '250',
        fields:
          'nextPageToken,items(id,summary,start,end,status,recurringEventId,originalStartTime)',
      });
      const events: ReturnType<typeof normalizeEvent>[] = [];
      const seen = new Set<string>();
      for (let pageIndex = 0; pageIndex < 4 && !signal.aborted; pageIndex++) {
        const page = await client.api<{ items?: RawEvent[]; nextPageToken?: string }>(
          `${CAL}/calendars/${encodeURIComponent(calendar.id)}/events?${params}`,
          { signal },
        );
        for (const raw of page.items ?? []) {
          if (raw.id && raw.recurringEventId && raw.originalStartTime)
            events.push(normalizeEvent(raw, calendar));
        }
        if (!page.nextPageToken)
          return (await readSource(signal))
            ? { events, complete: true }
            : { events: [], complete: false };
        if (seen.has(page.nextPageToken)) break;
        seen.add(page.nextPageToken);
        params.set('pageToken', page.nextPageToken);
      }
      return { events: [], complete: false };
    },
    async current(input: { calendarId: string; eventId: string; signal?: AbortSignal }) {
      const signal = input.signal ?? AbortSignal.timeout(5000);
      if (input.calendarId.toLowerCase() !== calendarId || !(await readSource(signal))) return null;
      const event = await readCalendarEvent(client, { ...input, signal });
      return (await readSource(signal)) ? event : null;
    },
  };
}

export async function listEventsInWindow(
  client: GoogleClient,
  opts: {
    timeMin: Date;
    timeMax: Date;
    maxResults?: number;
    calendarIds?: readonly string[];
    query?: string;
  },
  context: {
    ownerEmail?: string;
    botEmail?: string;
    verifiedOwnedOnly?: boolean;
    agentId?: string;
    household?: CalendarToolDeps['household'];
    calendarIds?: string[];
    excludeCalendarIds?: readonly string[];
    phoneCalendars?: (agentId: string) => Promise<PhoneCalendarSnapshot | null>;
  } = {},
) {
  const timeMin = opts.timeMin.toISOString();
  const timeMax = opts.timeMax.toISOString();
  const maxResults = Math.min(Math.max(opts.maxResults ?? 20, 1), 50);
  return collectEvents(
    {
      client,
      botEmail: context.botEmail ?? '',
      ownerEmail: context.ownerEmail ?? '',
      verifiedOwnedOnly: context.verifiedOwnedOnly,
      phoneCalendars: context.phoneCalendars,
      household: context.household,
    },
    {
      agentId: context.agentId ?? '',
      ...(context.household ? { timeMin, timeMax, includeHouseholdBusy: true } : {}),
      ...(opts.calendarIds === undefined
        ? { calendarIds: context.calendarIds }
        : { calendarIds: [...opts.calendarIds], calendarIdsOnly: true }),
      maxResults,
      queryKey: `events:${timeMin}:${timeMax}:singleEvents=true:orderBy=startTime${opts.query ? `:q=${opts.query}` : ''}`,
      excludeCalendarIds: context.excludeCalendarIds,
      query: (calendarId, pageSize, pageToken) => {
        const params = new URLSearchParams({
          timeMin,
          timeMax,
          maxResults: String(pageSize),
          singleEvents: 'true',
          orderBy: 'startTime',
        });
        if (opts.query) params.set('q', opts.query);
        if (pageToken) params.set('pageToken', pageToken);
        return `${CAL}/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`;
      },
    },
  );
}

type BusyInterval = { start: string; end: string };
type FreeBusyEntry = { busy?: BusyInterval[]; errors?: unknown[] };

function queryFreeBusy(
  client: Pick<GoogleClient, 'api'>,
  window: { timeMin: string; timeMax: string },
  items: { id: string }[],
) {
  return client.api<{ calendars?: Record<string, FreeBusyEntry> }>(`${CAL}/freeBusy`, {
    method: 'POST',
    body: JSON.stringify({ ...window, items }),
  });
}

/** Read only the explicitly selected work calendar, without roster or event-detail reads. */
export async function readCalendarBusyIntervals(
  client: Pick<GoogleClient, 'api'>,
  calendarId: string,
  window: { timeMin: string; timeMax: string },
): Promise<BusyInterval[] | null> {
  const { calendars } = await queryFreeBusy(client, window, [{ id: calendarId }]);
  const entry =
    calendars && Object.hasOwn(calendars, calendarId) ? calendars[calendarId] : undefined;
  if (
    !entry ||
    (entry.errors !== undefined && (!Array.isArray(entry.errors) || entry.errors.length > 0)) ||
    !Array.isArray(entry.busy) ||
    !entry.busy.every((slot) => typeof slot?.start === 'string' && typeof slot.end === 'string')
  )
    return null;
  return entry.busy.map(({ start, end }) => ({ start, end }));
}

export function registerCalendarTools(
  registry: ToolRegistry,
  deps: CalendarToolDeps,
  options: { readOnly?: boolean } = {},
): ToolRegistry {
  register(
    registry,
    {
      name: 'calendar.availability',
      description:
        'Check when the owner is free or busy. Covers Google calendars and selected calendars synced from the iPhone. Repeated busy intervals from different calendars do not imply an event conflict. Times are ISO 8601 with offset.',
      inputSchema: z.object({
        timeMin: z.string().datetime({ offset: true }),
        timeMax: z.string().datetime({ offset: true }),
      }),
      risk: 'autonomous',
      acceptsUntrustedInput: true,
      cacheTtlSeconds: 0,
      execute: async (args, ctx) => {
        const phone = deps.verifiedOwnedOnly
          ? null
          : ((await deps.phoneCalendars?.(ctx.agentId)) ?? null);
        const phoneIds = phoneRoster(phone).map(({ id }) => id);
        const phoneCoverage = phone
          ? phoneCalendarCoverage(phone, args.timeMin, args.timeMax, undefined, phoneIds)
          : undefined;
        // Ask about every calendar this account can see, not just the bot's own
        // and the owner's address: a busy block on a shared "Work" calendar is
        // exactly as blocking as one on the owner's primary.
        let calendarRosterComplete = !deps.verifiedOwnedOnly;
        const rawRoster: CalendarRoster =
          deps.googleAvailable === false
            ? { calendars: [] }
            : await fetchCalendars(deps.client).catch(() => {
                calendarRosterComplete = false;
                return { calendars: [] as CalendarEntry[], nextPageToken: undefined };
              });
        const roster = restrictCalendarRoster(rawRoster, deps);
        calendarRosterComplete =
          calendarRosterComplete && !roster.nextPageToken && !roster.excluded;
        const ids = new Set<string>(
          deps.googleAvailable === false || deps.verifiedOwnedOnly
            ? []
            : [deps.botEmail, deps.ownerEmail].filter(Boolean),
        );
        for (const calendar of roster.calendars) ids.add(calendar.id);
        const items = [...ids].slice(0, MAX_FREEBUSY_ITEMS).map((id) => ({ id }));
        const nameFor = new Map(roster.calendars.map((c) => [c.id, c.name]));

        await Promise.all(items.map(({ id }) => assertVerifiedCalendarSource(deps, id)));
        const res =
          items.length === 0
            ? { calendars: {} }
            : await queryFreeBusy(
                deps.client,
                { timeMin: args.timeMin, timeMax: args.timeMax },
                items,
              ).catch((error) => {
                if (!phone) throw error;
                calendarRosterComplete = false;
                return { calendars: {} };
              });

        await Promise.all(items.map(({ id }) => assertVerifiedCalendarSource(deps, id)));
        const calendars = res.calendars ?? {};
        const busy: Array<{ start: string; end: string; calendar: string; calendarId: string }> =
          [];
        const unavailable: string[] = [];
        const calendarCoverage: Array<{
          calendarId: string;
          name: string;
          status: string;
          reason?: string;
          providerErrors?: unknown[];
        }> = [];
        for (const { id } of items) {
          const entry = calendars[id];
          const label = nameFor.get(id) ?? id;
          if (!entry || (Array.isArray(entry.errors) && entry.errors.length > 0)) {
            unavailable.push(label);
            calendarCoverage.push({
              calendarId: id,
              name: label,
              status: 'unavailable',
              reason: !entry ? 'missing-response' : 'provider-error',
              ...(entry?.errors ? { providerErrors: entry.errors } : {}),
            });
            continue;
          }
          const slots = entry.busy;
          const valid =
            (entry.errors === undefined || Array.isArray(entry.errors)) &&
            Array.isArray(slots) &&
            slots.every((slot) => {
              if (!slot || typeof slot.start !== 'string' || typeof slot.end !== 'string')
                return false;
              const start = Date.parse(slot.start);
              const end = Date.parse(slot.end);
              return (
                Number.isFinite(start) &&
                Number.isFinite(end) &&
                end > start &&
                /(?:Z|[+-]\d{2}:?\d{2})$/i.test(slot.start) &&
                /(?:Z|[+-]\d{2}:?\d{2})$/i.test(slot.end)
              );
            });
          calendarCoverage.push({
            calendarId: id,
            name: label,
            status: valid ? 'checked' : 'malformed',
            ...(!valid ? { reason: 'malformed-busy-intervals' } : {}),
          });
          if (!valid) unavailable.push(label);
          for (const slot of Array.isArray(slots) ? slots : [])
            busy.push({ ...slot, calendar: label, calendarId: id });
        }
        if (phone) {
          if (phoneCoverage)
            unavailable.push(
              ...unavailablePhoneSources(phone, phoneCoverage).map((source) => source.calendar),
            );
          for (const calendar of phoneRoster(phone)) {
            for (const event of phoneEvents(
              phone,
              calendar,
              `${CAL}/events?${new URLSearchParams({ timeMin: args.timeMin, timeMax: args.timeMax, maxResults: '2000' })}`,
              deps.phoneOwnerEmail ?? deps.ownerEmail,
            ).events) {
              if (
                event.blocksTime &&
                !(
                  event.ownerParticipation.identityVerified &&
                  event.ownerParticipation.status === 'declined'
                )
              )
                busy.push({
                  start: new Date(startedAt(event)).toISOString(),
                  end: new Date(startedAt({ ...event, start: event.end })).toISOString(),
                  calendar: calendar.name,
                  calendarId: calendar.id,
                });
            }
            const sourceCoverage = phoneCoverage?.sources?.find(
              (source) => source.calendarId === calendar.id.slice('iphone:'.length),
            );
            calendarCoverage.push({
              calendarId: calendar.id,
              name: calendar.name,
              status: sourceCoverage
                ? sourceCoverage.status === 'available' && sourceCoverage.complete
                  ? 'checked'
                  : 'unavailable'
                : phoneCoverage?.complete
                  ? 'checked'
                  : 'unavailable',
              ...(sourceCoverage?.reason ? { reason: sourceCoverage.reason } : {}),
            });
          }
        }
        busy.sort((a, b) => startedAt(a) - startedAt(b));

        const complete =
          phoneCoverage?.complete !== false &&
          calendarRosterComplete &&
          ids.size === items.length &&
          unavailable.length === 0 &&
          (items.length > 0 || Boolean(phone));
        const coverageNotes: string[] = [];
        if (phoneCoverage?.note) coverageNotes.push(phoneCoverage.note);
        if (!calendarRosterComplete) {
          coverageNotes.push('The readable calendar list could not be loaded.');
        }
        if (ids.size > items.length) {
          coverageNotes.push(`Checked the first ${items.length} of ${ids.size} calendars.`);
        }
        if (unavailable.length > 0) {
          coverageNotes.push('Some calendars did not return free/busy data.');
        }

        return {
          busy,
          calendarsChecked: [
            ...items.map(({ id }) => nameFor.get(id) ?? id),
            ...phoneRoster(phone).map((calendar) => calendar.name),
          ],
          calendarIdsRequested: [...ids, ...phoneRoster(phone).map((calendar) => calendar.id)],
          ...(phoneCoverage ? { phoneCalendarCoverage: phoneCoverage } : {}),
          calendarCoverage,
          calendarRosterComplete,
          coverageWindow: { timeMin: args.timeMin, timeMax: args.timeMax },
          complete,
          ...(roster.nextPageToken ? { calendarRosterNextPageToken: roster.nextPageToken } : {}),
          ...(unavailable.length > 0 ? { unavailable } : {}),
          ...(coverageNotes.length > 0 ? { note: coverageNotes.join(' ') } : {}),
        };
      },
    },
    // Free/busy is time ranges and owner-chosen calendar labels — no
    // third-party-authored prose — so checking availability does not taint the
    // session the way reading event bodies (external invites) does.
    { confidentialRead: true },
  );

  register(
    registry,
    {
      name: 'calendar.list_calendars',
      description:
        'List every calendar the assistant can read, including selected iPhone calendars synced with assistant access enabled. Use this to find out which calendars exist before reading a specific one.',
      inputSchema: z.object({ pageToken: z.string().max(4096).optional() }),
      risk: 'autonomous',
      acceptsUntrustedInput: true,
      cacheTtlSeconds: 0,
      execute: async (args, ctx) => {
        const phone = deps.verifiedOwnedOnly
          ? null
          : ((await deps.phoneCalendars?.(ctx.agentId)) ?? null);
        let googleComplete = true;
        const roster =
          deps.googleAvailable === false
            ? { calendars: [] }
            : await fetchCalendarPage(deps.client, args.pageToken).catch((error) => {
                if (!phone) throw error;
                googleComplete = false;
                return { calendars: [] };
              });
        const visibleRoster = restrictCalendarRoster(roster, deps);
        if (!args.pageToken) visibleRoster.calendars.push(...phoneRoster(phone));
        return {
          calendars: visibleRoster.calendars.map((c) => ({
            id: c.id,
            name: c.name,
            primary: c.primary,
            // reader = shared read-only; owner/writer = the bot can edit it.
            access: c.accessRole,
          })),
          ...(roster.nextPageToken ? { nextPageToken: roster.nextPageToken } : {}),
          complete: googleComplete && !roster.nextPageToken && !visibleRoster.excluded,
        };
      },
    },
    // The roster of calendars the owner subscribed to is owner-curated
    // metadata, not third-party content; listing it must not strip the owner
    // card mid-task.
    { confidentialRead: true },
  );

  register(
    registry,
    {
      name: 'calendar.list_events',
      description:
        'List events in a time range across every calendar the assistant can read: its own, all shared calendars, and selected calendars synced from the iPhone. Copies with the same occurrence identity are the same obligation, not conflicts. This is the default for "what is happening Monday" and "what\'s on my calendar". Do not ask which calendar or provider; omit calendarIds to read them all. Results include literal organizer, attendee, location, and event/meeting links when Google returned them, plus whether coverage was complete.',
      inputSchema: z.object({
        timeMin: z.string().datetime({ offset: true }),
        timeMax: z.string().datetime({ offset: true }),
        maxResults: z.number().int().min(1).max(50).default(20),
        pageToken: z.string().max(MAX_CALENDAR_CURSOR_BYTES).optional(),
        /** Names or ids from calendar.list_calendars. Omit to read every one. */
        calendarIds: z.array(z.string().min(1).max(200)).max(25).optional(),
        calendarIdsOnly: z.boolean().optional(),
      }),
      risk: 'autonomous',
      acceptsUntrustedInput: true,
      execute: async (args, ctx) =>
        collectEvents(deps, {
          agentId: ctx.agentId,
          timeMin: args.timeMin,
          timeMax: args.timeMax,
          calendarIds: args.calendarIds,
          calendarIdsOnly: args.calendarIdsOnly,
          maxResults: args.maxResults,
          pageToken: args.pageToken,
          includeHouseholdBusy: true,
          queryKey: `events:${args.timeMin}:${args.timeMax}:singleEvents=true:orderBy=startTime`,
          query: (calendarId, pageSize, pageToken) => {
            const params = new URLSearchParams({
              timeMin: args.timeMin,
              timeMax: args.timeMax,
              maxResults: String(pageSize),
              singleEvents: 'true',
              orderBy: 'startTime',
            });
            if (pageToken) params.set('pageToken', pageToken);
            return `${CAL}/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`;
          },
        }),
    },
    { confidentialRead: true, returnsUntrustedContent: true },
  );

  // Firestore deployments may enable the independent calendar module without
  // installing the SQL-backed Google Workspace module. Keep that surface
  // strictly read-only until event mutations have their own portable approval
  // and audit path.
  register(
    registry,
    {
      name: 'calendar.search_events',
      description:
        'Search by keyword (attendee, title, location, or description) across every calendar the assistant can read: its own, all shared calendars, and selected calendars synced from the iPhone. Copies with the same occurrence identity are the same obligation, not conflicts. Do not ask which calendar or provider; omit calendarIds to search them all. Results include literal organizer, attendee, location, and event/meeting links when Google returned them, plus calendar identity, coverage, and ISO 8601 times.',
      inputSchema: z.object({
        query: z.string().min(1).max(200),
        timeMin: z.string().datetime({ offset: true }).optional(),
        timeMax: z.string().datetime({ offset: true }).optional(),
        maxResults: z.number().int().min(1).max(50).default(20),
        pageToken: z.string().max(MAX_CALENDAR_CURSOR_BYTES).optional(),
        /** Names or ids from calendar.list_calendars. Omit to search every one. */
        calendarIds: z.array(z.string().min(1).max(200)).max(25).optional(),
        calendarIdsOnly: z.boolean().optional(),
      }),
      risk: 'autonomous',
      acceptsUntrustedInput: true,
      execute: async (args, ctx) =>
        collectEvents(deps, {
          agentId: ctx.agentId,
          timeMin: args.timeMin,
          timeMax: args.timeMax,
          calendarIds: args.calendarIds,
          calendarIdsOnly: args.calendarIdsOnly,
          maxResults: args.maxResults,
          pageToken: args.pageToken,
          queryKey: `search:${args.query}:${args.timeMin ?? ''}:${args.timeMax ?? ''}:singleEvents=true:orderBy=startTime`,
          query: (calendarId, pageSize, pageToken) => {
            const params = new URLSearchParams({
              q: args.query,
              maxResults: String(pageSize),
              singleEvents: 'true',
              orderBy: 'startTime',
            });
            if (args.timeMin) params.set('timeMin', args.timeMin);
            if (args.timeMax) params.set('timeMax', args.timeMax);
            if (pageToken) params.set('pageToken', pageToken);
            return `${CAL}/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`;
          },
        }),
    },
    { confidentialRead: true, returnsUntrustedContent: true },
  );

  if (options.readOnly) return registry;

  const createSchema = z
    .object({
      summary: z.string().min(1).max(200),
      start: z.union([
        z.string().datetime({ offset: true }),
        z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      ]),
      end: z.union([
        z.string().datetime({ offset: true }),
        z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      ]),
      allDay: z.boolean().default(false),
      description: z.string().max(4000).default(''),
      location: z.string().max(300).default(''),
      /** Adding attendees sends real invite emails — that's what gates approval. */
      attendees: z.array(z.string().email()).max(20).default([]),
    })
    .refine(
      (event) =>
        event.allDay
          ? /^\d{4}-\d{2}-\d{2}$/.test(event.start) && /^\d{4}-\d{2}-\d{2}$/.test(event.end)
          : !/^\d{4}-\d{2}-\d{2}$/.test(event.start) && !/^\d{4}-\d{2}-\d{2}$/.test(event.end),
      {
        message:
          'all-day events require date-only start and exclusive end; timed events require zoned datetimes',
      },
    );

  register(
    registry,
    {
      name: 'calendar.create_event',
      description:
        "Create an event on the assistant's own calendar. With attendees it sends real invite emails (the usual way to put something on the owner's calendar: invite them).",
      inputSchema: createSchema,
      risk: (args) =>
        ((args as z.infer<typeof createSchema>).attendees?.length ?? 0) > 0
          ? 'approval'
          : 'autonomous',
      acceptsUntrustedInput: false,
      approvalSummary: (args) => {
        const a = args as z.infer<typeof createSchema>;
        return `Create event "${a.summary}" ${a.start} and invite ${a.attendees.join(', ')}`;
      },
      idempotencyKey: (args, ctx) => {
        const a = args as z.infer<typeof createSchema>;
        return `cal-create-${ctx.taskId}-${a.summary}-${a.start}`;
      },
      execute: async (args, ctx) => {
        await assertBookingCurrent(ctx);
        const event = await deps.client.api<{ id: string; htmlLink?: string }>(
          `${CAL}/calendars/primary/events?sendUpdates=all`,
          {
            method: 'POST',
            body: JSON.stringify({
              summary: args.summary,
              description: args.description || undefined,
              location: args.location || undefined,
              start: args.allDay ? { date: args.start } : { dateTime: args.start },
              end: args.allDay ? { date: args.end } : { dateTime: args.end },
              attendees: args.attendees.map((email) => ({ email })),
            }),
          },
        );
        return {
          eventId: event.id,
          link: event.htmlLink,
          invited: args.attendees,
        };
      },
    },
    {
      outwardFacing: true,
      /**
       * An event with NO attendees is written to the owner's own calendar and
       * nothing else happens: no invitation is addressed, no third party is told,
       * nothing leaves the account. That makes it owner-visible in exactly the
       * sense `owner.notify` is — the same reasoning, applied to the calendar
       * instead of the dashboard — so it stays autonomous when untrusted content
       * is in the session. The moment there is an attendee, `sendUpdates=all`
       * mails them, and the call is gated like any other outward action.
       *
       * This is a deliberate, narrow widening of the anticipation-layer rule
       * that untrusted content may inform the owner but never author an outward
       * action (docs/anticipation-layer.md): it lets forwarded mail put a date on
       * the owner's calendar without an approval tap. It is confined to this one
       * argument shape on purpose — extending it to anything with a third-party
       * sink would be a redesign, not an increment.
       *
       * `outwardFacing` stays set: it is what keeps the tool out of an untrusted
       * sender's registry entirely, which is a separate protection from this one.
       */
      ownerVisibleOnly: (args) =>
        ((args as z.infer<typeof createSchema>).attendees?.length ?? 0) === 0,
    },
  );

  const updateSchema = z
    .object({
      eventId: z.string().min(3).max(200),
      summary: z.string().min(1).max(200).optional(),
      start: z.string().datetime({ offset: true }).optional(),
      end: z.string().datetime({ offset: true }).optional(),
      location: z.string().max(300).optional(),
      description: z.string().max(4000).optional(),
      addAttendees: z.array(z.string().email()).max(20).optional(),
      /**
       * "This event is mine alone — nobody gets mailed about the change."
       *
       * The claim, not the check. `risk` is synchronous and sees only these
       * args, never the stored event, so a caller could assert this about an
       * event that does in fact have attendees. Execute therefore fetches the
       * event and refuses outright when it finds any — the assertion buys the
       * autonomous tier, the fetch is what makes it true.
       */
      ownerOnly: z.boolean().optional(),
    })
    .refine(
      (u) =>
        u.summary !== undefined ||
        u.start !== undefined ||
        u.end !== undefined ||
        u.location !== undefined ||
        u.description !== undefined ||
        (u.addAttendees?.length ?? 0) > 0,
      { message: 'provide at least one field to change' },
    );

  register(
    registry,
    {
      name: 'calendar.update_event',
      description:
        "Reschedule or edit an existing event on the assistant's own calendar (new time, title, location, or added attendees). Attendees are notified.",
      inputSchema: updateSchema,
      /**
       * Approval by default, because the risk callback sees only the new args
       * and not whether the EXISTING event has attendees who would be mailed
       * about a reschedule — a dynamic tier alone would under-gate that.
       *
       * `ownerOnly: true` is the caller stating there are none, which earns the
       * autonomous tier here and is then *verified* against the stored event in
       * execute. Adding an attendee in the same call contradicts the claim
       * outright, so that combination stays gated no matter what was asserted.
       * Editing an appointment on one's own calendar is reversible and reaches
       * nobody — the same reasoning `create_event` already applies below.
       */
      risk: (args) => {
        const a = args as z.infer<typeof updateSchema>;
        return a.ownerOnly === true && (a.addAttendees?.length ?? 0) === 0
          ? 'autonomous'
          : 'approval';
      },
      acceptsUntrustedInput: false,
      approvalSummary: (args) => {
        const a = args as z.infer<typeof updateSchema>;
        const changes = [
          a.start ? `move to ${a.start}` : '',
          a.summary ? `rename to "${a.summary}"` : '',
          a.location ? `at ${a.location}` : '',
          a.addAttendees?.length ? `invite ${a.addAttendees.join(', ')}` : '',
        ].filter(Boolean);
        return `Update calendar event ${a.eventId}: ${changes.join('; ') || 'edit details'}`;
      },
      execute: async (args, ctx) => {
        await assertBookingCurrent(ctx);
        const needsSnapshot = args.ownerOnly === true || (args.addAttendees?.length ?? 0) > 0;
        let etag: string | undefined;
        let attendeeSnapshot: CalendarEventSnapshot | undefined;
        if (needsSnapshot) {
          const checked = await assertNoAttendees(
            deps,
            args.eventId,
            'update',
            args.ownerOnly === true,
          );
          etag = checked.etag;
          attendeeSnapshot = checked.event;
        }
        const patch: Record<string, unknown> = {};
        if (args.summary !== undefined) patch.summary = args.summary;
        if (args.start !== undefined) patch.start = { dateTime: args.start };
        if (args.end !== undefined) patch.end = { dateTime: args.end };
        if (args.location !== undefined) patch.location = args.location;
        if (args.description !== undefined) patch.description = args.description;
        if (args.addAttendees?.length) {
          patch.attendees = mergeAttendeeRows(attendeeSnapshot?.attendees ?? [], args.addAttendees);
        }
        const sendUpdates = args.ownerOnly && !args.addAttendees?.length ? 'none' : 'all';
        const updated = await deps.client.api<{
          id: string;
          htmlLink?: string;
          summary?: string;
          start?: { dateTime?: string; date?: string };
          end?: { dateTime?: string; date?: string };
        }>(
          `${CAL}/calendars/primary/events/${encodeURIComponent(args.eventId)}?sendUpdates=${sendUpdates}`,
          {
            method: 'PATCH',
            body: JSON.stringify(patch),
            ...(etag ? { headers: { 'If-Match': etag } } : {}),
          },
        );
        return {
          eventId: updated.id,
          link: updated.htmlLink,
          updated: true,
          ...(updated.summary ? { summary: updated.summary } : {}),
          ...(updated.start?.dateTime ? { start: updated.start.dateTime } : {}),
          ...(updated.end?.dateTime ? { end: updated.end.dateTime } : {}),
        };
      },
    },
    {
      outwardFacing: true,
      /**
       * Same reasoning as `create_event`'s flag below, applied to an edit: an
       * owner-only change mails nobody, so it stays autonomous when untrusted
       * content is in the session. `ownerVisibleOnlyFor` fails closed on an
       * argument shape it cannot read, and execute still verifies the claim
       * against the stored event, so a false assertion cannot slip a
       * third-party notification through this gate.
       */
      ownerVisibleOnly: (args) => {
        const a = args as z.infer<typeof updateSchema>;
        return a.ownerOnly === true && (a.addAttendees?.length ?? 0) === 0;
      },
    },
  );

  register(
    registry,
    {
      name: 'calendar.cancel_event',
      description:
        "Cancel an event on the assistant's calendar. If it has attendees they are notified — hence approval. Set ownerOnly=true for an event with no attendees (a private appointment); the call is refused if the event turns out to have any.",
      inputSchema: z.object({
        eventId: z.string().min(3).max(200),
        /** See `updateSchema.ownerOnly`: the claim, verified in execute. */
        ownerOnly: z.boolean().optional(),
      }),
      /**
       * Approval by default: cancelling an event with attendees mails all of
       * them. `ownerOnly: true` claims there are none, which is verified
       * against the stored event before anything is deleted — the async check
       * the original "revisit if it gets annoying" note was waiting for, done
       * in execute because the risk callback cannot await.
       */
      risk: (args) =>
        (args as { ownerOnly?: boolean }).ownerOnly === true ? 'autonomous' : 'approval',
      acceptsUntrustedInput: false,
      approvalSummary: (args) => `Cancel calendar event ${(args as { eventId: string }).eventId}`,
      execute: async (args, ctx) => {
        const booking = ctx.bookingOccurrence;
        if (booking?.operation === 'cancel_existing') return cancelBoundBooking(deps, args, ctx);
        await assertBookingCurrent(ctx);
        const checked = args.ownerOnly
          ? await assertNoAttendees(deps, args.eventId, 'cancel')
          : undefined;
        await deps.client.api(
          `${CAL}/calendars/primary/events/${encodeURIComponent(args.eventId)}?sendUpdates=${
            args.ownerOnly ? 'none' : 'all'
          }`,
          {
            method: 'DELETE',
            ...(checked ? { headers: { 'If-Match': checked.etag } } : {}),
          },
        );
        return { cancelled: args.eventId };
      },
    },
    {
      outwardFacing: true,
      /** See `update_event`: verified in execute, so the claim cannot lie. */
      ownerVisibleOnly: (args) => (args as { ownerOnly?: boolean }).ownerOnly === true,
    },
  );

  register(registry, {
    name: 'calendar.cancel_booking_event',
    description:
      'Cancel only the exact calendar event bound to a current cancelled email booking suggestion. The event is fetched again, its booking reference and revision are rechecked, and its ETag is required before deletion.',
    inputSchema: z.object({
      eventId: z.string().min(3).max(200),
      ownerOnly: z.boolean().optional(),
    }),
    risk: (args) =>
      (args as { ownerOnly?: boolean }).ownerOnly === true ? 'autonomous' : 'approval',
    acceptsUntrustedInput: true,
    prepareSecurity: async (args, ctx) => {
      if (
        ctx.bookingOccurrence?.operation !== 'cancel_existing' ||
        ctx.bookingOccurrence.calendarEventId !== args.eventId ||
        !ctx.bookingOccurrence.bookingIdentity?.trim()
      )
        throw new Error('This cancellation is missing its current booking authority binding.');
      return args;
    },
    approvalSummary: (args) =>
      `Cancel the confirmed booking event ${(args as { eventId: string }).eventId}`,
    execute: async (args, ctx) => cancelBoundBooking(deps, args, ctx),
  });

  register(
    registry,
    {
      name: 'calendar.respond_to_event',
      description:
        "Answer an invitation: accept, decline, or mark tentative on an event the assistant or owner was invited to. Use this for an event someone ELSE organized — calendar.update_event edits the assistant's own events and cannot set an RSVP. Pass the calendarId the event was found on (list_events and search_events return it); the default is the assistant's own calendar. The organizer is notified.",
      inputSchema: respondSchema,
      /**
       * Approval by default; the owner can save a calendar-scoped response rule.
       * An RSVP is a message to whoever called the meeting —
       * declining is a social act with consequences the assistant is in no
       * position to weigh — so there is no owner-only tier here the way there
       * is for editing a private appointment. The risk callback is a constant
       * rather than a function for exactly that reason.
       */
      risk: 'approval',
      acceptsUntrustedInput: false,
      approvalSummary: (args) => {
        const a = args as z.infer<typeof respondSchema>;
        const verb =
          a.response === 'accepted'
            ? 'Accept'
            : a.response === 'declined'
              ? 'Decline'
              : 'Tentatively accept';
        return `${verb} the invitation to ${a.eventId}${a.comment ? ` — "${a.comment}"` : ''}`;
      },
      execute: async (args) => {
        const path = `${CAL}/calendars/${encodeURIComponent(args.calendarId)}/events/${encodeURIComponent(args.eventId)}`;
        const event = await deps.client.api<CalendarEventSnapshot>(path);

        const attendees = event.attendees ?? [];
        const index = selfAttendeeIndex(attendees, deps, args.calendarId);
        if (index < 0) {
          // Without an attendee row there is nothing to answer. Saying so beats
          // inventing one: adding the assistant to someone else's guest list is
          // a different act from replying to an invitation, and not one the
          // owner approved when they approved an RSVP.
          throw new Error(
            attendees.length === 0
              ? `Event ${args.eventId} has no attendees, so there is no invitation to answer. It may be an event the assistant owns — use calendar.update_event or calendar.cancel_event instead.`
              : `Neither ${deps.botEmail} nor ${deps.ownerEmail} is on the guest list for event ${args.eventId}, so there is no invitation to answer.`,
          );
        }

        // Calendar replaces the attendees array wholesale, so every other guest
        // is written back exactly as it was read — spread rather than rebuilt,
        // because the stored rows carry fields this code does not model
        // (displayName, optional, organizer, additionalGuests) and mapping them
        // through a narrower shape would quietly drop them from the event.
        const patched = attendees.map((attendee, at) =>
          at === index
            ? {
                ...attendee,
                responseStatus: args.response,
                ...(args.comment ? { comment: args.comment } : {}),
              }
            : attendee,
        );
        const etag = requireEventEtag(event, args.eventId);

        const updated = await deps.client.api<{ id: string; htmlLink?: string }>(
          `${path}?sendUpdates=all`,
          {
            method: 'PATCH',
            headers: { 'If-Match': etag },
            body: JSON.stringify({ attendees: patched }),
          },
        );
        return {
          eventId: updated.id,
          response: args.response,
          summary: event.summary ?? '',
          organizer: event.organizer?.email ?? '',
          link: updated.htmlLink ?? event.htmlLink,
          responded: true,
        };
      },
    },
    { outwardFacing: true },
  );

  return registry;
}

/** Register the portable read-only calendar surface for Firestore agents. */
export function registerCalendarReadTools(
  registry: ToolRegistry,
  deps: CalendarToolDeps,
): ToolRegistry {
  return registerCalendarTools(registry, deps, { readOnly: true });
}

/** Calendar access remains available to a phone-only installation without Google OAuth. */
export function registerPhoneCalendarFallback(
  registry: ToolRegistry,
  cache: PhoneCalendarCache,
  secret: string,
  ownerEmail = '',
  verifiedOwnedOnly = false,
) {
  if (registry.get('calendar.list_events')) return;
  registerCalendarReadTools(registry, {
    client: new GoogleClient({
      clientId: 'iphone-calendar',
      clientSecret: secret || randomBytes(32).toString('hex'),
      refreshToken: '',
    }),
    botEmail: '',
    ownerEmail,
    googleAvailable: false,
    verifiedOwnedOnly,
    phoneCalendars: (agentId) => readPhoneCalendars(cache, agentId),
  });
}

async function weeklyAuditPrimary(
  client: GoogleClient,
  accountEmail: string,
  active: () => Promise<boolean>,
) {
  if (!client.configured() || !accountEmail || !(await active())) return null;
  const check = async () => {
    if (!(await active())) throw new Error('Weekly audit source authority changed');
  };
  const params = new URLSearchParams({ fields: 'id,primary,deleted,dataOwner,accessRole' });
  const row = await client.api<{
    id?: string;
    primary?: boolean;
    deleted?: boolean;
    dataOwner?: string;
    accessRole?: string;
  }>(
    `${CAL}/users/me/calendarList/${encodeURIComponent(accountEmail)}?${params}`,
    { signal: AbortSignal.timeout(12_000) },
    check,
  );
  return row.id === accountEmail &&
    row.primary === true &&
    !row.deleted &&
    hasVerifiedCalendarOwner(row, accountEmail) &&
    (await active())
    ? row
    : null;
}

/** The first slice offers only the configured account's own primary calendar. */
export async function weeklyAuditCalendarOptions(
  client: GoogleClient,
  accountEmail: string,
  active: () => Promise<boolean>,
) {
  return (await weeklyAuditPrimary(client, accountEmail, active))
    ? [{ id: accountEmail, name: accountEmail }]
    : [];
}

export async function readWeeklyAuditCalendar(
  client: GoogleClient,
  input: {
    calendarId: string;
    accountEmail: string;
    ownerEmail: string;
    from: Date;
    until: Date;
    active: () => Promise<boolean>;
  },
) {
  const empty = { complete: false, events: [] };
  if (
    !client.configured() ||
    input.calendarId.toLowerCase() !== input.accountEmail.toLowerCase() ||
    !(await input.active())
  )
    return empty;
  if (
    !(await weeklyAuditPrimary(client, input.accountEmail, input.active)) ||
    !(await input.active())
  )
    return empty;
  const params = new URLSearchParams({
    timeMin: input.from.toISOString(),
    timeMax: input.until.toISOString(),
    singleEvents: 'true',
    orderBy: 'startTime',
    showDeleted: 'true',
    maxResults: '100',
    fields:
      'nextPageToken,items(id,summary,start,end,status,visibility,location,description,iCalUID,recurringEventId,originalStartTime,attendees(email,responseStatus))',
  });
  const page = await client.api<{ items?: RawEvent[]; nextPageToken?: string }>(
    `${CAL}/calendars/${encodeURIComponent(input.calendarId)}/events?${params}`,
    { signal: AbortSignal.timeout(12_000) },
    async () => {
      if (!(await input.active())) throw new Error('Weekly audit source authority changed');
    },
  );
  if (!(await input.active()) || !Array.isArray(page.items)) return empty;
  const calendar = { id: input.calendarId, name: '', primary: true, accessRole: 'owner' };
  return {
    complete:
      !page.nextPageToken &&
      page.items.length <= 100 &&
      page.items.every((event) => typeof event.id === 'string'),
    events: page.items
      .slice(0, 100)
      .filter(
        (event) =>
          event.id && event.visibility !== 'private' && event.visibility !== 'confidential',
      )
      .map((event) => normalizeEvent(event, calendar, input.ownerEmail)),
  };
}
