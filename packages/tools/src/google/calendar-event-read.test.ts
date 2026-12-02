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

describe('Calendar reads with unverified sources closed', () => {
  const window = {
    timeMin: new Date('2026-10-01T09:00:00Z'),
    timeMax: new Date('2026-10-01T12:00:00Z'),
  };

  function fixture(transferDuringRead: boolean) {
    let stillOwnsCalendar = true;
    const owned = { id: 'owned', dataOwner: 'adult-a@example.test', accessRole: 'owner' };
    const events = {
      items: [
        {
          id: 'fixture-event',
          summary: 'Synthetic appointment',
          start: { dateTime: '2026-10-01T10:00:00Z' },
          end: { dateTime: '2026-10-01T11:00:00Z' },
        },
      ],
    };
    const api = vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      switch (path) {
        case '/calendar/v3/users/me/calendarList':
          return {
            items: [
              owned,
              {
                id: 'shared-copy',
                primary: true,
                dataOwner: 'adult-b@example.test',
                accessRole: 'owner',
              },
              { id: 'unknown', accessRole: 'owner' },
            ],
          };
        case '/calendar/v3/users/me/calendarList/owned':
          return {
            ...owned,
            dataOwner: stillOwnsCalendar ? owned.dataOwner : 'adult-b@example.test',
          };
        case '/calendar/v3/calendars/owned/events':
          if (transferDuringRead) stillOwnsCalendar = false;
          return events;
        default:
          throw new Error(`Unexpected request: ${path}`);
      }
    });
    const phoneCalendars = vi.fn();
    const read = () =>
      listEventsInWindow({ api } as unknown as GoogleClient, window, {
        ownerEmail: owned.dataOwner,
        verifiedOwnedOnly: true,
        phoneCalendars,
      });
    return { read, api, phoneCalendars };
  }

  it('checks only the verified source and never opens an unidentified phone snapshot', async () => {
    const { read, api, phoneCalendars } = fixture(false);
    const result = await read();
    expect(result.events.map(({ summary }) => summary)).toEqual(['Synthetic appointment']);
    expect(result.complete).toBe(false);
    expect(phoneCalendars).not.toHaveBeenCalled();
    expect(api.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/calendar/v3/users/me/calendarList',
      '/calendar/v3/users/me/calendarList/owned',
      '/calendar/v3/calendars/owned/events',
      '/calendar/v3/users/me/calendarList/owned',
    ]);
  });

  it('discards provider details when ownership changes during the read', async () => {
    const { read } = fixture(true);
    expect(await read()).toMatchObject({ events: [], complete: false });
  });
});
