import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { updateSavedPlace } from '@assistant/application/saved-places';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { executeTask, maybeFireWakeBrief, runDueSchedules } from '@assistant/core';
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
  tasks as taskRows,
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
  admittedBillEmailEvidence,
  billDueMomentKey,
  DAILY_BRIEFING,
  type ExecutionPersistence,
  eveningPublicationKey,
  GOOGLE_CALENDAR_READ_SCOPE,
  type HomeWeatherSettings,
  type Records,
  type SavedPlacesRepository,
  TOMORROW_CHECK_SCHEDULE,
  WEATHER_IMPACT_EVENING_SCHEDULE,
} from '@assistant/persistence';
import { Firestore } from '@google-cloud/firestore';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { postOwnerNoticeWithDecisionFence } from '../../../packages/core/src/chat.js';
import { clearMapsTokenCache } from '../../../packages/core/src/maps/apple.js';
import { runCodeJob } from '../../../packages/core/src/memory/jobs.js';
import { runBriefing } from '../../../packages/core/src/workflow/briefing.js';
import type { BriefingCard } from '../../../packages/core/src/workflow/briefing-card.js';
import { createSuggestion } from '../../../packages/core/src/workflow/suggestions.js';
import {
  decodeRecord,
  encodeRecord,
  InstallationStore,
} from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { ensureWeatherImpactSchedule } from './awareness-schedule.js';
import type { AgentDeps } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { admitSchoolCutoff, SCHOOL_LINK, SCHOOL_SOURCE } from './school-form-email.fixture.js';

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
const OWNER_SOURCE = 'owner-household@example.test';
const CONNECTION_KEY = 'a'.repeat(64);
const INVOICE_ID = 'ALDER-20';
const INVOICE_SENDER = 'billing@alder-studio.example.test';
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

