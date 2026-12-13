import { z } from 'zod';
import {
  CALENDAR_DIGEST_LOOKAHEAD_MS,
  type CalendarDigestRead,
  currentMorningCalendarChanges,
} from './calendar-change-digest.js';
import { publicCardText } from './card-privacy.js';

export const CALENDAR_CHANGE_HISTORY_TOOL = 'calendar.list_changes';

/** A whole-turn request. Time, source, and write qualifiers need their own routing. */
export function isCalendarChangeHistoryRequest(text: string): boolean {
  return /^(?:please\s+)?(?:what (?:has )?changed (?:on|in|with) (?:my|our|the) (?:google )?calendars?|(?:show(?: me)?|list|tell me about) (?:my |our |the )?(?:recent |saved )?(?:google )?calendar changes)[?.!]*$/iu.test(
    text.trim().replace(/\s+/gu, ' '),
  );
}

const HISTORY_LIMIT = 10;
// Two ticks of the managed D2 observation cadence.
const OBSERVATION_MAX_AGE_MS = 20 * 60_000;
const interval = z.object({
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  location: z.string().nullable(),
});
export const calendarChangeHistoryResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('unavailable') }),
  z.object({
    status: z.literal('observed'),
    observedAt: z.iso.datetime(),
    truncated: z.boolean(),
    changes: z
      .array(z.object({ title: z.string(), previous: interval, current: interval.nullable() }))
      .max(HISTORY_LIMIT),
  }),
]);

function safeDetail(value: string | null) {
  return (
    publicCardText(value ?? undefined, [])
      ?.replace(/https?:\/\/\S+/giu, '[link]')
      .replace(/\s+/gu, ' ')
      .trim() || null
  );
}

function projectedInterval(event: { start: string; end: string; location: string | null }) {
  const start = Date.parse(event.start);
  const end = Date.parse(event.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return {
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    location: safeDetail(event.location),
  };
}

export function calendarChangeHistory(
  digest: CalendarDigestRead | null,
  now: Date,
): z.infer<typeof calendarChangeHistoryResult> {
  const observedAt = digest?.observedAt;
  if (
    !digest?.authority.calendarIds.length ||
    observedAt === undefined ||
    !Number.isFinite(observedAt) ||
    observedAt > +now ||
    observedAt < +now - OBSERVATION_MAX_AGE_MS
  )
    return { status: 'unavailable' };

  const changes = currentMorningCalendarChanges(digest, now)
    .sort(
      (a, b) => b.change.detectedAt - a.change.detectedAt || a.startsAt.localeCompare(b.startsAt),
    )
    .flatMap(({ change }) => {
      if (change.detectedAt > observedAt || change.detectedAt < +now - CALENDAR_DIGEST_LOOKAHEAD_MS)
        return [];
      const previous = projectedInterval(change.previous);
      const current = change.current && projectedInterval(change.current);
      if (!previous || (change.current && !current)) return [];
      return [
        {
          title: safeDetail(change.current?.title ?? change.previous.title) ?? 'Calendar event',
          previous,
          current,
        },
      ];
    });
  return {
    status: 'observed',
    observedAt: new Date(observedAt).toISOString(),
    truncated: changes.length > HISTORY_LIMIT,
    changes: changes.slice(0, HISTORY_LIMIT),
  };
}
