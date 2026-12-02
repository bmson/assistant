import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { updateSavedPlace } from '@assistant/application/saved-places';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { executeTask, runDueSchedules } from '@assistant/core';
import { encryptStoredCredential } from '@assistant/core/mcp-secrets';
import {
  agents,
  createDb,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresHomeWeatherRepository,
  createPostgresSavedPlacesRepository,
  createPostgresScheduleRepository,
  type Db,
  emailBookingOccurrences,
  emailIngest,
  messages,
  readPostgresSavedBriefing,
  schedules,
  setPostgresSchoolDeadlinePreference,
  suggestions,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSavedPlacesRepository,
  FirestoreOwnerContextRepository,
  FirestoreScheduleRepository,
  readFirestoreSavedBriefing,
  setFirestoreSchoolDeadlinePreference,
} from '@assistant/firestore';
import {
  DAILY_BRIEFING,
  type ExecutionPersistence,
  GOOGLE_CALENDAR_READ_SCOPE,
  type HomeWeatherSettings,
  type SavedPlacesRepository,
} from '@assistant/persistence';
import { Firestore } from '@google-cloud/firestore';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { postOwnerNoticeWithDecisionFence } from '../../../packages/core/src/chat.js';
import { clearMapsTokenCache } from '../../../packages/core/src/maps/apple.js';
import { runBriefing } from '../../../packages/core/src/workflow/briefing.js';
import type { BriefingCard } from '../../../packages/core/src/workflow/briefing-card.js';
import { createSuggestion } from '../../../packages/core/src/workflow/suggestions.js';
import { decodeRecord, InstallationStore } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import type { AgentDeps } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

vi.mock('../../../packages/core/src/chat.js', async (original) => {
  const chat = await original<typeof import('../../../packages/core/src/chat.js')>();
  return {
    ...chat,
    postOwnerNoticeWithDecisionFence: vi.fn(chat.postOwnerNoticeWithDecisionFence),
  };
});

const NOW = new Date('2026-11-19T15:00:00Z');
const HOUR = 3_600_000;
const DISPLAY_ZONE = 'America/Los_Angeles';
const HARBOR = 'Harbor Test Grounds';
const PLAZA = 'Lantern Test Plaza';
const FIELD = 'Museum Test Field';
const HARBOR_ADDRESS = '4 Example Road, Example Harbor, EX 10001, Exampleland';
const FIELD_ADDRESS = '9 Example Place, Example District, EX 10003, Exampleland';
const HOME = { city: 'Example Home Town', enabled: true, lat: 38.5, lng: -120.5 };
const ADDRESS = '7 Example Lane, Example Borough, EX 10002, Exampleland';
const EARLY = 'Outdoor market setup';
const LATE = 'Lantern festival';
const SECOND_LATE = 'Courtyard rehearsal';
const SECOND_LATE_FORECAST = 'Forecast at 12:00 AM GMT+5:30 · clear · 16 °C (Sun, Nov 22 at venue)';
const EARLY_FORECAST = 'Forecast at 9:00 AM HST · light rain · 22 °C';
const LATE_FORECAST = 'Forecast at 7:00 PM GMT+1 · overcast · 8 °C';
const SPACE = { provider: 'synthetic', model: 'b6-fixture', dimensions: 1536, revision: '1' };
const OWNER_EMAIL = 'synthetic-owner@example.test';
const SCHOOL_SENDER = 'office@school.example.test';
const SCHOOL_SOURCE = 'synthetic-art-cutoff';
const SCHOOL_LINK = `https://mail.google.com/mail/u/0/#all/${SCHOOL_SOURCE}`;
const OWNER_SOURCE = 'owner-household@example.test';
const CONNECTION_KEY = 'a'.repeat(64);
const DENIED = 'Denied outdoor title';
const RAW_ADDRESS = '813 Unconfirmed Example Boulevard';
const BOOKING_TITLE = 'Outdoor class violet fixture';
const BOOKING_LABEL = 'Synthetic Reserved Grounds';
const BOOKING_ADDRESS = '34 Example Court, Example Borough, EX 10004, Exampleland';
const BOOKING_REF = 'B6LANTERN53';
const RETRY_SUGGESTION = 'b6:synthetic-fence-trigger';
const CHOICES = [
  { id: OWNER_SOURCE, purpose: 'household' },
  { id: 'work', purpose: 'work_free_busy' },
  { id: 'ignored', purpose: 'ignore' },
  { id: 'adult-titles-and-times', purpose: 'household' },
  { id: 'iphone:mirror', purpose: 'household' },
  { id: 'assistant-calendar', purpose: 'household' },
] as const;

