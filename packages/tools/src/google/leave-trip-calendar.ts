import type { Config } from '@assistant/config';
import { googleHouseholdExtendedPurposesReady } from '@assistant/config/google-calendar';
import {
  type ExecutionPersistence,
  GOOGLE_CALENDAR_READ_SCOPE,
  isLeaveTripDetailPurpose,
  type LeaveTripCalendarReader,
  type LeaveTripOccurrence,
  type LeaveTripOption,
  leaveTripOccurrenceRef,
  leaveTripZone,
  normalizeLeaveTripInstant,
} from '@assistant/persistence';
import { fetchOutdoorCalendarSource } from './calendar.js';
import { personalCalendarAccountResolver } from './personal-calendar-account.js';

const CALENDAR = 'https://www.googleapis.com/calendar/v3';
const FIELDS =
  'id,status,visibility,transparency,summary,start,end,location,hangoutLink,conferenceData,iCalUID,recurringEventId,originalStartTime,attendees(email,responseStatus),attendeesOmitted';
type Event = {
  id?: string;
  status?: string;
  visibility?: string;
  transparency?: string;
  summary?: string;
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string };
  location?: string;
  hangoutLink?: string;
  conferenceData?: object;
  iCalUID?: string;
  recurringEventId?: string;
  originalStartTime?: { dateTime?: string };
  attendees?: { email?: string; responseStatus?: string }[];
  attendeesOmitted?: boolean;
};

function eligibleEvent(
  raw: Event,
  calendarId: string,
  zone: string | undefined,
  email: string,
): LeaveTripOccurrence | null {
  const ref = leaveTripOccurrenceRef.safeParse({ calendarId, eventId: raw.id });
  const start = normalizeLeaveTripInstant(raw.start?.dateTime);
  const end = normalizeLeaveTripInstant(raw.end?.dateTime);
  const originalStart = normalizeLeaveTripInstant(raw.originalStartTime?.dateTime);
  const venueZone = leaveTripZone.safeParse(raw.start?.timeZone ?? zone);
  const title = raw.summary?.trim().slice(0, 160);
  const location = raw.location?.trim();
  const attendees = raw.attendees?.filter((attendee) => attendee.email?.toLowerCase() === email);
  if (
    !ref.success ||
    !start ||
    !end ||
    end <= start ||
    !venueZone.success ||
    !title ||
    !location ||
    location.length > 300 ||
    /:\/\/|\b(online|virtual|remote|tbd)\b/i.test(location) ||
    raw.status !== 'confirmed' ||
    raw.visibility === 'private' ||
    raw.visibility === 'confidential' ||
    raw.transparency === 'transparent' ||
    raw.hangoutLink ||
    raw.conferenceData ||
    raw.attendeesOmitted ||
    attendees?.length !== 1 ||
    attendees[0]?.responseStatus !== 'accepted' ||
    !!raw.recurringEventId !== !!originalStart
  )
    return null;
  return {
    ...ref.data,
    title,
    start,
    end,
    originalStart,
    ...(raw.start?.dateTime ? { providerStart: raw.start.dateTime } : {}),
    uid: raw.iCalUID ?? null,
    location,
    venueZone: venueZone.data,
  };
}

const eventsPath = (id: string) => `${CALENDAR}/calendars/${encodeURIComponent(id)}/events`;