async function connectCalendar(state: Fixture, scenario: string, tokenLifetime = HOUR) {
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
        accessTokenExpiresAt: new Date(+now + tokenLifetime).toISOString(),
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

async function admitMorningInvoice(state: Fixture) {
  const { agentId, db, store } = state;
  const emailSync = store
    ? state.persistence.emailSync
    : createPostgresEmailSyncRepository(db, agentId);
  if (!emailSync) throw new Error('Missing invoice source repository');
  const id = randomUUID();
  const now = new Date();
  const deps = {
    persistence: { ...state.persistence, emailSync },
    config: { ...loadConfig(), EMAIL_INGEST_MODE: 'direct', GMAIL_SYNC_ENABLED: 'true' },
    durableEmailObservers: [
      {
        identity: {
          key: 'google.direct-email-routing',
          version: 1,
          workClass: 'idempotent_db',
        },
      },
    ],
    googleClient: {
      configured: () => true,
      api: async () => ({
        id,
        threadId: `thread-${id}`,
        internalDate: String(+now),
        labelIds: ['INBOX'],
        payload: {
          headers: [
            { name: 'From', value: `Alder Studio <${INVOICE_SENDER}>` },
            { name: 'Subject', value: 'Alder Studio statement' },
            {
              name: 'Authentication-Results',
              value: 'mx.google.com; dmarc=pass header.from=alder-studio.example.test',
            },
          ],
          mimeType: 'text/plain',
          body: {
            data: Buffer.from(
              `Invoice ${INVOICE_ID}: USD 24.00 is due on November 20, 2026.`,
            ).toString('base64url'),
          },
        },
      }),
    },
    operationalReady: async () => true,
  } as unknown as EmailSyncDeps;
  expect(
    await processMessage(deps, agentId, OWNER_EMAIL, new Map([[INVOICE_SENDER, 'known']]), id),
  ).toBe('triaged');
  const pointer = await emailSync.ingestRecord(`gmail:${id}`);
  if (!pointer?.admittedSourceId || pointer.admittedSourceKind !== 'message')
    throw new Error('Missing admitted invoice message');
  const sourceId = pointer.admittedSourceId;
  if (store) await store.doc('emailIngest', pointer.id).update(encodeRecord({ createdAt: now }));
  else await db.update(emailIngest).set({ createdAt: now }).where(eq(emailIngest.id, pointer.id));
  const source = store
    ? decodeRecord<Records['emailIngest']>(
        (await store.doc('emailIngest', pointer.id).get()).data(),
      )
    : (await db.select().from(emailIngest).where(eq(emailIngest.id, pointer.id)))[0];
  expect(source).toMatchObject({
    agentId,
    channelMessageId: `gmail:${id}`,
    admittedSourceId: sourceId,
  });
  const invoice = source && admittedBillEmailEvidence(source);
  if (invoice?.kind !== 'invoice') throw new Error('Missing admitted invoice evidence');
  expect(invoice).toMatchObject({
    invoiceId: INVOICE_ID,
    issuer: INVOICE_SENDER,
    amountMinor: 2400,
    currency: 'USD',
  });
  return {
    momentKey: billDueMomentKey(invoice.identity),
    async withdraw() {
      if (store) await store.doc('messages', sourceId).delete();
      else await db.delete(messages).where(eq(messages.id, sourceId));
    },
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
  readFresh(taskId: string, eveningKey?: string): Promise<SavedBriefing | undefined>;
  addBooking(row: typeof emailBookingOccurrences.$inferInsert): Promise<void>;
  dismissSuggestion(id: string): Promise<void>;
  close(): Promise<void>;
}

function dueBriefing(rows: Array<{ schedule: string; taskId: string }>): string {
  const due = rows.filter(({ schedule }) => schedule === DAILY_BRIEFING);
  if (due.length !== 1 || !due[0]) throw new Error('Expected one scheduled Daily Briefing task');
  return due[0].taskId;
}

async function fixture(
  driver: 'postgres' | 'firestore',
  clock = () => new Date(NOW.getTime()),
): Promise<Fixture> {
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
      async readFresh(taskId, eveningKey) {
        const fresh = createDb(isolated.databaseUrl);
        try {
          const saved = eveningKey
            ? (
                await fresh
                  .select({ messageId: messages.id, conversationId: messages.conversationId })
                  .from(messages)
                  .where(eq(messages.channelMessageId, eveningKey))
              )[0]
            : await readPostgresSavedBriefing(fresh, agentId, taskId);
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
  const store = emulatorStore(clock);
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
    async readFresh(taskId, eveningKey) {
      const client = new Firestore({ projectId: 'demo-assistant-test', databaseId: '(default)' });
      const fresh = new InstallationStore(client, store.installationId);
      try {
        const combined = eveningKey ? await fresh.doc('messages', eveningKey).get() : null;
        const saved =
          combined?.exists && combined.get('id') === eveningKey
            ? {
                messageId: combined.get('id') as string,
                conversationId: combined.get('conversationId') as string,
              }
            : await readFirestoreSavedBriefing(fresh, agentId, taskId);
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
      const early = {
        ...timed('early', EARLY, 4),
        iCalUID: 'fixture-harbor',
        location: HARBOR,
        // Give the lead a legitimate selected card only in the scenario that withdraws
        // forecast authority during drafting. Routine briefing context stays out of the model.
        ...(scenario === 'permission-in-model'
          ? { status: 'confirmed', organizer: { email: 'organizer@market.example.test' } }
          : {}),
      };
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
          scenario === 'school-and-forecast'
            ? await admitSchoolCutoff({
                db: state.store ? null : state.db,
                persistence: state.persistence,
                agentId,
                ownerEmail: OWNER_EMAIL,
                now: NOW,
                cutoff: '2026-11-21',
                body: 'The school art show is November 26.\nPlease submit the art order form by 2026-11-21.',
              })
            : null;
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
        const draftsLead = scenario === 'permission-in-model';
        expect(ordinaryDetails.sort()).toEqual(
          draftsLead ? ['main', 'main', 'mirror', 'mirror'] : ['main', 'mirror'],
        );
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
        expect(modelInputs).toHaveLength(draftsLead ? 1 : 0);
        if (draftsLead) expect(modelInputs[0]).toContain(EARLY);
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

for (const driver of ['postgres', 'firestore'] as const) {
  it
    .skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)
    .each([
      'ordinary',
      'wake',
      'forecast dropped',
      'withdrawn',
      'invoice withdrawn',
      'built-in replacement',
      'older D5 receipt after a custom time',
      'venue removed',
      'rescheduled',
      'cancelled',
      'incomplete',
    ] as const)(
    `saves separate D5 weather occurrences on ${driver} (%s)`,
    async (scenario) => {
      const state = await fixture(driver, () => new Date());
      const evening = new Date('2026-11-20T03:30:00Z');
      const olderReceipt = scenario === 'older D5 receipt after a custom time';
      const replacement = scenario === 'built-in replacement' || olderReceipt;
      const morning = new Date('2026-11-20T15:45:00Z');
      const wake = new Date('2026-11-20T14:10:00Z');
      const target = Date.parse('2026-11-20T18:45:00Z');
      const dryHour = Date.parse('2026-11-20T19:45:00Z');
      // Include an hour for the early event, a wet hour for the afternoon
      // event at this venue and distinct dry comparison hours.
      const firstHourEnd = Date.parse('2026-11-20T12:30:00Z') / 1000;
      const hourEnds = Array.from({ length: 9 }, (_, index) => firstHourEnd + index * 3600);
      const venue = 'Practice Test Grounds';
      const otherVenue = 'West Test Grounds';
      const qualifyingTitle = 'Outdoor practice at the club';
      const testEvent = (
        id: string,
        summary: string,
        location: string,
        start: number,
        description?: string,
      ) => ({
        id,
        iCalUID: `synthetic-${id}@example.test`,
        status: 'confirmed',
        summary,
        location,
        description,
        start: { dateTime: new Date(start).toISOString() },
        end: { dateTime: new Date(start + HOUR / 4).toISOString() },
      });
      const events = [
        testEvent('qualified', qualifyingTitle, venue, target),
        {
          ...testEvent('tentative', 'Outdoor tentative practice', venue, target),
          status: 'tentative',
        },
        testEvent('different-hour', 'Outdoor practice at a dry hour', venue, dryHour),
        testEvent('different-place', 'Outdoor meeting at dry grounds', otherVenue, target),
        testEvent('indoor', 'Outdoor class relocated', venue, target, 'This event moved indoors.'),
        testEvent(
          'ambiguous',
          'Outdoor rehearsal with two venue matches',
          'Ambiguous Test Grounds',
          target,
        ),
        testEvent(
          'already-started',
          'Outdoor practice before the morning slot',
          venue,
          +wake - HOUR,
        ),
      ];
      let beforeCutover = false;
      let providerReads = 0;
      let mutated = false;
      let venueIdentity: { id: string; revision: string } | undefined;
      let withdraw: (() => Promise<void>) | undefined;
      const weatherCalls: Array<{ phase: string; venue: string | null }> = [];
      const privateKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
      const { agentId } = state;

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(+evening - 60_000));
      vi.stubEnv('MCP_ENC_KEY', CONNECTION_KEY);
      vi.stubEnv('GOOGLE_OUTDOOR_EVENT_FORECASTS_ENABLED', 'true');
      vi.stubEnv('PROACTIVE_WEATHER_IMPACT_ENABLED', 'true');
      resetConfigForTest();
      clearMapsTokenCache();
      try {
        withdraw = await connectCalendar(state, scenario, 24 * HOUR);
        const invoice = ['ordinary', 'withdrawn', 'invoice withdrawn'].includes(scenario)
          ? await admitMorningInvoice(state)
          : null;
        for (const [label, address] of [
          [venue, ADDRESS],
          [otherVenue, FIELD_ADDRESS],
          ['Ambiguous Test Grounds', '12 Example Road'],
          ['Ambiguous Test Grounds', '15 Example Road'],
        ]) {
          const identity = { id: randomUUID(), revision: randomUUID() };
          if (label === venue) venueIdentity = identity;
          expect(
            await updateSavedPlace(state.places, agentId, {
              ...identity,
              generation: null,
              expectedRevision: null,
              details: { category: 'venue', label, address },
            }),
          ).toHaveProperty('snapshot');
        }

        vi.stubGlobal('fetch', async (input: string | URL) => {
          providerReads++;
          const url = new URL(input);
          if (url.hostname === 'www.googleapis.com') {
            if (url.pathname.includes('/calendarList/')) {
              const id = decodeURIComponent(url.pathname.split('/').at(-1) ?? '');
              return Response.json({
                id,
                summary: 'Synthetic selected household calendar',
                accessRole: 'owner',
                dataOwner: id === OWNER_SOURCE ? OWNER_EMAIL : 'separate-owner@example.test',
                timeZone: DISPLAY_ZONE,
              });
            }
            expect(decodeURIComponent(url.pathname.split('/').at(-2) ?? '')).toBe(OWNER_SOURCE);
            if (scenario === 'incomplete' && mutated) return new Response(null, { status: 503 });
            return Response.json({
              items: events
                .filter(({ id }) => !beforeCutover || id !== 'already-started')
                .map((event) => {
                  if (!mutated || event.id !== 'qualified') return event;
                  if (scenario === 'cancelled') return { ...event, status: 'cancelled' };
                  if (scenario === 'rescheduled')
                    return testEvent('qualified', qualifyingTitle, venue, dryHour);
                  return event;
                }),
            });
          }
          if (url.hostname === 'maps-api.apple.com') {
            if (url.pathname === '/v1/token')
              return Response.json({ accessToken: 'synthetic-token' });
            const address = url.searchParams.get('q') ?? '';
            expect([ADDRESS, FIELD_ADDRESS]).toContain(address);
            const [number, ...road] = (address.split(',')[0] ?? '').split(' ');
            return Response.json({
              results: [
                {
                  formattedAddressLines: address.split(', '),
                  structuredAddress: { subThoroughfare: number, thoroughfare: road.join(' ') },
                  coordinate:
                    address === ADDRESS
                      ? { latitude: 22.57, longitude: 88.36 }
                      : { latitude: 21.3, longitude: -157.8 },
                },
              ],
            });
          }
          if (url.hostname === 'api.open-meteo.com') {
            return Response.json({
              timezone: 'Asia/Kolkata',
              hourly: {
                time: hourEnds,
                temperature_2m: hourEnds.map(() => 16),
                weather_code: hourEnds.map(() => 0),
              },
            });
          }
          expect(url.hostname).toBe('ensemble-api.open-meteo.com');
          expect(url.searchParams.get('models')).toBe('ukmo_global_ensemble_20km');
          expect(url.searchParams.get('hourly')).toBe('rain');
          expect(url.searchParams.get('temporal_resolution')).toBe('native');
          const isMorning = Date.now() >= +wake;
          const latitude = url.searchParams.get('latitude');
          weatherCalls.push({ phase: isMorning ? 'morning' : 'evening', venue: latitude });
          if (isMorning && latitude === '22.57' && !mutated) {
            mutated = true;
            if (scenario === 'withdrawn') await withdraw?.();
            if (scenario === 'invoice withdrawn') await invoice?.withdraw();
            if (scenario === 'venue removed' && venueIdentity) {
              const removed = await updateSavedPlace(state.places, agentId, {
                id: venueIdentity.id,
                expectedRevision: venueIdentity.revision,
                revision: randomUUID(),
                generation: null,
                details: null,
              });
              expect(removed).toHaveProperty('snapshot');
            }
          }
          const members: Record<string, number[]> = {};
          const units: Record<string, string> = {};
          const wet =
            latitude === '22.57' ? (isMorning && scenario === 'forecast dropped' ? 10 : 11) : 0;
          for (let n = 0; n < 18; n++) {
            const key = n ? `rain_member${String(n).padStart(2, '0')}` : 'rain';
            members[key] = hourEnds.map((_, index) => {
              if (index === 1 || index === 7) return n < wet ? 0.1 : 0;
              return index === 6 ? 1 : 0;
            });
            units[key] = 'mm';
          }
          return Response.json({
            timezone: latitude === '22.57' ? 'Asia/Kolkata' : 'Pacific/Honolulu',
            hourly: { ...members, time: hourEnds },
            hourly_units: units,
          });
        });

        const deps = executorDeps({
          db: state.db,
          firestoreStore: state.store,
          persistence: state.persistence,
          config: {
            ...loadConfig(),
            OWNER_EMAIL,
            FIRESTORE_AGENT_ID: agentId,
            PERSISTENCE_DRIVER: driver,
            ASSISTANT_MODULES: ['calendar'],
            GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client',
            GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
            GOOGLE_CALENDAR_OAUTH_CALLBACK_URL:
              'https://assistant.example.test/api/oauth/google-calendar/callback',
            MAPKIT_TEAM_ID: 'synthetic-team',
            MAPKIT_KEY_ID: 'synthetic-key',
            MAPKIT_PRIVATE_KEY: Buffer.from(
              privateKey.export({ type: 'pkcs8', format: 'pem' }),
            ).toString('base64'),
          },
          modules: {
            channels: [],
            requireExports: () => ({
              configured: () => true,
              api: async () => ({ items: [] }),
            }),
            jobUnavailable: () => null,
          },
          router: {
            object: async (role: string, { prompt }: { prompt: string }) => {
              if (role === 'batch') {
                expect(prompt).toContain(`"${INVOICE_ID}","amount":"USD 24.00"`);
                return {
                  ok: true,
                  object: {
                    footnotes: [],
                    hypotheses: [],
                    anticipations: [],
                    morningAnticipations: [1],
                  },
                };
              }
              return { ok: true, object: { lead: 'Your synthetic schedule.' } };
            },
          },
          dispatcher: { toolDefs: () => [] },
        } as unknown as AgentDeps);
        const synthetic = {
          ...deps,
          builtInEveningLookAhead: replacement,
          eveningCalendarReader: {
            list: async () => ({ complete: false, events: [] }),
            current: async () => null,
          },
          calendarReader: async () => ({ complete: true, events: [] }),
          notifyOwner: undefined,
        };

        const repo = state.store
          ? new FirestoreScheduleRepository(state.store)
          : createPostgresScheduleRepository(state.db);
        const editedLookAhead = 'Review the fictional schedule and mail at 19:30.';
        if (state.store) {
          await repo.ensure({
            agentId,
            name: 'tomorrow-check',
            cron: '30 19 * * *',
            enabled: true,
            nextRunAt: evening,
            taskTemplate: replacement
              ? TOMORROW_CHECK_SCHEDULE.taskTemplate
              : { type: 'scheduled', instruction: editedLookAhead },
          });
          expect(await ensureWeatherImpactSchedule(state.store, agentId, new Date())).toBe(1);
          expect(await ensureWeatherImpactSchedule(state.store, agentId, new Date())).toBe(0);
          await repo.ensure({
            agentId,
            name: DAILY_BRIEFING,
            cron: '45 7 * * *',
            enabled: true,
            nextRunAt: morning,
            taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
          });
        } else {
          await state.db.update(schedules).set({ enabled: false });
          for (const [name, nextRunAt] of [
            [WEATHER_IMPACT_EVENING_SCHEDULE.name, evening],
            ['tomorrow-check', evening],
            [DAILY_BRIEFING, morning],
          ] as const) {
            const row = await repo.getByName(agentId, name);
            if (!row) throw new Error(`Expected seed for ${name}`);
            await state.db
              .update(schedules)
              .set({ enabled: true, nextRunAt })
              .where(eq(schedules.id, row.id));
          }
        }

        const lookAhead = await repo.getByName(agentId, 'tomorrow-check');
        if (!lookAhead) throw new Error('Missing fictional look-ahead schedule');
        expect(lookAhead.taskTemplate).toMatchObject({ instruction: expect.any(String) });
        if (replacement) {
          expect(
            state.store
              ? await setFirestoreSchoolDeadlinePreference(state.store, agentId, true)
              : await setPostgresSchoolDeadlinePreference(state.db, agentId, true),
          ).toBe(true);
          await admitSchoolCutoff({
            db: state.store ? null : state.db,
            persistence: state.persistence,
            agentId,
            ownerEmail: OWNER_EMAIL,
            now: new Date(),
            cutoff: '2026-11-20',
            body: 'The school art show is November 26.\nPlease submit the art order form by 2026-11-20.',
          });
        }
        let olderWeather: SavedBriefing | undefined;
        if (olderReceipt) {
          const weatherSchedule = await repo.getByName(
            agentId,
            WEATHER_IMPACT_EVENING_SCHEDULE.name,
          );
          if (!weatherSchedule) throw new Error('Missing D5 schedule');
          const edit = async (
            values: Partial<Pick<Records['schedules'], 'cron' | 'enabled' | 'nextRunAt'>>,
          ) => {
            if (state.store)
              await state.store.doc('schedules', weatherSchedule.id).update(encodeRecord(values));
            else
              await state.db
                .update(schedules)
                .set(values)
                .where(eq(schedules.id, weatherSchedule.id));
          };
          const pausedAt = new Date(+evening - HOUR / 2);
          vi.setSystemTime(pausedAt);
          await edit({ cron: '0 19 * * *', nextRunAt: pausedAt });
          const [queued] = await runDueSchedules(repo, DISPLAY_ZONE, { now: pausedAt });
          expect(queued?.schedule).toBe(weatherSchedule.name);
          if (!queued) throw new Error('Missing queued D5 occurrence');
          await edit({ enabled: false });
          const callsBeforePause = weatherCalls.length;
          expect(await executeTask(synthetic, queued.taskId)).toMatchObject({ outcome: 'done' });
          expect(weatherCalls).toHaveLength(callsBeforePause);
          expect(await state.readFresh(queued.taskId)).toBeUndefined();

          const customAt = new Date(+evening - HOUR / 4);
          vi.setSystemTime(customAt);
          await edit({ cron: '15 19 * * *', enabled: true, nextRunAt: customAt });
          const [custom] = await runDueSchedules(repo, DISPLAY_ZONE, { now: customAt });
          expect(custom?.schedule).toBe(weatherSchedule.name);
          if (!custom) throw new Error('Missing separate custom D5 occurrence');
          const writer = vi.mocked(postOwnerNoticeWithDecisionFence);
          const save = writer.getMockImplementation();
          if (!save) throw new Error('Missing normal notice writer');
          // Before the cutover, D5 saved the same card and task receipt with no per-event claim.
          writer.mockImplementationOnce((store, { eveningWeather, ...legacy }) => {
            expect(eveningWeather?.occurrences).toHaveLength(1);
            return save(store, legacy);
          });
          beforeCutover = true;
          expect(await executeTask(synthetic, custom.taskId)).toMatchObject({
            outcome: 'done',
            detail: 'Weather impact: evening heads-up saved',
          });
          olderWeather = await state.readFresh(custom.taskId);
          expect(olderWeather?.text).toContain(qualifyingTitle);
          expect((await repo.getByName(agentId, weatherSchedule.name))?.cron).toBe('15 19 * * *');
          beforeCutover = false;
          await edit({ cron: WEATHER_IMPACT_EVENING_SCHEDULE.cron, nextRunAt: evening });
        }
        vi.setSystemTime(evening);
        const sweeps = await Promise.all([
          runDueSchedules(repo, DISPLAY_ZONE, { now: evening }),
          runDueSchedules(repo, DISPLAY_ZONE, { now: evening }),
        ]);
        const due = sweeps
          .flat()
          .filter(({ schedule }) => schedule === WEATHER_IMPACT_EVENING_SCHEDULE.name);
        expect(due).toHaveLength(1);
        const sibling = sweeps.flat().filter(({ schedule }) => schedule === 'tomorrow-check');
        expect(sibling).toHaveLength(1);
        const siblingTask = await state.persistence.executionContext.getTask(
          agentId,
          sibling[0]?.taskId ?? '',
        );
        if (!siblingTask) throw new Error('Missing look-ahead occurrence');
        expect(siblingTask.trigger).toMatchObject({
          payload: {
            instruction: (lookAhead.taskTemplate as { instruction: string }).instruction,
          },
        });
        expect(
          (siblingTask.trigger as { payload?: { job?: unknown } }).payload?.job,
        ).toBeUndefined();
        const dedicatedTask = due[0]?.taskId ?? '';
        const eveningTask = replacement ? siblingTask.id : dedicatedTask;
        const combinedKey = replacement
          ? eveningPublicationKey(agentId, {
              combined: true,
              scheduleId: lookAhead.id,
              timeZone: DISPLAY_ZONE,
              tomorrow: '2026-11-20',
            })
          : undefined;
        const publicationsBeforeEvening = vi.mocked(postOwnerNoticeWithDecisionFence).mock.results
          .length;
        const [eveningRun, dedicatedRun] = await Promise.all([
          executeTask(synthetic, eveningTask),
          replacement ? executeTask(synthetic, dedicatedTask) : null,
        ]);
        expect(eveningRun, eveningRun.detail).toMatchObject({ outcome: 'done' });
        const eveningSaved = await state.readFresh(eveningTask, combinedKey);
        if (replacement) {
          const publications = await Promise.allSettled(
            vi
              .mocked(postOwnerNoticeWithDecisionFence)
              .mock.results.slice(publicationsBeforeEvening)
              .map(({ value }) => value),
          );
          expect(
            eveningRun,
            JSON.stringify(publications, (_key, value) =>
              value instanceof Error ? value.message : value,
            ),
          ).toMatchObject({ detail: 'evening: saved' });
          expect(eveningSaved).toBeDefined();
          expect(dedicatedRun).toMatchObject({
            outcome: 'done',
            detail: expect.stringContaining('covered by'),
          });
          expect(await state.readFresh(dedicatedTask)).toBeUndefined();
          expect(eveningSaved?.parts).toContainEqual(
            expect.objectContaining({
              data: expect.objectContaining({ title: 'School form due tomorrow' }),
            }),
          );
          expect(await executeTask(synthetic, eveningTask)).toMatchObject({
            outcome: 'not_claimable',
          });
        } else {
          expect(eveningSaved?.text).toContain('Weather impact tomorrow');
          expect(eveningSaved?.text).toContain(qualifyingTitle);
        }
        expect(eveningSaved?.text).not.toContain(INVOICE_ID);

        if (invoice) {
          vi.setSystemTime(new Date('2026-11-20T08:30:00Z'));
          const { task } = await state.persistence.tasks.createTask({
            agentId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: { source: 'schedule', payload: { job: 'dream.run' } },
          });
          const dream = await executeTask(synthetic, task.id);
          expect(dream.outcome, dream.detail).toBe('done');
        }

        let morningTask: string;
        if (scenario === 'wake') {
          vi.setSystemTime(wake);
          expect(
            await maybeFireWakeBrief(repo, { id: agentId, timezone: DISPLAY_ZONE }, wake),
          ).toBe(true);
          const row = await repo.getByName(agentId, DAILY_BRIEFING);
          if (!row) throw new Error('Missing wake schedule');
          if (state.store) {
            const tasks = await state.store
              .collection('tasks')
              .where('agentId', '==', agentId)
              .get();
            morningTask =
              tasks.docs
                .find((task) => task.get('trigger.payload.schedule') === DAILY_BRIEFING)
                ?.get('id') ?? '';
          } else {
            const [wakeTask] = await state.db
              .select({ id: taskRows.id })
              .from(taskRows)
              .where(eq(taskRows.externalEventId, `schedule:${row.id}:wake:2026-11-20`));
            morningTask = wakeTask?.id ?? '';
          }
        } else {
          vi.setSystemTime(morning);
          morningTask = dueBriefing([
            ...(await runDueSchedules(repo, DISPLAY_ZONE, { now: morning })),
            ...(await runDueSchedules(repo, DISPLAY_ZONE, { now: morning })),
          ]);
        }
        expect(morningTask).toBeTruthy();
        expect(morningTask).not.toBe(eveningTask);
        const publications = vi.mocked(postOwnerNoticeWithDecisionFence).mock.results;
        const publicationStart = publications.length;
        const morningRun = await executeTask(synthetic, morningTask);
        expect(morningRun, morningRun.detail).toMatchObject({ outcome: 'done' });
        const morningSaved = await state.readFresh(morningTask);
        if (scenario === 'invoice withdrawn') {
          expect(
            await Promise.all(publications.slice(publicationStart).map(({ value }) => value)),
          ).toEqual(
            expect.arrayContaining([expect.objectContaining({ inactiveGroundedBill: true })]),
          );
        }

        const impacts = (saved: typeof eveningSaved, title: string) => {
          const parts = (saved?.parts ?? []) as Array<{ data?: BriefingCard }>;
          const section = parts
            .find((part) => part.data?.kind === 'briefing')
            ?.data?.sections.find((section) => section.title === title);
          return section && 'items' in section ? section.items : [];
        };
        const eveningItems = impacts(eveningSaved, 'Weather impact tomorrow');
        const morningItems = impacts(morningSaved, 'Weather impact today');
        const ranked = (
          (morningSaved?.parts ?? []) as Array<{
            type: string;
            data?: { kind: string; id?: string };
          }>
        ).flatMap(({ type, data }) =>
          type === 'data-card' && data?.kind === 'proactive-alert' ? [data] : [],
        );
        const invoiceItems = ranked.filter(({ id }) => id?.startsWith('bill-due:'));
        if (invoice && scenario !== 'invoice withdrawn') {
          expect(ranked[0]).toMatchObject({
            id: invoice.momentKey,
            category: 'email',
            title: `Invoice ${INVOICE_ID}`,
            summary: `$24.00 due today · ${INVOICE_SENDER}`,
          });
          expect(invoiceItems).toEqual([ranked[0]]);
          expect(morningSaved?.text).toContain(`Invoice ${INVOICE_ID}`);
        } else {
          expect(invoiceItems).toEqual([]);
          const savedParts = JSON.stringify(morningSaved?.parts ?? []);
          expect(savedParts).not.toContain(INVOICE_ID);
          if (invoice) expect(savedParts).not.toContain(invoice.momentKey);
          expect(morningSaved?.text).not.toContain(INVOICE_ID);
        }
        expect(eveningItems).toHaveLength(olderReceipt ? 1 : 2);
        expect(
          eveningItems.find((item) => item.title === 'Outdoor practice before the morning slot'),
        ).toBeDefined();
        if (olderReceipt)
          expect(eveningItems.some((item) => item.title === qualifyingTitle)).toBe(false);
        const eveningImpact = impacts(olderWeather ?? eveningSaved, 'Weather impact tomorrow').find(
          (item) => item.title === qualifyingTitle,
        );
        expect(eveningImpact).toMatchObject({
          title: qualifyingTitle,
          detail: expect.stringContaining('12:00 AM GMT+5:30'),
          weatherImpact: {
            phase: 'evening',
            model: 'ukmo_global_ensemble_20km',
            memberCount: 18,
            rainyMembers: 11,
            thresholdPercent: 60,
            intervalStart: '2026-11-20T18:30:00.000Z',
          },
        });
        if (
          replacement ||
          scenario === 'ordinary' ||
          scenario === 'wake' ||
          scenario === 'invoice withdrawn'
        ) {
          expect(morningItems).toHaveLength(1);
          expect(morningItems[0]).toMatchObject({
            title: qualifyingTitle,
            weatherImpact: { phase: 'morning', rainyMembers: 11 },
          });
          const evidence = (items: unknown[]) =>
            (items[0] as { weatherImpact: { occurrence: string } }).weatherImpact;
          expect(evidence(morningItems).occurrence).toBe(evidence([eveningImpact]).occurrence);
          expect(morningSaved?.messageId).toBeTruthy();
          expect(morningSaved?.messageId).not.toBe(eveningSaved?.messageId);
          expect(impacts(morningSaved, 'Outdoor forecasts · next 36 hours')).toEqual(
            expect.arrayContaining([expect.objectContaining({ title: qualifyingTitle })]),
          );
          // Retry the producer after a lost completion acknowledgement and revoked input.
          await withdraw?.();
          const before = providerReads;
          for (const [taskId, job] of [
            [eveningTask, 'weather-impact.evening'],
            [morningTask, 'briefing.compose'],
          ] as const) {
            if (replacement && taskId === eveningTask) continue;
            const task = await state.persistence.executionContext.getTask(agentId, taskId);
            if (!task) throw new Error('Missing task for publication replay');
            const replay = await runCodeJob(synthetic, job, task);
            expect(replay).toMatchObject(
              job === 'briefing.compose'
                ? {
                    done: true,
                    briefingOutcome: { kind: 'delivered', messageId: morningSaved?.messageId },
                  }
                : { done: true, summary: 'Weather impact: evening heads-up already saved' },
            );
          }
          expect(providerReads).toBe(before);
        } else {
          expect(morningItems).toEqual([]);
        }
        if (scenario === 'withdrawn') {
          expect(morningSaved?.text).not.toContain(qualifyingTitle);
          expect(morningSaved?.text).not.toContain(venue);
        }
        expect(weatherCalls.map(({ phase }) => phase)).toEqual(
          expect.arrayContaining(['evening', 'morning']),
        );
        expect(JSON.stringify([eveningSaved, morningSaved])).not.toContain(ADDRESS);
        vi.setSystemTime(morning);
        expect(await runDueSchedules(repo, DISPLAY_ZONE, { now: morning })).toEqual([]);
        expect(await state.readFresh(eveningTask, combinedKey)).toEqual(eveningSaved);
        expect(await state.readFresh(morningTask)).toEqual(morningSaved);
        const output = process.env.ASSISTANT_D5_EVIDENCE_DIR;
        if (output)
          await writeFile(
            join(output, `${driver}-${scenario.replaceAll(' ', '-')}.json`),
            `${JSON.stringify(
              {
                evening: {
                  taskId: eveningTask,
                  outcome: eveningRun,
                  saved: eveningSaved,
                  weatherItems: eveningItems,
                },
                morning: {
                  taskId: morningTask,
                  outcome: morningRun,
                  saved: morningSaved,
                  weatherItems: morningItems,
                  invoiceItems,
                },
              },
              null,
              2,
            )}
`,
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