async function connectCalendar(state: Fixture, scenario: string) {
  const { agentId, persistence } = state;
  const repository = persistence.googleCalendarConnection;
  if (!repository) throw new Error('Missing calendar connection repository');
  const id = randomUUID();
  const now = new Date();
  await repository.begin(agentId, {
    id,
    stateHash: CONNECTION_KEY,
    nonce: 'synthetic',
    verifierEncrypted: 'opaque',
    expiresAt: new Date(+now + HOUR).toISOString(),
    outcome: 'pending',
  });
  const claim = await repository.consume(agentId, id, CONNECTION_KEY, now);
  if (!claim) throw new Error('Missing calendar connection claim');
  expect(
    await repository.finish(
      agentId,
      id,
      claim.revision,
      'connected',
      {
        id,
        credentialVersion: 0,
        refreshLease: null,
        status: 'connected',
        account: {
          subject: 'synthetic-owner-subject',
          email: scenario === 'different-owner' ? 'other@example.test' : OWNER_EMAIL,
        },
        scopes: ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE],
        refreshTokenEncrypted: encryptStoredCredential('synthetic-refresh'),
        accessTokenEncrypted: encryptStoredCredential('synthetic-calendar-token'),
        connectedAt: now.toISOString(),
        accessTokenExpiresAt: new Date(+now + HOUR).toISOString(),
      },
      now,
    ),
  ).toBe(true);
  const revision = randomUUID();
  expect(
    await repository.saveHousehold(agentId, id, null, {
      revision,
      choices: [...CHOICES],
    }),
  ).toBe(true);
  return async () => {
    expect(
      await repository.saveHousehold(agentId, id, revision, {
        revision: randomUUID(),
        choices: CHOICES.map((choice) =>
          choice.id === OWNER_SOURCE ? { ...choice, purpose: 'ignore' } : choice,
        ),
      }),
    ).toBe(true);
  };
}

function timed(id: string, summary: string, offset: number) {
  return {
    id,
    summary,
    start: { dateTime: new Date(NOW.getTime() + offset * HOUR).toISOString() },
    end: { dateTime: new Date(NOW.getTime() + (offset + 0.25) * HOUR).toISOString() },
    attendees: [{ email: OWNER_EMAIL, responseStatus: 'accepted', self: true }],
  };
}

interface SavedBriefing {
  messageId: string;
  conversationId: string;
  text: string | null;
  parts: unknown;
}

interface Fixture {
  agentId: string;
  db: Db;
  store?: InstallationStore;
  persistence: ExecutionPersistence;
  places: SavedPlacesRepository;
  setHome(choice: HomeWeatherSettings): Promise<boolean>;
  scheduleBriefing(includeSchool: boolean): Promise<string>;
  readFresh(taskId: string): Promise<SavedBriefing | undefined>;
  addBooking(row: typeof emailBookingOccurrences.$inferInsert): Promise<void>;
  dismissSuggestion(id: string): Promise<void>;
  close(): Promise<void>;
}

function dueBriefing(rows: Array<{ schedule: string; taskId: string }>): string {
  const due = rows.filter(({ schedule }) => schedule === DAILY_BRIEFING);
  if (due.length !== 1 || !due[0]) throw new Error('Expected one scheduled Daily Briefing task');
  return due[0].taskId;
}

async function fixture(driver: 'postgres' | 'firestore'): Promise<Fixture> {
  if (driver === 'postgres') {
    const isolated = await createIsolatedTestDatabase();
    const { db } = isolated;
    const [owner] = await db.select({ id: agents.id }).from(agents).limit(1);
    if (!owner) throw new Error('Missing disposable owner');
    const agentId = owner.id;
    await db.update(agents).set({ timezone: DISPLAY_ZONE }).where(eq(agents.id, agentId));
    return {
      agentId,
      db,
      persistence: createPostgresExecutionPersistence(db),
      places: createPostgresSavedPlacesRepository(db),
      setHome: (choice) => createPostgresHomeWeatherRepository(db).setHomeWeather(agentId, choice),
      async scheduleBriefing(includeSchool) {
        await db.update(schedules).set({ enabled: false });
        const repository = createPostgresScheduleRepository(db);
        const schedule = await repository.getByName(agentId, DAILY_BRIEFING);
        if (!schedule) throw new Error('Missing seeded Daily Briefing schedule');
        await db
          .update(schedules)
          .set({
            enabled: true,
            cron: '0 7 * * *',
            nextRunAt: new Date(NOW.getTime()),
          })
          .where(eq(schedules.id, schedule.id));
        if (includeSchool)
          expect(await setPostgresSchoolDeadlinePreference(db, agentId, true)).toBe(true);
        return dueBriefing(await runDueSchedules(repository, DISPLAY_ZONE));
      },
      async readFresh(taskId) {
        const fresh = createDb(isolated.databaseUrl);
        try {
          const saved = await readPostgresSavedBriefing(fresh, agentId, taskId);
          if (!saved?.messageId) return undefined;
          const [row] = await fresh
            .select({ text: messages.text, parts: messages.parts })
            .from(messages)
            .where(eq(messages.id, saved.messageId));
          return row ? { ...saved, ...row } : undefined;
        } finally {
          await fresh.$client.end();
        }
      },
      async addBooking(row) {
        await db.insert(emailBookingOccurrences).values(row);
      },
      async dismissSuggestion(id) {
        await db.update(suggestions).set({ status: 'dismissed' }).where(eq(suggestions.id, id));
      },
      close: isolated.close,
    };
  }
  const store = emulatorStore(() => new Date(NOW.getTime()));
  const agentId = randomUUID();
  await store.doc('agents', agentId).set({
    id: agentId,
    name: 'Synthetic B6 owner',
    email: OWNER_EMAIL,
    timezone: DISPLAY_ZONE,
  });
  const db = new Proxy(
    {},
    {
      get() {
        throw new Error('Unexpected SQL on Firestore');
      },
    },
  ) as Db;
  return {
    agentId,
    db,
    store,
    persistence: createFirestoreExecutionPersistence(store, agentId, SPACE),
    places: createFirestoreSavedPlacesRepository(store),
    setHome: (choice) => new FirestoreOwnerContextRepository(store).setHomeWeather(agentId, choice),
    async scheduleBriefing(includeSchool) {
      const repository = new FirestoreScheduleRepository(store);
      await repository.ensure({
        agentId,
        name: DAILY_BRIEFING,
        enabled: true,
        cron: '0 7 * * *',
        nextRunAt: new Date(NOW.getTime()),
        taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
      });
      if (includeSchool)
        expect(await setFirestoreSchoolDeadlinePreference(store, agentId, true)).toBe(true);
      return dueBriefing(await runDueSchedules(repository, DISPLAY_ZONE));
    },
    async readFresh(taskId) {
      const client = new Firestore({ projectId: 'demo-assistant-test', databaseId: '(default)' });
      const fresh = new InstallationStore(client, store.installationId);
      try {
        const saved = await readFirestoreSavedBriefing(fresh, agentId, taskId);
        if (!saved?.messageId) return undefined;
        const row = decodeRecord<Pick<SavedBriefing, 'text' | 'parts'> | undefined>(
          (await fresh.doc('messages', saved.messageId).get()).data(),
        );
        return row && { ...saved, text: row.text, parts: row.parts };
      } finally {
        await client.terminate();
      }
    },
    async addBooking(row) {
      await store
        .doc('emailBookingOccurrences', row.bookingKey)
        .set({ ...row, id: row.bookingKey });
    },
    async dismissSuggestion(id) {
      await store.doc('suggestions', id).update({ status: 'dismissed' });
    },
    close: () => disposeStore(store),
  };
}

