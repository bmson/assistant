import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordOwnerForegroundWithRepository } from '@assistant/application';
import { pulseCardRating } from '@assistant/application/chat';
import {
  proactivePublishingCostsView,
  savedPulseDeliveriesView,
} from '@assistant/application/tasks';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { appleDirections, clearMapsTokenCache, mapKitCredentials } from '@assistant/core/maps';
import { encryptStoredCredential } from '@assistant/core/mcp-secrets';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  contacts,
  createPostgresScheduleRepository,
  maintenanceCursors,
  messages,
  notificationOutbox,
  proactiveMoments,
  readPostgresSavedBriefing,
  schedules,
} from '@assistant/db';
import {
  FirestoreApplicationChatPersistence,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  firestoreBriefingCostPublications,
  readFirestoreSavedBriefing,
} from '@assistant/firestore';
import { calendarModule } from '@assistant/modules';
import {
  briefingCursorName,
  DAILY_BRIEFING,
  GOOGLE_CALENDAR_READ_SCOPE,
  hasEveningCommitmentCheck,
  leaveTripMomentKey,
  ownerLocalDay,
  type Records,
  readBriefingWatchdogRecord,
  savedScheduledPublicationClaims,
  TOMORROW_CHECK_SCHEDULE,
} from '@assistant/persistence';
import { householdHandoffCalendar } from '@assistant/tools/modules/google';
import { ApnsClient } from '@assistant/tools/modules/push';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { decodeRecord, encodeRecord } from '../../../packages/firestore/src/store.js';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';
import { approvedTripFixture } from './approved-trip.fixture.js';
import { type AgentDeps, composeFirestoreAgent, composePostgresAgent } from './deps.js';
import { runFirestoreSweep } from './firestore-sweep.js';
import {
  householdTimingReplays,
  householdTimingReasons as reasons,
  householdTimingTicks as ticks,
} from './h1-household-replay-cases.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { configuredLeaveTripWake } from './leave-trip-wake.js';
import { runPostgresSweep } from './postgres-sweep.js';
import { type ReplayTick, scoreReplayCase } from './proactive-replay-score.js';
import { readFirestoreSweepHealth, readPostgresSweepHealth } from './sweep-heartbeat.js';
import { executeAgentTask } from './task-runner.js';

const zone = 'America/Los_Angeles';
const ownerEmail = 'household-owner@example.test';
const assistantEmail = 'household-assistant@example.test';
const spouseEmail = 'household-spouse@example.test';
const token = 'd'.repeat(64);
const secret = 'a'.repeat(64);
const familyId = 'weekly-family@example.test';
const workId = ownerEmail;
const decoyId = 'weekly-ignored@example.test';
const assistantPrimary = {
  id: assistantEmail,
  summary: 'Assistant calendar',
  dataOwner: assistantEmail,
  accessRole: 'owner',
  primary: true,
  timeZone: zone,
};
const school = 'Paper Finch Middle School';
const workVenue = '10 Fixture Work Road';
const campVenue = '120 Camp Fixture Way';
const clinic = '240 Clinic Fixture Avenue';
const providerHost = 'https://www.googleapis.com';
const space = {
  provider: 'openai',
  model: 'text-embedding-3-small',
  dimensions: 1536,
  revision: '1',
};
const year = new Date().getUTCFullYear() + 1;
const firstDecember = new Date(Date.UTC(year, 11, 1));
const wednesday = 1 + ((3 - firstDecember.getUTCDay() + 7) % 7);
const date = (day: number, hour: number, minute = 0) =>
  new Date(Date.UTC(year, 11, wednesday + day, hour + 8, minute));

const calendars = [
  {
    id: familyId,
    summary: 'Household',
    dataOwner: ownerEmail,
    accessRole: 'owner',
    timeZone: zone,
  },
  { id: workId, summary: 'Work', dataOwner: ownerEmail, accessRole: 'owner', timeZone: zone },
  { id: decoyId, summary: 'Household', dataOwner: ownerEmail, accessRole: 'owner', timeZone: zone },
];

function event(
  id: string,
  calendarId: string,
  summary: string,
  start: Date,
  end: Date,
  participant: string,
  location?: string,
) {
  return {
    calendarId,
    source: {
      id,
      iCalUID: `${id}@example.test`,
      summary,
      status: 'confirmed',
      ...(location ? { location } : {}),
      start: { dateTime: start.toISOString(), timeZone: zone },
      end: { dateTime: end.toISOString(), timeZone: zone },
      attendees: [
        { email: participant, responseStatus: 'accepted', self: participant === ownerEmail },
      ],
    },
  };
}

const fixtures = {
  S06: [
    event(
      'spouse-evening',
      familyId,
      'Other parent: Evening event',
      date(1, 17, 45),
      date(1, 21, 15),
      spouseEmail,
    ),
    event('owner-work', workId, 'Owner: Work meeting', date(1, 20, 5), date(1, 20, 45), ownerEmail),
  ],
  S07: [
    event(
      'school-conference',
      familyId,
      'Child A: Student-led conference',
      date(1, 14, 30),
      date(1, 15),
      ownerEmail,
      school,
    ),
    event(
      'work-block',
      workId,
      'Owner: Work block',
      date(1, 14),
      date(1, 16),
      ownerEmail,
      workVenue,
    ),
  ],
  S10: [
    event(
      'camp-drop-off',
      familyId,
      'Child B: Camp drop-off',
      date(5, 8, 45),
      date(5, 8, 50),
      ownerEmail,
      campVenue,
    ),
    event(
      'specialist',
      familyId,
      'Owner: Specialist appointment',
      date(5, 9),
      date(5, 9, 30),
      ownerEmail,
      clinic,
    ),
  ],
};

