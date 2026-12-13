import { type CareWeekRequest, careLocalInstant } from '@assistant/core/proactive/care-coverage';
import {
  ownerLocalDay,
  type SchoolRhythmInput,
  type SchoolRhythmRecord,
  schoolCalendarDate,
} from '@assistant/persistence';
import { GoogleApiError, type GoogleClient } from '@assistant/tools/modules/google';
import { z } from 'zod';

const eventPage = z.object({
  nextPageToken: z.string().optional(),
  items: z.array(
    z.object({
      id: z.string().min(1),
      etag: z.string().min(1).optional(),
      updated: z.iso.datetime({ offset: true }).optional(),
      sequence: z.number().int().optional(),
      summary: z.string().optional(),
      visibility: z.string().optional(),
      status: z.enum(['confirmed', 'tentative', 'cancelled']),
      start: z
        .object({ date: schoolCalendarDate.optional(), dateTime: z.string().optional() })
        .optional(),
      end: z
        .object({ date: schoolCalendarDate.optional(), dateTime: z.string().optional() })
        .optional(),
    }),
  ),
});

export type SchoolDismissalEvidence = {
  ownerId: string;
  childId: string;
  childLabel: string;
  schoolId: string;
  schoolRevision: string;
  calendarId: string;
  weekStart: string;
  timeZone: string;
  pickup: string;
  occurrences: ReadonlyArray<{ date: string; pickupAt: string; eventId: string; revision: string }>;
  expiresAt: Date;
};

export type WeeklySchoolReader = (
  request: CareWeekRequest,
) => Promise<Array<SchoolDismissalEvidence & { childRevision: string }>>;

type SchoolDismissalObservation =
  | { state: 'verified'; evidence: SchoolDismissalEvidence }
  | { state: 'absent' | 'unavailable' | 'blocked' };

const explicitPickup =
  /^school-wide early dismissal\s*[-–—:]\s*pickup(?: at)?\s+(1[0-2]|[1-9]):([0-5]\d)\s+(am|pm)$/i;

function dateAfter(date: string, days: number) {
  const instant = new Date(`${date}T00:00:00Z`);
  instant.setUTCDate(instant.getUTCDate() + days);
  return instant.toISOString().slice(0, 10);
}

export function schoolWeekDates(weekStart: string, settings: SchoolRhythmInput) {
  return settings.weekdays
    .slice()
    .sort((a, b) => a - b)
    .map((day) => dateAfter(weekStart, day - 1));
}

export async function readSchoolDismissalWeek(
  client: Pick<GoogleClient, 'api'>,
  record: SchoolRhythmRecord,
  childLabel: string,
  request: CareWeekRequest,
  assertCurrent: () => Promise<void>,
): Promise<SchoolDismissalEvidence | null> {
  const result = await readSchoolDismissalWindow(
    client,
    record,
    childLabel,
    request,
    assertCurrent,
    false,
  );
  return result.state === 'verified' ? result.evidence : null;
}

export function briefingSchoolDate(timeZone: string, scheduledAt: Date, now: Date) {
  const date = ownerLocalDay(timeZone, scheduledAt);
  return date === ownerLocalDay(timeZone, now) ? date : null;
}

export async function readSchoolDismissalDay(
  ...input: Parameters<typeof observeSchoolDismissalDay>
): Promise<SchoolDismissalEvidence | null> {
  const result = await observeSchoolDismissalDay(...input);
  return result.state === 'verified' ? result.evidence : null;
}

export async function observeSchoolDismissalDay(
  client: Pick<GoogleClient, 'api'>,
  record: SchoolRhythmRecord,
  childLabel: string,
  ownerId: string,
  date: string,
  now: Date,
  assertCurrent: () => Promise<void>,
): Promise<SchoolDismissalObservation> {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
  if (!schoolCalendarDate.safeParse(date).success || !record.settings?.weekdays.includes(weekday))
    return { state: 'blocked' };
  return readSchoolDismissalWindow(
    client,
    record,
    childLabel,
    { ownerId, weekStart: date, now },
    assertCurrent,
    true,
  );
}

