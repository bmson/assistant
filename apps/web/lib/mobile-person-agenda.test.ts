import { createGoogleHouseholdCalendarService } from '@assistant/application/google-household-calendar';
import { personAgendaWindow } from '@assistant/application/person-agenda';
import type {
  CalendarRosterContact,
  GoogleCalendarConnectionRepository,
  GoogleCalendarConnectionState,
  ProfileOccasion,
} from '@assistant/persistence';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/mobile/v1/people/[id]/route';

const ownerId = 'synthetic-owner';
const siblingId = '7a20b04c-c40f-4f4e-98fc-0130dedc4301';
const cousinId = '7a20b04c-c40f-4f4e-98fc-0130dedc4302';
const anchor = '2026-10-28T17:00:00Z';
const zone = 'America/Los_Angeles';
const contacts: CalendarRosterContact[] = [
  {
    id: siblingId,
    name: 'Alex Rivera',
    aliases: ['Alex S'],
    emails: [],
    relationship: 'sibling',
    identityAuthority: 'owner',
    trust: 'known',
  },
  {
    id: cousinId,
    name: 'Alex Rivera',
    aliases: ['Alex C'],
    emails: [],
    relationship: 'relative',
    identityAuthority: 'owner',
    trust: 'known',
  },
];
const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  getContact: vi.fn(),
  listOccasions: vi.fn(),
  personAgenda: vi.fn(),
  zone: vi.fn(),
  assertFence: vi.fn(),
  attributionEnabled: true,
  driver: 'postgres',
}));
vi.mock('@assistant/config', async (original) => ({
  ...(await original<typeof import('@assistant/config')>()),
  loadConfig: () => ({
    PERSISTENCE_DRIVER: mocks.driver,
    GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED: mocks.attributionEnabled,
  }),
}));
vi.mock('@assistant/firestore', async (original) => ({
  ...(await original<typeof import('@assistant/firestore')>()),
  FirestoreProfilePeopleReadRepository: class {
    getContact = mocks.getContact;
    listOccasions = mocks.listOccasions;
  },
  readPrivacyErasureFence: async () => null,
  assertPrivacyErasureFenceUnchanged: mocks.assertFence,
}));
vi.mock('@/mobile-auth', () => ({
  authenticateMobileOwner: mocks.authenticate,
  isMobileAuthed: async () => true,
  mobileJson: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  mobileUnauthorized: () => new Response(null, { status: 401 }),
}));
vi.mock('@/lib/server', () => ({
  getPostgresPersonAgendaPeople: () => ({
    getContact: mocks.getContact,
    listOccasions: mocks.listOccasions,
  }),
  getFirestoreInstallationStore: () => ({}),
  getAgentTimezone: mocks.zone,
  getGoogleHouseholdCalendarService: () => ({ personAgenda: mocks.personAgenda }),
}));

function event(id: string, title: string) {
  return {
    id,
    title,
    calendar: 'Synthetic family',
    allDay: false,
    start: '2026-10-29T21:00:00.000Z',
    end: '2026-10-29T22:00:00.000Z',
  };
}

function serviceFixture() {
  const accountEmail = 'owner@example.test';
  const state = {
    ownerId: ownerId,
    connection: {
      id: 'synthetic-connection',
      status: 'connected',
      account: { email: accountEmail },
    },
    household: {
      revision: 'synthetic-revision',
      choices: [
        { id: 'family', purpose: 'household' },
        { id: 'work', purpose: 'work_free_busy' },
        { id: 'excluded', purpose: 'ignore' },
      ],
    },
  } as GoogleCalendarConnectionState;
  const repo = { get: vi.fn(), getHousehold: vi.fn(async () => state) };
  const rows = [
    event('sibling', 'Alex S: Practice'),
    event('cousin', 'Alex C: Swim'),
    event('both', 'Alex S and Alex C: Class'),
    event('ambiguous', 'Alex Rivera: Appointment'),
    {
      ...event('out-of-range', 'Alex S: Outside'),
      start: '2026-11-11T08:00:00.000Z',
      end: '2026-11-11T09:00:00.000Z',
    },
  ];
  const details = vi.fn(async (_source: { id: string }) => ({ complete: true, rows }));
  const busy = vi.fn();
  const service = createGoogleHouseholdCalendarService(
    repo as unknown as GoogleCalendarConnectionRepository,
    () => ({
      roster: async () => ({
        complete: true,
        calendars: ['family', 'work', 'excluded'].map((id) => ({
          id,
          name: id,
          dataOwner: accountEmail,
          accessRole: 'owner',
          primary: false,
        })),
      }),
      details,
      busy,
    }),
    false,
    async () => contacts,
  );
  return { service, details, busy, state };
}

function occasion(id: string, fields: Partial<ProfileOccasion> = {}): ProfileOccasion {
  return {
    id,
    agentId: ownerId,
    contactId: siblingId,
    kind: 'birthday',
    label: id,
    month: 11,
    day: 9,
    year: 1985,
    recurrence: 'annual',
    leadDays: 1,
    originTrust: 'owner',
    quarantined: false,
    ownerConfirmed: true,
    createdAt: new Date(anchor),
    updatedAt: new Date(anchor),
    notes: '',
    source: null,
    ...fields,
  };
}

function read(id = siblingId, args = '') {
  return GET(
    new Request(
      `https://example.test/api/mobile/v1/people/${id}?view=agenda&anchor=${anchor}${args}`,
    ),
    { params: Promise.resolve({ id }) },
  );
}

