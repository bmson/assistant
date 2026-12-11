import { createGoogleHouseholdCalendarService } from '@assistant/application/google-household-calendar';
import { todayCalendarItems, todayWindow } from '@assistant/application/today';
import type {
  GoogleCalendarConnectionRepository,
  GoogleCalendarConnectionState,
} from '@assistant/persistence';
import { expect, it, vi } from 'vitest';

const zone = 'America/Los_Angeles';
const accountEmail = 'owner@example.test';

function selectedCalendar() {
  const saved = {
    ownerId: 'synthetic-owner',
    connection: {
      id: 'synthetic-connection',
      status: 'connected',
      account: { email: accountEmail },
    },
    household: {
      revision: 'first',
      choices: [
        { id: 'family', purpose: 'household' },
        { id: 'second', purpose: 'household' },
        { id: 'work', purpose: 'work_free_busy' },
        { id: 'ignored', purpose: 'ignore' },
      ],
    },
  } as GoogleCalendarConnectionState;
  let state = saved;
  const source = (id: string) => ({
    id,
    name: id,
    dataOwner: accountEmail,
    accessRole: 'owner',
    primary: false,
  });
  const details = vi.fn(
    async (calendar: { id: string }, _window: unknown, _attendees?: boolean, _civil?: boolean) => {
      if (calendar.id === 'second') throw new Error('Source unavailable');
      return {
        complete: true,
        rows: [
          {
            id: 'all-day',
            title: 'Synthetic family day',
            calendar: 'Family',
            allDay: true,
            start: '2026-11-01',
            end: '2026-11-02',
          },
        ],
      };
    },
  );
  const busy = vi.fn(async (_sources: Array<{ id: string }>) => ({
    complete: true,
    rows: [
      {
        id: 'busy',
        title: 'Busy',
        calendar: 'Work',
        allDay: false,
        start: '2026-11-01T09:00:00.000Z',
        end: '2026-11-01T10:00:00.000Z',
      },
    ],
  }));
  const roster = vi.fn(async () => ({
    complete: true,
    calendars: ['family', 'second', 'work', 'ignored', 'unselected'].map(source),
  }));
  const service = createGoogleHouseholdCalendarService(
    { get: async () => state } as unknown as GoogleCalendarConnectionRepository,
    () => ({ roster, details, busy }),
  );
  return {
    service,
    roster,
    details,
    busy,
    saved,
    set: (next: GoogleCalendarConnectionState) => {
      state = next;
    },
  };
}

it('uses the 25-hour fall-back day, includes both repeated hours and preserves civil all-day dates', () => {
  const first = todayWindow(new Date('2026-11-01T08:30:00Z'), zone);
  expect(first).toMatchObject({
    day: '2026-11-01',
    nextDay: '2026-11-02',
    timeMin: '2026-11-01T07:00:00.000Z',
    timeMax: '2026-11-02T08:00:00.000Z',
  });
  expect(todayWindow(new Date('2026-11-01T09:30:00Z'), zone)).toEqual(first);
  const item = { calendar: 'Synthetic', title: 'Synthetic', allDay: false };
  expect(
    todayCalendarItems(
      [
        { ...item, id: 'ends-at-midnight', start: '2026-11-01T06:00:00Z', end: first.timeMin },
        { ...item, id: 'first-hour', start: '2026-11-01T08:15:00Z', end: '2026-11-01T08:45:00Z' },
        { ...item, id: 'second-hour', start: '2026-11-01T09:15:00Z', end: '2026-11-01T09:45:00Z' },
        { ...item, id: 'next-day', start: first.timeMax, end: '2026-11-02T09:00:00Z' },
        { ...item, id: 'civil', allDay: true, start: '2026-11-01', end: '2026-11-02' },
      ],
      first,
    ).map(({ id }) => id),
  ).toEqual(['civil', 'first-hour', 'second-hour']);
});

it('reads only explicitly selected calendars, preserving Busy and healthy rows through a partial read', async () => {
  const { service, details, busy } = selectedCalendar();
  const window = todayWindow(new Date('2026-11-01T08:30:00Z'), zone);
  const result = await service.selectedDay('synthetic-owner', window, false, false);
  expect(result).toMatchObject({
    state: 'partial',
    rows: [{ title: 'Synthetic family day', start: '2026-11-01' }, { title: 'Busy' }],
  });
  expect(
    details.mock.calls.map(([source, , attendees, civil]) => [source.id, attendees, civil]),
  ).toEqual([
    ['family', false, true],
    ['second', false, true],
  ]);
  expect(busy.mock.calls[0]?.[0].map(({ id }) => id)).toEqual(['work']);
});

it('withholds rows from a withdrawn selection and never fetches events for an empty selection', async () => {
  const { service, roster, details, busy, saved, set } = selectedCalendar();
  const window = todayWindow(new Date('2026-11-01T08:30:00Z'), zone);
  const unset = { ...saved, household: { revision: 'withdrawn', choices: [] } };
  details.mockImplementation(async () => {
    set(unset);
    return { complete: true, rows: [] };
  });
  await expect(service.selectedDay('synthetic-owner', window, false, false)).rejects.toThrow();
  roster.mockClear();
  details.mockClear();
  busy.mockClear();
  await expect(service.selectedDay('synthetic-owner', window, false, false)).resolves.toEqual({
    state: 'not_configured',
    rows: [],
  });
  expect(roster).not.toHaveBeenCalled();
  expect(details).not.toHaveBeenCalled();
  expect(busy).not.toHaveBeenCalled();
});
