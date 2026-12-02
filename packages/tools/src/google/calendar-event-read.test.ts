import { describe, expect, it, vi } from 'vitest';
import { eveningCalendarChangesReader, listEventsInWindow, readCalendarEvent } from './calendar.js';
import type { GoogleClient } from './client.js';

describe('authoritative calendar point read', () => {
  it('uses provider event identity, escapes path segments, and forwards cancellation', async () => {
    const api = vi.fn(async () => ({ id: 'event/instance', status: 'cancelled' }));
    const controller = new AbortController();
    const result = await readCalendarEvent({ api } as unknown as GoogleClient, {
      calendarId: 'owner@example.test',
      eventId: 'event/instance',
      signal: controller.signal,
    });
    expect(result).toMatchObject({
      calendarId: 'owner@example.test',
      eventId: 'event/instance',
      status: 'cancelled',
    });
    expect(api).toHaveBeenCalledWith(
      'https://www.googleapis.com/calendar/v3/calendars/owner%40example.test/events/event%2Finstance',
      { signal: controller.signal },
    );
  });
  it('does not turn inaccessible or absent responses into cancellation', async () => {
    const api = vi.fn(async () => {
      throw new Error('404 can also mean lost read access');
    });
    await expect(
      readCalendarEvent({ api } as unknown as GoogleClient, {
        calendarId: 'work',
        eventId: 'meeting',
      }),
    ).rejects.toThrow('404');
  });
  it('rejects a different event or malformed live times', async () => {
    for (const raw of [
      { id: 'other', status: 'cancelled' },
      { id: 'meeting', status: 'confirmed' },
    ]) {
      await expect(
        readCalendarEvent({ api: async () => raw } as unknown as GoogleClient, {
          calendarId: 'work',
          eventId: 'meeting',
        }),
      ).rejects.toThrow();
    }
  });
});

it('discovers owned recurring exceptions outside the new date window and rechecks current access', async () => {
  const source = {
    id: 'owner@example.test',
    accessRole: 'reader',
    dataOwner: 'owner@example.test',
  };
  const moved = {
    id: 'instance-1',
    recurringEventId: 'series-1',
    status: 'confirmed',
    originalStartTime: { dateTime: '2026-11-02T02:00:00Z' },
    start: { dateTime: '2026-11-03T17:00:00Z' },
    end: { dateTime: '2026-11-03T18:00:00Z' },
  };
  const api = vi
    .fn()
    .mockResolvedValueOnce(source)
    .mockResolvedValueOnce({ items: [moved], nextPageToken: 'next' })
    .mockResolvedValueOnce({ items: [] })
    .mockResolvedValueOnce(source)
    .mockResolvedValueOnce(source)
    .mockResolvedValueOnce(moved)
    .mockResolvedValueOnce({ ...source, deleted: true });
  const reader = eveningCalendarChangesReader({ api } as unknown as GoogleClient, source.id);
  const signal = new AbortController().signal;
  const result = await reader.list({ updatedSince: new Date('2026-10-01T00:00:00Z'), signal });
  expect(result).toMatchObject({
    complete: true,
    events: [
      {
        calendarId: source.id,
        eventId: moved.id,
        originalStartTime: moved.originalStartTime.dateTime,
        start: moved.start.dateTime,
      },
    ],
  });
  const firstPage = api.mock.calls[1]?.[0];
  const secondPage = api.mock.calls[2]?.[0];
  if (typeof firstPage !== 'string' || typeof secondPage !== 'string')
    throw new Error('Expected two Calendar page requests');
  const query = new URL(firstPage).searchParams;
  expect(query.get('singleEvents')).toBe('false');
  expect(query.get('showDeleted')).toBe('true');
  expect(query.get('updatedMin')).toBe('2026-10-01T00:00:00.000Z');
  expect(query.has('timeMin')).toBe(false);
  expect(new URL(secondPage).searchParams.get('pageToken')).toBe('next');
  await expect(
    reader.current({ calendarId: 'other@example.test', eventId: moved.id, signal }),
  ).resolves.toBeNull();
  expect(api).toHaveBeenCalledTimes(4);
  await expect(
    reader.current({ calendarId: source.id, eventId: moved.id, signal }),
  ).resolves.toBeNull();
});

it('reads a selected holiday calendar by exact ID with a bounded search', async () => {
  const api = vi.fn(async (path: string) => {
    if (path.includes('/calendarList')) {
      return {
        items: [
          { id: 'holidays', summary: 'Holidays', accessRole: 'reader' },
          { id: 'other', summary: 'holidays', accessRole: 'reader' },
        ],
      };
    }
    const url = new URL(path);
    expect(url.pathname).toMatch(/\/calendars\/holidays\/events$/);
    expect(url.searchParams.get('q')).toBe('Thanksgiving');
    return {
      items: [
        {
          id: 'thanksgiving',
          summary: 'Thanksgiving Day',
          status: 'confirmed',
          start: { date: '2026-11-26' },
          end: { date: '2026-11-27' },
        },
      ],
    };
  });
  const result = await listEventsInWindow({ api } as unknown as GoogleClient, {
    calendarIds: ['holidays'],
    timeMin: new Date('2026-01-01T08:00:00Z'),
    timeMax: new Date('2027-01-01T08:00:00Z'),
    query: 'Thanksgiving',
  });
  expect(api).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({
    complete: true,
    calendarsSearchedIds: ['holidays'],
    events: [{ calendarId: 'holidays', start: '2026-11-26', allDay: true }],
  });
});