export function leaveTripCalendar(
  config: Config,
  persistence: Pick<
    ExecutionPersistence,
    'googleCalendarConnection' | 'listHouseholdCalendarContacts'
  >,
) {
  const resolve = personalCalendarAccountResolver(config, persistence);
  const ownerEmail = config.OWNER_EMAIL.trim().toLowerCase();

  async function authority(agentId: string) {
    const state = await persistence.googleCalendarConnection?.get(agentId);
    const connection = state?.connection;
    const selection = state?.household;
    if (
      !ownerEmail ||
      state?.ownerId !== agentId ||
      !connection ||
      !selection ||
      connection.status !== 'connected' ||
      connection.account.email.toLowerCase() !== ownerEmail ||
      !connection.scopes.includes(GOOGLE_CALENDAR_READ_SCOPE)
    )
      return null;
    const account = await resolve?.(agentId);
    if (
      !account ||
      account.connectionId !== connection.id ||
      account.subject !== connection.account.subject ||
      !account.assertCalendarSettingsCurrent
    )
      return null;
    // Attribution-only edits can have a different revision from the base
    // Calendar selection. The saved trip and both store fences use the base
    // revision. The personal client separately checks its attributed snapshot.
    const current = await persistence.googleCalendarConnection?.get(agentId);
    if (
      current?.connection?.id !== connection.id ||
      current.connection.account.subject !== connection.account.subject ||
      current.connection.status !== 'connected' ||
      current.household?.revision !== selection.revision
    )
      return null;
    await account.assertCalendarSettingsCurrent();
    const choices = selection.choices.filter(
      ({ id, purpose }) =>
        leaveTripOccurrenceRef.shape.calendarId.safeParse(id).success &&
        isLeaveTripDetailPurpose(purpose) &&
        (purpose === 'household' || googleHouseholdExtendedPurposesReady(config)),
    );
    return {
      account,
      choices,
      binding: {
        connectionId: connection.id,
        subject: connection.account.subject,
        selectionRevision: selection.revision,
      },
    };
  }

  async function ownerCalendar(
    account: NonNullable<Awaited<ReturnType<typeof authority>>>['account'],
    id: string,
    signal: AbortSignal,
  ) {
    const row = await fetchOutdoorCalendarSource(account.client, id, signal);
    if (
      row.id !== id ||
      row.deleted ||
      row.accessRole !== 'owner' ||
      (row.dataOwner ? row.dataOwner.toLowerCase() !== ownerEmail : row.primary !== true)
    )
      return null;
    await account.assertCalendarSettingsCurrent?.();
    return row;
  }

  const read: LeaveTripCalendarReader = async (agentId, ref, expected) => {
    if (!leaveTripOccurrenceRef.safeParse(ref).success) return null;
    const current = await authority(agentId);
    if (!current?.choices.some(({ id }) => id === ref.calendarId)) return null;
    const { account, binding } = current;
    if (
      expected &&
      (expected.connectionId !== binding.connectionId ||
        expected.subject !== binding.subject ||
        expected.selectionRevision !== binding.selectionRevision)
    )
      return null;
    const signal = AbortSignal.timeout(6_000);
    const roster = await ownerCalendar(account, ref.calendarId, signal);
    if (!roster) return null;
    const fields = new URLSearchParams({ fields: FIELDS });
    const event = await account.client.api<Event>(
      `${eventsPath(ref.calendarId)}/${encodeURIComponent(ref.eventId)}?${fields}`,
      { signal },
    );
    if (event.id !== ref.eventId || !(await ownerCalendar(account, ref.calendarId, signal)))
      return null;
    return {
      ...binding,
      event:
        event.status === 'cancelled'
          ? 'cancelled'
          : (eligibleEvent(event, ref.calendarId, roster.timeZone, ownerEmail) ?? 'ineligible'),
    };
  };

  return {
    read,
    async list(agentId: string, now: Date) {
      const current = await authority(agentId);
      if (!current) return [];
      const signal = AbortSignal.timeout(8_000);
      const events: LeaveTripOption[] = [];
      const { connectionId, selectionRevision } = current.binding;
      for (const { id } of current.choices.slice(0, 10)) {
        const roster = await ownerCalendar(current.account, id, signal);
        if (!roster) continue;
        const query = new URLSearchParams({
          singleEvents: 'true',
          orderBy: 'startTime',
          maxResults: '50',
          timeMin: now.toISOString(),
          timeMax: new Date(+now + 7 * 86_400_000).toISOString(),
          fields: `items(${FIELDS})`,
        });
        const page = await current.account.client.api<{ items?: Event[] }>(
          `${eventsPath(id)}?${query}`,
          { signal },
        );
        if (!(await ownerCalendar(current.account, id, signal))) continue;
        for (const raw of page.items ?? []) {
          const event = eligibleEvent(raw, id, roster.timeZone, ownerEmail);
          if (event && Date.parse(event.start) > +now)
            events.push({ ...event, connectionId, selectionRevision });
        }
      }
      return events.sort((a, b) => a.start.localeCompare(b.start)).slice(0, 40);
    },
  };
}