async function readSchoolDismissalWindow(
  client: Pick<GoogleClient, 'api'>,
  record: SchoolRhythmRecord,
  childLabel: string,
  request: Pick<CareWeekRequest, 'ownerId' | 'weekStart' | 'now'>,
  assertCurrent: () => Promise<void>,
  singleDay: boolean,
): Promise<SchoolDismissalObservation> {
  const { settings, schoolId, permission } = record;
  if (!settings || !schoolId || !permission || record.ownerId !== request.ownerId)
    return { state: 'blocked' };
  const { weekStart, now } = request;
  const { timeZone } = settings;
  const timeMin = careLocalInstant(weekStart, '00:00', timeZone);
  const timeMax = careLocalInstant(dateAfter(weekStart, singleDay ? 1 : 7), '00:00', timeZone);
  if (!timeMin || !timeMax) return { state: 'blocked' };
  const params = new URLSearchParams({
    timeMin,
    timeMax,
    singleEvents: 'true',
    showDeleted: 'true',
    maxResults: '100',
    fields:
      'nextPageToken,items(id,etag,updated,sequence,summary,visibility,status,start(date,dateTime),end(date,dateTime))',
  });
  const read = async () => {
    await assertCurrent();
    let raw: unknown;
    try {
      raw = await client.api(
        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(permission.calendarId)}/events?${params}`,
      );
    } catch (error) {
      if (!singleDay) throw error;
      await assertCurrent();
      // A provider outage is distinct from an access denial or a partial response.
      return error instanceof GoogleApiError && error.status >= 500
        ? ('unavailable' as const)
        : null;
    }
    await assertCurrent();
    const parsed = eventPage.safeParse(raw);
    return parsed.success && !parsed.data.nextPageToken ? parsed.data.items : null;
  };
  // The second complete response is authoritative. It replaces, rather than merges
  // with, the first, so removed events and explicit cancellations cannot survive.
  if (!singleDay && !(await read())) return { state: 'blocked' };
  const events = await read();
  if (events === 'unavailable') return { state: 'unavailable' };
  if (!events) return { state: 'blocked' };
  const cancelled = new Set(
    events.filter(({ status }) => status === 'cancelled').map(({ id }) => id),
  );
  const dismissalNotices = events.filter(({ summary }) =>
    /\bearly dismissal\b/i.test(summary ?? ''),
  );
  const notices = dismissalNotices.filter(
    ({ id, status, visibility }) =>
      status !== 'cancelled' &&
      !cancelled.has(id) &&
      visibility !== 'private' &&
      visibility !== 'confidential',
  );
  const occurrences: SchoolDismissalEvidence['occurrences'][number][] = [];
  let pickup: string | undefined;
  for (const date of singleDay ? [weekStart] : schoolWeekDates(weekStart, settings)) {
    const appliesToDay = ({ start, end }: (typeof events)[number]) =>
      !start?.date || !end?.date || (start.date <= date && date < end.date);
    const matches = notices.filter(appliesToDay);
    if (singleDay && !matches.length) {
      const unclassifiedCancellation = events.some(
        (event) => event.status === 'cancelled' && !event.summary && appliesToDay(event),
      );
      return {
        state:
          unclassifiedCancellation || dismissalNotices.some(appliesToDay) ? 'blocked' : 'absent',
      };
    }
    const [event] = matches;
    if (
      matches.length !== 1 ||
      event?.status !== 'confirmed' ||
      !event.start?.date ||
      !event.end?.date ||
      event.start.dateTime ||
      event.end.dateTime
    )
      return { state: 'blocked' };
    const match = explicitPickup.exec(event.summary?.trim() ?? '');
    if (!match) return { state: 'blocked' };
    const [, hour, minute, meridiem] = match;
    const localHour = (Number(hour) % 12) + (meridiem?.toLowerCase() === 'pm' ? 12 : 0);
    const localPickup = `${String(localHour).padStart(2, '0')}:${minute}`;
    const adjustment = settings.adjustments.find((entry) => entry.date === date);
    if (
      localPickup >= settings.dismissal ||
      (pickup && localPickup !== pickup) ||
      (adjustment && (adjustment.kind === 'closed' || adjustment.dismissal !== localPickup))
    )
      return { state: 'blocked' };
    const pickupAt = careLocalInstant(date, localPickup, timeZone);
    const revision =
      event.etag ?? (event.updated && JSON.stringify([event.updated, event.sequence ?? null]));
    if (!pickupAt || Date.parse(pickupAt) <= +now || !revision) return { state: 'blocked' };
    pickup = localPickup;
    occurrences.push({ date, pickupAt, eventId: event.id, revision });
  }
  if (!pickup) return { state: 'blocked' };
  return {
    state: 'verified',
    evidence: {
      ownerId: record.ownerId,
      childId: record.childId,
      childLabel,
      schoolId,
      schoolRevision: record.revision,
      calendarId: permission.calendarId,
      weekStart,
      timeZone,
      pickup,
      occurrences,
      expiresAt: new Date(+now + 60_000),
    },
  };
}
