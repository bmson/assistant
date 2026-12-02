import {
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionRepository,
  type GoogleCalendarConnectionState,
} from '@assistant/persistence';
import type { GoogleClient } from './client.js';

const API = 'https://www.googleapis.com/calendar/v3';
const MAX_SOURCES = 10;
const unavailable = { events: [], status: 'unavailable' } as const;
type Event = { summary: string; start: string; calendar: string; status?: string };
type Review = { events: readonly Event[]; status: 'unavailable' | 'partial' | 'available' };

/** The B2 repositories project settings only for the current connection. */
function householdSelection(state: GoogleCalendarConnectionState | null) {
  const household = state?.household;
  if (!household) return null;
  const ids = household.choices.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) return null;
  return {
    revision: household.revision,
    ids: household.choices.filter(({ purpose }) => purpose === 'household').map(({ id }) => id),
  };
}

type Metadata = {
  id?: string;
  primary?: boolean;
  dataOwner?: string;
  accessRole?: string;
  hidden?: boolean;
  deleted?: boolean;
  summary?: string;
  summaryOverride?: string;
};

async function detailSource(client: GoogleClient, id: string, email: string, signal: AbortSignal) {
  const calendar = await client.api<Metadata>(
    `${API}/users/me/calendarList/${encodeURIComponent(id)}?fields=id,primary,dataOwner,accessRole,hidden,deleted,summary,summaryOverride`,
    { signal },
  );
  const dataOwner = calendar.dataOwner?.toLowerCase();
  const expectedOwner = email.toLowerCase();
  if (
    calendar.id !== id ||
    calendar.hidden === true ||
    calendar.deleted === true ||
    calendar.accessRole !== 'owner' ||
    (dataOwner ? dataOwner !== expectedOwner : calendar.primary !== true)
  )
    return null;
  const school = /\b(?:school|academy|kindergarten|preschool)\b/iu;
  if (school.test(calendar.summary ?? '') || school.test(calendar.summaryOverride ?? ''))
    return null;
  return (calendar.summaryOverride || calendar.summary || id).trim();
}

type ProviderEvent = {
  summary?: string;
  start?: { date?: string; dateTime?: string };
  status?: string;
};

/** Read only exact, currently selected, verified owner-owned personal Calendar IDs. */
export async function readFamilyOccasionCalendar(
  repository: Pick<GoogleCalendarConnectionRepository, 'get'>,
  makeClient: (connectionId: string, assertCurrent: () => Promise<void>) => GoogleClient,
  ownerId: string,
  now = new Date(),
): Promise<Review> {
  try {
    const state = await repository.get(ownerId);
    const connection = state?.connection;
    const selected = householdSelection(state);
    if (
      !connection ||
      connection.status !== 'connected' ||
      !connection.scopes.includes(GOOGLE_CALENDAR_READ_SCOPE) ||
      !selected?.ids.length ||
      selected.ids.length > MAX_SOURCES
    )
      return unavailable;
    const assertCurrent = async () => {
      const latest = await repository.get(ownerId);
      const live = latest?.connection;
      const selection = householdSelection(latest);
      if (
        !live ||
        live.id !== connection.id ||
        live.status !== 'connected' ||
        !live.scopes.includes(GOOGLE_CALENDAR_READ_SCOPE) ||
        live.account.subject !== connection.account.subject ||
        live.account.email !== connection.account.email ||
        selection?.revision !== selected.revision ||
        JSON.stringify(selection.ids) !== JSON.stringify(selected.ids)
      )
        throw new Error('Family Calendar selection changed');
    };
    const client = makeClient(connection.id, assertCurrent);
    const start = new Date(now);
    start.setUTCFullYear(start.getUTCFullYear() - 1);
    const end = new Date(now);
    end.setUTCFullYear(end.getUTCFullYear() + 1);
    const signal = AbortSignal.timeout(15_000);
    const events: Event[] = [];
    let complete = true;
    let eligible = 0;
    for (const id of selected.ids) {
      // Do not let provider aliases (especially "primary") address a different calendar.
      if (id === 'primary' || id === '.' || id === '..') {
        complete = false;
        continue;
      }
      const rows: Event[] = [];
      try {
        let calendar: string | null = null;
        for (const q of ['birthday', 'anniversary']) {
          calendar = await detailSource(client, id, connection.account.email, signal);
          if (!calendar) throw new Error('Family Calendar no longer eligible');
          const params = new URLSearchParams({
            timeMin: start.toISOString(),
            timeMax: end.toISOString(),
            q,
            singleEvents: 'true',
            maxResults: '50',
            fields: 'nextPageToken,items(summary,start,status)',
          });
          const page = await client.api<{ items?: ProviderEvent[]; nextPageToken?: string }>(
            `${API}/calendars/${encodeURIComponent(id)}/events?${params}`,
            { signal },
          );
          if (page.nextPageToken) complete = false;
          for (const item of page.items ?? []) {
            const civilStart = item.start?.date ?? item.start?.dateTime;
            if (
              typeof item.summary === 'string' &&
              typeof civilStart === 'string' &&
              item.status !== 'cancelled'
            )
              rows.push({
                summary: item.summary,
                start: civilStart,
                calendar,
                status: item.status,
              });
          }
        }
        if (!calendar || !(await detailSource(client, id, connection.account.email, signal))) {
          complete = false;
          continue;
        }
        eligible++;
        events.push(...rows);
      } catch {
        complete = false;
      }
    }
    await assertCurrent();
    return eligible ? { events, status: complete ? 'available' : 'partial' } : unavailable;
  } catch {
    return unavailable;
  }
}
