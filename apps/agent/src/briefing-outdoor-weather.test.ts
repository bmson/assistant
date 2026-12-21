import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dismissPulseCard, pulseCardRating } from '@assistant/application/chat';
import { pulseCardRatingsView } from '@assistant/application/proactive-health';
import { updateSavedPlace } from '@assistant/application/saved-places';
import {
  proactivePublishingCostsView,
  savedPulseDeliveriesView,
} from '@assistant/application/tasks';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import {
  type ExecutorDeps,
  executeTask,
  maybeFireWakeBrief,
  runDueSchedules,
} from '@assistant/core';
import { encryptStoredCredential } from '@assistant/core/mcp-secrets';
import {
  agents,
  createDb,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresHomeWeatherRepository,
  createPostgresSavedPlacesRepository,
  createPostgresScheduleRepository,
  type Db,
  emailBookingOccurrences,
  emailIngest,
  messages,
  proactiveMoments,
  readPostgresSavedBriefing,
  schedules,
  setPostgresSchoolDeadlinePreference,
  suggestions,
  tasks as taskRows,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSavedPlacesRepository,
  FirestoreApplicationChatPersistence,
  FirestoreOwnerContextRepository,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  firestoreBriefingCostPublications,
  firestorePulseCardRatings,
  firestoreSavedPulseDeliveryClaims,
  readFirestoreEveningActivity,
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
  savedMorningStackActivity,
  savedScheduledPublicationClaims,
  TOMORROW_CHECK_SCHEDULE,
  WEATHER_IMPACT_EVENING_SCHEDULE,
} from '@assistant/persistence';
import { type ToolContext, ToolRegistry } from '@assistant/tools';
import { type GoogleClient, registerCalendarReadTools } from '@assistant/tools/modules/google';
import { Firestore } from '@google-cloud/firestore';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { postOwnerNoticeWithDecisionFence } from '../../../packages/core/src/chat.js';
import { clearMapsTokenCache } from '../../../packages/core/src/maps/apple.js';
import { runCodeJob } from '../../../packages/core/src/memory/jobs.js';
import { runBriefing } from '../../../packages/core/src/workflow/briefing.js';
import type { BriefingCard } from '../../../packages/core/src/workflow/briefing-card.js';
import { stageFinalResponse } from '../../../packages/core/src/workflow/executor/finalize.js';
import { taskState } from '../../../packages/core/src/workflow/machine.js';
import { detectPersonalReadRequest } from '../../../packages/core/src/workflow/read-intent.js';
import { responseCardsForFinal } from '../../../packages/core/src/workflow/response-cards.js';
import { createSuggestion } from '../../../packages/core/src/workflow/suggestions.js';
import {
  decodeRecord,
  encodeRecord,
  InstallationStore,
  proactiveMomentDocumentId,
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

// These cases check venue selection, permissions and privacy, not timing. The forecast path
// has wall-clock budgets (12 s weather reads, 4 s per calendar permission check, 20 s of
// calendar pages). Under CI load the emulator and the disposable database can exceed them,
// turning forecasts into omissions. No case here waits for a budget to expire, so this file
// stretches every AbortSignal timeout tenfold.
const realTimeout = AbortSignal.timeout.bind(AbortSignal);
beforeEach(() => {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => realTimeout(ms * 10));
});
afterEach(() => {
  vi.mocked(AbortSignal.timeout).mockRestore();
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

function signal() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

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

async function saveRequestedAgenda(
  fixture: Fixture,
  deps: ReturnType<typeof executorDeps>,
  text: string,
  client: GoogleClient,
) {
  const chat = fixture.store
    ? new FirestoreApplicationChatPersistence(fixture.store, fixture.agentId)
    : createPostgresApplicationChatPersistence(fixture.db);
  const { agentId } = fixture;
  const conversation = await chat.createConversation(agentId);
  const admission = {
    agentId,
    conversationId: conversation.id,
    clientOperationId: randomUUID(),
    text,
    requestHash: createHash('sha256').update(text).digest('hex'),
    autonomous: false,
    force: false,
    spoken: false,
  };
  const turn = await chat.admitChatTurn(admission);
  if (turn.kind !== 'admitted' || !turn.lease) throw new Error('Missing ordinary owner chat lease');
  const window = [{ role: 'user' as const, content: text }];
  const request = detectPersonalReadRequest(window, { now: NOW, timeZone: DISPLAY_ZONE });
  if (!request?.timeWindow) throw new Error('Missing requested agenda time window');
  const args = {
    timeMin: request.timeWindow.timeMin,
    timeMax: request.timeWindow.timeMax,
    maxResults: 50,
  };
  const tool = registerCalendarReadTools(new ToolRegistry(), {
    client,
    ownerEmail: OWNER_EMAIL,
    botEmail: 'assistant@example.test',
  }).get('calendar.list_events')?.tool;
  if (!tool) throw new Error('Missing ordinary calendar tool');
  const result = await tool.execute(args, {
    agentId,
    taskId: turn.task.id,
    trust: 'owner',
  } as ToolContext);
  const cards = responseCardsForFinal({
    evidence: [
      {
        toolName: 'calendar.list_events',
        status: 'succeeded',
        fromCurrentTask: true,
        args,
        result,
      },
    ],
    readRequest: request,
    requestText: text,
  });
  const state = taskState(turn.lease);
  state.requestTimeZone = DISPLAY_ZONE;
  const final = await stageFinalResponse(deps, turn.lease, state, window, {
    text: 'Here is your agenda.',
    progress: 'Read the requested calendars.',
    terminalStatus: 'done',
    outcome: 'done',
    responseCards: cards,
  });
  expect(final.outcome, final.detail).toBe('done');
  const repeat = await chat.admitChatTurn(admission);
  expect(repeat).toMatchObject({ kind: 'admitted', created: false, task: { id: turn.task.id } });
  const page = await chat.listMessages(agentId, conversation.id);
  const answers = page?.messages.filter(
    (row) => row.role === 'assistant' && row.taskId === turn.task.id,
  );
  expect(answers).toHaveLength(1);
  const answer = answers?.[0];
  if (!answer) throw new Error('Missing durable agenda reply');
  const [reopened] = (await chat.listMessagesByIds(agentId, conversation.id, [answer.id])) ?? [];
  expect(reopened?.parts).toEqual(answer.parts);
  const parts = reopened?.parts as Array<{ data?: BriefingCard }>;
  return {
    operationId: admission.clientOperationId,
    taskId: turn.task.id,
    messageId: answer.id,
    conversationId: conversation.id,
    window: request.timeWindow,
    items: parts
      .flatMap((part) => part.data?.sections ?? [])
      .flatMap((section) => (section.type === 'agenda' ? section.items : [])),
    savedParts: parts,
  };
}

for (const driver of ['postgres', 'firestore'] as const) {
  it
    .skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)
    .each([
      'complete',
      'deep-pages',
      'repeated-token',
      'school-and-forecast',
      'partial',
      'removed',
      'selection-before-detail',
      'selection-during-agenda',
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
      const extraPages = Array.from({ length: 19 }, (_, i) => `extra-${i + 1}`);
      let agendaInput: { timeMin: string; timeMax: string } | undefined;
      const agendaWindows: Array<{ from: string | null; until: string | null }> = [];
      // The agenda and outdoor reader run concurrently. The ordinary reader checks
      // the household revision again after fetching events, so order the withdrawal
      // relative to that check, independently of database speed.
      const duringAgenda = scenario === 'selection-during-agenda';
      const beforeDetail = scenario === 'selection-before-detail' || duringAgenda;
      const agendaStarted = signal();
      const agendaFinished = signal();
      const selectionChanged = signal();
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
      const atStart = { ...timed('at-start', 'Outdoor riverside walk', 0), location: HARBOR };
      const atSplit = { ...timed('at-split', 'Outdoor night market', 36), location: PLAZA };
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
          if (duringAgenda) {
            agendaStarted.release();
            await selectionChanged.ready;
          }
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
            if (id === OWNER_SOURCE && beforeDetail) {
              await (duringAgenda ? agendaStarted : agendaFinished).ready;
              try {
                await withdrawSelection?.();
              } finally {
                selectionChanged.release();
              }
            }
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
          const requested = {
            from: url.searchParams.get('timeMin'),
            until: url.searchParams.get('timeMax'),
          };
          if (agendaInput) agendaWindows.push(requested);
          expect(requested.from).toBe(NOW.toISOString());
          expect(requested.until).toBe(
            agendaInput && agendaInput.timeMax < '2026-11-22T15:00:00.000Z'
              ? agendaInput.timeMax
              : '2026-11-22T15:00:00.000Z',
          );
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
                ...(scenario === 'deep-pages' ? [atStart] : []),
                early,
                ...Array.from({ length: scenario === 'deep-pages' ? 48 : 49 }, (_, index) =>
                  timed(
                    `routine-${index}`,
                    `Late routine ${index}`,
                    scenario === 'deep-pages' ? 5 + index / 4 : 37 + index / 4,
                  ),
                ),
              ],
              nextPageToken: 'second',
            });
          if (page === 'second')
            return Response.json({
              items: [...(scenario === 'deep-pages' ? [atSplit] : []), late, secondLate],
              nextPageToken:
                scenario === 'deep-pages'
                  ? extraPages[0]
                  : scenario === 'repeated-token'
                    ? 'second'
                    : 'third',
            });
          if (scenario === 'deep-pages' && extraPages.includes(page)) {
            return Response.json({
              items: Array.from({ length: 50 }, (_, index) =>
                timed(
                  `${page}-${index}`,
                  'Routine appointment',
                  52.3 + extraPages.indexOf(page) / 40 + index / 4000,
                ),
              ),
              nextPageToken: extraPages[extraPages.indexOf(page) + 1] ?? 'third',
            });
          }
          expect(page).toBe('third');
          if (scenario === 'partial') throw new Error('Synthetic late provider page unavailable');
          return Response.json({
            items: [
              {
                ...timed('private', DENIED, 53),
                location: RAW_ADDRESS,
                visibility: 'private',
                iCalUID: 'private-copy',
              },
              ...(scenario === 'deep-pages'
                ? [
                    {
                      ...timed('private-copy', 'Outdoor class masked copy', 53),
                      location: HARBOR,
                      iCalUID: 'private-copy',
                    },
                    {
                      ...timed('before-start', 'Outdoor walk already started', -0.1),
                      location: HARBOR,
                    },
                  ]
                : []),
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
          if (scenario === 'selection-in-geocode') {
            await agendaFinished.ready;
            await withdrawSelection?.();
          }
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
        if (scenario === 'deep-pages' && (point === '21.3,-157.8' || point === '52.5,13.4')) {
          const start = point === '21.3,-157.8';
          return Response.json({
            timezone,
            hourly_units: { temperature_2m: '°C' },
            hourly: {
              time: [(+NOW + (start ? 0 : 36) * HOUR) / 1000, Date.parse(String(instant)) / 1000],
              temperature_2m: [start ? 10 : 7, temperature],
              weather_code: [0, weatherCode],
            },
          });
        }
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
        const readAgenda = deps.calendarReader;
        if (!readAgenda) throw new Error('Missing synthetic agenda reader');
        const syntheticDeps = {
          ...deps,
          notifyOwner: undefined,
          calendarReader: (...args: Parameters<typeof readAgenda>) =>
            readAgenda(...args).finally(agendaFinished.release),
        };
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
        const full =
          ['complete', 'deep-pages', 'repeated-token', 'partial'].includes(scenario) ||
          Boolean(schoolSourceId);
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
            ? [
                'first',
                'second',
                ...(scenario === 'deep-pages' ? extraPages : []),
                ...(scenario === 'repeated-token' ? [] : ['third']),
              ]
            : denied || beforeDetail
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
        if (beforeDetail) expect(sourceChecks).toContain(OWNER_SOURCE);
        if (duringAgenda) {
          expect(agenda).toBeUndefined();
          for (const title of [EARLY, EARLY_FORECAST, 'Regular overlap A', 'Regular overlap B']) {
            expect(JSON.stringify(saved)).not.toContain(title);
          }
        } else {
          expect(agenda?.complete).toBe(true);
          expect(JSON.stringify(agenda)).not.toContain(EARLY_FORECAST);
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
        }
        expect(saved?.text).not.toContain('Late indoor overlap');
        expect(saved?.text).not.toContain('Late routine');
        expect(saved?.text).not.toContain('Outdoor equipment inventory');
        expect(saved?.text).not.toContain('Outdoor walk at cutoff');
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
        if (scenario === 'complete' || scenario === 'deep-pages') {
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
        } else if (scenario === 'partial' || scenario === 'repeated-token') {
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
        if (
          [
            'complete',
            'deep-pages',
            'partial',
            'protected-booking',
            'default-off',
            'removed',
          ].includes(scenario)
        ) {
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(NOW);
          const agendaRows = [
            early,
            late,
            secondLate,
            { ...timed('last-inside', 'Outdoor walk before cutoff', 71.75), location: FIELD },
            timed('missing-place', '[outdoor] Sketching meetup', 53),
            { ...timed('same-title', EARLY, 4.5), location: HARBOR },
            { ...timed('at-cutoff', 'Outdoor walk at cutoff', 72), location: FIELD },
            booked,
          ];
          const agendaClient = {
            ...client,
            async api(input: string) {
              if (input.includes('calendarList'))
                return {
                  items: [
                    {
                      id: OWNER_SOURCE,
                      summary: 'Synthetic owner',
                      timeZone: DISPLAY_ZONE,
                      accessRole: 'owner',
                    },
                  ],
                };
              const url = new URL(input);
              expect(decodeURIComponent(url.pathname.split('/').at(-2) ?? '')).toBe(OWNER_SOURCE);
              const timeMin = url.searchParams.get('timeMin') ?? '';
              const timeMax = url.searchParams.get('timeMax') ?? '';
              agendaInput = { timeMin, timeMax };
              if (scenario === 'deep-pages') {
                return {
                  items: [
                    early,
                    ...Array.from({ length: 49 }, (_, i) =>
                      timed(`routine-${i}`, `Late routine ${i}`, 5 + i / 4),
                    ),
                  ],
                  nextPageToken: 'second',
                };
              }
              return {
                items: agendaRows.filter(
                  (row) => row.start.dateTime < timeMax && row.end.dateTime > timeMin,
                ),
              };
            },
          } as unknown as GoogleClient;
          const before = counts();
          const prompt =
            scenario === 'deep-pages'
              ? 'Show my calendar for the next 72 hours.'
              : 'Show my calendar this week.';
          const answer = await saveRequestedAgenda(state, syntheticDeps, prompt, agendaClient);
          const note = (id: string) =>
            answer.items.find((item) =>
              (item as { sourceVariants?: Array<{ eventId?: string }> }).sourceVariants?.some(
                (source) => source.eventId === id,
              ),
            )?.note;
          const output = process.env.ASSISTANT_B6_EVIDENCE_DIR;
          if (output)
            await writeFile(
              join(output, `${driver}-chat-${scenario}.json`),
              JSON.stringify({ answer, before, after: counts(), agendaWindows }, null, 2),
            );
          expect(note('same-title') ?? '').not.toMatch(/Forecast at/);
          expect(note('at-cutoff') ?? '').not.toMatch(/Forecast at/);
          if (scenario === 'deep-pages') {
            expect(note('early')).toContain(EARLY_FORECAST);
            expect(note('last-inside')).toBeUndefined();
            const supplement = answer.savedParts
              .flatMap((part) => part.data?.sections ?? [])
              .find((section) => section.title === 'Outdoor events from remaining calendar pages');
            const text = JSON.stringify(supplement);
            for (const marker of [
              LATE_FORECAST,
              SECOND_LATE_FORECAST,
              'mostly clear · 19 °C',
              '5:00 AM HST · clear · 10 °C',
              '4:00 AM GMT+1 · clear · 7 °C',
            ]) {
              expect(text).toContain(marker);
              expect(saved?.text).toContain(marker);
            }
            for (const marker of [
              'Outdoor walk at cutoff',
              'Outdoor walk already started',
              'Outdoor class masked copy',
              DENIED,
              RAW_ADDRESS,
            ]) {
              expect(text).not.toContain(marker);
              expect(saved?.text).not.toContain(marker);
            }
            expect(text).not.toContain(EARLY);
            expect(
              answer.savedParts.some(
                (part) => (part.data as { complete?: boolean } | undefined)?.complete === false,
              ),
            ).toBe(true);
          } else if (scenario === 'complete' || scenario === 'partial') {
            expect(note('early')).toContain(EARLY_FORECAST);
            expect(note('late')).toContain(LATE_FORECAST);
            expect(note('second-late')).toContain(SECOND_LATE_FORECAST);
            if (scenario === 'complete') {
              expect(note('last-inside')).toContain('mostly clear · 19 °C');
              expect(note('missing-place')).toContain('Event location unconfirmed');
            } else {
              expect(note('last-inside') ?? '').not.toContain('Forecast at');
              expect(JSON.stringify(answer.savedParts)).toContain(
                'Outdoor calendar coverage is incomplete',
              );
            }
          } else if (scenario === 'removed') {
            expect(note('late')).toContain('Event location unconfirmed');
            expect(note('late')).not.toContain(LATE_FORECAST);
          } else {
            expect(JSON.stringify(answer.savedParts)).not.toContain('Forecast at');
            expect(geocodeQueries.length).toBe(before[4]);
          }
          if (scenario === 'complete') {
            const narrower = await saveRequestedAgenda(
              state,
              syntheticDeps,
              'What does my calendar look like today?',
              agendaClient,
            );
            expect(JSON.stringify(narrower.items)).toContain(EARLY_FORECAST);
            expect(JSON.stringify(narrower.items)).not.toContain(LATE_FORECAST);
            expect(agendaWindows.at(-1)).toEqual({
              from: NOW.toISOString(),
              until: '2026-11-20T08:00:00.000Z',
            });
            await withdrawSelection?.();
            const beforeWithdrawalRead = counts();
            const withdrawn = await saveRequestedAgenda(
              state,
              syntheticDeps,
              'Show my calendar for the next 72 hours.',
              agendaClient,
            );
            expect(withdrawn.window).toMatchObject({
              timeMin: NOW.toISOString(),
              timeMax: new Date(+NOW + 72 * HOUR).toISOString(),
            });
            expect(JSON.stringify(withdrawn.items)).not.toContain('Forecast at');
            expect(counts()).toEqual(beforeWithdrawalRead);
            if (output)
              await writeFile(
                join(output, `${driver}-chat-window-and-withdrawal.json`),
                JSON.stringify(
                  {
                    narrower,
                    withdrawn,
                    agendaWindows,
                    before: beforeWithdrawalRead,
                    after: counts(),
                  },
                  null,
                  2,
                ),
              );
          }
          vi.useRealTimers();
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
      'ranked wake',
      'ranked venue withdrawn at append',
      'forecast dropped',
      'withdrawn',
      'invoice withdrawn',
      'built-in replacement',
      'older D5 receipt after a custom time',
      'evening event moved before publication',
      'evening venue withdrawn before publication',
      'evening venue withdrawn at append',
      'evening Calendar revoked at append',
      'evening forecast expired at append',
      'combined weather feedback',
      'standalone weather feedback',
      'standalone priority capacity',
      ...(driver === 'firestore'
        ? ([
            'already claimed eighth priority capacity',
            'large overflow priority capacity',
            'oversized overflow priority capacity',
            'standalone forecast expired at append',
            'standalone venue withdrawn at append',
            'standalone partial venue withdrawal',
            'standalone partial refill priority capacity',
            'standalone partial then final expiry priority capacity',
            'standalone partial copied receipt',
            'standalone partial unverified overflow',
            'standalone partial expiry',
            'standalone partial then earlier claim',
            'standalone partial then final expiry',
          ] as const)
        : []),
      'combined priority capacity',
      'pickup overflow priority capacity',
      'venue removed',
      'rescheduled',
      'cancelled',
      'incomplete',
    ] as const)(
    `saves separate D5 weather occurrences on ${driver} (%s)`,
    async (scenario) => {
      const state = await fixture(driver, () => new Date());
      const evening = new Date('2026-11-20T03:30:00Z');
      const rankedMorning = scenario.startsWith('ranked ');
      const morningAppend = scenario === 'ranked venue withdrawn at append';
      const olderReceipt = scenario === 'older D5 receipt after a custom time';
      const eveningChange = scenario.startsWith('evening ');
      const mixed = scenario.startsWith('standalone partial');
      const crowded = scenario.endsWith('priority capacity');
      const finalExpiry = scenario.startsWith('standalone partial then final expiry');
      const weatherFeedback = scenario.endsWith('weather feedback') || (mixed && !crowded);
      const largeOverflow = scenario === 'large overflow priority capacity';
      const standaloneQuiet = scenario.startsWith('standalone ') && scenario.endsWith('at append');
      const priorClaim = scenario === 'already claimed eighth priority capacity' || largeOverflow;
      const pickupOverflow = scenario === 'pickup overflow priority capacity';
      const combinedCapacity = scenario === 'combined priority capacity' || pickupOverflow;
      const eveningAppend = eveningChange && scenario.endsWith('at append');
      const replacement =
        scenario === 'built-in replacement' ||
        olderReceipt ||
        eveningChange ||
        scenario === 'combined weather feedback' ||
        combinedCapacity;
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
      const qualifyingEvent = testEvent('qualified', qualifyingTitle, venue, target);
      const events = [
        qualifyingEvent,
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
      const capacityEvents = Array.from({ length: largeOverflow ? 105 : 8 }, (_, index) =>
        testEvent(
          `priority-${index}`,
          `Outdoor practice priority ${index}`,
          venue,
          target + index * (largeOverflow ? 10_000 : 120_000),
        ),
      );
      if (crowded)
        events.splice(
          0,
          events.length,
          ...capacityEvents.toReversed(),
          testEvent('capacity-dry', 'Outdoor capacity dry control', venue, dryHour),
          testEvent('capacity-late', 'Outdoor capacity wrong day', venue, target + 24 * HOUR),
        );
      let beforeCutover = false;
      let providerReads = 0;
      let mutated = false;
      let venueIdentity: { id: string; revision: string } | undefined;
      let withdraw: (() => Promise<void>) | undefined;
      const weatherCalls: Array<{ phase: string; venue: string | null }> = [];
      const rankedLeadPrompts: string[] = [];
      const privateKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
      const { agentId } = state;

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(+evening - 60_000));
      vi.stubEnv('MCP_ENC_KEY', CONNECTION_KEY);
      vi.stubEnv('GOOGLE_OUTDOOR_EVENT_FORECASTS_ENABLED', 'true');
      vi.stubEnv('PROACTIVE_WEATHER_IMPACT_ENABLED', 'true');
      if (rankedMorning) vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
      resetConfigForTest();
      clearMapsTokenCache();
      try {
        withdraw = await connectCalendar(state, scenario, 24 * HOUR);
        const invoice =
          rankedMorning || ['ordinary', 'withdrawn', 'invoice withdrawn'].includes(scenario)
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
                .filter(({ id }) =>
                  weatherFeedback
                    ? id === 'qualified' || id === 'different-place'
                    : !beforeCutover || id !== 'already-started',
                )
                .map((event) => {
                  if (!mutated || event.id !== 'qualified') return event;
                  if (scenario === 'cancelled') return { ...event, status: 'cancelled' };
                  if (
                    scenario === 'rescheduled' ||
                    scenario === 'evening event moved before publication'
                  )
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
            latitude === '22.57' || weatherFeedback
              ? isMorning && scenario === 'forecast dropped'
                ? 10
                : 11
              : 0;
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
              if (rankedMorning) {
                rankedLeadPrompts.push(prompt);
                return { ok: true, object: { lead: (JSON.parse(prompt) as string[])[0] } };
              }
              return { ok: true, object: { lead: 'Your synthetic schedule.' } };
            },
          },
          dispatcher: { toolDefs: () => [] },
        } as unknown as AgentDeps);
        const removeVenue = async () => {
          if (!venueIdentity) throw new Error('Missing saved forecast venue');
          expect(
            await updateSavedPlace(state.places, agentId, {
              id: venueIdentity.id,
              expectedRevision: venueIdentity.revision,
              revision: randomUUID(),
              generation: null,
              details: null,
            }),
          ).toHaveProperty('snapshot');
        };
        const synthetic = {
          ...deps,
          builtInEveningLookAhead: replacement,
          ...(combinedCapacity && {
            weeklyCareReader: (async ({ now, weekStart }, report) => {
              report?.({
                revision: 'priority-fixture',
                expiresAt: new Date(+now + HOUR),
                isCurrent: async () => true,
              });
              const rows = [
                ['pickup-later', '2026-11-20T20:00:00Z'],
                ['pickup-earlier', '2026-11-20T17:00:00Z'],
                ['pickup-outside', '2026-11-21T18:00:00Z'],
                ...(pickupOverflow
                  ? Array.from(
                      { length: 6 },
                      (_, i) => [`extra-pickup-${i}`, '2026-11-20T19:00:00Z'] as const,
                    )
                  : []),
              ] as const;
              return {
                status: 'assessed',
                days:
                  weekStart !== '2026-11-16'
                    ? []
                    : [
                        ...rows.map(([childId, pickupAt]) => ({
                          childId,
                          date: pickupAt.slice(0, 10),
                          timeZone: DISPLAY_ZONE,
                          school: 'early-dismissal' as const,
                          pickupAt,
                          holidays: [],
                          camp: 'none' as const,
                          coverage: 'unverified' as const,
                          gaps: [],
                        })),
                        {
                          childId: 'protected-care',
                          date: '2026-11-20',
                          timeZone: DISPLAY_ZONE,
                          school: 'early-dismissal',
                          pickupAt: '2026-11-20T22:00:00Z',
                          holidays: [],
                          camp: 'none',
                          coverage: 'uncovered',
                          gaps: [{ start: '2026-11-20T22:00:00Z', end: '2026-11-20T23:00:00Z' }],
                        },
                      ],
              };
            }) satisfies NonNullable<ExecutorDeps['weeklyCareReader']>,
          }),
          eveningCalendarReader: {
            list: async () => ({ complete: false, events: [] }),
            current: async () => null,
          },
          calendarReader: async () => ({
            complete: true,
            events: rankedMorning
              ? [
                  qualifyingEvent,
                  ...Array.from({ length: 7 }, (_, index) =>
                    testEvent(
                      `independent-${index}`,
                      index === 0
                        ? 'Independent appointment'
                        : `Independent appointment ${index + 1}`,
                      otherVenue,
                      target + 2 * HOUR + (index * HOUR) / 2,
                    ),
                  ),
                ].map((event) => ({
                  calendarId: OWNER_SOURCE,
                  calendar: 'Synthetic outdoor calendar',
                  eventId: event.id,
                  iCalUID: event.iCalUID,
                  summary: event.summary,
                  start: event.start.dateTime,
                  end: event.end.dateTime,
                  status: 'confirmed',
                  location: event.location,
                  attendees: Array.from(
                    { length: 5 },
                    (_, index) => `attendee-${index}@example.test`,
                  ),
                  allDay: false,
                  blocksTime: true,
                  calendarPurpose: 'commitments' as const,
                }))
              : [],
          }),
          notifyOwner: undefined,
          ...(eveningChange &&
            !eveningAppend && {
              householdCalendarLink: async () => {
                expect(weatherCalls).toContainEqual({ phase: 'evening', venue: '22.57' });
                if (mutated) return null;
                mutated = true;
                if (scenario === 'evening venue withdrawn before publication') await removeVenue();
                return null;
              },
            }),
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
        let withdrawnOccurrence: string | undefined;
        if (mixed && state.store) {
          const firestore = state.store;
          const writer = vi.mocked(postOwnerNoticeWithDecisionFence);
          const save = writer.getMockImplementation();
          if (!save) throw new Error('Missing weather writer');
          writer.mockImplementationOnce(async (store, input) => {
            const weather = input.eveningWeather;
            if (weather?.evidence.length !== (crowded ? 7 : 2))
              throw new Error('Unexpected initial selection');
            const withdrawn = weather.evidence.find((row) => row.venueId === venueIdentity?.id);
            if (!withdrawn) throw new Error('Missing first venue');
            withdrawnOccurrence = withdrawn.occurrence;
            const remove = scenario === 'standalone partial venue withdrawal';
            if (remove) await removeVenue();
            const result = await save(
              store,
              remove
                ? input
                : {
                    ...input,
                    eveningWeather: {
                      ...weather,
                      ...(scenario === 'standalone partial unverified overflow'
                        ? { standaloneOverflow: [withdrawn.occurrence] }
                        : {}),
                      evidence: weather.evidence.map((row) =>
                        row === withdrawn ? { ...row, forecastExpiresAt: +evening - 1 } : row,
                      ),
                    },
                  },
            );
            expect(result).toMatchObject({
              status: 'stale',
              inactiveWeatherOccurrences: [withdrawn.occurrence],
            });
            if (scenario === 'standalone partial copied receipt') {
              if (result.status !== 'stale' || !result.standaloneWeatherRetry)
                throw new Error('Expected a retry receipt');
              return { ...result, standaloneWeatherRetry: { ...result.standaloneWeatherRetry } };
            }
            if (scenario === 'standalone partial then earlier claim') {
              const momentKey = `weather-impact:evening:2026-11-20:${withdrawn.occurrence}`;
              const ref = firestore.doc(
                'proactiveMoments',
                proactiveMomentDocumentId(agentId, momentKey),
              );
              await ref.create(
                encodeRecord({
                  id: ref.id,
                  agentId,
                  kind: 'weather-impact',
                  momentKey,
                  summary: 'Evening weather impact',
                  messageId: `briefing:${randomUUID()}`,
                  pinged: false,
                  deliveredAt: evening,
                }),
              );
            }
            return result;
          });
          if (finalExpiry) {
            writer.mockImplementationOnce(async (store, input) => {
              const weather = input.eveningWeather;
              if (weather?.evidence.length !== (crowded ? 7 : 1))
                throw new Error('Unexpected remaining selection');
              return save(store, {
                ...input,
                eveningWeather: {
                  ...weather,
                  evidence: weather.evidence.map((row) => ({
                    ...row,
                    forecastExpiresAt: +evening - 1,
                  })),
                },
              });
            });
          }
        }
        if (eveningAppend || standaloneQuiet) {
          const writer = vi.mocked(postOwnerNoticeWithDecisionFence);
          const save = writer.getMockImplementation();
          if (!save) throw new Error('Missing normal notice writer');
          writer.mockImplementationOnce(async (store, input) => {
            const weather = input.eveningWeather;
            if (!weather) throw new Error('Missing projected evening weather');
            expect(weather.evidence).toHaveLength(2);
            mutated = true;
            if (scenario.endsWith('venue withdrawn at append')) await removeVenue();
            if (scenario === 'evening Calendar revoked at append') await withdraw?.();
            const result = await save(
              store,
              scenario.endsWith('forecast expired at append')
                ? {
                    ...input,
                    eveningWeather: {
                      ...weather,
                      evidence: weather.evidence.map((item) => ({
                        ...item,
                        forecastExpiresAt: +evening - 1,
                      })),
                    },
                  }
                : input,
            );
            expect(result).toMatchObject({
              status: 'stale',
              inactiveWeatherOccurrences: weather.occurrences,
            });
            return result;
          });
        }
        const capacityOccurrence = ({ iCalUID, start, end }: (typeof capacityEvents)[number]) =>
          createHash('sha256')
            .update(`ical:${iCalUID}\0bounds:instant:${start.dateTime}\0instant:${end.dateTime}`)
            .digest('hex');
        // A prior D5 delivery now ranks below seven new rain alerts. It cannot
        // compete for a slot again or be reported as a capacity hold.
        let prior: Records['proactiveMoments'] | undefined;
        if (priorClaim) {
          const eighth = capacityEvents[7];
          if (!state.store || !eighth) throw new Error('Missing eighth rain occurrence');
          const momentKey = `weather-impact:evening:2026-11-20:${capacityOccurrence(eighth)}`;
          const ref = state.store.doc(
            'proactiveMoments',
            proactiveMomentDocumentId(agentId, momentKey),
          );
          prior = {
            id: ref.id,
            agentId,
            kind: 'weather-impact',
            momentKey,
            summary: 'Evening weather impact',
            messageId: `briefing:${randomUUID()}`,
            pinged: false,
            deliveredAt: new Date(+evening - HOUR / 4),
          };
          await ref.create(encodeRecord(prior));
        }
        // Larger receipts must still agree with the privacy commit token after erasure.
        let privacyGeneration: string | null = null;
        if (largeOverflow && state.store) {
          const erasure = state.store.doc('privacyErasureJobs', agentId);
          const { writeTime } = await erasure.set({
            agentId,
            status: 'complete',
            generation: randomUUID(),
          });
          privacyGeneration = `${writeTime.seconds}:${writeTime.nanoseconds}`;
        }
        if (scenario === 'oversized overflow priority capacity') {
          const writer = vi.mocked(postOwnerNoticeWithDecisionFence);
          const save = writer.getMockImplementation();
          if (!save) throw new Error('Missing weather writer');
          writer.mockImplementationOnce((store, input) => {
            if (!input.eveningWeather) throw new Error('Missing dedicated weather projection');
            const standaloneOverflow = Array.from({ length: 481 }, (_, i) =>
              createHash('sha256').update(String(i)).digest('hex'),
            );
            return save(store, {
              ...input,
              eveningWeather: { ...input.eveningWeather, standaloneOverflow },
            });
          });
        }
        const [eveningRun, dedicatedRun] = await Promise.all([
          executeTask(synthetic, eveningTask),
          replacement ? executeTask(synthetic, dedicatedTask) : null,
        ]);
        expect(eveningRun, eveningRun.detail).toMatchObject({ outcome: 'done' });
        const eveningSaved = await state.readFresh(eveningTask, combinedKey);
        if (mixed && state.store) {
          const store = state.store;
          const claimed = scenario === 'standalone partial then earlier claim';
          const produced = crowded ? 8 : claimed ? 1 : 2;
          const changed = finalExpiry ? produced : claimed ? 0 : 1;
          const counts = {
            kind: 'weather-impact',
            produced,
            sourceChangedHeld: changed,
            sectionLimitHeld: 0,
          };
          const task = store.doc('tasks', eveningTask);
          const raw = (await task.get()).get('eveningActivity');
          const expected = {
            version: 1,
            recordedAt: evening,
            targetDay: '2026-11-20',
            outcome: finalExpiry ? 'held-only' : 'saved',
            ...(changed ? { priorWeatherHolds: 1 } : {}),
            privacyGeneration: null,
            counts: [counts],
          };
          const read = () => readFirestoreEveningActivity(store, agentId, new Date(+evening + 1));
          if (
            scenario === 'standalone partial copied receipt' ||
            scenario === 'standalone partial unverified overflow'
          ) {
            expect(eveningSaved?.text).toContain('Outdoor meeting at dry grounds');
            expect(raw).toBeUndefined();
            expect(await read()).toEqual([]);
            return;
          }
          expect(decodeRecord(raw)).toEqual(expected);
          expect(await read()).toEqual([expected]);
          expect(await executeTask(synthetic, eveningTask)).toMatchObject({
            outcome: 'not_claimable',
          });
          expect(await read()).toEqual([expected]);
          if (finalExpiry) {
            expect(eveningSaved).toBeUndefined();
            return;
          }
          if (!eveningSaved?.text || !withdrawnOccurrence)
            throw new Error('Missing remaining saved alert');
          if (crowded) {
            // The eighth alert fills the vacated slot. It cannot also be a capacity hold.
            for (const event of capacityEvents)
              expect(eveningSaved.text.includes(event.summary)).toBe(
                capacityOccurrence(event) !== withdrawnOccurrence,
              );
          } else {
            expect(eveningSaved.text).toContain('Outdoor meeting at dry grounds');
            expect(eveningSaved.text).not.toContain(qualifyingTitle);
          }
          expect(JSON.stringify(eveningSaved.parts)).not.toContain(withdrawnOccurrence);
          const message = store.doc('messages', eveningSaved.messageId);
          if (changed) {
            const { priorWeatherHolds: _prior, ...withoutRetry } = expected;
            await task.update({ eveningActivity: encodeRecord(withoutRetry) });
            expect(await read()).toEqual([]);
            await task.update({ eveningActivity: raw });
          }
          await message.update({ hiddenAt: evening });
          expect(await read()).toEqual([]);
          await message.update({ hiddenAt: null });
          await task.update({
            'eveningActivity.counts': [{ ...counts, produced: counts.produced + 1 }],
          });
          expect(await read()).toEqual([]);
          await task.update({ eveningActivity: raw });
          expect(await read()).toEqual([expected]);
          return;
        }
        if (standaloneQuiet && state.store) {
          const store = state.store;
          expect(eveningSaved).toBeUndefined();
          expect(
            (await store.collection('proactiveMoments').where('kind', '==', 'weather-impact').get())
              .empty,
          ).toBe(true);
          const task = store.doc('tasks', eveningTask);
          const saved = (await task.get()).data();
          if (!saved) throw new Error('Missing quiet weather task');
          const expected = {
            version: 1,
            recordedAt: evening,
            targetDay: '2026-11-20',
            outcome: 'held-only',
            privacyGeneration: null,
            counts: [
              { kind: 'weather-impact', produced: 2, sectionLimitHeld: 0, sourceChangedHeld: 2 },
            ],
          };
          const read = (asOf = new Date(+evening + 1)) =>
            readFirestoreEveningActivity(store, agentId, asOf);
          expect(decodeRecord(saved.eveningActivity)).toEqual(expected);
          expect(await read()).toEqual([expected]);
          expect(await read(evening)).toEqual([]);
          expect(await read(new Date(+evening + 24 * HOUR + 1))).toEqual([]);
          expect(await executeTask(synthetic, eveningTask)).toMatchObject({
            outcome: 'not_claimable',
          });
          for (const change of [
            { 'trigger.payload.occurrenceId': 'other' },
            { 'eveningActivity.targetDay': '2026-11-21' },
            { 'eveningActivity.counts': [{ ...expected.counts[0], sourceChangedHeld: 1 }] },
            { 'eveningActivity.privacyGeneration': randomUUID() },
            { status: 'failed' },
          ]) {
            await task.update(change);
            expect(await read()).toEqual([]);
            await task.set(saved);
          }
          expect(await read()).toEqual([expected]);
          return;
        }
        if (crowded) {
          if (!eveningSaved) throw new Error('Missing crowded Evening publication');
          const calls = vi
            .mocked(postOwnerNoticeWithDecisionFence)
            .mock.calls.slice(publicationsBeforeEvening);
          const submittedWeather = calls.find(([, input]) => input.eveningWeather)?.[1]
            .eveningWeather;
          const expectedRain = capacityEvents.slice(
            0,
            pickupOverflow ? 0 : combinedCapacity ? 5 : 7,
          );
          const expectedOccurrences = expectedRain.map(capacityOccurrence);
          if (pickupOverflow) expect(submittedWeather).toBeUndefined();
          expect(submittedWeather?.occurrences.toSorted() ?? []).toEqual(
            expectedOccurrences.toSorted(),
          );
          expect(
            submittedWeather?.evidence.map(({ occurrence }) => occurrence).toSorted() ?? [],
          ).toEqual(expectedOccurrences.toSorted());
          const savedParts = JSON.stringify(eveningSaved.parts);
          expect(savedParts).not.toContain('Outdoor capacity dry control');
          expect(savedParts).not.toContain('Outdoor capacity wrong day');
          for (const entry of capacityEvents)
            expect(savedParts.includes(entry.summary)).toBe(expectedRain.includes(entry));
          if (combinedCapacity) {
            if (pickupOverflow)
              for (let i = 0; i < 6; i++) expect(savedParts).toContain(`extra-pickup-${i}`);
            expect(savedParts).toContain('pickup-earlier');
            expect(savedParts).toContain('pickup-later');
            expect(savedParts).toContain('protected-care');
            expect(savedParts).not.toContain('pickup-outside');
            expect(savedParts).toContain('School form due tomorrow');
            expect(await state.readFresh(dedicatedTask)).toBeUndefined();
          }
          const readWeatherKeys = async () =>
            state.store
              ? (
                  await state.store
                    .collection('proactiveMoments')
                    .where('kind', '==', 'weather-impact')
                    .get()
                ).docs
                  .map((doc) => doc.get('momentKey') as string)
                  .sort()
              : (
                  await state.db
                    .select({ key: proactiveMoments.momentKey })
                    .from(proactiveMoments)
                    .where(eq(proactiveMoments.kind, 'weather-impact'))
                )
                  .map(({ key }) => key)
                  .sort();
          const freshKeys = expectedOccurrences.map(
            (id) => `weather-impact:evening:2026-11-20:${id}`,
          );
          const receiptKeys = (prior ? [...freshKeys, prior.momentKey] : freshKeys).sort();
          expect(await readWeatherKeys()).toEqual(receiptKeys);
          expect(await executeTask(synthetic, eveningTask)).toMatchObject({
            outcome: 'not_claimable',
          });
          expect(await state.readFresh(eveningTask, combinedKey)).toEqual(eveningSaved);
          expect(await readWeatherKeys()).toEqual(receiptKeys);
          if (scenario === 'oversized overflow priority capacity' && state.store) {
            expect(freshKeys).toHaveLength(7);
            expect(
              (await state.store.doc('tasks', eveningTask).get()).get('eveningActivity'),
            ).toBeUndefined();
            expect(
              await readFirestoreEveningActivity(state.store, agentId, new Date(+evening + 1)),
            ).toEqual([]);
          }
          if (prior && state.store) {
            expect(freshKeys).toHaveLength(7);
            expect(freshKeys).not.toContain(prior.momentKey);
            const ref = state.store.doc(
              'proactiveMoments',
              proactiveMomentDocumentId(agentId, prior.momentKey),
            );
            expect(decodeRecord((await ref.get()).data())).toEqual(prior);
            const expected = {
              version: 1,
              recordedAt: evening,
              targetDay: '2026-11-20',
              outcome: 'saved',
              privacyGeneration,
              counts: [
                {
                  kind: 'weather-impact',
                  produced: largeOverflow ? 104 : 7,
                  sectionLimitHeld: largeOverflow ? 97 : 0,
                  sourceChangedHeld: 0,
                },
              ],
            };
            const task = await state.store.doc('tasks', eveningTask).get();
            expect(decodeRecord(task.get('eveningActivity'))).toEqual(expected);
            expect(
              await readFirestoreEveningActivity(state.store, agentId, new Date(+evening + 1)),
            ).toEqual([expected]);
            if (largeOverflow) {
              await state.store
                .doc('privacyErasureJobs', agentId)
                .update({ generation: randomUUID() });
              expect(
                await readFirestoreEveningActivity(state.store, agentId, new Date(+evening + 1)),
              ).toEqual([]);
            }
          }
          if (scenario === 'standalone priority capacity' && state.store) {
            const store = state.store;
            const task = store.doc('tasks', eveningTask);
            const message = store.doc('messages', eveningSaved.messageId);
            const [firstKey] = receiptKeys;
            if (!firstKey) throw new Error('Missing saved Evening rain key');
            const receipt = store.doc(
              'proactiveMoments',
              proactiveMomentDocumentId(agentId, firstKey),
            );
            const originalReceipt = (await receipt.get()).data();
            if (!originalReceipt || originalReceipt.messageId !== eveningSaved.messageId)
              throw new Error('Missing exact Evening rain receipt');
            const counts = {
              kind: 'weather-impact',
              produced: 8,
              sectionLimitHeld: 1,
              sourceChangedHeld: 0,
            };
            const expected = {
              version: 1,
              recordedAt: evening,
              targetDay: '2026-11-20',
              outcome: 'saved',
              privacyGeneration: null,
              counts: [counts],
            };
            const originalActivity = (await task.get()).get('eveningActivity');
            expect(decodeRecord(originalActivity)).toEqual(expected);
            expect(
              (await store.doc('tasks', siblingTask.id).get()).get('eveningActivity'),
            ).toBeUndefined();
            const readActivity = (asOf = new Date(+evening + 1)) =>
              readFirestoreEveningActivity(store, agentId, asOf);
            expect(await readActivity()).toEqual([expected]);
            expect(await readActivity(evening)).toEqual([]);
            expect(await readActivity(new Date(+evening + 24 * HOUR))).toEqual([expected]);
            expect(await readActivity(new Date(+evening + 24 * HOUR + 1))).toEqual([]);
            try {
              await message.update({ hiddenAt: evening });
              expect(await readActivity()).toEqual([]);
              await message.update({ hiddenAt: null });
              await receipt.update({ messageId: randomUUID() });
              expect(await readActivity()).toEqual([]);
              const { messageId: _messageId, ...unbound } = originalReceipt;
              await receipt.set(unbound);
              expect(await readActivity()).toEqual([]);
              await receipt.set(originalReceipt);
              expect(await readActivity()).toEqual([expected]);
              // Valid count fields still have to reconcile with the seven saved occurrences.
              await task.update({ 'eveningActivity.counts': [{ ...counts, sectionLimitHeld: 0 }] });
              expect(await readActivity()).toEqual([]);
              await task.update({
                eveningActivity: { ...originalActivity, privacyGeneration: randomUUID() },
              });
              expect(await readActivity()).toEqual([]);
            } finally {
              await task.update({ eveningActivity: originalActivity });
              await receipt.set(originalReceipt);
              await message.update({ hiddenAt: null });
            }
            expect(await readActivity()).toEqual([expected]);
            expect(await state.readFresh(eveningTask)).toEqual(eveningSaved);
            expect(await readWeatherKeys()).toEqual(receiptKeys);
          }
          console.info(
            'D1_EVENING_PRIORITY',
            JSON.stringify({
              driver,
              scenario,
              eveningTask,
              messageId: eveningSaved.messageId,
              occurrences: expectedOccurrences,
            }),
          );
          return;
        }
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

        if (scenario === 'ordinary' && state.store && eveningSaved) {
          const store = state.store;
          const message = store.doc('messages', eveningSaved.messageId);
          const at = decodeRecord<Records['messages']>((await message.get()).data()).createdAt;
          const asOf = new Date(+at + 1);
          const read = firestoreBriefingCostPublications(store);
          const claims = firestoreSavedPulseDeliveryClaims(store);
          const rows = await read(agentId, asOf);
          const publication = rows.find(({ kind }) => kind === 'evening-weather');
          expect(publication).toMatchObject({
            messageId: eveningSaved.messageId,
            taskId: eveningTask,
            taskDone: true,
            canonicalPublication: true,
            noModelDispatch: false,
          });
          if (!publication?.cardKeys[0]) throw new Error('Missing weather occurrence');
          expect(publication.cardKeys).toHaveLength(2);
          for (const cardKey of publication.cardKeys)
            expect(cardKey).toMatch(/^weather-impact:evening:2026-11-20:[a-f0-9]{64}$/);
          const key = publication.cardKeys[0];
          const receipt = store.doc('proactiveMoments', proactiveMomentDocumentId(agentId, key));
          const original = (await receipt.get()).data();
          expect(original?.agentId).toBe(agentId);
          const report = async () => {
            const publications = await read(agentId, asOf);
            const moments = await claims(agentId, asOf);
            return {
              activity: await savedPulseDeliveriesView(
                async () => [...moments, ...savedScheduledPublicationClaims(publications)],
                agentId,
                asOf,
              ),
              costs: proactivePublishingCostsView(moments, publications),
            };
          };
          const verified = await report();
          expect(verified.activity.byKind).toEqual(
            expect.arrayContaining([
              { label: 'Weather impact', delivered: 2, recordOnly: 0 },
              { label: 'Evening weather briefing', delivered: 1, recordOnly: 0 },
            ]),
          );
          expect(verified.costs.eveningWeather).toMatchObject({ saved: 1, known: 0, unknown: 1 });
          expect(verified.costs.byKind).toContainEqual({
            label: 'Weather impact',
            saved: 2,
            shared: 2,
            unknown: 0,
          });
          expect(await executeTask(synthetic, eveningTask)).toMatchObject({
            outcome: 'not_claimable',
          });
          expect(await report()).toEqual(verified);
          expect(await read(randomUUID(), asOf)).toEqual([]);
          expect(await read(agentId, new Date(+at + 86_400_001))).toEqual([]);

          const cloneId = randomUUID();
          const clone = store.doc('messages', cloneId);
          await clone.create({ ...(await message.get()).data(), id: cloneId });
          const expectWeather = async (delivered: number, recordOnly: number) => {
            const result = await report();
            expect(result.costs.eveningWeather.saved).toBe(delivered ? 1 : 0);
            expect(result.activity.byKind.find(({ label }) => label === 'Weather impact')).toEqual({
              label: 'Weather impact',
              delivered,
              recordOnly,
            });
          };
          try {
            await message.update({ hiddenAt: at });
            await expectWeather(0, 2);
            await message.update({ hiddenAt: null });
            await receipt.update({ deliveredAt: new Date(+at - 1) });
            await expectWeather(1, 1);
            await receipt.update({ deliveredAt: at, messageId: cloneId });
            await expectWeather(1, 1);
            await receipt.delete();
            await expectWeather(1, 0);
          } finally {
            if (original) await receipt.set(original);
            await message.update({ hiddenAt: null });
            await clone.delete();
          }
          expect(await report()).toEqual(verified);
          await state.persistence.costs.record({
            source: 'model',
            taskId: eveningTask,
            usd: 0.001,
            evidence: { basis: 'provider_reported' },
            idempotencyKey: `synthetic-evening-weather:${eveningTask}`,
          });
          const metered = await report();
          expect(metered.costs.eveningWeather).toMatchObject({
            saved: 1,
            known: 1,
            reportedMicros: 1000,
          });
          expect(metered.costs.byKind).toEqual(verified.costs.byKind);
          const output = process.env.ASSISTANT_D5_EVIDENCE_DIR;
          if (output)
            await writeFile(
              join(output, 'firestore-standalone-weather-activity.json'),
              JSON.stringify(
                { publication, activity: verified.activity, cost: metered.costs.eveningWeather },
                null,
                2,
              ),
            );
        }

        if (scenario === 'built-in replacement' && state.store && eveningSaved) {
          const savedParts = eveningSaved.parts as {
            data?: { id: string; pulseRatingAvailable?: boolean };
          }[];
          const school = savedParts.find(({ data }) =>
            data?.id.startsWith('evening-school-deadline:'),
          )?.data;
          if (!school) throw new Error('Missing saved school deadline');
          expect(school.pulseRatingAvailable).toBe(true);
          const chats = {
            chat: new FirestoreApplicationChatPersistence(state.store, agentId),
            generatedCards: state.persistence.generatedCards,
          };
          const repository = new FirestorePulseCardRatingRepository(state.store);
          const target = {
            conversationId: eveningSaved.conversationId,
            messageId: eveningSaved.messageId,
            cardId: school.id,
          };
          const choice = {
            verdict: 'useful',
            operationId: randomUUID(),
            expectedRevision: 0,
          } as const;
          const result = await pulseCardRating(chats, repository, target, choice);
          expect(result).toMatchObject({
            receipt: { verdict: 'useful', revision: 1 },
            conflict: false,
          });
          expect(await pulseCardRating(chats, repository, target, choice)).toEqual(result);
          expect(
            await pulseCardRating(chats, repository, { ...target, cardId: 'evening-care:decoy' }),
          ).toBeNull();
          const counts = await pulseCardRatingsView(
            firestorePulseCardRatings(state.store),
            agentId,
            new Date(Date.now() + 1),
          );
          expect(counts).toContainEqual({
            label: 'School form deadlines',
            eligible: 1,
            rated: 1,
            useful: 1,
          });
        }

        if (weatherFeedback) {
          if (!eveningSaved) throw new Error('Missing saved Evening notice');
          const weather = (
            eveningSaved.parts as Array<{
              data?: BriefingCard & { eveningWeatherRatingIds?: string[] };
            }>
          ).find(({ data }) => data?.id === `briefing-${eveningTask}`)?.data;
          const section = weather?.sections.find(
            ({ title }) => title === 'Weather impact tomorrow',
          );
          if (!weather || section?.type !== 'attention') throw new Error('Missing saved rain rows');
          const qualified = section.items.find(({ title }) => title === qualifyingTitle);
          const sibling = section.items.find(
            ({ title }) => title === 'Outdoor meeting at dry grounds',
          );
          const occurrence = (row: unknown) =>
            (row as { weatherImpact?: { occurrence?: string } } | undefined)?.weatherImpact
              ?.occurrence;
          const first = occurrence(qualified);
          const second = occurrence(sibling);
          if (!first || !second || first === second) throw new Error('Missing two exact rain rows');
          const cardIds = [first, second].map((id) => `weather-impact:evening:2026-11-20:${id}`);
          expect(section.items).toHaveLength(2);
          const store = state.store;
          if (!store) {
            expect(weather.eveningWeatherRatingIds).toBeUndefined();
            expect(await state.readFresh(eveningTask, combinedKey)).toEqual(eveningSaved);
            return;
          }
          expect(weather.eveningWeatherRatingIds).toEqual(expect.arrayContaining(cardIds));
          expect(weather.eveningWeatherRatingIds).toHaveLength(2);

          const messageId = combinedKey ?? `briefing:${eveningTask}`;
          expect(eveningSaved.messageId).toBe(messageId);
          const chats = {
            chat: new FirestoreApplicationChatPersistence(store, agentId),
            generatedCards: state.persistence.generatedCards,
          };
          const repository = new FirestorePulseCardRatingRepository(store);
          const [target, siblingTarget] = cardIds.map((cardId) => ({
            conversationId: eveningSaved.conversationId,
            messageId,
            cardId,
          }));
          if (!target || !siblingTarget) throw new Error('Missing rating targets');
          const asOf = new Date(+evening + 1);
          const readPublicationMetrics = async () => {
            const [publications, claims, candidates] = await Promise.all([
              firestoreBriefingCostPublications(store)(agentId, asOf),
              firestoreSavedPulseDeliveryClaims(store)(agentId, asOf),
              readFirestoreEveningActivity(store, agentId, asOf),
            ]);
            return {
              publications,
              costs: proactivePublishingCostsView([], publications),
              deliveries: await savedPulseDeliveriesView(
                async () => [...claims, ...savedScheduledPublicationClaims(publications)],
                agentId,
                asOf,
              ),
              candidates,
            };
          };
          const metrics = await readPublicationMetrics();
          if (scenario === 'standalone weather feedback')
            expect(metrics.candidates).toEqual([
              {
                version: 1,
                recordedAt: evening,
                targetDay: '2026-11-20',
                outcome: 'saved',
                privacyGeneration: null,
                counts: [
                  {
                    kind: 'weather-impact',
                    produced: 2,
                    sectionLimitHeld: 0,
                    sourceChangedHeld: 0,
                  },
                ],
              },
            ]);
          expect(metrics.publications.filter((row) => row.messageId === messageId)).toHaveLength(1);
          expect(metrics.costs.byKind).toContainEqual({
            label: 'Weather impact',
            saved: 2,
            shared: 2,
            unknown: 0,
          });
          expect(metrics.deliveries.byKind).toContainEqual({
            label: 'Weather impact',
            delivered: 2,
            recordOnly: 0,
          });
          const providerReadsBefore = providerReads;
          const initial = { receipt: { verdict: null, revision: 0 }, conflict: false };
          const [initialPrimary, initialSibling] = await Promise.all([
            pulseCardRating(chats, repository, target),
            pulseCardRating(chats, repository, siblingTarget),
          ]);
          expect(initialPrimary).toMatchObject(initial);
          expect(initialSibling).toMatchObject(initial);
          expect(
            await pulseCardRating(chats, repository, {
              ...target,
              cardId: `weather-impact:evening:2026-11-20:${'0'.repeat(64)}`,
            }),
          ).toBeNull();
          const choice = {
            verdict: 'not_useful',
            reason: 'already_knew',
            operationId: randomUUID(),
            expectedRevision: 0,
          } as const;
          const result = await pulseCardRating(chats, repository, target, choice);
          expect(result).toMatchObject({
            receipt: { verdict: 'not_useful', revision: 1 },
            feedback: { reason: 'already_knew', operationId: choice.operationId },
            conflict: false,
          });
          expect(await pulseCardRating(chats, repository, target, choice)).toEqual(result);
          expect(await pulseCardRating(chats, repository, target)).toEqual(result);
          expect(await pulseCardRating(chats, repository, siblingTarget)).toEqual(initialSibling);
          expect(
            await pulseCardRatingsView(firestorePulseCardRatings(store), agentId, asOf),
          ).toContainEqual({ label: 'Weather impact', eligible: 2, rated: 1, useful: 0 });

          if (!combinedKey) {
            const useful = {
              verdict: 'useful',
              expectedRevision: 1,
              operationId: randomUUID(),
            } as const;
            const vote = await pulseCardRating(chats, repository, target, useful);
            expect(vote).toMatchObject({ receipt: { verdict: 'useful', revision: 2 } });
            expect(await pulseCardRating(chats, repository, target, useful)).toEqual(vote);
            const operationId = randomUUID();
            const dismissal = await dismissPulseCard(chats, repository, target, operationId);
            expect(dismissal).toMatchObject({ operationId });
            expect(await dismissPulseCard(chats, repository, target, operationId)).toEqual(
              dismissal,
            );
            const reopen = () =>
              pulseCardRating(
                new FirestoreApplicationChatPersistence(store, agentId),
                new FirestorePulseCardRatingRepository(store),
                target,
              );
            expect(await reopen()).toEqual({ ...vote, dismissal });
            const feedback = await pulseCardRatingsView(
              firestorePulseCardRatings(store),
              agentId,
              asOf,
            );
            expect(feedback).toContainEqual({
              label: 'Weather impact',
              eligible: 2,
              rated: 1,
              useful: 1,
              dismissed: 1,
            });
            expect(await pulseCardRating(chats, repository, siblingTarget)).toEqual(initialSibling);
            expect(
              await repository.rating({ ...target, agentId: randomUUID() }, useful),
            ).toBeNull();
            const receipt = store.doc(
              'proactiveMoments',
              proactiveMomentDocumentId(agentId, target.cardId),
            );
            const savedReceipt = (await receipt.get()).data();
            if (!savedReceipt || savedReceipt.messageId !== messageId)
              throw new Error('Weather receipt does not identify the message');
            const message = store.doc('messages', messageId);
            const original = (await message.get()).data();
            if (!original) throw new Error('Missing original weather message');
            const task = store.doc('tasks', eveningTask);
            const status = (await task.get()).get('status');
            const denied = async () => {
              expect(await reopen()).toBeNull();
              expect(await dismissPulseCard(chats, repository, target, randomUUID())).toBeNull();
            };
            try {
              await receipt.update({ messageId: randomUUID() });
              await denied();
              const { messageId: _prior, ...legacy } = savedReceipt;
              await receipt.set(legacy);
              await denied();
              expect((await readPublicationMetrics()).deliveries).toEqual(metrics.deliveries);
              await receipt.set(savedReceipt);
              await task.update({ status: 'failed' });
              await denied();
              await task.update({ status });
              await message.update({ hiddenAt: evening });
              await denied();
              await message.update({
                hiddenAt: null,
                parts: original.parts.map(
                  (part: { type: string; data?: Record<string, unknown> }) =>
                    part.type === 'data-card'
                      ? {
                          ...part,
                          data: { ...part.data, eveningWeatherRatingIds: [siblingTarget.cardId] },
                        }
                      : part,
                ),
              });
              await denied();
            } finally {
              await message.set(original);
              await task.update({ status });
              await receipt.set(savedReceipt);
            }
            expect(await reopen()).toEqual({ ...vote, dismissal });
            const output = process.env.ASSISTANT_D5_EVIDENCE_DIR;
            if (output)
              await writeFile(
                join(output, 'firestore-standalone-weather-decisions.json'),
                JSON.stringify({ target, useful, vote, dismissal, feedback }, null, 2),
              );
          }
          await removeVenue();
          expect(await pulseCardRating(chats, repository, target, choice)).toBeNull();
          expect(await pulseCardRating(chats, repository, siblingTarget)).toEqual(initialSibling);
          vi.setSystemTime(new Date(+evening + 11 * 60_000));
          expect(await pulseCardRating(chats, repository, siblingTarget)).toBeNull();
          vi.setSystemTime(evening);
          expect(await pulseCardRating(chats, repository, siblingTarget)).toEqual(initialSibling);
          if (!withdraw) throw new Error('Missing saved Calendar withdrawal operation');
          await withdraw();
          expect(await pulseCardRating(chats, repository, siblingTarget)).toBeNull();
          expect(await readPublicationMetrics()).toEqual(metrics);
          expect(providerReads).toBe(providerReadsBefore);
          expect(await state.readFresh(eveningTask, combinedKey)).toEqual(eveningSaved);
          const output = process.env.ASSISTANT_D5_EVIDENCE_DIR;
          if (output)
            await writeFile(
              join(
                output,
                `firestore-${combinedKey ? 'combined' : 'standalone'}-weather-feedback.json`,
              ),
              JSON.stringify({ messageId, taskId: eveningTask, cardIds, result, metrics }, null, 2),
            );
          return;
        }

        if (eveningChange) {
          if (!eveningSaved) throw new Error('Missing combined evening publication');
          expect(mutated).toBe(true);
          const earlyStart = new Date(+wake - HOUR);
          const earlyEnd = new Date(+earlyStart + HOUR / 4);
          const occurrence = createHash('sha256')
            .update(
              `ical:synthetic-already-started@example.test\0bounds:instant:${earlyStart.toISOString()}\0instant:${earlyEnd.toISOString()}`,
            )
            .digest('hex');
          const retained = scenario === 'evening event moved before publication';
          const weatherCards = (eveningSaved.parts as Array<{ data?: BriefingCard }>).filter(
            ({ data }) => data?.sections?.some(({ title }) => title === 'Weather impact tomorrow'),
          );
          expect(weatherCards).toHaveLength(retained ? 1 : 0);
          if (retained)
            expect(weatherCards[0]?.data?.sections).toEqual([
              expect.objectContaining({
                title: 'Weather impact tomorrow',
                items: [
                  expect.objectContaining({
                    title: 'Outdoor practice before the morning slot',
                    detail: expect.stringContaining(venue),
                    weatherImpact: expect.objectContaining({
                      occurrence,
                      phase: 'evening',
                      model: 'ukmo_global_ensemble_20km',
                      intervalStart: '2026-11-20T12:30:00.000Z',
                      intervalEnd: '2026-11-20T13:30:00.000Z',
                      rainyMembers: 11,
                      memberCount: 18,
                      thresholdPercent: 60,
                    }),
                  }),
                ],
              }),
            ]);
          const weatherReceipts = async () =>
            state.store
              ? (
                  await state.store
                    .collection('proactiveMoments')
                    .where('kind', '==', 'weather-impact')
                    .get()
                ).docs.map((doc) => doc.get('momentKey'))
              : (
                  await state.db
                    .select({ key: proactiveMoments.momentKey })
                    .from(proactiveMoments)
                    .where(eq(proactiveMoments.kind, 'weather-impact'))
                ).map(({ key }) => key);
          const expected = retained ? [`weather-impact:evening:2026-11-20:${occurrence}`] : [];
          expect(await weatherReceipts()).toEqual(expected);
          const store = state.store;
          if (store) {
            const asOf = new Date(Date.now() + 1);
            const eveningActivity = (await readFirestoreEveningActivity(store, agentId, asOf)).find(
              ({ targetDay }) => targetDay === '2026-11-20',
            );
            const observedWeather = eveningActivity?.counts.find(
              ({ kind }) => kind === 'weather-impact',
            );
            if (eveningAppend) {
              expect(observedWeather).toEqual({
                kind: 'weather-impact',
                produced: 2,
                sectionLimitHeld: 0,
                sourceChangedHeld: 2,
              });
            } else if (retained) {
              expect(observedWeather).toEqual({
                kind: 'weather-impact',
                produced: 1,
                sectionLimitHeld: 0,
                sourceChangedHeld: 0,
              });
            } else {
              expect(observedWeather).toBeUndefined();
            }
            const readWeather = async () => {
              const [claims, publications] = await Promise.all([
                firestoreSavedPulseDeliveryClaims(store)(agentId, asOf),
                firestoreBriefingCostPublications(store)(agentId, asOf),
              ]);
              const activity = await savedPulseDeliveriesView(
                async () => [...claims, ...savedScheduledPublicationClaims(publications)],
                agentId,
                asOf,
              );
              const costs = proactivePublishingCostsView([], publications);
              return {
                publication: publications.find(({ messageId }) => messageId === combinedKey),
                delivery: activity.byKind.find(({ label }) => label === 'Weather impact'),
                cost: costs.byKind.find(({ label }) => label === 'Weather impact'),
                eveningCost: costs.evening,
              };
            };
            const verified = await readWeather();
            expect(verified.publication).toMatchObject({
              kind: 'evening-look-ahead',
              taskId: eveningTask,
              messageId: combinedKey,
            });
            if (retained) {
              expect(verified.delivery).toEqual({
                label: 'Weather impact',
                delivered: 1,
                recordOnly: 0,
              });
              expect(verified.cost).toEqual({
                label: 'Weather impact',
                saved: 1,
                shared: 1,
                unknown: 0,
              });
              expect(verified.eveningCost).toMatchObject({ saved: 1, known: 1, provenZero: 1 });

              const [key] = expected;
              if (!key || !combinedKey) throw new Error('Missing exact evening weather receipt');
              const receipt = store.doc(
                'proactiveMoments',
                proactiveMomentDocumentId(agentId, key),
              );
              const message = store.doc('messages', combinedKey);
              const original = (await message.get()).data();
              if (!original) throw new Error('Missing saved combined message');
              const createdAt = decodeRecord<Date>(original.createdAt);
              const decoyId = randomUUID();
              const decoy = store.doc('messages', decoyId);
              await decoy.set({ ...original, id: decoyId });
              await message.update({ hiddenAt: createdAt });
              expect(await readWeather()).toMatchObject({
                delivery: { delivered: 0, recordOnly: 1 },
                cost: undefined,
              });
              await decoy.delete();
              await message.update({ hiddenAt: null });
              await receipt.update({ deliveredAt: new Date(+createdAt - 1) });
              expect(await readWeather()).toMatchObject({
                delivery: { delivered: 0, recordOnly: 1 },
                cost: undefined,
                eveningCost: { saved: 1, known: 1, provenZero: 1 },
              });
              await receipt.update({ deliveredAt: createdAt });
              expect(await readWeather()).toEqual(verified);
            } else {
              expect(verified.delivery).toBeUndefined();
              expect(verified.cost).toBeUndefined();
            }
          }
          expect(JSON.stringify(eveningSaved.parts)).not.toContain(ADDRESS);
          expect(await runDueSchedules(repo, DISPLAY_ZONE, { now: new Date() })).toEqual([]);
          expect(await state.readFresh(eveningTask, combinedKey)).toEqual(eveningSaved);
          expect(await weatherReceipts()).toEqual(expected);
          const output = process.env.ASSISTANT_D5_EVIDENCE_DIR;
          if (output)
            await writeFile(
              join(output, `${driver}-${scenario.replaceAll(' ', '-')}.json`),
              JSON.stringify({ driver, scenario, eveningTask, eveningSaved, receipts: expected }),
            );
          return;
        }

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
        if (scenario === 'wake' || scenario === 'ranked wake') {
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
        if (morningAppend) {
          const writer = vi.mocked(postOwnerNoticeWithDecisionFence);
          const save = writer.getMockImplementation();
          if (!save) throw new Error('Missing normal notice writer');
          writer.mockImplementationOnce(async (store, input) => {
            const weather = input.morningWeather;
            if (!weather) throw new Error('Missing projected morning weather');
            expect(weather.evidence).toEqual([
              expect.objectContaining({ venueId: venueIdentity?.id, eventStartsAt: target }),
            ]);
            await removeVenue();
            const result = await save(store, input);
            expect(result).toMatchObject({
              status: 'stale',
              inactiveWeatherOccurrences: weather.occurrences,
            });
            return result;
          });
        }
        const morningRun = await executeTask(synthetic, morningTask);
        expect(morningRun, morningRun.detail).toMatchObject({ outcome: 'done' });
        const morningSaved = await state.readFresh(morningTask);
        const activity = savedMorningStackActivity(morningSaved?.parts, morningTask);
        if (morningAppend || scenario === 'invoice withdrawn') {
          expect(
            activity?.filter((row) => row.kind !== 'news-digest' && row.publicationHeld),
          ).toStrictEqual([
            {
              kind: morningAppend ? 'weather-impact' : 'bill-due',
              produced: 1,
              capacityHeld: 0,
              scoreHeld: 0,
              publicationHeld: 1,
            },
          ]);
          if (morningAppend)
            expect(activity).toContainEqual({
              kind: 'bill-due',
              produced: 1,
              capacityHeld: 0,
              scoreHeld: 0,
            });
        }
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
            data?: { kind: string; id?: string; title?: string };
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
          scenario === 'invoice withdrawn' ||
          rankedMorning
        ) {
          const evidence = (item: unknown) =>
            (item as { weatherImpact: { occurrence: string } }).weatherImpact;
          if (rankedMorning) {
            expect(ranked).toHaveLength(7);
            expect(rankedLeadPrompts.length).toBeGreaterThan(0);
            for (const prompt of rankedLeadPrompts)
              expect(prompt).not.toMatch(/chance of rain|Check the organizer/);
            expect(morningItems).toHaveLength(0);
            const weatherCards = ranked.filter(({ id }) =>
              id?.startsWith('weather-impact:morning:'),
            );
            if (morningAppend) {
              expect(weatherCards).toEqual([]);
              expect(ranked).toContainEqual(expect.objectContaining({ title: qualifyingTitle }));
            } else {
              const occurrence = evidence(eveningImpact).occurrence;
              expect(weatherCards).toEqual([
                expect.objectContaining({
                  id: `weather-impact:morning:2026-11-20:${occurrence}`,
                  title: qualifyingTitle,
                  weatherImpact: expect.objectContaining({
                    phase: 'morning',
                    rainyMembers: 11,
                    occurrence,
                  }),
                }),
              ]);
              expect(ranked.filter(({ title }) => title === qualifyingTitle)).toEqual(weatherCards);
            }
            expect(ranked).toContainEqual(
              expect.objectContaining({ title: 'Independent appointment' }),
            );
          } else {
            expect(morningItems).toHaveLength(1);
            expect(morningItems[0]).toMatchObject({
              title: qualifyingTitle,
              weatherImpact: { phase: 'morning', rainyMembers: 11 },
            });
            expect(evidence(morningItems[0]).occurrence).toBe(evidence(eveningImpact).occurrence);
          }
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
            if (job === 'briefing.compose' && (morningAppend || scenario === 'invoice withdrawn'))
              expect(replay.morningStackActivity).toStrictEqual(activity);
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
