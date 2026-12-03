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