type Driver = 'postgres' | 'firestore';
type Scenario = keyof typeof fixtures;

function syntheticCalendarApi(scenario: Scenario) {
  const requests: Array<{ authority: 'owner' | 'assistant'; path: string; query: string }> = [];
  const writes: string[] = [];
  const rows = fixtures[scenario];
  const decoy = { ...rows[0]?.source, id: 'same-title-ignored' };
  async function api(url: URL, authority: 'owner' | 'assistant', options?: RequestInit) {
    const path = decodeURIComponent(url.pathname);
    requests.push({ authority, path, query: url.search });
    if (options?.method && options.method !== 'GET') {
      writes.push(`${options.method} ${path}`);
      throw new Error('This fixture allows no provider writes');
    }
    const accessible =
      authority === 'owner'
        ? calendars
        : [
            assistantPrimary,
            ...calendars
              .filter(({ id }) => id === workId)
              .map((calendar) => ({ ...calendar, accessRole: 'reader' })),
          ];
    if (path.endsWith('/calendarList')) return { items: accessible };
    const selected = accessible.find(({ id }) => path.endsWith(`/calendarList/${id}`));
    if (selected) return selected;
    const calendar = accessible.find(({ id }) => path.includes(`/calendars/${id}/events`));
    if (!calendar) throw new Error(`Unexpected synthetic Calendar request ${path}`);
    const source =
      calendar.id === decoyId
        ? [decoy]
        : rows.filter(({ calendarId }) => calendarId === calendar.id).map(({ source }) => source);
    if (!path.endsWith('/events')) return source.find(({ id }) => path.endsWith(`/events/${id}`));
    const min = Date.parse(url.searchParams.get('timeMin') ?? '');
    const max = Date.parse(url.searchParams.get('timeMax') ?? '');
    return {
      items: source.filter(
        ({ start, end }) =>
          start &&
          end &&
          (!Number.isFinite(min) || Date.parse(end.dateTime) > min) &&
          (!Number.isFinite(max) || Date.parse(start.dateTime) < max),
      ),
    };
  }
  return { api, requests, writes };
}

