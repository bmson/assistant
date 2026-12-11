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

it.each([{ calendarIds: [] }, { calendarIds: ['holidays'] }])(
  'does not fall back from configured calendar IDs %j to a name or a context calendar',
  async ({ calendarIds }) => {
    const api = vi.fn(async (path: string) => {
      expect(new URL(path).pathname).toMatch(/\/calendarList$/);
      return { items: [{ id: 'other', summary: 'holidays', accessRole: 'reader', primary: true }] };
    });
    const result = await listEventsInWindow(
      { api } as unknown as GoogleClient,
      {
        calendarIds,
        timeMin: new Date('2026-11-26T00:00:00Z'),
        timeMax: new Date('2026-11-27T00:00:00Z'),
        query: 'Thanksgiving',
      },
      { calendarIds: ['other'] },
    );
    expect(api).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ events: [], calendarsSearchedIds: [], complete: false });
  },
);

it('intersects exact IDs with the owner’s household detail and Work permissions', async () => {
  const start = '2026-11-26T10:00:00.000Z';
  const end = '2026-11-26T11:00:00.000Z';
  const api = vi.fn(async (path: string, init?: { body?: string }) => {
    const url = new URL(path);
    if (url.pathname.endsWith('/calendarList')) {
      expect(url.searchParams.get('minAccessRole')).toBe('freeBusyReader');
      return {
        items: [
          { id: 'family', accessRole: 'owner', dataOwner: 'owner@example.test' },
          { id: 'foreign', accessRole: 'owner', dataOwner: 'other@example.test' },
          { id: 'unselected', accessRole: 'owner', dataOwner: 'owner@example.test' },
          { id: 'work', accessRole: 'reader' },
        ],
      };
    }
    if (url.pathname.endsWith('/freeBusy')) {
      expect(JSON.parse(init?.body ?? '')).toMatchObject({ items: [{ id: 'work' }] });
      return { calendars: { work: { busy: [{ start, end }] } } };
    }
    expect(url.pathname).toMatch(/\/calendars\/family\/events$/);
    expect(url.searchParams.get('q')).toBe('Thanksgiving');
    return {
      items: [
        {
          id: 'family-dinner',
          summary: 'Rae – Thanksgiving',
          start: { dateTime: start },
          end: { dateTime: end },
        },
      ],
    };
  });
  const result = await listEventsInWindow(
    { api } as unknown as GoogleClient,
    {
      calendarIds: ['family', 'foreign', 'unselected', 'work'],
      timeMin: new Date('2026-11-26T00:00:00Z'),
      timeMax: new Date('2026-11-27T00:00:00Z'),
      query: 'Thanksgiving',
    },
    {
      ownerEmail: 'owner@example.test',
      household: {
        settings: {
          revision: 'fixture',
          choices: [
            { id: 'family', purpose: 'household' },
            { id: 'foreign', purpose: 'household' },
            { id: 'work', purpose: 'work_free_busy' },
          ],
        },
        contacts: async () => [
          {
            id: 'child',
            name: 'Rae',
            identityAuthority: 'owner',
            trust: 'known',
            relationship: 'child',
            aliases: [],
            emails: [],
          },
        ],
      },
    },
  );
  expect(api).toHaveBeenCalledTimes(3);
  expect(result.calendarsSearchedIds).toEqual(['family']);
  expect(result.events).toEqual([
    expect.objectContaining({
      calendarId: 'family',
      subjectAttribution: {
        state: 'attributed',
        people: [{ id: 'child', label: 'Rae' }],
        basis: ['title_prefix'],
      },
    }),
  ]);
  expect(result).toMatchObject({ householdBusy: [{ start, end }], complete: false });
  expect(result.unavailable.map(({ calendar }) => calendar)).toContain('foreign');
  expect(result.unavailable.map(({ calendar }) => calendar)).toContain('unselected');
});

it('continues to accept a calendar display name in ordinary reader context', async () => {
  const api = vi.fn(async (path: string) => {
    const url = new URL(path);
    if (url.pathname.endsWith('/calendarList')) {
      return { items: [{ id: 'family-id', summary: 'Family', accessRole: 'reader' }] };
    }
    expect(url.pathname).toMatch(/\/calendars\/family-id\/events$/);
    expect(url.searchParams.has('q')).toBe(false);
    return { items: [] };
  });
  const result = await listEventsInWindow(
    { api } as unknown as GoogleClient,
    { timeMin: new Date('2026-11-26T00:00:00Z'), timeMax: new Date('2026-11-27T00:00:00Z') },
    { calendarIds: ['Family'] },
  );
  expect(api).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({ calendarsSearchedIds: ['family-id'], complete: true });
});

it.each([
  { purpose: 'on_call', complete: true },
  { purpose: 'on_call_review_required', complete: true },
  { purpose: 'unrecognized', complete: false },
])(
  'keeps household agenda coverage independent of a separate $purpose source',
  async ({ purpose, complete }) => {
    const ownerEmail = 'owner@example.test';
    const api = vi.fn(async (path: string) => {
      const { pathname } = new URL(path);
      if (pathname.endsWith('/calendarList'))
        return {
          items: ['family', 'rota'].map((id) => ({
            id,
            summary: id,
            accessRole: 'owner',
            dataOwner: ownerEmail,
          })),
        };
      expect(pathname).toMatch(/\/calendars\/family\/events$/);
      return { items: [] };
    });
    const result = await listEventsInWindow(
      { api } as unknown as GoogleClient,
      { timeMin: new Date('2026-11-26T00:00:00Z'), timeMax: new Date('2026-11-27T00:00:00Z') },
      {
        ownerEmail,
        calendarIds: ['family'],
        household: {
          settings: {
            revision: 'fixture',
            choices: [
              { id: 'family', purpose: 'household' },
              { id: 'rota', purpose },
            ],
          },
          contacts: async () => [],
        },
      },
    );
    expect(api).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ complete, calendarsSearchedIds: ['family'] });
  },
);
