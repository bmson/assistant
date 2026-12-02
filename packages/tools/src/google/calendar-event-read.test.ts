import { describe, expect, it, vi } from 'vitest';
import { listEventsInWindow, readCalendarEvent } from './calendar.js';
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