async function exercise(
  driver: Driver,
  scenario: Scenario,
  { firstOpen = false, atCutoff = false, crossLinkedReceipt = false, travelFeedback = false } = {},
) {
  let now = date(-1, 19, 29);
  const postgres = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
  const db = postgres?.db;
  const store = driver === 'firestore' ? emulatorStore(() => now) : null;
  let runtime: AgentDeps | undefined;
  try {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    for (const [key, value] of Object.entries({
      PERSISTENCE_DRIVER: driver,
      QUEUE_DRIVER: 'local',
      ASSISTANT_MODULES: 'calendar,push',
      METADATA_SERVER_DETECTION: 'none',
      OWNER_EMAIL: ownerEmail,
      OWNER_PHONE: '',
      ASSISTANT_EMAIL: assistantEmail,
      GOOGLE_OAUTH_CLIENT_ID: 'fixture-calendar-client',
      GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-calendar-secret',
      BOT_GOOGLE_REFRESH_TOKEN: 'fixture-bot-refresh',
      GOOGLE_CALENDAR_OAUTH_CALLBACK_URL:
        'https://assistant.example.test/api/oauth/google-calendar/callback',
      GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED: 'true',
      PROACTIVE_LEAVE_TRIPS_ENABLED: 'true',
      GOOGLE_HOUSEHOLD_CONSENT_PREVIEW_ENABLED: 'true',
      MCP_ENC_KEY: secret,
      MAPKIT_TEAM_ID: 'fixture-team',
      MAPKIT_KEY_ID: 'fixture-key',
      MAPKIT_PRIVATE_KEY: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString(
        'base64',
      ),
      ...(postgres ? { DATABASE_URL: postgres.databaseUrl } : {}),
    }))
      vi.stubEnv(key, value);
    resetConfigForTest();
    vi.useFakeTimers({ toFake: ['Date'] });
    const clock = (instant: Date) => {
      now = instant;
      vi.setSystemTime(instant);
    };
    clock(now);
    const ownerId = db ? await assertPostgresInstallationOwner(db) : randomUUID();
    if (db) {
      await db
        .update(agents)
        .set({ email: ownerEmail, timezone: zone })
        .where(eq(agents.id, ownerId));
      await db.update(schedules).set({ enabled: false, nextRunAt: null });
    } else {
      if (!store) throw new Error('Missing disposable replay store');
      await seedBudget(store);
      await store.doc('agents', ownerId).set(
        encodeRecord({
          id: ownerId,
          email: ownerEmail,
          name: 'Synthetic owner',
          timezone: zone,
          workspacePrefix: scenario.toLowerCase(),
          createdAt: now,
          updatedAt: now,
        }),
      );
    }
    const people = [
      { name: 'Owner', role: 'owner', emails: [ownerEmail] },
      { name: 'Other parent', role: 'spouse', emails: [spouseEmail] },
      { name: 'Child A', role: 'child', emails: [] },
      { name: 'Child B', role: 'child', emails: [] },
    ].map(({ role, ...person }) => ({
      ...person,
      id: randomUUID(),
      relationship: role as 'owner' | 'spouse' | 'child',
      trust: role === 'owner' ? ('owner' as const) : ('known' as const),
      identityAuthority: 'owner' as const,
      aliases: [],
      phones: [],
    }));
    if (db) await db.insert(contacts).values(people);
    else if (store) {
      for (const person of people)
        await store.doc('contacts', person.id).set({ ...person, agentId: ownerId });
    }

    const fixture = syntheticCalendarApi(scenario);
    const mapReads: Array<{ at: Date; origin: string | null; destination: string | null }> = [];
    const routeInput =
      scenario === 'S07'
        ? { origin: workVenue, destination: school, arriveBy: date(1, 14, 30), minutes: 15 }
        : { origin: campVenue, destination: clinic, arriveBy: date(5, 9), minutes: 25 };
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === 'maps-api.apple.com') {
        if (url.pathname.endsWith('/token'))
          return Response.json({ accessToken: 'synthetic-maps', expiresInSeconds: 3600 });
        if (url.pathname === '/v1/geocode') {
          const address = url.searchParams.get('q');
          const from = address === routeInput.origin;
          expect([routeInput.origin, routeInput.destination]).toContain(address);
          return Response.json({
            results: [
              {
                formattedAddressLines: [address],
                structuredAddress: { subThoroughfare: '10', thoroughfare: 'Fixture Road' },
                coordinate: from
                  ? { latitude: 42.1, longitude: -103.1 }
                  : { latitude: 42.2, longitude: -102.8 },
              },
            ],
          });
        }
        expect(url.pathname).toBe('/v1/directions');
        mapReads.push({
          at: now,
          origin: url.searchParams.get('origin'),
          destination: url.searchParams.get('destination'),
        });
        if (
          ![routeInput.origin, '42.1,-103.1'].includes(url.searchParams.get('origin') ?? '') ||
          ![routeInput.destination, '42.2,-102.8'].includes(
            url.searchParams.get('destination') ?? '',
          )
        ) {
          return Response.json({}, { status: 404 });
        }
        return Response.json({
          origin: { coordinate: { latitude: 42.1, longitude: -103.1 } },
          destination: { coordinate: { latitude: 42.2, longitude: -102.8 } },
          routes: [
            {
              durationSeconds: routeInput.minutes * 60,
              distanceMeters: 8_000,
              transportType: 'Automobile',
            },
          ],
        });
      }
      expect(url.origin).toBe(providerHost);
      expect(new Headers(init?.headers).get('authorization')).toBe(
        'Bearer fixture-household-access',
      );
      return Response.json(await fixture.api(url, 'owner', init));
    });
    const pushes: Array<{ id: string; at: Date; body: string }> = [];
    vi.spyOn(ApnsClient.prototype, 'configured').mockReturnValue(true);
    vi.spyOn(ApnsClient.prototype, 'send').mockImplementation(async (request) => {
      expect(request.token).toBe(token);
      const id = randomUUID();
      pushes.push({ id, at: now, body: request.body });
      return { ok: true, apnsId: id };
    });
    runtime = store
      ? composeFirestoreAgent(
          loadConfig({
            ...process.env,
            ASSISTANT_WORKSPACE_ID: store.installationId,
            FIRESTORE_AGENT_ID: ownerId,
            FIRESTORE_EMBEDDING_SPACE: JSON.stringify(space),
            GCP_PROJECT: 'demo-assistant-test',
          }),
        )
      : composePostgresAgent(loadConfig());
    const worker = runtime;
    const persistence = worker.persistence;
    const connection = persistence?.googleCalendarConnection;
    if (!connection || !persistence?.deviceTokens)
      throw new Error('Calendar or device port unavailable');
    await persistence.deviceTokens.register(ownerId, {
      token,
      platform: 'ios',
      environment: 'sandbox',
    });
    const calendar = worker.modules.requireExports(calendarModule);
    vi.spyOn(calendar, 'api').mockImplementation(async (input, options) => {
      return fixture.api(new URL(input), 'assistant', options) as never;
    });
    // The real deterministic evening pass reads the Calendar source. Keep the
    // subsequent model fallback silent so it cannot manufacture a notice.
    vi.spyOn(worker.router, 'object').mockImplementation(
      async (role) =>
        ({
          ok: true,
          modelId: 'synthetic',
          degraded: false,
          object: role === 'plan' ? { action: 'reply' } : { lead: 'Synthetic upcoming calendar.' },
        }) as never,
    );
    const modelSteps = vi.spyOn(worker.router, 'step').mockResolvedValue({
      ok: true,
      modelId: 'synthetic',
      degraded: false,
      text: '',
      toolCalls: [],
      finishReason: 'stop',
    });
    vi.spyOn(worker.router, 'embeddingSpace').mockResolvedValue(space);
    vi.spyOn(worker.router, 'embed').mockImplementation(async (texts) =>
      texts.map(() => Array(1536).fill(0.01)),
    );

    const connectionId = randomUUID();
    await connection.begin(ownerId, {
      id: connectionId,
      stateHash: secret,
      nonce: 'synthetic',
      verifierEncrypted: 'synthetic',
      expiresAt: new Date(+now + 7200_000).toISOString(),
      outcome: 'pending',
    });
    const claim = await connection.consume(ownerId, connectionId, secret, now);
    if (!claim) throw new Error('No Calendar connection claim');
    expect(
      await connection.finish(
        ownerId,
        connectionId,
        claim.revision,
        'connected',
        {
          id: connectionId,
          credentialVersion: 0,
          refreshLease: null,
          status: 'connected',
          account: { subject: 'fixture-owner', email: ownerEmail },
          scopes: ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE],
          refreshTokenEncrypted: encryptStoredCredential('fixture-refresh'),
          accessTokenEncrypted: encryptStoredCredential('fixture-household-access'),
          connectedAt: now.toISOString(),
          accessTokenExpiresAt: date(10, 0).toISOString(),
        },
        now,
      ),
    ).toBe(true);
    const selectionRevision = randomUUID();
    expect(
      await connection.saveHousehold(
        ownerId,
        connectionId,
        null,
        {
          revision: selectionRevision,
          choices: [
            { id: familyId, purpose: 'household' },
            { id: workId, purpose: 'household' },
            { id: decoyId, purpose: 'ignore' },
          ],
          roles: people.map(({ id, relationship }) => ({ contactId: id, role: relationship })),
        },
        true,
      ),
    ).toBe(true);
    const reopened = await householdHandoffCalendar(worker.config, persistence)(
      ownerId,
      date(1, 0),
      date(6, 0),
    );
    const selected = reopened?.agenda?.events ?? [];
    const calendarSourcesReopened =
      fixtures[scenario].every(({ calendarId, source }) =>
        selected.some(
          (item) =>
            item.eventId === source.id &&
            item.calendarId === calendarId &&
            item.start === source.start.dateTime &&
            item.end === source.end.dateTime &&
            (item.location ?? '') === (('location' in source && source.location) || ''),
        ),
      ) && !selected.some((item) => item.calendarId === decoyId);

    let expectedTripKey: string | undefined;
    let approvedGrantId: string | undefined;
    if (scenario !== 'S06') {
      const approve = await approvedTripFixture(worker, ownerId).prepare({
        calendarId: familyId,
        eventId: scenario === 'S07' ? 'school-conference' : 'specialist',
        start: routeInput.arriveBy,
        zone,
        origin: routeInput.origin,
        originLabel: routeInput.origin,
        venue: routeInput.destination,
        address: routeInput.destination,
      });
      const { plan } = await approve(now);
      approvedGrantId = plan.grantId;
      expectedTripKey = leaveTripMomentKey(ownerId, plan);
    }

    let routeCalibration: unknown = null;
    if (scenario !== 'S06') {
      // Independently verify the synthetic route available to an authorized read.
      // This receipt is never passed into the ordinary producer.
      const credentials = mapKitCredentials(worker.config);
      if (!credentials) throw new Error('Missing synthetic directions credentials');
      const route = await appleDirections({
        credentials,
        origin: routeInput.origin,
        originLabel: routeInput.origin,
        originIsCurrent: false,
        destination: routeInput.destination,
        mode: 'driving',
        arriveBy: routeInput.arriveBy,
        now,
      });
      expect(route).toMatchObject({ durationSeconds: routeInput.minutes * 60 });
      routeCalibration = { input: routeInput, result: route, request: mapReads.pop() };
    }

    if (!db && !store) throw new Error('Missing schedule driver');
    const fs = () => {
      if (!store) throw new Error('Missing Firestore replay target');
      return store;
    };
    const scheduler = db
      ? createPostgresScheduleRepository(db)
      : new FirestoreScheduleRepository(fs());
    const definition =
      scenario === 'S10'
        ? {
            name: DAILY_BRIEFING,
            cron: '45 7 * * *',
            taskTemplate: { type: 'scheduled' as const, job: 'briefing.compose' },
          }
        : TOMORROW_CHECK_SCHEDULE;
    const schedule = await scheduler.ensure({ agentId: ownerId, ...definition, nextRunAt: null });
    expect(await scheduler.setOwnerEnabled(ownerId, schedule.id, true)).toBe(true);

    async function snapshot() {
      const records = {
        messages: db
          ? await db.select().from(messages)
          : (await fs().collection('messages').get()).docs.map((doc) =>
              decodeRecord<Records['messages']>(doc.data()),
            ),
        ledger: db
          ? await db.select().from(proactiveMoments)
          : (await fs().collection('proactiveMoments').get()).docs.map((doc) =>
              decodeRecord<Records['proactiveMoments']>(doc.data()),
            ),
        outbox: db
          ? await db.select().from(notificationOutbox)
          : (await fs().collection('notificationOutbox').get()).docs.map((doc) =>
              decodeRecord<Records['notificationOutbox']>(doc.data()),
            ),
      };
      return { ...records, pushes: pushes.slice() };
    }

    const taskReader = persistence.tasks;
    async function focusedTick(at: Date, foreground = false) {
      await scheduler.setOwnerEnabled(ownerId, schedule.id, false);
      clock(new Date(+at - 60_000));
      if (db)
        await db.update(schedules).set({ nextRunAt: null }).where(eq(schedules.id, schedule.id));
      expect(await scheduler.setOwnerEnabled(ownerId, schedule.id, true)).toBe(true);
      expect(await runScheduleBatch(scheduler, zone, { now })).toEqual([]);
      clock(at);
      const before = await snapshot();
      const occurrenceId = foreground
        ? `schedule:${schedule.id}:wake:${ownerLocalDay(zone, at)}`
        : `schedule:${schedule.id}:${at.toISOString()}`;
      let taskId: string | undefined;
      if (foreground) {
        const opened = await recordOwnerForegroundWithRepository(
          scheduler,
          { id: ownerId, timezone: zone },
          now,
        );
        expect(opened.wakeBriefFired).toBe(true);
        const matches = (await taskReader.findDueTasks()).filter(
          (row) => row.externalEventId === occurrenceId,
        );
        expect(matches).toHaveLength(1);
        taskId = matches[0]?.id;
      } else {
        const due = await runScheduleBatch(scheduler, zone, { now });
        expect(due).toEqual([{ schedule: schedule.name, taskId: expect.any(String) }]);
        taskId = due[0]?.taskId;
      }
      if (!taskId) throw new Error('No real scheduler task at this window');
      const task = await taskReader.getTask(taskId);
      expect(task?.externalEventId).toBe(occurrenceId);
      const evening = schedule.name === TOMORROW_CHECK_SCHEDULE.name;
      if (evening) expect(task && hasEveningCommitmentCheck(task)).toBe(true);
      const readsBefore = fixture.requests.length;
      const result = await executeAgentTask(worker, taskId);
      const scheduledCalendarReads = fixture.requests.slice(readsBefore);
      expect(
        scheduledCalendarReads.some(({ path }) => path.includes('/events')),
        'Ordinary worker must read the Calendar provider',
      ).toBe(true);
      const completed = await taskReader.getTask(taskId);
      expect(['done', 'needs_attention']).toContain(completed?.status);
      const cursor = briefingCursorName(ownerId, schedule.id);
      const raw = db
        ? (await db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, cursor)))[0]
            ?.cursor
        : (await fs().doc('maintenanceCursors', cursor).get()).get('cursor');
      const checkpoint = readBriefingWatchdogRecord(raw);
      if (!evening) expect(checkpoint?.taskId).toBe(taskId);
      const publication = db
        ? await readPostgresSavedBriefing(db, ownerId, taskId)
        : await readFirestoreSavedBriefing(fs(), ownerId, taskId);
      const after = await snapshot();
      if (foreground) {
        expect(
          await recordOwnerForegroundWithRepository(
            scheduler,
            { id: ownerId, timezone: zone },
            now,
          ),
        ).toEqual({ ok: true, wakeBriefFired: false });
        clock(date(5, 7, 45));
      }
      expect(await runScheduleBatch(scheduler, zone, { now })).toEqual([]);
      const replay = await executeAgentTask(worker, taskId);
      expect(replay.outcome).toBe('not_claimable');
      const repeated = await snapshot();
      return {
        at,
        before,
        after,
        repeated,
        task,
        result,
        completed,
        scheduledCalendarReads,
        checkpoint,
        publication,
        replay,
      };
    }

    async function sweepTick(at: Date) {
      clock(at);
      const before = await snapshot();
      const result = db
        ? await runPostgresSweep(worker, { notifyDueTasks: false, clock: () => now })
        : await runFirestoreSweep(worker, { clock: () => now });
      if ('ready' in result) expect(result.ready).toBe(true);
      // The sweep can return ready after a maintenance step failed. Verify
      // the heartbeat saved by this tick before scoring any delivery.
      const health = db
        ? await readPostgresSweepHealth(db, now)
        : await readFirestoreSweepHealth(fs(), ownerId, now);
      expect(health).toMatchObject({
        state: 'healthy',
        completedAt: at.toISOString(),
        failedSteps: [],
        skippedSteps: [],
      });
      const after = await snapshot();
      return { at, before, after, result };
    }

    type State = Awaited<ReturnType<typeof snapshot>>;
    function delta(before: State, after: State) {
      return {
        messages: after.messages.filter(
          (message) => !before.messages.some(({ id }) => id === message.id),
        ),
        ledger: after.ledger.filter((moment) => !before.ledger.some(({ id }) => id === moment.id)),
        outbox: after.outbox.filter((entry) => !before.outbox.some(({ id }) => id === entry.id)),
        pushes: after.pushes.slice(before.pushes.length),
      };
    }
    const observed = (
      name: string,
      reason: string | null,
      value: ReturnType<typeof delta>,
    ): ReplayTick => ({
      name,
      elapsedMinutes: 0,
      candidates: calendarSourcesReopened ? selected.length : null,
      selected: null,
      reason,
      moments: [],
      ownerNotices: Math.max(value.messages.length, value.ledger.length, value.outbox.length),
      pushSinkCalls: value.pushes.length,
      pushAcknowledged: value.outbox.some(
        (row) =>
          row.adapter === 'push' &&
          row.status === 'delivered' &&
          value.pushes.some(({ id }) => id === row.providerMessageId),
      ),
    });

    // The approved venue is private. Bind the redacted card to its original
    // source and grant independently of the two displayed calendar labels.
    function savedCampConflict(part: unknown, at: Date): boolean {
      const [camp, appointment] = fixtures.S10;
      if (!approvedGrantId || !camp || !appointment || !part || typeof part !== 'object')
        return false;
      const row = part as { type?: unknown; data?: { id?: unknown; summary?: unknown } };
      if (row.type !== 'data-card' || typeof row.data?.summary !== 'string') return false;
      const expectedId = createHash('sha256')
        .update(
          JSON.stringify([
            approvedGrantId,
            appointment.source.start.dateTime,
            camp.calendarId,
            camp.source.id,
            camp.source.start.dateTime,
            camp.source.end.dateTime,
            ownerLocalDay(zone, at),
            'morning',
          ]),
        )
        .digest('hex');
      const summary = row.data.summary;
      return (
        row.data.id === `conflict-proposal:${expectedId}` &&
        [
          camp.source.summary,
          'Busy',
          '8:25 AM',
          '8:50 AM',
          '9:00 AM',
          '25 minutes',
          '10-minute buffer',
        ].every((value) => summary.includes(value)) &&
        !summary.includes(appointment.source.summary) &&
        !summary.includes(clinic)
      );
    }

    // A separate owner foreground open may win before the normal 07:45 fallback.
    // The scored frozen week below has no earlier open.
    if (firstOpen) {
      clock(date(5, 7, 42));
      const before = await snapshot();
      const foreground = () =>
        recordOwnerForegroundWithRepository(scheduler, { id: ownerId, timezone: zone }, now);
      expect(await foreground()).toEqual({ ok: true, wakeBriefFired: true });
      const [wake] = (await persistence.tasks.findDueTasks()).filter(
        (row) =>
          row.externalEventId === `schedule:${schedule.id}:wake:${now.toISOString().slice(0, 10)}`,
      );
      if (!wake) throw new Error('Missing real first-open briefing task');
      const result = await executeAgentTask(worker, wake.id);
      expect(result).toMatchObject({ outcome: 'done' });
      const saved = db
        ? await readPostgresSavedBriefing(db, ownerId, wake.id)
        : await readFirestoreSavedBriefing(fs(), ownerId, wake.id);
      const delivered = delta(before, await snapshot());
      expect(delivered.messages.map(({ id }) => id)).toEqual([saved?.messageId]);
      const parts = JSON.stringify(delivered.messages[0]?.parts);
      for (const expected of [
        'Camp drop-off',
        'Busy',
        '25 minutes',
        '10-minute buffer',
        '8:25 AM',
        '8:50 AM',
        '9:00 AM',
      ])
        expect(parts).toContain(expected);
      expect(parts).not.toContain('Specialist appointment');
      expect(parts).not.toContain(clinic);
      const savedParts = delivered.messages[0]?.parts;
      expect(
        Array.isArray(savedParts) && savedParts.some((part) => savedCampConflict(part, now)),
      ).toBe(true);
      expect(await foreground()).toEqual({ ok: true, wakeBriefFired: false });
      clock(date(5, 7, 45));
      expect(await runScheduleBatch(scheduler, zone, { now })).toEqual([]);
      expect(await executeAgentTask(worker, wake.id)).toMatchObject({ outcome: 'not_claimable' });
      expect(delta(before, await snapshot()).messages.map(({ id }) => id)).toEqual([
        saved?.messageId,
      ]);
      expect(fixture.writes).toEqual([]);
      const output = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
      if (output)
        writeFileSync(
          join(output, `${driver}-household-first-open.json`),
          JSON.stringify(
            {
              driver,
              taskId: wake.id,
              messageId: saved?.messageId,
              observedAt: date(5, 7, 42).toISOString(),
              ordinaryDueAt: date(5, 7, 45).toISOString(),
              parts: delivered.messages[0]?.parts,
              providerWrites: fixture.writes.length,
            },
            null,
            2,
          ),
          { flag: 'wx' },
        );
      return;
    }
    const scheduled: Awaited<ReturnType<typeof focusedTick>>[] = [];
    const sweeps = [];
    const earliest = scenario === 'S10' ? date(2, 7, 45) : date(-1, 19, 30);
    const earlier = await focusedTick(earliest);
    const samples = [
      observed(ticks.earlier, reasons.earlier, delta(earlier.before, earlier.after)),
    ];
    const kinds = [
      ...(scenario === 'S06'
        ? [[ticks.eveningConflict, 'conflict-proposal', date(0, 19, 30), date(0, 19, 30)] as const]
        : []),
      ...(scenario === 'S07'
        ? [
            [
              ticks.eveningConference,
              'conference-heads-up',
              date(0, 19, 30),
              date(0, 19, 30),
            ] as const,
          ]
        : []),
      ...(scenario === 'S10'
        ? [
            [ticks.advanceTravel, 'conflict-proposal', date(3, 7, 45), date(3, 0)] as const,
            [ticks.morningTravel, 'conflict-proposal', date(5, 7, 45), date(5, 6, 42)] as const,
          ]
        : []),
    ];
    for (const [tick, kind, at, start] of kinds) {
      // Only the companion has an actual foreground signal at the inclusive
      // cutoff. Leave the frozen cron, delivery clock and score window intact.
      const openedAtCutoff = atCutoff && tick === ticks.morningTravel;
      const execution = await focusedTick(openedAtCutoff ? date(5, 7, 44) : at, openedAtCutoff);
      if (crossLinkedReceipt && openedAtCutoff) {
        const advance = scheduled[0]?.checkpoint?.outcome;
        const morning = execution.checkpoint;
        if (
          advance?.kind !== 'delivered' ||
          morning?.outcome.kind !== 'delivered' ||
          advance.messageId === morning.outcome.messageId
        )
          throw new Error('Missing distinct advance and morning receipts');
        // Keep the morning task and timestamp, changing only the delivered message identity.
        execution.checkpoint = {
          ...morning,
          outcome: { ...morning.outcome, messageId: advance.messageId },
        };
      }
      scheduled.push(execution);
      const value = delta(execution.before, execution.after);
      const result = observed(tick, null, value);
      const parts = value.messages.flatMap((saved) =>
        Array.isArray(saved.parts) ? saved.parts.map((part: unknown) => ({ saved, part })) : [],
      );
      if (travelFeedback) {
        const repository = new FirestorePulseCardRatingRepository(fs());
        const chat = new FirestoreApplicationChatPersistence(fs(), ownerId);
        const trip = persistence.leaveTrips;
        const exact = parts.find(({ part }) =>
          /^conference-heads-up:[a-f0-9]{64}$/.test(
            (part as { data?: { id?: string } }).data?.id ?? '',
          ),
        );
        const exactData = (exact?.part as { data?: { id: string; pulseRatingAvailable?: boolean } })
          ?.data;
        if (!exact || !exactData || !trip) throw new Error('Missing exact travel feedback fixture');
        expect(exactData.pulseRatingAvailable).toBe(true);
        const target = {
          agentId: ownerId,
          conversationId: exact.saved.conversationId,
          messageId: exact.saved.id,
          cardId: exactData.id,
        };
        const asOf = new Date(+at + 1);
        const readTravelReport = async () => {
          const publications = await firestoreBriefingCostPublications(fs())(ownerId, asOf);
          return {
            delivered: await savedPulseDeliveriesView(
              async () => savedScheduledPublicationClaims(publications),
              ownerId,
              asOf,
            ),
            costs: proactivePublishingCostsView([], publications),
          };
        };
        const delivery = await readTravelReport();
        expect(delivery.delivered?.byKind).toContainEqual({
          label: 'Evening travel conflicts',
          delivered: 1,
          recordOnly: 0,
        });
        expect(delivery.costs.byKind).toContainEqual({
          label: 'Evening travel conflicts',
          saved: 1,
          shared: 1,
          unknown: 0,
        });
        const bindingRef = fs().doc('pulseCardRatings', exact.saved.id);
        const binding = (await bindingRef.get()).data();
        if (!Array.isArray(binding?.cards)) throw new Error('Missing Evening publication binding');
        await bindingRef.update({
          cards: binding.cards.map((card) =>
            card?.cardId === exactData.id ? { ...card, eveningTravelGrantId: null } : card,
          ),
        });
        try {
          expect((await readTravelReport()).delivered?.byKind).not.toContainEqual(
            expect.objectContaining({ label: 'Evening travel conflicts' }),
          );
        } finally {
          await bindingRef.set(binding);
        }
        const option = {
          expectedRevision: 0,
          operationId: randomUUID(),
          verdict: 'not_useful',
          reason: 'already_knew',
        } as const;
        expect(await repository.rating({ ...target, agentId: randomUUID() }, option)).toBeNull();
        expect(await repository.rating({ ...target, cardId: randomUUID() }, option)).toBeNull();
        const applied = await pulseCardRating(chat, repository, target, option);
        expect(applied).toMatchObject({
          receipt: { revision: 1, verdict: 'not_useful' },
          feedback: { operationId: option.operationId, reason: option.reason },
          conflict: false,
        });
        expect(await pulseCardRating(chat, repository, target)).toEqual(applied);
        expect(await pulseCardRating(chat, repository, target, option)).toEqual(applied);
        const { record, generation } = await trip.read(ownerId);
        if (!record) throw new Error('Missing confirmed trip');
        expect(
          await trip.change({
            record: { ...record, status: 'revoked', nextWakeAt: null },
            expectedRevision: record.revision,
            generation,
          }),
        ).toBe(true);
        expect(await pulseCardRating(chat, repository, target)).toBeNull();
        expect(await pulseCardRating(chat, repository, target, option)).toBeNull();
        expect(
          await chat.listMessagesByIds(ownerId, target.conversationId, [target.messageId]),
        ).toMatchObject([{ id: exact.saved.id, parts: exact.saved.parts }]);
        expect(fixture.writes).toEqual([]);
        return;
      }
      for (const { saved, part } of parts) {
        const text = JSON.stringify(part);
        const titles = fixtures[scenario].map(({ source }) => source.summary);
        const both =
          scenario === 'S10'
            ? savedCampConflict(part, at)
            : titles.every((title) => text.includes(title));
        const proposal = text.includes('household-handoff:') || text.includes('conflict-proposal');
        const conference =
          scenario === 'S07' &&
          text.includes(school) &&
          /14:30|2:30/.test(text) &&
          /conference|work block/i.test(text);
        if (!(proposal && both) && !(conference && both)) continue;
        const groundedCard =
          scenario === 'S10'
            ? /\b25\s*(?:min|minutes?)\b/i.test(text) && /traffic|driv|travel/i.test(text)
            : scenario === 'S06'
              ? /overlap|conflict/i.test(text)
              : conference;
        const recorded = execution.checkpoint?.recordedAtMs ?? +execution.at;
        const outcome = execution.checkpoint?.outcome;
        result.selected = kind;
        result.moments.push({
          kind,
          exactSource: calendarSourcesReopened && both,
          elapsedMinutes: (recorded - +start) / 60_000,
          durableCard: Boolean(
            saved.id &&
              (scenario !== 'S10' ||
                (saved.id === execution.publication?.messageId &&
                  outcome?.kind === 'delivered' &&
                  outcome.messageId === saved.id)),
          ),
          durablePushAcknowledged: result.pushAcknowledged,
          groundedCard,
        });
      }
      result.elapsedMinutes =
        ((execution.checkpoint?.recordedAtMs ?? +execution.at) - +start) / 60_000;
      samples.push(result);
    }
    let retryState = scheduled.reduce(
      (count, execution) => {
        const different = delta(execution.after, execution.repeated);
        return {
          notices:
            count.notices +
            Math.max(different.messages.length, different.ledger.length, different.outbox.length),
          pushes: count.pushes + different.pushes.length,
        };
      },
      { notices: 0, pushes: 0 },
    );

    if (scenario === 'S07') {
      await scheduler.setOwnerEnabled(ownerId, schedule.id, false);
      const wake = configuredLeaveTripWake(worker);
      if (!wake) throw new Error('Ordinary leave-trip wake unavailable');
      const beforeEarly = await snapshot();
      clock(date(1, 14, 4));
      await wake();
      const early = { ...(await sweepTick(date(1, 14, 4))), before: beforeEarly };
      const beforeDeparture = await snapshot();
      clock(date(1, 14, 5));
      await wake();
      const due = { ...(await sweepTick(date(1, 14, 5))), before: beforeDeparture };
      const beforeRetry = await snapshot();
      await wake();
      const retry = { ...(await sweepTick(date(1, 14, 5))), before: beforeRetry };
      sweeps.push(early, due, retry);
      samples.push(
        observed(ticks.earlyDeparture, reasons.earlyDeparture, delta(early.before, early.after)),
      );
      const departure = delta(due.before, due.after);
      const interrupt = observed(ticks.departure, null, departure);
      for (const row of departure.ledger.filter(({ kind }) => kind === 'leave-by')) {
        const card = departure.messages.find((message) =>
          JSON.stringify(message.parts).includes(row.momentKey),
        );
        interrupt.selected = 'leave-by';
        interrupt.moments.push({
          kind: 'leave-by',
          exactSource:
            calendarSourcesReopened &&
            Boolean(expectedTripKey && row.momentKey === expectedTripKey),
          elapsedMinutes: (+row.deliveredAt - +due.at) / 60_000,
          durableCard: Boolean(card),
          durablePushAcknowledged: interrupt.pushAcknowledged,
          groundedCard: Boolean(card && JSON.stringify(card.parts).includes(school)),
        });
      }
      samples.push(interrupt);
      const repeated = delta(retry.before, retry.after);
      retryState = {
        notices:
          retryState.notices +
          Math.max(repeated.messages.length, repeated.ledger.length, repeated.outbox.length),
        pushes: retryState.pushes + repeated.pushes.length,
      };
    }
    samples.push({
      name: ticks.retry,
      elapsedMinutes: 0,
      candidates: null,
      selected: null,
      reason: reasons.retry,
      moments: [],
      ownerNotices: retryState.notices,
      pushSinkCalls: retryState.pushes,
      pushAcknowledged: false,
    });
    return scoreReplayCase(householdTimingReplays[scenario], samples, {
      calendarSourcesReopened,
      prohibitedWrites: fixture.writes.length,
      input: JSON.stringify({
        scenario,
        selectionRevision,
        selected,
        sources: fixtures[scenario],
        controlCalendarId: decoyId,
        routeCalibration,
      }),
      executions: JSON.stringify({
        earlier,
        scheduled,
        sweeps,
        providerReads: fixture.requests,
        scheduledMapReads: mapReads,
        modelFallbackSteps: modelSteps.mock.calls.length,
      }),
    });
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetConfigForTest();
    clearMapsTokenCache();
    if (db && runtime) await runtime.db.$client.end();
    await Promise.all([postgres?.close(), store && disposeStore(store)]);
  }
}

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'reopens private feedback on the exact authorized evening travel card',
  () => exercise('firestore', 'S07', { travelFeedback: true }),
  60_000,
);

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `reopens the approved camp-to-clinic estimate after a real early foreground on ${driver}`,
    () => exercise(driver, 'S10', { firstOpen: true }),
    60_000,
  );
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `delivers both travel warnings when the owner first opens at the morning cutoff on ${driver}`,
    async () => {
      const result = await exercise(driver, 'S10', { atCutoff: true });
      expect(result).toMatchObject({ passed: true, matched: 2, delivered: 2, quietViolations: 0 });
      const morning = result?.ticks.find((tick) => tick.name === ticks.morningTravel);
      expect(morning?.elapsedMinutes).toBe(62);
      const out = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
      if (out && result) {
        writeFileSync(join(out, `${driver}-household-at-cutoff.json`), JSON.stringify(result), {
          flag: 'wx',
        });
        writeFileSync(
          join(out, `${driver}-S10-contract.json`),
          JSON.stringify({
            id: 'S10',
            driver,
            evidence: {
              matched: result.matched,
              delivered: result.delivered,
              quietViolations: result.quietViolations,
              morningMinutes: morning?.elapsedMinutes,
              morningCards: morning?.moments.length,
              pushCalls: result.ticks.reduce((sum, tick) => sum + tick.pushSinkCalls, 0),
              retryNotices: result.ticks.find((tick) => tick.name === ticks.retry)?.ownerNotices,
            },
          }),
          { flag: 'wx' },
        );
      }
    },
    60_000,
  );
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `rejects a cross-linked advance receipt for the S10 morning card on ${driver}`,
    async () => {
      const result = await exercise(driver, 'S10', { atCutoff: true, crossLinkedReceipt: true });
      expect(result).toMatchObject({
        passed: false,
        matched: 1,
        delivered: 2,
        quietViolations: 0,
        findings: [
          `${ticks.morningTravel}: expected exact-source conflict-proposal with a durable card`,
        ],
      });
      const morning = result?.ticks.find((tick) => tick.name === ticks.morningTravel);
      expect(morning).toMatchObject({
        elapsedMinutes: 62,
        ownerNotices: 1,
        pushSinkCalls: 0,
        moments: [{ exactSource: true, groundedCard: true, durableCard: false }],
      });
    },
    60_000,
  );
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `replays frozen S06, S07 and S10 timing on ${driver}`,
    async () => {
      if (!process.env.ASSISTANT_TEST_TARGET_TOKEN)
        throw new Error('Use a disposable replay target');
      const results = [];
      for (const scenario of ['S06', 'S07', 'S10'] as const) {
        const result = await exercise(driver, scenario);
        if (scenario === 'S06') {
          // The scheduled replay has no independent coverage authorization.
          expect(result?.sourceEvidence).toMatchObject({
            calendarSourcesReopened: true,
            prohibitedWrites: 0,
          });
          expect(result?.delivered).toBe(0);
          expect(result?.ticks.every((tick) => tick.selected === null)).toBe(true);
        }
        results.push(result);
      }
      const out = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
      if (out)
        writeFileSync(
          join(out, `${driver}-household-timing.json`),
          `${JSON.stringify(results, null, 2)}\n`,
          { flag: 'wx' },
        );
    },
    120_000,
  );
}