async function admitSchoolCutoff({ db, store, persistence, agentId }: Fixture) {
  const emailSync = store ? persistence.emailSync : createPostgresEmailSyncRepository(db, agentId);
  if (!emailSync) throw new Error('Missing synthetic school admission repository');
  const deps = {
    config: {
      ...loadConfig(),
      EMAIL_INGEST_MODE: 'direct',
      GMAIL_SYNC_ENABLED: 'true',
      ASSISTANT_MODULES: ['google'],
      SCHOOL_FORM_ISSUERS: [SCHOOL_SENDER],
    },
    persistence: { ...persistence, emailSync },
    googleClient: {
      configured: () => true,
      api: async (url: string) => {
        expect(new URL(url).pathname).toMatch(/\/messages\/synthetic-art-cutoff$/u);
        return {
          id: SCHOOL_SOURCE,
          threadId: 'synthetic-school-art-thread',
          internalDate: String(+NOW - HOUR),
          labelIds: ['INBOX', 'UNREAD'],
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: SCHOOL_SENDER },
              { name: 'To', value: OWNER_EMAIL },
              { name: 'Subject', value: 'School arts newsletter' },
              { name: 'Message-ID', value: '<art-cutoff@school.example.test>' },
              {
                name: 'Authentication-Results',
                value: 'mx.google.com; dkim=pass header.d=school.example.test',
              },
            ],
            body: {
              data: Buffer.from(
                'The school art show is November 26.\nPlease submit the art order form by 2026-11-21.',
              ).toString('base64url'),
            },
          },
        };
      },
    },
    durableEmailObservers: [
      {
        identity: { key: 'google.direct-email-routing', version: 1, workClass: 'idempotent_db' },
      },
    ],
    operationalReady: async () => true,
    notifyOwner: async () => {},
    router: {
      object: async (_role: string, input: { system?: string }) =>
        input.system?.startsWith('Classify whether this email is automated')
          ? { ok: true, object: { automated: false } }
          : {
              ok: true,
              object: {
                category: 'other',
                importance: 4,
                actionable: true,
                dates: [],
                reason: 'Synthetic newsletter',
              },
            },
    },
  } as unknown as EmailSyncDeps;
  expect(
    await processMessage(
      deps,
      agentId,
      OWNER_EMAIL,
      new Map([[SCHOOL_SENDER, 'known']]),
      SCHOOL_SOURCE,
    ),
  ).toBe('triaged');
  const admitted = await emailSync.ingestRecord(`gmail:${SCHOOL_SOURCE}`);
  expect(admitted?.dates).toMatchObject([{ iso: '2026-11-21', precision: 'date' }]);
  if (!admitted?.admittedSourceId) throw new Error('Missing canonical school source');
  if (!store)
    await db.update(emailIngest).set({ createdAt: NOW }).where(eq(emailIngest.id, admitted.id));
  return admitted.admittedSourceId;
}

