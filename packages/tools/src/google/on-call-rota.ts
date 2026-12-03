import { z } from 'zod';
import { fetchOutdoorCalendarSource } from './calendar.js';
import type { GoogleClient } from './client.js';

const timestamp = z.iso.datetime({ offset: true });
const roles = z.enum(['primary', 'secondary']);
const time = z.object({ dateTime: timestamp });
const event = z.object({
  id: z.string().min(1),
  status: z.enum(['confirmed', 'tentative', 'cancelled']),
  recurringEventId: z.string().min(1).optional(),
  originalStartTime: time.optional(),
  start: time.optional(),
  end: time.optional(),
  extendedProperties: z.object({ private: z.record(z.string(), z.string()).optional() }).optional(),
});
const page = z.object({ items: z.array(event).optional(), nextPageToken: z.string().optional() });
const markerLifetime = 8 * 86_400_000;
const calendarAPI = 'https://www.googleapis.com/calendar/v3';

function occurrence(row: z.infer<typeof event>) {
  return row.recurringEventId && row.originalStartTime
    ? [row.recurringEventId, new Date(row.originalStartTime.dateTime).toISOString()]
    : [row.id];
}

export async function readGoogleOnCallRota(
  client: GoogleClient,
  input: {
    calendarId: string;
    accountEmail: string;
    timeMin: string;
    timeMax: string;
    now: Date;
    assertCurrent: () => Promise<void>;
  },
) {
  const { calendarId, accountEmail, timeMin, timeMax, now, assertCurrent } = input;
  const signal = AbortSignal.timeout(12_000);
  async function source() {
    await assertCurrent();
    const record = await fetchOutdoorCalendarSource(client, calendarId, signal);
    if (
      record.id !== calendarId ||
      record.primary ||
      record.deleted ||
      record.accessRole !== 'owner' ||
      record.dataOwner?.toLowerCase() !== accountEmail.toLowerCase()
    )
      return null;
    try {
      // Reject missing and unrecognized calendar time zones.
      if (!record.timeZone) return null;
      new Intl.DateTimeFormat('en', { timeZone: record.timeZone });
      return record.timeZone;
    } catch {
      return null;
    }
  }

  const timeZone = await source();
  if (!timeZone) return { state: 'unknown' as const };
  const params = new URLSearchParams({
    timeMin,
    timeMax,
    timeZone,
    singleEvents: 'true',
    showDeleted: 'true',
    maxResults: '100',
    fields:
      'nextPageToken,items(id,status,recurringEventId,originalStartTime(dateTime),start(dateTime),end(dateTime),extendedProperties(private))',
  });
  const endpoint = `${calendarAPI}/calendars/${encodeURIComponent(calendarId)}/events`;
  const events: z.infer<typeof event>[] = [];
  for (let count = 0; count < 4; count++) {
    await assertCurrent();
    const response = page.safeParse(await client.api(`${endpoint}?${params}`, { signal }));
    if (!response.success) return { state: 'unknown' as const };
    events.push(...(response.data.items ?? []));
    if (!response.data.nextPageToken) break;
    if (count === 3) return { state: 'unknown' as const };
    params.set('pageToken', response.data.nextPageToken);
  }
  if (timeZone !== (await source())) return { state: 'unknown' as const };
  await assertCurrent();

  const cancelled = events.filter(({ status }) => status === 'cancelled');
  const removedIds = new Set(cancelled.map(({ id }) => id));
  const removedOccurrences = new Set(cancelled.map((row) => JSON.stringify(occurrence(row))));
  const live = events.filter(
    (row) =>
      row.status !== 'cancelled' &&
      !removedIds.has(row.id) &&
      !removedOccurrences.has(JSON.stringify(occurrence(row))),
  );
  const feeds = live.filter(
    (row) => row.extendedProperties?.private?.assistantRota === 'coverage-v1',
  );
  if (!feeds.length) return { state: 'unsupported' as const };
  const covering = feeds.filter(
    (row) =>
      row.status === 'confirmed' &&
      !row.recurringEventId &&
      row.start &&
      row.end &&
      Date.parse(row.start.dateTime) <= Date.parse(timeMin) &&
      Date.parse(row.end.dateTime) >= Date.parse(timeMax),
  );
  if (covering.length !== 1) return { state: 'unknown' as const };
  const feed = covering[0];
  const published = timestamp.safeParse(
    feed?.extendedProperties?.private?.assistantRotaPublishedAt,
  );
  if (!published.success) return { state: 'unsupported' as const };
  const observed = Date.parse(published.data);
  if (+now < observed || +now >= observed + markerLifetime) return { state: 'unknown' as const };

  const shifts = new Map<
    string,
    {
      occurrenceId: string;
      duty: z.infer<typeof roles>;
      start: string;
      end: string;
    }
  >();
  for (const row of live) {
    const metadata = row.extendedProperties?.private;
    if (metadata?.assistantRota === 'coverage-v1') continue;
    const duty = roles.safeParse(metadata?.assistantRotaDuty);
    if (metadata?.assistantRota !== 'shift-v1' || !duty.success)
      return { state: 'unsupported' as const };
    if (
      row.status !== 'confirmed' ||
      !row.start ||
      !row.end ||
      (row.recurringEventId && !row.originalStartTime) ||
      Date.parse(row.start.dateTime) >= Date.parse(row.end.dateTime)
    )
      return { state: 'unknown' as const };
    if (
      Date.parse(row.end.dateTime) <= Date.parse(timeMin) ||
      Date.parse(row.start.dateTime) >= Date.parse(timeMax)
    )
      continue;
    const occurrenceId = JSON.stringify([calendarId, ...occurrence(row)]);
    if (shifts.has(occurrenceId)) return { state: 'unknown' as const };
    shifts.set(occurrenceId, {
      occurrenceId,
      duty: duty.data,
      start: new Date(row.start.dateTime).toISOString(),
      end: new Date(row.end.dateTime).toISOString(),
    });
  }
  return {
    state: 'ready' as const,
    timeZone,
    publishedAt: new Date(observed).toISOString(),
    expiresAt: new Date(Math.min(observed + markerLifetime, +now + 60_000)).toISOString(),
    shifts: [...shifts.values()].sort(
      (a, b) => a.start.localeCompare(b.start) || a.occurrenceId.localeCompare(b.occurrenceId),
    ),
  };
}