describe('iOS person agenda read', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.driver = 'postgres';
    mocks.attributionEnabled = true;
    mocks.authenticate.mockResolvedValue({ ownerId });
    mocks.getContact.mockImplementation(async (id: string) => {
      const contact = contacts.find((item) => item.id === id);
      return contact ? { ...contact, identityRevision: id } : null;
    });
    mocks.zone.mockResolvedValue(zone);
    mocks.listOccasions.mockResolvedValue([]);
  });

  it.each(['postgres', 'firestore'])(
    'binds same-name calendars and saved occasions to the requested ID on the %s route',
    async (driver) => {
      mocks.driver = driver;
      const { service, details, busy } = serviceFixture();
      mocks.personAgenda.mockImplementation(service.personAgenda);
      mocks.listOccasions.mockResolvedValue([
        occasion('Birthday'),
        occasion('Cousin’s date', { contactId: cousinId }),
        occasion('Quarantined', { quarantined: true }),
        occasion('Suggested', { originTrust: 'assistant', ownerConfirmed: false }),
        occasion('Suppressed', { deceased: true }),
        occasion('After range', { day: 11 }),
        occasion('Past once', { recurrence: 'once' }),
        occasion('Last included day', {
          kind: 'anniversary',
          day: 10,
          year: 2026,
          recurrence: 'once',
        }),
      ]);
      const sibling = await (await read()).json();
      const cousin = await (await read(cousinId)).json();
      expect(sibling).toMatchObject({
        personId: siblingId,
        name: 'Alex Rivera',
        relationship: 'sibling',
        range: {
          timeZone: zone,
          timeMin: '2026-10-28T07:00:00.000Z',
          timeMax: '2026-11-11T08:00:00.000Z',
          startDay: '2026-10-28',
          endDay: '2026-11-10',
        },
        calendar: { state: 'complete', unresolved: true },
        openItems: 'unlinked',
      });
      expect(sibling.calendar.events.map(({ id }: { id: string }) => id)).toEqual([
        'sibling',
        'both',
      ]);
      expect(cousin.calendar.events.map(({ id }: { id: string }) => id)).toEqual([
        'cousin',
        'both',
      ]);
      expect(sibling.occasions.items.map(({ id }: { id: string }) => id)).toEqual([
        'Birthday',
        'Last included day',
      ]);
      expect(cousin.occasions.items.map(({ id }: { id: string }) => id)).toEqual(['Cousin’s date']);
      expect(details).toHaveBeenCalledTimes(2);
      expect(details.mock.calls.every(([source]) => source.id === 'family')).toBe(true);
      expect(busy).not.toHaveBeenCalled();
      expect(mocks.listOccasions.mock.calls).toEqual([[siblingId], [cousinId]]);
      if (driver === 'firestore') expect(mocks.assertFence).toHaveBeenCalledWith({}, ownerId, null);
    },
  );

  it('distinguishes complete empty, a truncated read, unavailable, and a removed person', async () => {
    const { service, details } = serviceFixture();
    mocks.personAgenda.mockImplementation(service.personAgenda);
    details.mockResolvedValueOnce({ rows: [], complete: true });
    expect((await (await read()).json()).calendar).toEqual({
      state: 'complete',
      unresolved: false,
      events: [],
    });
    details.mockResolvedValueOnce({ rows: [], complete: false });
    expect((await (await read()).json()).calendar).toEqual({
      state: 'partial',
      unresolved: false,
      events: [],
    });
    details.mockRejectedValueOnce(new Error('Provider down'));
    expect((await (await read()).json()).calendar).toEqual({
      state: 'unavailable',
      unresolved: false,
      events: [],
    });
    mocks.getContact.mockResolvedValueOnce(null);
    expect((await read()).status).toBe(404);
    expect(details).toHaveBeenCalledTimes(3);
  });

  it('drops results if saved consent changes during the read and skips disabled attribution', async () => {
    const { service, details, state } = serviceFixture();
    mocks.personAgenda.mockImplementation(service.personAgenda);
    details.mockImplementationOnce(async () => {
      if (state.household) state.household.revision = 'revoked';
      return { complete: true, rows: [event('hidden', 'Alex S: Practice')] };
    });
    expect((await (await read()).json()).calendar).toEqual({
      state: 'unavailable',
      unresolved: false,
      events: [],
    });
    mocks.attributionEnabled = false;
    expect((await (await read()).json()).calendar.state).toBe('unavailable');
    expect(details).toHaveBeenCalledTimes(1);
  });

  it('requires the bearer owner and a readable owner time zone before calendar access', async () => {
    mocks.authenticate.mockResolvedValueOnce(null);
    expect((await read()).status).toBe(401);
    expect(mocks.getContact).not.toHaveBeenCalled();

    mocks.zone.mockRejectedValueOnce(new Error('Owner time zone unavailable'));
    expect((await read()).status).toBe(503);
    expect(mocks.personAgenda).not.toHaveBeenCalled();
  });

  it('keeps the anchored civil range across retries and refuses a changed time zone', async () => {
    const before = personAgendaWindow(new Date('2026-12-31T07:59:00Z'), zone);
    expect(before).toMatchObject({ startDay: '2026-12-30', endDay: '2027-01-12' });
    expect((await read(siblingId, '&timeZone=America%2FNew_York')).status).toBe(409);
    expect(mocks.personAgenda).not.toHaveBeenCalled();
  });
});
