import {
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionState,
} from '@assistant/persistence';
import { describe, expect, it, vi } from 'vitest';
import { GoogleClient } from './client.js';
import {
  readAuthorizedGoogleEncounter,
  readSelectedGoogleEncounter,
} from './relationship-encounter.js';

const calendarId = 'fictional-calendar';
const eventId = 'fictional-event';
const email = 'owner@example.test';
const event = {
  id: eventId,
  status: 'confirmed',
  start: { dateTime: '2026-11-18T21:00:00Z' },
  end: { dateTime: '2026-11-18T22:00:00Z' },
  recurringEventId: 'fixture-series',
  originalStartTime: { dateTime: '2026-11-18T20:00:00Z' },
  attendees: [{ email: 'avery@example.test' }],
};

function source(fixture = event, owned = true) {
  const client = new GoogleClient({ clientId: '', clientSecret: '', refreshToken: '' });
  const read = vi
    .spyOn(client, 'api')
    .mockImplementation(async (url) =>
      url.includes('/calendarList/')
        ? { id: calendarId, dataOwner: email, accessRole: owned ? 'owner' : 'reader' }
        : fixture,
    );
  return { client, read };
}

describe('exact authorized Google encounter read', () => {
  it('reads the exact occurrence and rechecks authority without writing or reading descriptions', async () => {
    const { client, read } = source();
    const assertCurrent = vi.fn().mockResolvedValue(true);
    const result = await readAuthorizedGoogleEncounter(client, {
      calendarId,
      eventId,
      ownerEmail: email,
      authority: 'current-source',
      assertCurrent,
    });
    expect(result).toMatchObject({
      status: 'event_read',
      event: {
        calendarId,
        eventId,
        originalStartTime: event.originalStartTime.dateTime,
      },
    });
    expect(read).toHaveBeenCalledTimes(3);
    const [url, options] = read.mock.calls[1] ?? [];
    expect(url).toContain(`/calendars/${calendarId}/events/${eventId}?`);
    expect(decodeURIComponent(url ?? '')).not.toContain('description');
    expect(options?.method).toBeUndefined();
  });

  it('does not read a shared calendar and drops a result after withdrawal', async () => {
    const { client, read } = source(event, false);
    const input = {
      calendarId,
      eventId,
      ownerEmail: email,
      authority: 'current-source',
      assertCurrent: vi.fn().mockResolvedValue(true),
    };
    expect(await readAuthorizedGoogleEncounter(client, input)).toEqual({
      status: 'outside_permission',
    });
    expect(read).toHaveBeenCalledTimes(1);

    const active = source();
    const revoked = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    expect(
      await readAuthorizedGoogleEncounter(active.client, { ...input, assertCurrent: revoked }),
    ).toEqual({ status: 'outside_permission' });
    expect(active.read).toHaveBeenCalledTimes(2);
  });

  it('keeps unavailable data and an ineligible event distinct', async () => {
    const input = {
      calendarId,
      eventId,
      ownerEmail: email,
      authority: 'current-source',
      assertCurrent: async () => true,
    };
    const cancelled = source({ ...event, status: 'cancelled' });
    expect(await readAuthorizedGoogleEncounter(cancelled.client, input)).toEqual({
      status: 'no_eligible_event',
    });
    cancelled.read.mockRejectedValue(new Error('fixture connection unavailable'));
    expect(await readAuthorizedGoogleEncounter(cancelled.client, input)).toEqual({
      status: 'unavailable',
    });
  });
});

it('binds to an existing detail choice and does not reuse a retired selection', async () => {
  const ownerId = 'fixture-owner';
  const selection = {
    ownerId,
    version: 1,
    adopted: true,
    revision: 1,
    flow: null,
    household: {
      revision: 'fixture-choice-1',
      choices: [{ id: calendarId, purpose: 'household' }],
    },
    connection: {
      id: 'fictional-connection',
      connectedAt: '2026-11-01T20:00:00Z',
      credentialVersion: 1,
      status: 'connected',
      account: { subject: 'fixture-account', email },
      accessTokenEncrypted: null,
      accessTokenExpiresAt: null,
      refreshLease: null,
      refreshTokenEncrypted: 'fixture-key',
      scopes: [GOOGLE_CALENDAR_READ_SCOPE],
    },
  } satisfies GoogleCalendarConnectionState;
  const { client, read } = source();
  const get = vi.fn().mockResolvedValue(selection);
  const makeClient = vi.fn().mockReturnValue(client);
  const args = { ownerId, calendarId, eventId };
  const result = await readSelectedGoogleEncounter({ get }, makeClient, args);
  expect(result.status).toBe('event_read');
  if (result.status !== 'event_read') throw new Error('Missing review event');

  read.mockClear();
  get.mockResolvedValue({
    ...selection,
    household: { ...selection.household, revision: 'replacement' },
  });
  expect(
    await readSelectedGoogleEncounter({ get }, makeClient, {
      ...args,
      expectedAuthority: result.event.authority,
    }),
  ).toEqual({ status: 'outside_permission' });
  get.mockResolvedValue({
    ...selection,
    household: { ...selection.household, choices: [{ id: calendarId, purpose: 'work_free_busy' }] },
  });
  expect(await readSelectedGoogleEncounter({ get }, makeClient, args)).toEqual({
    status: 'outside_permission',
  });
  expect(read).not.toHaveBeenCalled();
});