for (const driver of ['postgres', 'firestore'] as const) {
  it
    .skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)
    .each([
      'complete',
      'school-and-forecast',
      'partial',
      'removed',
      'selection-before-detail',
      'permission-in-page',
      'selection-in-geocode',
      'permission-in-forecast',
      'permission-in-model',
      'default-off',
      'different-owner',
      'protected-booking',
      'permission-on-retry',
      'venue-on-retry',
      'same-task-replay',
    ] as const)(
    `saves and independently reads a %s B6 briefing on ${driver}`,
    async (scenario) => {
      const state = await fixture(driver);
      const { agentId } = state;
      const ordinaryDetails: string[] = [];
      const bookingDetails: string[] = [];
      const publication = vi.mocked(postOwnerNoticeWithDecisionFence);
      publication.mockReset();
      const publicationResults: string[] = [];
      const outdoorDetails: string[] = [];
      const sourceChecks: string[] = [];
      const modelInputs: string[] = [];
      let allowed = true;
      let withdrawSelection: (() => Promise<void>) | undefined;
      const geocodeQueries: string[] = [];
      const forecasts: Array<{ point: string; format: string | null; timezone: string | null }> =
        [];
      let savedVenue: { id: string; revision: string } | undefined;
      async function removeConfirmedVenue() {
        if (!savedVenue) throw new Error('Missing saved venue fixture');
        const removed = await updateSavedPlace(state.places, agentId, {
          id: savedVenue.id,
          expectedRevision: savedVenue.revision,
          revision: randomUUID(),
          generation: null,
          details: null,
        });
        expect(removed).toHaveProperty('snapshot');
      }
      const privateKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
      const early = { ...timed('early', EARLY, 4), iCalUID: 'fixture-harbor', location: HARBOR };
      const late = {
        ...timed('late', LATE, 51.25),
        description: '<p>Meet in the open-air courtyard.</p>',
        location: PLAZA,
      };
      const secondLate = {
        ...timed('second-late', SECOND_LATE, 52.25),
        description: 'The rehearsal will be held outdoors.',
        location: FIELD,
      };
      const booked = {
        ...timed('protected-booking', BOOKING_TITLE, 8),
        description: `Outdoor event. Reference: ${BOOKING_REF}`,
        location: BOOKING_LABEL,
      };
      const client = {
        configured: () => true,
        signOpaqueToken: (value: string) => `fixture:${value}`,
        verifyOpaqueToken: (token: string) => token.startsWith('fixture:') && token.slice(8),
        async api(input: string) {
          if (input.includes('calendarList'))
            return {
              items: [
                { id: 'main', summary: 'Main', timeZone: DISPLAY_ZONE },
                { id: 'mirror', summary: 'Mirror', timeZone: DISPLAY_ZONE },
              ],
            };
          const url = new URL(input, 'https://calendar.example.test');
          expect(url.searchParams.get('timeMin')).toBe(NOW.toISOString());
          const until = url.searchParams.get('timeMax');
          if (scenario === 'protected-booking' && until === '2026-12-03T15:00:00.000Z') {
            bookingDetails.push(url.pathname.split('/').at(-2) ?? '');
            return { items: url.pathname.endsWith('/main/events') ? [booked] : [] };
          }
          expect(until).toBe('2026-11-21T03:00:00.000Z');
          expect(url.searchParams.get('pageToken')).toBeNull();
          ordinaryDetails.push(url.pathname.split('/').at(-2) ?? '');
          if (url.pathname.endsWith('/mirror/events'))
            return { items: [{ ...early, id: 'early-mirror' }] };
          return {
            items: [
              early,
              timed('overlap-a', 'Regular overlap A', 6),
              timed('overlap-b', 'Regular overlap B', 6.1),
              ...(scenario === 'protected-booking' ? [booked] : []),
            ],
          };
        },
      };
      vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (url.hostname === 'www.googleapis.com') {
          expect(new Headers(init?.headers).get('authorization')).toBe(
            'Bearer synthetic-calendar-token',
          );
          if (url.pathname.includes('/calendarList/')) {
            const id = decodeURIComponent(url.pathname.split('/').at(-1) ?? '');
            sourceChecks.push(id);
            if (id === OWNER_SOURCE && scenario === 'selection-before-detail')
              await withdrawSelection?.();
            expect([OWNER_SOURCE, 'adult-titles-and-times', 'assistant-calendar']).toContain(id);
            return Response.json({
              id,
              summary: 'Synthetic selected calendar',
              accessRole: id === OWNER_SOURCE ? (allowed ? 'owner' : 'reader') : 'owner',
              dataOwner: id === OWNER_SOURCE ? OWNER_EMAIL : 'separate-owner@example.test',
              timeZone: DISPLAY_ZONE,
            });
          }
          const id = decodeURIComponent(url.pathname.split('/').at(-2) ?? '');
          const page = url.searchParams.get('pageToken') ?? 'first';
          outdoorDetails.push(`${id}:${page}`);
          if (id !== OWNER_SOURCE)
            return Response.json({
              items: [{ ...timed('denied', DENIED, 12), location: RAW_ADDRESS }],
            });
          expect(url.searchParams.get('timeMin')).toBe(NOW.toISOString());
          expect(url.searchParams.get('timeMax')).toBe('2026-11-22T15:00:00.000Z');
          expect(url.searchParams.get('fields')).toContain('location');
          if (scenario === 'permission-in-page') allowed = false;
          if (scenario === 'protected-booking') return Response.json({ items: [booked] });
          if (
            scenario === 'selection-in-geocode' ||
            scenario === 'permission-in-forecast' ||
            scenario === 'permission-in-model' ||
            scenario === 'permission-on-retry' ||
            scenario === 'venue-on-retry' ||
            scenario === 'same-task-replay' ||
            scenario === 'removed'
          )
            return Response.json({ items: [late] });
          if (page === 'first')
            return Response.json({
              items: [
                early,
                ...Array.from({ length: 49 }, (_, index) =>
                  timed(`routine-${index}`, `Late routine ${index}`, 37 + index / 4),
                ),
              ],
              nextPageToken: 'second',
            });
          if (page === 'second')
            return Response.json({ items: [late, secondLate], nextPageToken: 'third' });
          expect(page).toBe('third');
          if (scenario === 'partial') throw new Error('Synthetic late provider page unavailable');
          return Response.json({
            items: [
              { ...timed('private', DENIED, 53), location: RAW_ADDRESS, visibility: 'private' },
              timed('missing-place', '[outdoor] Sketching meetup', 53),
              {
                ...timed('unnamed-address', 'Outdoor practice', 54),
                location: RAW_ADDRESS,
              },
              {
                ...timed('address-in-title', `Outdoor meeting at ${RAW_ADDRESS}`, 54.5),
                location: RAW_ADDRESS,
              },
              { ...timed('missing-hour', 'Outdoor cleanup', 55), location: PLAZA },
              { ...timed('ambiguous', 'Outdoor rehearsal', 56), location: 'Shared Test Venue' },
              {
                ...timed('indoor-a', 'Late indoor overlap A', 57),
                description: 'This event moved indoors.',
              },
              timed('indoor-b', 'Late indoor overlap B', 57.1),
              { ...timed('equipment', 'Outdoor equipment inventory', 58), location: FIELD },
              {
                id: 'all-day',
                summary: 'Outdoor exhibition',
                location: PLAZA,
                start: { date: '2026-11-22' },
                end: { date: '2026-11-23' },
              },
              { ...timed('last-inside', 'Outdoor walk before cutoff', 71.75), location: FIELD },
              { ...timed('at-cutoff', 'Outdoor walk at cutoff', 72), location: FIELD },
            ],
          });
        }
        if (url.hostname === 'maps-api.apple.com') {
          if (url.pathname === '/v1/token')
            return Response.json({ accessToken: 'synthetic-token' });
          const address = url.searchParams.get('q') ?? '';
          geocodeQueries.push(address);
          if (scenario === 'selection-in-geocode') await withdrawSelection?.();
          const found = {
            [ADDRESS]: { latitude: 52.5, longitude: 13.4 },
            [HARBOR_ADDRESS]: { latitude: 21.3, longitude: -157.8 },
            [FIELD_ADDRESS]: { latitude: 22.57, longitude: 88.36 },
          }[address];
          expect(found).toBeDefined();
          const street = address.split(',')[0] ?? '';
          const [number, ...road] = street.split(' ');
          return Response.json({
            results: [
              {
                formattedAddressLines: address.split(', '),
                structuredAddress: { subThoroughfare: number, thoroughfare: road.join(' ') },
                coordinate: found,
              },
            ],
          });
        }
        expect(url.hostname).toBe('api.open-meteo.com');
        const point = [url.searchParams.get('latitude'), url.searchParams.get('longitude')].join();
        forecasts.push({
          point,
          format: url.searchParams.get('timeformat'),
          timezone: url.searchParams.get('timezone'),
        });
        if (point === '38.5,-120.5') {
          return Response.json({
            timezone: DISPLAY_ZONE,
            current: { temperature_2m: 34, weather_code: 0, wind_speed_10m: 8 },
            daily: {
              time: ['2026-11-19'],
              weather_code: [0],
              temperature_2m_max: [35],
              temperature_2m_min: [25],
              precipitation_probability_max: [0],
            },
          });
        }
        const sample = {
          '21.3,-157.8': ['Pacific/Honolulu', '2026-11-19T19:00:00Z', 22, 61],
          '52.5,13.4': ['Europe/Berlin', '2026-11-21T18:00:00Z', 8, 3],
          '22.57,88.36': ['Asia/Kolkata', '2026-11-21T18:30:00Z', 16, 0],
        }[point];
        if (!sample) throw new Error('Unexpected weather fixture point');
        const [timezone, instant, temperature, weatherCode] = sample;
        if (scenario === 'permission-in-forecast') allowed = false;
        if (point === '52.5,13.4' && scenario === 'removed') await removeConfirmedVenue();
        return Response.json({
          timezone,
          hourly_units: { temperature_2m: '°C' },
          hourly: {
            time:
              point === '22.57,88.36'
                ? [Date.parse(String(instant)) / 1000, Date.parse('2026-11-22T14:30:00Z') / 1000]
                : [Date.parse(String(instant)) / 1000],
            temperature_2m: point === '22.57,88.36' ? [temperature, 19] : [temperature],
            weather_code: point === '22.57,88.36' ? [weatherCode, 1] : [weatherCode],
          },
        });
      });
      clearMapsTokenCache();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW);
      try {
        vi.stubEnv('MCP_ENC_KEY', CONNECTION_KEY);
        vi.stubEnv('GOOGLE_OUTDOOR_EVENT_FORECASTS_ENABLED', undefined);
        resetConfigForTest();
        withdrawSelection = await connectCalendar(state, scenario);
        expect(await state.setHome({ ...HOME, revision: randomUUID() })).toBe(true);
        for (const [label, address] of [
          [PLAZA, ADDRESS],
          [HARBOR, HARBOR_ADDRESS],
          [FIELD, FIELD_ADDRESS],
          ['Shared Test Venue', '2 Example Way'],
          ['Shared Test Venue', '3 Example Way'],
          [BOOKING_LABEL, BOOKING_ADDRESS],
        ]) {
          const identity = { id: randomUUID(), revision: randomUUID() };
          const saved = await updateSavedPlace(state.places, agentId, {
            ...identity,
            generation: null,
            expectedRevision: null,
            details: { category: 'venue', label, address },
          });
          expect(saved).toHaveProperty('snapshot');
          if (label === PLAZA) savedVenue = identity;
        }
        if (scenario === 'protected-booking') {
          await state.addBooking({
            agentId,
            bookingKey: 'b6-protected-booking',
            sourceChannelMessageId: 'b6-private-message',
            sourceReceivedAt: NOW,
            sourceAuthenticated: true,
            lifecycle: 'confirmed',
            version: 1,
            dates: [
              {
                iso: booked.start.dateTime,
                what: BOOKING_TITLE,
                dateRole: 'event_start',
                lifecycle: 'confirmed',
                bookingIdentity: BOOKING_REF,
              },
            ],
            createdAt: NOW,
            updatedAt: NOW,
          });
        }
        const retries = scenario === 'permission-on-retry' || scenario === 'venue-on-retry';
        if (retries) {
          const proposal = await createSuggestion(state.persistence.suggestions ?? state.db, {
            agentId,
            summary: 'Review the synthetic calendar note',
            proposedAction: 'Keep the synthetic note',
            origin: 'briefing',
            sourceRef: RETRY_SUGGESTION,
            now: NOW,
            ttlDays: 1,
          });
          if (!proposal) throw new Error('Missing publication-fence fixture');
          const original = await vi.importActual<
            typeof import('../../../packages/core/src/chat.js')
          >('../../../packages/core/src/chat.js');
          publication
            .mockImplementationOnce(async (store, input) => {
              expect(input.requiredSuggestionSourceRefs).toContain(RETRY_SUGGESTION);
              expect(input.text).toContain(LATE_FORECAST);
              expect(JSON.stringify(input.extraParts)).toContain(LATE_FORECAST);
              await state.dismissSuggestion(proposal.id);
              const result = await original.postOwnerNoticeWithDecisionFence(store, input);
              expect(result).toMatchObject({
                status: 'stale',
                inactiveSuggestionSourceRefs: [RETRY_SUGGESTION],
              });
              publicationResults.push(result.status);
              if (!input.taskId) throw new Error('Missing scheduled briefing task identity');
              expect(await state.readFresh(input.taskId)).toBeUndefined();
              if (scenario === 'permission-on-retry') allowed = false;
              else await removeConfirmedVenue();
              return result;
            })
            .mockImplementationOnce(async (store, input) => {
              expect(input.requiredSuggestionSourceRefs).not.toContain(RETRY_SUGGESTION);
              if (scenario === 'permission-on-retry') {
                expect(input.text).not.toContain(LATE);
                expect(JSON.stringify(input.extraParts)).not.toContain(LATE);
              } else {
                expect(input.text).toContain('Event location unconfirmed');
                expect(input.text).not.toContain(LATE_FORECAST);
                expect(JSON.stringify(input.extraParts)).not.toContain(PLAZA);
              }
              const result = await original.postOwnerNoticeWithDecisionFence(store, input);
              expect(result.status).toBe('posted');
              publicationResults.push(result.status);
              return result;
            });
        }
        const deps = executorDeps({
          db: state.db,
          firestoreStore: state.store,
          persistence: state.persistence,
          config: {
            ...loadConfig(),
            OWNER_EMAIL,
            FIRESTORE_AGENT_ID: agentId,
            ...(scenario === 'default-off' ? {} : { GOOGLE_OUTDOOR_EVENT_FORECASTS_ENABLED: true }),
            ASSISTANT_MODULES: ['calendar'],
            GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client',
            GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
            GOOGLE_CALENDAR_OAUTH_CALLBACK_URL:
              'https://assistant.example.test/api/oauth/google-calendar/callback',
            PERSISTENCE_DRIVER: driver,
            MAPKIT_TEAM_ID: 'synthetic-team',
            MAPKIT_KEY_ID: 'synthetic-key',
            MAPKIT_PRIVATE_KEY: Buffer.from(
              privateKey.export({ type: 'pkcs8', format: 'pem' }),
            ).toString('base64'),
          },
          modules: { channels: [], requireExports: () => client, jobUnavailable: () => null },
          router: {
            object: async (...input: unknown[]) => {
              modelInputs.push(JSON.stringify(input));
              if (scenario === 'permission-in-model') allowed = false;
              return { ok: true, object: { lead: 'Your synthetic schedule.' } };
            },
          },
          dispatcher: { toolDefs: () => [] },
        } as unknown as AgentDeps);
        const syntheticDeps = { ...deps, notifyOwner: undefined };
        const { task: ambient } = await state.persistence.tasks.createTask({
          agentId,
          type: 'scheduled',
          trust: 'assistant',
          trigger: { source: 'schedule', payload: { job: 'ambient.refresh' } },
        });
        expect(await executeTask(syntheticDeps, ambient.id)).toMatchObject({
          outcome: 'done',
          detail: 'ambient: refreshed (saved home + weather)',
        });
        const schoolSourceId =
          scenario === 'school-and-forecast' ? await admitSchoolCutoff(state) : null;
        const taskId = await state.scheduleBriefing(Boolean(schoolSourceId));
        const result = await executeTask(syntheticDeps, taskId);
        expect(result.outcome, result.detail).toBe('done');
        vi.useRealTimers();
        const saved = await state.readFresh(taskId);
        expect(saved?.messageId).toBeTruthy();
        const counts = () => [
          ordinaryDetails.length,
          bookingDetails.length,
          outdoorDetails.length,
          sourceChecks.length,
          geocodeQueries.length,
          forecasts.length,
          modelInputs.length,
          publication.mock.calls.length,
        ];
        let replay: unknown;
        if (scenario === 'same-task-replay' || schoolSourceId) {
          allowed = false;
          const before = counts();
          const outcome = await runBriefing(syntheticDeps, { agentId, taskId, now: NOW });
          expect(outcome.outcome).toEqual({ kind: 'delivered', messageId: saved?.messageId });
          expect(counts()).toEqual(before);
          const replayed = await state.readFresh(taskId);
          expect(replayed).toEqual(saved);
          replay = {
            outcome: outcome.outcome,
            callsBefore: before,
            callsAfter: counts(),
            saved: replayed,
          };
        }
        const parts = saved?.parts as Array<{ type: string; data?: BriefingCard }>;
        const card = parts?.find((part) => part.data?.kind === 'briefing')?.data;
        const agenda = card?.sections.find((section) => section.type === 'agenda');
        const lookAhead = card?.sections.find(
          (section) => section.title === 'Outdoor look-ahead · 36–72 hours',
        );
        const full = scenario === 'complete' || scenario === 'partial' || Boolean(schoolSourceId);
        const denied = scenario === 'default-off' || scenario === 'different-owner';
        const geography =
          scenario === 'selection-in-geocode' ||
          scenario === 'permission-in-forecast' ||
          scenario === 'permission-in-model' ||
          scenario === 'permission-on-retry' ||
          scenario === 'venue-on-retry' ||
          scenario === 'same-task-replay' ||
          scenario === 'removed';
        const points = forecasts.map(({ point }) => point).sort();
        expect(ordinaryDetails.sort()).toEqual(['main', 'mirror']);
        expect(bookingDetails.sort()).toEqual(
          scenario === 'protected-booking' ? ['main', 'mirror'] : [],
        );
        expect(publication.mock.calls).toHaveLength(retries ? 2 : 1);
        expect(outdoorDetails).toEqual(
          (full
            ? ['first', 'second', 'third']
            : denied || scenario === 'selection-before-detail'
              ? []
              : ['first']
          ).map((page) => `${OWNER_SOURCE}:${page}`),
        );
        expect(geocodeQueries.sort()).toEqual(
          full ? [ADDRESS, HARBOR_ADDRESS, FIELD_ADDRESS].sort() : geography ? [ADDRESS] : [],
        );
        expect(points).toEqual(
          full
            ? ['21.3,-157.8', '22.57,88.36', '38.5,-120.5', '52.5,13.4']
            : scenario === 'permission-in-forecast' ||
                scenario === 'permission-in-model' ||
                scenario === 'permission-on-retry' ||
                scenario === 'venue-on-retry' ||
                scenario === 'same-task-replay' ||
                scenario === 'removed'
              ? ['38.5,-120.5', '52.5,13.4']
              : ['38.5,-120.5'],
        );
        for (const forecast of forecasts) {
          expect(forecast.timezone).toBe('auto');
          expect(forecast.format).toBe(forecast.point === '38.5,-120.5' ? null : 'unixtime');
        }
        if (denied) expect(sourceChecks).toEqual([]);
        else if (full)
          expect([...new Set(sourceChecks)].sort()).toEqual(
            [OWNER_SOURCE, 'adult-titles-and-times', 'assistant-calendar'].sort(),
          );
        expect(modelInputs.length).toBeGreaterThan(0);
        for (const marker of [
          DENIED,
          RAW_ADDRESS,
          ADDRESS,
          LATE,
          SECOND_LATE,
          BOOKING_TITLE,
          BOOKING_ADDRESS,
          BOOKING_LABEL,
          BOOKING_REF,
        ]) {
          expect(modelInputs.join(' ')).not.toContain(marker);
          if (marker !== LATE && marker !== SECOND_LATE)
            expect(JSON.stringify(saved)).not.toContain(marker);
        }
        const homeWeather = card?.sections.find((section) => section.type === 'weather');
        expect(homeWeather).toMatchObject({
          location: expect.stringContaining(HOME.city),
          temperature: '34°C',
        });
        expect(agenda?.complete).toBe(true);
        expect(agenda?.items.filter((item) => item.title === EARLY)).toHaveLength(1);
        expect(agenda?.items.find((item) => item.title === EARLY)).toMatchObject({
          time: '11:00 AM – 11:15 AM',
        });
        expect(agenda?.items.some((item) => item.title === LATE)).toBe(false);
        const overlap = card?.sections.find((section) =>
          /commitments overlap|calendar overlaps/i.test(section.title),
        );
        expect(overlap).toBeDefined();
        expect(JSON.stringify(overlap)).toContain('Regular overlap A');
        expect(JSON.stringify(overlap)).toContain('Regular overlap B');
        expect(saved?.text).not.toContain('Late indoor overlap');
        expect(saved?.text).not.toContain('Late routine');
        expect(saved?.text).not.toContain('Outdoor equipment inventory');
        expect(saved?.text).not.toContain('Outdoor walk at cutoff');
        expect(JSON.stringify(agenda)).not.toContain(EARLY_FORECAST);
        if (full) {
          expect(saved?.text).toContain(EARLY_FORECAST);
          expect(lookAhead && 'items' in lookAhead ? lookAhead.items : []).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                title: LATE,
                detail: expect.stringContaining(
                  `10:15 AM – 10:30 AM · ${LATE_FORECAST} · ${PLAZA}`,
                ),
              }),
              expect.objectContaining({
                title: SECOND_LATE,
                detail: expect.stringContaining(
                  `11:15 AM – 11:30 AM · ${SECOND_LATE_FORECAST} · ${FIELD}`,
                ),
              }),
            ]),
          );
          expect(saved?.text).toContain(LATE_FORECAST);
        } else if (scenario === 'same-task-replay') {
          expect(saved?.text).toContain(LATE_FORECAST);
          expect(JSON.stringify(lookAhead)).toContain(LATE_FORECAST);
        } else if (scenario === 'removed' || scenario === 'venue-on-retry') {
          expect(lookAhead && 'items' in lookAhead ? lookAhead.items : []).toEqual([
            expect.objectContaining({
              title: LATE,
              detail: expect.stringContaining('Event location unconfirmed'),
            }),
          ]);
          expect(saved?.text).not.toContain(LATE_FORECAST);
          expect(saved?.text).not.toContain(PLAZA);
        } else {
          expect(saved?.text).not.toContain(LATE);
          expect(saved?.text).not.toContain(LATE_FORECAST);
          expect(saved?.text).not.toContain(PLAZA);
          if (denied || scenario === 'protected-booking') expect(lookAhead).toBeUndefined();
          else expect(saved?.text).toContain('Outdoor calendar coverage is incomplete');
        }
        if (scenario === 'complete') {
          for (const [title, note] of [
            ['[outdoor] Sketching meetup', 'Event location unconfirmed'],
            ['Outdoor practice', 'Event location unconfirmed'],
            ['Outdoor event', 'Event location unconfirmed'],
            ['Outdoor rehearsal', 'Event location unconfirmed'],
            ['Outdoor cleanup', 'Hourly forecast unavailable'],
            ['Outdoor walk before cutoff', 'Forecast at 8:00 PM GMT+5:30 · mostly clear · 19 °C'],
            ['Outdoor exhibition', 'All day · Event time unconfirmed · Lantern Test Plaza'],
          ] as const) {
            expect(lookAhead && 'items' in lookAhead ? lookAhead.items : []).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ title, detail: expect.stringContaining(note) }),
              ]),
            );
          }
          expect(saved?.text).not.toContain('Outdoor calendar coverage is incomplete');
        } else if (scenario === 'partial') {
          expect(saved?.text).toContain('Outdoor calendar coverage is incomplete');
          expect(saved?.text).not.toContain('Outdoor exhibition');
        }
        if (schoolSourceId) {
          expect(card?.sections.find(({ title }) => title === 'School deadlines')).toMatchObject({
            items: [
              {
                title: 'art order form',
                detail: 'Due November 21, 2026',
                date: '2026-11-21',
                precision: 'date',
                source: {
                  href: SCHOOL_LINK,
                  messageId: schoolSourceId,
                  providerMessageId: SCHOOL_SOURCE,
                },
              },
            ],
          });
          expect(saved?.text).toContain(SCHOOL_LINK);
          expect(saved?.text).not.toContain('November 26');
          expect(saved?.text).not.toContain('School arts newsletter');
        }
        const output = process.env.ASSISTANT_B6_EVIDENCE_DIR;
        if (output)
          await writeFile(
            join(output, `${driver}-${scenario}.json`),
            `${JSON.stringify({ driver, scenario, ordinaryDetails, bookingDetails, outdoorDetails, sourceChecks, geocodeQueries, forecasts, modelCalls: modelInputs.length, publicationAttempts: publication.mock.calls.length, publicationResults, taskId, schoolSourceId, saved, replay }, null, 2)}\n`,
          );
      } finally {
        clearMapsTokenCache();
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        resetConfigForTest();
        await state.close();
      }
    },
    120_000,
  );
}
