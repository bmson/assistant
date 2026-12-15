import { describe, expect, it } from 'vitest';
import {
  CALENDAR_DIGEST_LOOKAHEAD_MS,
  type CalendarDigestOccurrence,
  type CalendarDigestRead,
  calendarDigestInterrupts,
  currentMorningCalendarChanges,
  groupedCalendarChanges,
  reconcileCalendarDigest,
  upcomingMorningCalendarChanges,
} from './calendar-change-digest.js';

const now = Date.parse('2026-11-19T18:00:00Z');
const boundary = now + CALENDAR_DIGEST_LOOKAHEAD_MS;
const empty = { baseline: [], changes: [] };
const practice = {
  sourceId: 'synthetic-owner',
  calendarId: 'activities',
  occurrenceId: 'thursday-practice',
  providerEventId: 'provider-thursday-practice',
  updatedAt: now - 100_000,
  revision: 'one',
  event: {
    title: 'Practice',
    start: new Date(boundary).toISOString(),
    end: new Date(boundary + 60 * 60_000).toISOString(),
    location: 'South Field',
  },
} satisfies CalendarDigestOccurrence;
const moved = {
  ...practice,
  updatedAt: now + 1,
  revision: 'two',
  event: {
    ...practice.event,
    start: new Date(boundary + 60 * 60_000).toISOString(),
    end: new Date(boundary + 2 * 60 * 60_000).toISOString(),
    location: 'North Field',
  },
};

