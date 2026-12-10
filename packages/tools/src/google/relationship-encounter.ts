import {
  type AuthorizedEncounterEvent,
  type GoogleCalendarConnectionRepository,
  selectedEncounterCalendarSource,
} from '@assistant/persistence';
import { isVerifiedOwnedGoogleCalendar } from './calendar.js';
import type { GoogleClient } from './client.js';

const api = 'https://www.googleapis.com/calendar/v3';
const eventFields =
  'id,status,visibility,start(dateTime),end(dateTime),recurringEventId,originalStartTime(dateTime),attendees(email),attendeesOmitted';

type ProviderEvent = {
  id?: string;
  status?: string;
  visibility?: string;
  start?: { dateTime?: string };
  end?: { dateTime?: string };
  originalStartTime?: { dateTime?: string };
  recurringEventId?: string;
  attendees?: { email?: string }[];
  attendeesOmitted?: boolean;
};

export type GoogleEncounterSourceRead =
  | { status: 'event_read'; event: AuthorizedEncounterEvent }
  | { status: 'outside_permission' | 'unavailable' | 'no_eligible_event' };

/**
 * Read one Google occurrence without changing it. The caller supplies a
 * server-side authority check for the exact previously authorized source.
 */
export async function readAuthorizedGoogleEncounter(
  client: GoogleClient,
  input: {
    calendarId: string;
    eventId: string;
    ownerEmail: string;
    authority: string;
    assertCurrent: () => Promise<boolean>;
  },
): Promise<GoogleEncounterSourceRead> {
  const { calendarId, eventId, ownerEmail, authority, assertCurrent } = input;
  // Provider aliases and phone mirrors are not eligible for this exact read.
  const exactId = (id: string) =>
    Boolean(id && id.length <= 1024 && !['.', '..', 'primary'].includes(id));
  if (
    !exactId(calendarId) ||
    !exactId(eventId) ||
    calendarId.startsWith('iphone:') ||
    !ownerEmail ||
    !authority
  )
    return { status: 'outside_permission' };
  try {
    const signal = AbortSignal.timeout(8_000);
    if (
      !(await assertCurrent()) ||
      !(await isVerifiedOwnedGoogleCalendar(client, ownerEmail, calendarId, signal)) ||
      !(await assertCurrent())
    )
      return { status: 'outside_permission' };
    const raw = await client.api<ProviderEvent>(
      `${api}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}?fields=${encodeURIComponent(eventFields)}`,
      { signal },
    );
    if (
      !(await assertCurrent()) ||
      !(await isVerifiedOwnedGoogleCalendar(client, ownerEmail, calendarId, signal)) ||
      !(await assertCurrent())
    )
      return { status: 'outside_permission' };
    if (
      raw?.id !== eventId ||
      raw.status !== 'confirmed' ||
      raw.visibility === 'private' ||
      raw.visibility === 'confidential' ||
      !raw.start?.dateTime ||
      !raw.end?.dateTime ||
      raw.attendeesOmitted ||
      (raw.recurringEventId && !raw.originalStartTime?.dateTime)
    )
      return { status: 'no_eligible_event' };
    return {
      status: 'event_read',
      event: {
        authority,
        calendarId,
        eventId,
        status: 'confirmed',
        start: raw.start.dateTime,
        end: raw.end.dateTime,
        ...(raw.recurringEventId ? { recurringEventId: raw.recurringEventId } : {}),
        ...(raw.originalStartTime?.dateTime
          ? { originalStartTime: raw.originalStartTime.dateTime }
          : {}),
        attendeeEmails: (raw.attendees ?? []).flatMap((person) =>
          typeof person.email === 'string' ? [person.email] : [],
        ),
      },
    };
  } catch {
    return { status: 'unavailable' };
  }
}

/** Use only a currently selected owner-owned personal detail calendar. */
export async function readSelectedGoogleEncounter(
  repository: Pick<GoogleCalendarConnectionRepository, 'get'>,
  makeClient: (connectionId: string, assertCurrent: () => Promise<void>) => GoogleClient,
  input: { ownerId: string; calendarId: string; eventId: string; expectedAuthority?: string },
): Promise<GoogleEncounterSourceRead> {
  const { ownerId, calendarId, eventId, expectedAuthority } = input;
  try {
    const current = async () =>
      selectedEncounterCalendarSource(await repository.get(ownerId), ownerId, calendarId);
    const source = await current();
    if (!source || (expectedAuthority && source.authority !== expectedAuthority))
      return { status: 'outside_permission' };
    const assertCurrent = async () => (await current())?.authority === source.authority;
    const client = makeClient(source.connectionId, async () => {
      if (!(await assertCurrent())) throw new Error('Calendar authority changed');
    });
    return await readAuthorizedGoogleEncounter(client, {
      calendarId,
      eventId,
      ownerEmail: source.email,
      authority: source.authority,
      assertCurrent,
    });
  } catch {
    return { status: 'unavailable' };
  }
}