describe('two-week calendar digest reconciliation', () => {
  it('admits only observed authorized revisions to the group, once each, in detection order', () => {
    const change = {
      previous: practice.event,
      current: moved.event,
      detectedAt: now,
      occurrence: moved,
    };
    const cancelled = {
      previous: { ...practice.event, start: new Date(now + 60000).toISOString() },
      current: null,
      detectedAt: now,
      occurrence: { ...practice, occurrenceId: 'cancelled', event: null },
    };
    const snapshot: CalendarDigestRead = {
      authority: {
        sourceId: practice.sourceId,
        selectionRevision: 'one',
        calendarIds: [practice.calendarId],
      },
      erasureFence: null,
      observedAt: now,
      state: {
        baseline: [],
        changes: [
          change,
          change,
          cancelled,
          {
            ...cancelled,
            occurrence: {
              ...cancelled.occurrence,
              occurrenceId: 'other',
              sourceId: 'another-owner',
            },
          },
          {
            ...change,
            occurrence: { ...moved, occurrenceId: 'wrong-calendar', calendarId: 'other' },
          },
          { ...change, occurrence: { ...moved, occurrenceId: 'masked', redacted: true } },
          { ...change, detectedAt: now + 1, occurrence: { ...moved, occurrenceId: 'future' } },
        ],
      },
    };
    expect(groupedCalendarChanges(snapshot, new Date(now))).toEqual([change, cancelled]);
    expect(groupedCalendarChanges(snapshot, new Date(now - 1))).toEqual([]);
    expect(groupedCalendarChanges({ ...snapshot, observedAt: now - 1 }, new Date(now))).toEqual([]);
    expect(groupedCalendarChanges(snapshot, new Date(boundary + 3600001))).toEqual([]);
    expect(groupedCalendarChanges(snapshot, new Date(now))).toEqual([change, cancelled]);
  });

  it('keeps a change at the 24-hour boundary out of ranking and binds saved details to one revision', () => {
    const clock = new Date(now);
    const atBoundary = new Date(now + 24 * 3_600_000).toISOString();
    const afterBoundary = new Date(now + 24 * 3_600_000 + 1).toISOString();
    const observation = (previousStart: string, currentStart: string): CalendarDigestRead => {
      const previous = { ...practice.event, start: previousStart };
      const current = { ...moved.event, start: currentStart };
      return {
        authority: {
          sourceId: practice.sourceId,
          selectionRevision: 'one',
          calendarIds: [practice.calendarId],
        },
        erasureFence: null,
        state: {
          baseline: [],
          changes: [
            { previous, current, detectedAt: now, occurrence: { ...moved, event: current } },
          ],
        },
      };
    };
    expect(upcomingMorningCalendarChanges(observation(atBoundary, afterBoundary), clock)).toEqual(
      [],
    );
    expect(upcomingMorningCalendarChanges(observation(afterBoundary, atBoundary), clock)).toEqual(
      [],
    );
    const far = observation(afterBoundary, moved.event.start);
    const [first] = upcomingMorningCalendarChanges(far, clock);
    expect(first?.key).toMatch(/^change-digest:/);
    expect(upcomingMorningCalendarChanges(far, new Date(now + 1))).toEqual([]);
    expect(currentMorningCalendarChanges(far, new Date(now + 1))[0]?.key).toBe(first?.key);
    expect(
      currentMorningCalendarChanges(observation(afterBoundary, practice.event.start), clock)[0]
        ?.key,
    ).not.toBe(first?.key);
  });

  it('only admits a fresh positive change with a remaining slot at or within 24 hours', () => {
    const clock = new Date(now);
    const limit = now + 24 * 3_600_000;
    const eventAt = (start: number) => ({
      ...practice.event,
      start: new Date(start).toISOString(),
      end: new Date(start + 3_600_000).toISOString(),
    });
    const observation = (before: number, after: number | null, updatedAt = now) => {
      const current = after === null ? null : eventAt(after);
      return {
        authority: {
          sourceId: practice.sourceId,
          selectionRevision: 'one',
          calendarIds: [practice.calendarId],
        },
        erasureFence: null,
        observedAt: now,
        state: {
          baseline: [],
          changes: [
            {
              previous: eventAt(before),
              current,
              detectedAt: now,
              occurrence: { ...moved, updatedAt, event: current },
            },
          ],
        },
      };
    };
    expect(calendarDigestInterrupts(observation(limit, limit + 1), clock)).toMatchObject([
      { kind: 'calendar-moved', startsAt: limit },
    ]);
    expect(calendarDigestInterrupts(observation(limit + 1, limit), clock)).toHaveLength(1);
    expect(calendarDigestInterrupts(observation(limit + 1, limit + 2), clock)).toEqual([]);
    expect(calendarDigestInterrupts(observation(now - 1, limit + 1), clock)).toEqual([]);
    expect(calendarDigestInterrupts(observation(limit, null), clock)).toMatchObject([
      { kind: 'calendar-cancelled', startsAt: limit },
    ]);
    expect(calendarDigestInterrupts(observation(limit, null, now - 3_600_001), clock)).toEqual([]);
  });

  it('requires two known materially different venues for a same-start interrupt', () => {
    const clock = new Date(now);
    const previous = {
      ...practice.event,
      start: new Date(now + 12 * 3_600_000).toISOString(),
      end: new Date(now + 13 * 3_600_000).toISOString(),
    };
    const candidates = (location: string | null) => {
      const current = { ...previous, location };
      return calendarDigestInterrupts(
        {
          authority: {
            sourceId: practice.sourceId,
            selectionRevision: 'one',
            calendarIds: [practice.calendarId],
          },
          erasureFence: null,
          observedAt: now,
          state: {
            baseline: [],
            changes: [
              {
                previous,
                current,
                detectedAt: now,
                occurrence: { ...moved, updatedAt: now, event: current },
              },
            ],
          },
        },
        clock,
      );
    };
    expect(candidates('  SOUTH   Field ')).toEqual([]);
    expect(candidates(null)).toEqual([]);
    const [locationOnly] = candidates('North Field');
    expect(locationOnly).toMatchObject({ kind: 'calendar-moved', venueMove: true });
    expect(locationOnly?.keys).toEqual([locationOnly?.momentKey]);
    expect(locationOnly?.momentKey).toMatch(/^calendar-moved:d2:[a-f0-9]{64}$/);
  });

  it('keeps the same move eligible for Morning after the old time passes', () => {
    const oldStart = now + 60_000;
    const newStart = now + 3 * 24 * 3_600_000;
    const previous = {
      ...practice.event,
      start: new Date(oldStart).toISOString(),
      end: new Date(oldStart + 3_600_000).toISOString(),
    };
    const current = {
      ...moved.event,
      start: new Date(newStart).toISOString(),
      end: new Date(newStart + 3_600_000).toISOString(),
    };
    const change = {
      previous,
      current,
      detectedAt: now,
      occurrence: { ...moved, updatedAt: now, event: current },
    };
    const digest: CalendarDigestRead = {
      authority: {
        sourceId: practice.sourceId,
        selectionRevision: 'one',
        calendarIds: [practice.calendarId],
      },
      erasureFence: null,
      state: { baseline: [], changes: [change] },
    };
    const expectedKey = currentMorningCalendarChanges(digest, new Date(now))[0]?.key;
    expect(expectedKey).toMatch(/^change-digest:/);
    expect(upcomingMorningCalendarChanges(digest, new Date(oldStart))).toEqual([]);
    expect(upcomingMorningCalendarChanges(digest, new Date(oldStart + 1))).toEqual([
      { key: expectedKey, startsAt: current.start, change },
    ]);
  });

  it('seeds the inclusive endpoint silently and groups the time and place change', () => {
    const baseline = reconcileCalendarDigest(empty, [practice], now);
    expect(baseline).toEqual({ baseline: [practice], changes: [] });
    expect(reconcileCalendarDigest(empty, [moved], now)).toEqual(empty);
    const result = reconcileCalendarDigest(baseline, [moved], now + 10 * 60_000);
    expect(result.changes).toEqual([
      {
        previous: practice.event,
        current: moved.event,
        occurrence: moved,
        detectedAt: now + 10 * 60_000,
      },
    ]);
  });

  it('holds conflicting revisions and ignores stale copies, omission, and retry', () => {
    const baseline = reconcileCalendarDigest(empty, [practice], now);
    const conflict = { ...moved, revision: 'conflicting', event: null };
    expect(reconcileCalendarDigest(baseline, [moved, conflict], now + 2)).toEqual(baseline);
    expect(reconcileCalendarDigest(baseline, [], now + 2)).toEqual(baseline);

    const result = reconcileCalendarDigest(baseline, [moved], now + 2);
    expect(reconcileCalendarDigest(result, [practice, moved], now + 3)).toEqual(result);
    const restored = { ...practice, updatedAt: now + 4, revision: 'three' };
    expect(reconcileCalendarDigest(result, [restored], now + 5).changes[0]).toMatchObject({
      previous: moved.event,
      current: practice.event,
    });
  });

  it('records a location-only change at day seven and removes a superseded cancellation', () => {
    const week = now + CALENDAR_DIGEST_LOOKAHEAD_MS / 2;
    const first = {
      ...practice,
      event: {
        ...practice.event,
        start: new Date(week).toISOString(),
        end: new Date(week + 60 * 60_000).toISOString(),
      },
    };
    const baseline = reconcileCalendarDigest(empty, [first], now);
    const revised = {
      ...first,
      revision: 'two',
      updatedAt: now + 1,
      event: { ...first.event, location: 'North Field' },
    };
    const result = reconcileCalendarDigest(baseline, [revised], now + 5);
    expect(result.changes[0]).toMatchObject({
      previous: { location: 'South Field' },
      current: { start: first.event.start, location: 'North Field' },
    });
    const cancelled = reconcileCalendarDigest(
      result,
      [{ ...revised, event: null, revision: 'three', updatedAt: now + 6 }],
      now + 7,
    );
    const restored = reconcileCalendarDigest(
      cancelled,
      [{ ...revised, revision: 'four', updatedAt: now + 8 }],
      now + 9,
    );
    expect(restored.changes).toEqual([]);
  });

  it('keeps recurring siblings independent and requires a cancellation observation', () => {
    const sibling = { ...practice, occurrenceId: 'other-practice' };
    const baseline = reconcileCalendarDigest(empty, [practice, sibling], now);
    const cancellation = { ...moved, event: null };
    expect(reconcileCalendarDigest(baseline, [sibling], now + 2)).toEqual(baseline);
    expect(reconcileCalendarDigest(baseline, [cancellation, sibling], now + 3).changes).toEqual([
      { previous: practice.event, current: null, occurrence: cancellation, detectedAt: now + 3 },
    ]);
  });
});
