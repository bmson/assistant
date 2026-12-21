import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dismissPulseCard, pulseCardRating } from '@assistant/application/chat';
import { createGoogleHouseholdCalendarService } from '@assistant/application/google-household-calendar';
import { pulseCardRatingsView } from '@assistant/application/proactive-health';
import { createSchoolRhythmService } from '@assistant/application/school-rhythm';
import {
  proactivePublishingCostsView,
  savedPulseDeliveriesView,
} from '@assistant/application/tasks';
import { createWeeklyCarePlanService } from '@assistant/application/weekly-care-plan';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { executeTask, runDueSchedules } from '@assistant/core';
import { encryptStoredCredential } from '@assistant/core/mcp-secrets';
import {
  agents,
  contacts,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresSchoolRhythmRepository,
  createPostgresWeeklyCarePlanRepository,
  maintenanceCursors,
  notificationOutbox,
  proactiveMoments,
  schedules,
} from '@assistant/db';
import {
  createFirestoreSchoolRhythmRepository,
  createFirestoreWeeklyCarePlanRepository,
  FirestoreApplicationChatPersistence,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  firestoreBriefingCostPublications,
  firestoreBriefingPublicationEvidence,
  firestorePulseCardRatings,
  firestoreSavedPulseDeliveryClaims,
} from '@assistant/firestore';
import {
  CARE_LEAD_SCHEDULE,
  GOOGLE_CALENDAR_READ_SCOPE,
  savedScheduledPublicationClaims,
  WEEKLY_REVIEW_SCHEDULE,
  type WeeklyCarePlanInput,
  weeklyLogisticsRows,
} from '@assistant/persistence';
import { GoogleClient } from '@assistant/tools/modules/google';
import { eq, inArray, like } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { ensureCareLeadSchedule, ensureWeeklyReviewSchedule } from './awareness-schedule.js';
import { buildDeps, composeFirestoreAgent } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { onCallReplay, onCallReplayCase } from './proactive-replay-cases.js';
import { type ReplayTick, scoreReplayCase, writeReplayEvidence } from './proactive-replay-score.js';

const timeZone = 'America/Los_Angeles';
const ownerEmail = 'owner@example.test';
const schoolId = 'fixture-school@example.test';
const rotaId = 'private-rota@example.test';
const familyId = 'fixture-family@example.test';
const firstSunday = '2026-11-23T02:00:00Z';
const secondSunday = '2026-11-30T02:00:00Z';
const firstWeek = '2026-11-23';
const secondWeek = '2026-11-30';
const leadAt = '2026-11-09T16:00:00Z';
const dutyDates = ['2026-11-29', '2026-12-03'];

const ownerCare = { start: '09:00', end: '17:00' };
const confirmed = (date: string, input?: { blocks?: boolean; camp?: boolean }) => ({
  date,
  kind: 'confirmed' as const,
  ownerCare,
  camp: input?.camp ? { start: '13:00', end: '14:00' } : null,
  ...(input?.blocks ? { primaryDutyBlocksCare: true as const } : {}),
});

async function withFixture(
  driver: 'postgres' | 'firestore',
  start: string,
  check: (fixture: Awaited<ReturnType<typeof fixtureFor>>) => Promise<void>,
) {
  const [fixture, cleanup] = await setup(driver, start);
  try {
    await check(fixture);
  } finally {
    await cleanup();
  }
}

type Store = ReturnType<typeof emulatorStore>;
type Sql = Awaited<ReturnType<typeof createIsolatedTestDatabase>>;

async function setup(driver: 'postgres' | 'firestore', start: string) {
  const time = { now: new Date(start) };
  const store = driver === 'firestore' ? emulatorStore(() => time.now) : undefined;
  const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
  const cleanup = async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetConfigForTest();
    await Promise.all([sql?.close(), store && disposeStore(store)]);
  };
  try {
    return [await fixtureFor(time, store, sql), cleanup] as const;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function fixtureFor(time: { now: Date }, store?: Store, sql?: Sql) {
  vi.stubEnv('ASSISTANT_MODULES', 'calendar');
  vi.stubEnv('QUEUE_DRIVER', 'inert');
  vi.stubEnv('GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED', 'true');
  vi.stubEnv('GOOGLE_ON_CALL_ROTA_PREVIEW_ENABLED', 'true');
  vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'synthetic');
  vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'synthetic');
  vi.stubEnv(
    'GOOGLE_CALENDAR_OAUTH_CALLBACK_URL',
    'https://assistant.example.test/api/oauth/google-calendar/callback',
  );
  vi.stubEnv('BOT_GOOGLE_REFRESH_TOKEN', 'synthetic-assistant-token');
  vi.stubEnv('MCP_ENC_KEY', 'a'.repeat(64));
  resetConfigForTest();
  const ownerId = sql ? (await sql.db.select().from(agents))[0]?.id : randomUUID();
  if (!ownerId) throw new Error('Missing synthetic owner');
  if (sql) await sql.db.update(agents).set({ timezone: timeZone }).where(eq(agents.id, ownerId));
  if (store)
    await store.doc('agents', ownerId).set({
      id: ownerId,
      name: 'Synthetic weekly owner',
      email: ownerEmail,
      timezone: timeZone,
    });
  const agent = store
    ? composeFirestoreAgent(
        loadConfig({
          ...process.env,
          PERSISTENCE_DRIVER: 'firestore',
          ASSISTANT_WORKSPACE_ID: store.installationId,
          FIRESTORE_AGENT_ID: ownerId,
          FIRESTORE_EMBEDDING_SPACE:
            '{"provider":"openai","model":"text-embedding-3-small","dimensions":1536,"revision":"1"}',
          GCP_PROJECT: 'demo-assistant-test',
          QUEUE_DRIVER: 'local',
        }),
      )
    : buildDeps();
  const persistence = sql ? createPostgresExecutionPersistence(sql.db) : agent.persistence;
  const connection = persistence?.googleCalendarConnection;
  const readContacts = persistence?.listHouseholdCalendarContacts;
  if (!persistence || !connection?.getHousehold || !readContacts)
    throw new Error('Missing owner-scoped care adapters');
  const notify = vi.fn(async () => {
    throw new Error('Weekly review unexpectedly attempted an outward notification');
  });
  const runtime = {
    ...agent,
    persistence,
    ...(sql ? { db: sql.db } : {}),
    outOfBandNotifier: { notifyOwner: notify, notifyApprovals: notify },
  };
  vi.useFakeTimers({ toFake: ['Date'] });
  const setClock = (instant: string | Date) => {
    time.now = new Date(instant);
    vi.setSystemTime(time.now);
  };
  setClock(time.now);
  const clock = () => time.now;
  const childId = randomUUID();
  const child = {
    id: childId,
    name: 'Fixture Child',
    relationship: 'child',
    identityAuthority: 'owner' as const,
    trust: 'known' as const,
    emails: [],
    phones: [],
    aliases: [],
    notes: '',
  };
  if (sql) await sql.db.insert(contacts).values(child);
  else await store?.doc('contacts', childId).set({ ...child, agentId: ownerId });
  const connectionId = randomUUID();
  const stateHash = 'f'.repeat(64);
  await connection.begin(ownerId, {
    id: connectionId,
    nonce: 'fixture',
    verifierEncrypted: 'fixture',
    stateHash,
    expiresAt: new Date(+clock() + 60_000).toISOString(),
    outcome: 'pending',
  });
  const consent = await connection.consume(ownerId, connectionId, stateHash, clock());
  if (!consent) throw new Error('Synthetic personal connection unavailable');
  expect(
    await connection.finish(
      ownerId,
      connectionId,
      consent.revision,
      'connected',
      {
        id: connectionId,
        credentialVersion: 0,
        refreshLease: null,
        status: 'connected',
        account: { subject: 'fixture-owner-subject', email: ownerEmail },
        refreshTokenEncrypted: encryptStoredCredential('fixture-refresh'),
        accessTokenEncrypted: encryptStoredCredential('fixture-access'),
        scopes: ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE],
        connectedAt: clock().toISOString(),
        accessTokenExpiresAt: '2026-12-08T00:00:00.000Z',
      },
      clock(),
    ),
  ).toBe(true);
  const selectionRevision = randomUUID();
  expect(
    await connection.saveHousehold(ownerId, connectionId, null, {
      revision: selectionRevision,
      choices: [{ id: schoolId, purpose: 'school' }],
    }),
  ).toBe(true);
  const row = (id: string, summary: string) => ({
    id,
    summary,
    name: summary,
    accessRole: 'owner',
    dataOwner: ownerEmail,
    primary: false,
    timeZone,
  });
  const roster = [
    row(rotaId, 'Private rota title'),
    row(schoolId, 'Fixture School'),
    row(familyId, 'Fixture Family'),
  ];
  const unexpected = async () => {
    throw new Error('Unexpected calendar preview');
  };
  const b2 = createGoogleHouseholdCalendarService(
    connection,
    () => ({
      roster: async () => ({ calendars: roster, complete: true }),
      details: unexpected,
      busy: unexpected,
    }),
    false,
    readContacts,
    false,
    true,
  );
  const rotaService = b2 as typeof b2 & {
    saveOnCall?: (
      owner: string,
      input: { connectionId: string; revision: string; onCallCalendarId: string | null },
    ) => Promise<{ revision: string }>;
  };
  const selected = rotaService.saveOnCall
    ? (
        await rotaService.saveOnCall(ownerId, {
          connectionId,
          revision: selectionRevision,
          onCallCalendarId: rotaId,
        })
      ).revision
    : selectionRevision;
  expect(
    await connection.saveHouseholdRole?.(
      ownerId,
      connectionId,
      selected,
      randomUUID(),
      childId,
      'child',
    ),
  ).toBe(true);
  const selectRota = async (onCallCalendarId: string | null) => {
    const prior = await connection.getHousehold?.(ownerId);
    if (!prior?.household) throw new Error('Expected household settings');
    await rotaService.saveOnCall?.(ownerId, {
      connectionId,
      revision: prior.household.revision,
      onCallCalendarId,
    });
  };
  const clearRota = () => selectRota(null);
  const schoolRepository = sql
    ? createPostgresSchoolRhythmRepository(sql.db)
    : store && createFirestoreSchoolRhythmRepository(store);
  const planRepository = sql
    ? createPostgresWeeklyCarePlanRepository(sql.db)
    : store && createFirestoreWeeklyCarePlanRepository(store);
  const scheduleRepository = sql
    ? createPostgresScheduleRepository(sql.db)
    : store && new FirestoreScheduleRepository(store);
  const chat = sql
    ? createPostgresApplicationChatPersistence(sql.db)
    : store && new FirestoreApplicationChatPersistence(store, ownerId);
  if (!schoolRepository || !planRepository || !scheduleRepository || !chat)
    throw new Error('Missing synthetic store adapters');
  const school = createSchoolRhythmService({
    repository: schoolRepository,
    connections: connection,
    contacts: readContacts,
    schoolSources: async () => [{ id: schoolId, name: 'Fixture School' }],
  });
  const schoolSetup = await school.setup(ownerId, childId);
  const saved = await school.save(
    ownerId,
    childId,
    schoolSetup.revision,
    schoolSetup.authorityRevision,
    {
      schoolName: 'Fixture School',
      calendarId: schoolId,
      placeId: null,
      timeZone,
      weekdays:
        +clock() < Date.parse(leadAt)
          ? [1, 2, 3, 4, 5, 7]
          : +clock() < Date.parse(firstSunday)
            ? [4, 7]
            : [4],
      careStart: '09:00',
      dismissal: '15:00',
      careEnd: '17:00',
      adjustments: [
        ...['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', ...dutyDates].map(
          (date) => ({ date, kind: 'closed' as const }),
        ),
      ],
    },
  );
  expect(saved.active).toBe(true);
  const planOptions = {
    repository: planRepository,
    readSchool: async (owner: string, child: string, date: string) =>
      (await school.readDay(owner, child, date)).care,
    now: clock,
    primaryDutyPolicyEnabled: true,
  };
  const plans = createWeeklyCarePlanService(planOptions);
  const save = async (week: string, days: WeeklyCarePlanInput | null) => {
    const setup = await plans.setup(ownerId, childId, week);
    return plans.save(ownerId, childId, week, setup.revision, setup.schoolRevision, days);
  };
  let rotaReads = 0;
  let rotaAuthorityReads = 0;
  let familyReads = 0;
  const rotaWindows: Array<{ min: string | null; max: string | null }> = [];
  const source = {
    overflow: false,
    conflictPairs: 0,
    cancelled: false,
    cancelOnRecheck: false,
    correctOnRecheck: false,
    empty: false,
    missing: false,
    withdrawDuringRead: false,
    stale: false,
    expireAfterRead: false,
  };
  vi.spyOn(GoogleClient.prototype, 'api').mockImplementation(async (path) => {
    const url = new URL(path);
    if (url.pathname.endsWith('/users/me/calendarList')) return { items: roster };
    if (url.pathname.includes('/users/me/calendarList/')) {
      const id = decodeURIComponent(url.pathname.split('/').at(-1) ?? '');
      const found = roster.find((item) => item.id === id);
      if (!found) throw new Error('Unexpected source authority check');
      if (id === rotaId) rotaAuthorityReads++;
      return found;
    }
    if (url.pathname.endsWith(`/calendars/${encodeURIComponent(rotaId)}/events`)) {
      expect(url.searchParams.get('fields')).toContain('extendedProperties(private)');
      expect(url.searchParams.get('fields')).not.toMatch(/summary|description|attendees|location/);
      expect(url.searchParams.get('showDeleted')).toBe('true');
      rotaReads++;
      const min = url.searchParams.get('timeMin');
      const max = url.searchParams.get('timeMax');
      rotaWindows.push({ min, max });
      const isFirst = min === '2026-11-23T08:00:00.000Z';
      const publication = new Date(isFirst ? firstSunday : secondSunday);
      const marker = {
        id: 'coverage',
        status: 'confirmed',
        start: { dateTime: min },
        end: { dateTime: max },
        extendedProperties: {
          private: {
            assistantRota: 'coverage-v1',
            assistantRotaPublishedAt: new Date(
              +publication - (source.stale ? 9 * 86400000 : 60000),
            ).toISOString(),
          },
        },
      };
      const shift = {
        id: isFirst ? 'secondary-shift' : 'primary-occurrence',
        status: 'confirmed',
        ...(isFirst
          ? {}
          : {
              recurringEventId: 'primary-series',
              originalStartTime: { dateTime: '2026-12-03T09:00:00-08:00' },
            }),
        start: { dateTime: isFirst ? '2026-11-29T10:00:00-08:00' : '2026-12-03T11:00:00-08:00' },
        end: { dateTime: isFirst ? '2026-11-29T18:00:00-08:00' : '2026-12-03T18:00:00-08:00' },
        extendedProperties: {
          private: {
            assistantRota: 'shift-v1',
            assistantRotaDuty: isFirst ? 'secondary' : 'primary',
          },
        },
        summary: 'PRIVATE ROTA TITLE',
      };
      if (source.overflow) {
        const shifts = Array.from({ length: 8 }, (_, i) => ({
          ...shift,
          id: `duty-${i}`,
          start: {
            dateTime: new Date(Date.parse('2026-11-23T18:00:00Z') + i * 12 * 3600000).toISOString(),
          },
          end: {
            dateTime: new Date(Date.parse('2026-11-23T22:00:00Z') + i * 12 * 3600000).toISOString(),
          },
        }));
        return {
          items: [marker, ...shifts, shift, { ...shift, status: 'cancelled' }],
        };
      }
      if (source.missing) return { items: [] };
      if (source.empty) return { items: [marker] };
      if (source.correctOnRecheck && rotaReads >= 2)
        shift.start.dateTime = '2026-12-03T12:00:00-08:00';
      if (source.expireAfterRead && rotaReads === 1) setClock(new Date(+clock() + 60_000));
      if (source.withdrawDuringRead && rotaReads === 1) await clearRota();
      const cancelled = source.cancelled || (source.cancelOnRecheck && rotaReads >= 2);
      return {
        items: [marker, shift, ...(cancelled ? [{ id: shift.id, status: 'cancelled' }] : [])],
      };
    }
    if (url.pathname.endsWith(`/calendars/${encodeURIComponent(familyId)}/events`)) {
      familyReads++;
      if (source.conflictPairs) {
        // Each pair overlaps for 15 minutes. Adjacent pairs never overlap.
        const items = Array.from({ length: source.conflictPairs }, (_, index) =>
          ['Lesson', 'Meeting'].map((title, offset) => {
            const at = Date.parse('2026-11-23T17:00:00Z') + (index * 60 + offset * 15) * 60_000;
            return {
              id: `booking${index}${offset}`,
              summary: `${title} ${index}`,
              status: 'confirmed',
              attendees: [{ email: ownerEmail, responseStatus: 'accepted' }],
              start: { dateTime: new Date(at).toISOString() },
              end: { dateTime: new Date(at + 30 * 60_000).toISOString() },
            };
          }),
        ).flat();
        return { items };
      }
      const requested = url.searchParams.get('timeMin') ?? '';
      const date = requested < '2026-11-30' ? '2026-11-29' : '2026-12-03';
      return {
        items: [
          {
            id: 'unrelated-family-event',
            summary: 'Unrelated family picnic',
            status: 'confirmed',
            start: { dateTime: `${date}T12:00:00-08:00` },
            end: { dateTime: `${date}T13:00:00-08:00` },
          },
        ],
      };
    }
    if (url.pathname.endsWith(`/calendars/${encodeURIComponent(schoolId)}/events`))
      return { items: [] };
    throw new Error(`Unexpected synthetic provider request ${path}`);
  });
  let transactionHook: (() => Promise<unknown>) | undefined;
  const beforePublication = async () => {
    const hook = transactionHook;
    transactionHook = undefined;
    await hook?.();
  };
  if (sql) {
    const begin = sql.db.transaction.bind(sql.db);
    vi.spyOn(sql.db, 'transaction').mockImplementation((callback, options) =>
      begin(
        (tx) =>
          callback(
            new Proxy(tx, {
              get(target, property, receiver) {
                if (property === 'select')
                  return (fields?: Record<string, unknown>) => {
                    const build = fields ? target.select(fields as never) : target.select();
                    if (fields?.id !== agents.id || !transactionHook || rotaReads < 2) return build;
                    const from = build.from.bind(build);
                    return new Proxy(build, {
                      get(builder, name, proxy) {
                        if (name !== 'from') return Reflect.get(builder, name, proxy);
                        return (...params: Parameters<typeof from>) => {
                          const query = from(...params);
                          const where = query.where.bind(query);
                          // The production observation lock is the first awaited select in publication.
                          return new Proxy(query, {
                            get(selection, name, proxy) {
                              if (name !== 'where') return Reflect.get(selection, name, proxy);
                              return (...args: Parameters<typeof where>) => {
                                const filtered = where(...args);
                                const lock = filtered.for.bind(filtered);
                                return new Proxy(filtered, {
                                  get(locked, name, proxy) {
                                    if (name !== 'for') return Reflect.get(locked, name, proxy);
                                    return (...args: Parameters<typeof lock>) =>
                                      beforePublication().then(() => lock(...args));
                                  },
                                });
                              };
                            },
                          });
                        };
                      },
                    });
                  };
                return Reflect.get(target, property, receiver);
              },
            }),
          ),
        options,
      ),
    );
  } else if (runtime.firestoreStore) {
    const actual = runtime.firestoreStore;
    const begin = actual.db.runTransaction.bind(actual.db);
    vi.spyOn(actual.db, 'runTransaction').mockImplementation((callback, options) =>
      begin(
        (tx) =>
          callback(
            new Proxy(tx, {
              get(target, property, receiver) {
                if (property !== 'getAll') return Reflect.get(target, property, receiver);
                return async (...refs: Parameters<typeof tx.getAll>) => {
                  if (
                    refs.some(
                      (ref) =>
                        'id' in ref &&
                        ref.id ===
                          actual.doc('maintenanceCursors', `weekly-review-v1:${ownerId}`).id,
                    )
                  )
                    await beforePublication();
                  return tx.getAll(...refs);
                };
              },
            }),
          ),
        options,
      ),
    );
  }
  const arm = (hook: () => Promise<unknown>) => {
    transactionHook = hook;
  };
  const prepareSchedules = async (lead = false) => {
    if (sql) {
      await sql.db.update(schedules).set({ enabled: false });
      await sql.db
        .update(schedules)
        .set({ enabled: true, nextRunAt: null })
        .where(
          inArray(schedules.name, [
            WEEKLY_REVIEW_SCHEDULE.name,
            ...(lead ? [CARE_LEAD_SCHEDULE.name] : []),
          ]),
        );
    } else if (store) {
      await ensureWeeklyReviewSchedule(store, ownerId, clock());
      if (lead) await ensureCareLeadSchedule(store, ownerId, clock());
    }
    await runDueSchedules(scheduleRepository, timeZone, { now: clock() });
  };
  const admit = async (date: string, name: string = WEEKLY_REVIEW_SCHEDULE.name) => {
    setClock(date);
    const runs = await runDueSchedules(scheduleRepository, timeZone, { now: clock() });
    const schedule = await scheduleRepository.getByName(ownerId, name);
    const taskId = runs.find(({ schedule }) => schedule === name)?.taskId;
    if (!taskId) throw new Error(`Expected scheduled occurrence for ${name}`);
    const task = await persistence.executionContext.getTask(ownerId, taskId);
    if (!task) throw new Error('Expected durable task');
    expect(task.externalEventId).toBe(`schedule:${schedule?.id}:${new Date(date).toISOString()}`);
    return task;
  };
  const readback = async (taskId: string, lead = false) => {
    const key = `${lead ? 'school-care-lead-v1' : 'weekly-review-v1'}:${ownerId}`;
    const raw = sql
      ? (await sql.db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, key)))[0]
          ?.cursor
      : (await store?.doc('maintenanceCursors', key).get())?.get('cursor');
    const { conversations } = await chat.listConversations(ownerId, { archived: false });
    const messages = (
      await Promise.all(conversations.map(({ id }) => chat.listMessages(ownerId, id)))
    )
      .flatMap((page) => page?.messages ?? [])
      .filter((msg) => msg.taskId === taskId);
    const receipts = sql
      ? await sql.db
          .select()
          .from(maintenanceCursors)
          .where(like(maintenanceCursors.name, `school-care-delivery:${ownerId}:%`))
      : (await store?.collection('maintenanceCursors').get())?.docs
          .map((doc) => doc.data())
          .filter(({ name }) => name?.startsWith(`school-care-delivery:${ownerId}:`));
    const [ledger, outbox] = sql
      ? await Promise.all([
          sql.db
            .select({ kind: proactiveMoments.kind })
            .from(proactiveMoments)
            .where(eq(proactiveMoments.agentId, ownerId)),
          sql.db
            .select({ adapter: notificationOutbox.adapter })
            .from(notificationOutbox)
            .where(eq(notificationOutbox.agentId, ownerId)),
        ])
      : await Promise.all([
          store
            ?.collection('proactiveMoments')
            .where('agentId', '==', ownerId)
            .get()
            .then(({ docs }) => docs.map((doc) => ({ kind: doc.get('kind') }))),
          store
            ?.collection('notificationOutbox')
            .where('agentId', '==', ownerId)
            .get()
            .then(({ docs }) => docs.map((doc) => ({ adapter: doc.get('adapter') }))),
        ]);
    return { messages, cursor: raw ? JSON.parse(raw) : null, receipts, ledger, outbox };
  };
  const executor = executorDeps(runtime, clock);
  return {
    store,
    ownerId,
    admit,
    arm,
    clearRota,
    reselectRota: () => selectRota(rotaId),
    executor,
    prepareSchedules,
    readback,
    save,
    setClock,
    clock,
    execute: (taskId: string) => executeTask(executor, taskId),
    source,
    reads: () => ({ rotaReads, rotaAuthorityReads, familyReads, rotaWindows }),
    hasRotaSettings: Boolean(rotaService.saveOnCall),
    fridayGapReceipt: `school-care-delivery:${ownerId}:${createHash('sha256')
      .update(
        JSON.stringify(['care', childId, '2026-11-27T17:00:00.000Z', '2026-11-28T01:00:00.000Z']),
      )
      .digest('hex')}`,
    hasRotaGrant: async () =>
      (await connection.getHousehold?.(ownerId))?.household?.choices.some(
        ({ id, purpose }) => id === rotaId && purpose === 'on_call',
      ) === true,
    pushCalls: () => notify.mock.calls.length,
    hookConsumed: () => transactionHook === undefined,
  };
}

async function recordProof(driver: string, name: string, value: unknown) {
  const directory = process.env.ASSISTANT_C7_ROTA_PROOF_DIR;
  if (directory)
    await writeFile(join(directory, `${driver}-${name}.json`), JSON.stringify(value, null, 2));
}

type ReviewFixture = Awaited<ReturnType<typeof fixtureFor>>;
type ReviewReadback = Awaited<ReturnType<ReviewFixture['readback']>>;

function onCallObservation(
  name: string,
  slot: string,
  executedAt: Date,
  week: string,
  saved: ReviewReadback,
  outcome: Awaited<ReturnType<ReviewFixture['execute']>>,
  exactCalendar: boolean,
  pushCalls: number,
): ReplayTick {
  const primary = name === onCallReplay.primary;
  const identity = primary
    ? [rotaId, 'primary-series', '2026-12-03T17:00:00.000Z']
    : [rotaId, 'secondary-shift'];
  const shift = primary
    ? ['primary', '2026-12-03T19:00:00.000Z', '2026-12-04T02:00:00.000Z']
    : ['secondary', '2026-11-29T18:00:00.000Z', '2026-11-30T02:00:00.000Z'];
  const key = createHash('sha256')
    .update(JSON.stringify(['on-call', JSON.stringify(identity), ...shift]))
    .digest('hex');
  const expectedText = primary
    ? /Primary on-call duty.*Thu, Dec 3.*11:00 AM PST.*6:00 PM PST/
    : /Secondary on-call duty.*Sun, Nov 29.*10:00 AM PST.*6:00 PM PST/;
  return {
    name,
    elapsedMinutes: (+executedAt - +new Date(slot)) / 60_000,
    candidates: null,
    selected: saved.messages.length ? 'on-call' : null,
    reason: outcome.detail ?? null,
    moments: [],
    ownerNotices: saved.messages.length,
    pushSinkCalls: pushCalls,
    pushAcknowledged: false,
    weeklyReview: {
      channel: 'stack',
      outcome: outcome.outcome,
      detail: outcome.detail ?? null,
      occurrenceAt: new Date(slot).toISOString(),
      executedAt: executedAt.toISOString(),
      cursorWeek: saved.cursor?.week ?? null,
      cards: saved.messages.map(({ id, createdAt, text, parts }) => ({
        kind: 'on-call',
        exactSource:
          exactCalendar &&
          saved.cursor?.week === week &&
          saved.cursor?.messageId === id &&
          saved.cursor?.delivered?.includes(key) === true,
        elapsedMinutes: (+createdAt - +new Date(slot)) / 60_000,
        durableCard:
          Array.isArray(parts) &&
          parts.some(
            (part) =>
              part?.type === 'data-card' &&
              part.data?.review === 'weekly' &&
              part.data?.timeZone === timeZone &&
              expectedText.test(JSON.stringify(part.data)),
          ),
        groundedCard:
          expectedText.test(text ?? '') && !/PRIVATE ROTA TITLE|picnic/i.test(text ?? ''),
      })),
    },
  };
}

const quietScenarios = {
  'cancelled-before-read': 'cancelled before read',
  'cancelled-on-recheck': 'cancelled on recheck',
  'withdrawn-during-provider-read': 'authorization withdrawn during read',
  'cleared-in-transaction': 'authorization withdrawn at publication',
} as const;

function quietObservation(
  name: string,
  reason: string | null,
  messages: number,
  pushes: number,
): ReplayTick {
  return {
    name,
    reason,
    selected: null,
    elapsedMinutes: 0,
    candidates: null,
    moments: [],
    ownerNotices: messages,
    pushSinkCalls: pushes,
    pushAcknowledged: false,
  };
}

for (const driver of ['postgres', 'firestore'] as const) {
  const suite = describe.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST);
  suite(`ordinary Sunday on-call review on ${driver}`, () => {
    const ticks: ReplayTick[] = [];
    const facts: Parameters<typeof scoreReplayCase>[2] = {};
    afterAll(() => {
      writeReplayEvidence(driver, [scoreReplayCase(onCallReplayCase, ticks, facts)], 'on-call');
    });
    if (driver === 'firestore') {
      it('binds Weekly Review votes and dismissals to the saved on-call shift and current rota', async () => {
        await withFixture(driver, '2026-11-21T20:00:00Z', async (f) => {
          const store = f.store;
          if (!store) throw new Error('Missing test store');
          f.source.overflow = true;
          await f.prepareSchedules();
          const task = await f.admit(firstSunday);
          expect(await f.execute(task.id)).toMatchObject({ outcome: 'done' });
          const { messages } = await f.readback(task.id);
          expect(messages).toHaveLength(1);
          const [saved] = messages;
          if (!saved) throw new Error('Missing Weekly Review');
          const message = store.doc('messages', saved.id);
          const parts = (await message.get()).get('parts') as {
            type: string;
            data?: {
              kind?: string;
              sections?: {
                title: string;
                items: { title: string; weeklyOnCallRatingId?: string }[];
              }[];
            };
          }[];
          const items = parts
            .find((part) => part.type === 'data-card' && part.data?.kind === 'briefing')
            ?.data?.sections?.find((section) => section.title === 'Week-ahead logistics')?.items;
          if (!items) throw new Error('Missing logistics rows');
          const rows = weeklyLogisticsRows(parts, task.id).filter(
            ({ kind }) => kind === 'weekly-on-call',
          );
          const shifts = rows.filter(
            ({ index }) => items[index]?.title === 'Secondary on-call duty',
          );
          const school = rows.filter(
            ({ index }) => items[index]?.title !== 'Secondary on-call duty',
          );
          expect(shifts).toHaveLength(5);
          expect(school).toHaveLength(2);
          for (const row of shifts)
            expect(items[row.index]?.weeklyOnCallRatingId).toBe(row.momentKey);
          for (const row of school) expect(items[row.index]?.weeklyOnCallRatingId).toBeUndefined();
          const [first, second] = shifts;
          const [other] = school;
          if (!first || !second || !other) throw new Error('Missing mixed Weekly Review rows');
          const chat = new FirestoreApplicationChatPersistence(store, f.ownerId);
          const rating = new FirestorePulseCardRatingRepository(store);
          const target = {
            conversationId: saved.conversationId,
            messageId: saved.id,
            cardId: first.momentKey,
          };
          const sibling = { ...target, cardId: second.momentKey };
          const useful = {
            verdict: 'useful',
            operationId: randomUUID(),
            expectedRevision: 0,
          } as const;
          const vote = await pulseCardRating(chat, rating, target, useful);
          expect(vote).toMatchObject({ receipt: { verdict: 'useful', revision: 1 } });
          expect(await pulseCardRating(chat, rating, target, useful)).toEqual(vote);
          const operationId = randomUUID();
          const dismissal = await dismissPulseCard(chat, rating, sibling, operationId);
          expect(dismissal).toMatchObject({ operationId });
          expect(await dismissPulseCard(chat, rating, sibling, operationId)).toEqual(dismissal);
          const reopened = new FirestorePulseCardRatingRepository(store);
          expect(await pulseCardRating(chat, reopened, sibling)).toMatchObject({
            receipt: { verdict: null, revision: 0 },
            dismissal,
          });
          expect(await pulseCardRating(chat, reopened, target)).toEqual(vote);
          expect(await rating.rating({ ...target, agentId: randomUUID() }, useful)).toBeNull();
          const nonShift = { ...target, cardId: other.momentKey };
          expect(await pulseCardRating(chat, rating, nonShift, useful)).toBeNull();
          expect(await dismissPulseCard(chat, rating, nonShift, randomUUID())).toBeNull();
          const activity = async () => {
            const rows = await pulseCardRatingsView(
              firestorePulseCardRatings(store),
              f.ownerId,
              new Date(+f.clock() + 1),
            );
            if (!rows) throw new Error('Missing Activity feedback');
            return rows.find(({ label }) => label === 'On-call duty');
          };
          const expected = {
            label: 'On-call duty',
            eligible: 5,
            rated: 1,
            useful: 1,
            dismissed: 1,
          };
          expect(await activity()).toEqual(expected);
          const binding = store.doc('pulseCardRatings', saved.id);
          const original = (await binding.get()).get('cards');
          expect(JSON.stringify(original)).not.toContain(rotaId);
          const expectUnavailable = async () => {
            expect(await pulseCardRating(chat, rating, target)).toBeNull();
            expect(await pulseCardRating(chat, rating, sibling, useful)).toBeNull();
            expect(await dismissPulseCard(chat, rating, target, randomUUID())).toBeNull();
            expect(await activity()).toBeUndefined();
            expect((await binding.get()).get('cards')).toEqual(original);
          };
          // Copy the rated shift over a sibling without changing the original row's key.
          const copied = (await message.get()).get('parts') as typeof parts;
          const logistics = copied
            .find((part) => part.data?.kind === 'briefing')
            ?.data?.sections?.find((section) => section.title === 'Week-ahead logistics')?.items;
          const rated = logistics?.[first.index];
          if (!logistics || !rated) throw new Error('Missing saved duty');
          logistics[second.index] = rated;
          await message.update({ parts: copied });
          try {
            expect(await pulseCardRating(chat, rating, sibling, useful)).toBeNull();
            expect(await dismissPulseCard(chat, rating, sibling, randomUUID())).toBeNull();
            expect((await binding.get()).get('cards')).toEqual(original);
          } finally {
            await message.update({ parts });
          }
          const schedule = await new FirestoreScheduleRepository(store).getByName(
            f.ownerId,
            WEEKLY_REVIEW_SCHEDULE.name,
          );
          if (!schedule?.enabled) throw new Error('Missing enabled Weekly Review');
          const scheduleRef = store.doc('schedules', schedule.id);
          await scheduleRef.update({ enabled: false });
          try {
            await expectUnavailable();
          } finally {
            await scheduleRef.update({ enabled: true });
          }
          expect(await activity()).toEqual(expected);
          // The one-minute preview limit applies when publishing. The owner may
          // reopen the saved feedback later while the same rota remains authorized.
          const published = f.clock();
          for (const elapsed of [60_000, 3_600_000]) {
            f.setClock(new Date(+published + elapsed));
            const reader = new FirestorePulseCardRatingRepository(store);
            expect(await pulseCardRating(chat, reader, target)).toEqual(vote);
            expect(await pulseCardRating(chat, reader, sibling)).toMatchObject({ dismissal });
            expect(await activity()).toEqual(expected);
          }
          await f.clearRota();
          expect(await f.hasRotaGrant()).toBe(false);
          await expectUnavailable();
          // Selecting the same calendar again does not restore its prior revision.
          await f.reselectRota();
          expect(await f.hasRotaGrant()).toBe(true);
          await expectUnavailable();
          expect(f.pushCalls()).toBe(0);
        });
      }, 60000);

      it('binds weekly calendar conflict feedback to the selected row and current Calendar grant', async () => {
        vi.stubEnv('OWNER_EMAIL', ownerEmail);
        await withFixture(driver, '2026-11-21T20:00:00Z', async (f) => {
          const store = f.store;
          if (!store) throw new Error('Missing test store');
          f.source.conflictPairs = 3;
          await f.prepareSchedules();
          const task = await f.admit(firstSunday);
          expect(await f.execute(task.id)).toMatchObject({ outcome: 'done' });
          const { messages, cursor } = await f.readback(task.id);
          const [saved] = messages;
          if (!saved) throw new Error('Missing Weekly Review');
          const message = store.doc('messages', saved.id);
          type Row = {
            title: string;
            detail: string;
            weeklyConflictRatingId?: string;
            weeklyOnCallRatingId?: string;
            weeklySchoolRatingId?: string;
          };
          const parts = (await message.get()).get('parts') as {
            type: string;
            data?: { kind?: string; sections?: { title: string; items: Row[] }[] };
          }[];
          const logistics = (value: typeof parts) =>
            value
              .find((part) => part.type === 'data-card' && part.data?.kind === 'briefing')
              ?.data?.sections?.find((section) => section.title === 'Week-ahead logistics')?.items;
          const items = logistics(parts);
          if (!items) throw new Error('Missing logistics rows');
          const conflicts = items.filter(({ title }) => title.includes(' overlaps '));
          const shift = items.find(({ title }) => title === 'Secondary on-call duty');
          const school = items.find(({ title }) => title.includes('School closed'));
          expect(conflicts).toHaveLength(3);
          expect(conflicts.map((row) => row.weeklyConflictRatingId)).toEqual(
            cursor.conflictCounts.keys,
          );
          for (const row of items) {
            if (!conflicts.includes(row)) expect(row.weeklyConflictRatingId).toBeUndefined();
          }
          const [first, second] = conflicts;
          if (
            !first?.weeklyConflictRatingId ||
            !second?.weeklyConflictRatingId ||
            !shift?.weeklyOnCallRatingId ||
            !school?.weeklySchoolRatingId
          )
            throw new Error('Missing mixed Weekly Review feedback markers');

          const chat = new FirestoreApplicationChatPersistence(store, f.ownerId);
          const rating = new FirestorePulseCardRatingRepository(store);
          const target = {
            conversationId: saved.conversationId,
            messageId: saved.id,
            cardId: first.weeklyConflictRatingId,
          };
          const sibling = { ...target, cardId: second.weeklyConflictRatingId };
          const label = 'Weekly calendar conflicts';
          const activity = async () => {
            const rows = await pulseCardRatingsView(
              firestorePulseCardRatings(store),
              f.ownerId,
              new Date(+f.clock() + 1),
            );
            if (!rows) throw new Error('Missing Activity feedback');
            return rows;
          };
          const unrelated = (rows: Awaited<ReturnType<typeof activity>>) =>
            rows.filter((row) => row.label !== label);
          const before = unrelated(await activity());
          const useful = {
            verdict: 'useful',
            operationId: randomUUID(),
            expectedRevision: 0,
          } as const;
          const vote = await pulseCardRating(chat, rating, target, useful);
          expect(vote).toMatchObject({ receipt: { verdict: 'useful', revision: 1 } });
          expect(await pulseCardRating(chat, rating, target, useful)).toEqual(vote);
          const operationId = randomUUID();
          const dismissal = await dismissPulseCard(chat, rating, sibling, operationId);
          expect(dismissal).toMatchObject({ operationId });
          expect(await dismissPulseCard(chat, rating, sibling, operationId)).toEqual(dismissal);
          const reopened = new FirestorePulseCardRatingRepository(store);
          expect(await pulseCardRating(chat, reopened, target)).toEqual(vote);
          expect(await pulseCardRating(chat, reopened, sibling)).toMatchObject({
            receipt: { verdict: null, revision: 0 },
            dismissal,
          });
          const expected = { label, eligible: 3, rated: 1, useful: 1, dismissed: 1 };
          const after = await activity();
          expect(after).toContainEqual(expected);
          expect(unrelated(after)).toEqual(before);

          const binding = store.doc('pulseCardRatings', saved.id);
          const original = (await binding.get()).get('cards');
          const expectUnavailable = async () => {
            expect(await pulseCardRating(chat, rating, target)).toBeNull();
            expect(
              await pulseCardRating(chat, rating, target, {
                verdict: 'not_useful',
                expectedRevision: 1,
                operationId: randomUUID(),
              }),
            ).toBeNull();
            expect(await dismissPulseCard(chat, rating, target, randomUUID())).toBeNull();
            // No other kind may inherit the useful vote from the altered row.
            expect((await activity()).filter((row) => row.useful > 0)).toEqual([]);
            expect((await binding.get()).get('cards')).toEqual(original);
          };
          for (const [source, patch] of [
            [first, { detail: 'Different time' }],
            [first, { weeklyOnCallRatingId: shift.weeklyOnCallRatingId }],
            [first, { weeklySchoolRatingId: school.weeklySchoolRatingId }],
            [second, { weeklyConflictRatingId: first.weeklyConflictRatingId }],
          ] as const) {
            const copy = structuredClone(parts);
            const row = logistics(copy)?.[items.indexOf(source)];
            if (!row) throw new Error('Missing saved conflict');
            Object.assign(row, patch);
            await message.update({ parts: copy });
            try {
              await expectUnavailable();
            } finally {
              await message.update({ parts });
            }
          }
          const conversation = store.doc('conversations', saved.conversationId);
          await conversation.update({ archivedAt: f.clock() });
          try {
            await expectUnavailable();
          } finally {
            await conversation.update({ archivedAt: null });
          }
          const copiedId = randomUUID();
          const copiedMessage = store.doc('messages', copiedId);
          const copiedBinding = store.doc('pulseCardRatings', copiedId);
          const forwarded = structuredClone(parts).map((part) => {
            if (part.type !== 'data-weekly-review-publication') return part;
            const source = part.data as unknown as { conflictCandidates: { messageId: string } };
            source.conflictCandidates.messageId = copiedId;
            return part;
          });
          await copiedMessage.create({
            ...(await message.get()).data(),
            id: copiedId,
            parts: forwarded,
          });
          await copiedBinding.create({ ...(await binding.get()).data(), messageId: copiedId });
          try {
            expect(
              await pulseCardRating(chat, rating, { ...target, messageId: copiedId }),
            ).toBeNull();
            expect(await activity()).toContainEqual(expected);
          } finally {
            await copiedBinding.delete();
            await copiedMessage.delete();
          }
          expect(await activity()).toContainEqual(expected);
          await f.clearRota();
          await expectUnavailable();
          await f.reselectRota();
          await expectUnavailable();
          expect(f.pushCalls()).toBe(0);
        });
      }, 60000);

      it.each([
        { produced: 3, selected: 3, shifts: 1, care: 2 },
        { produced: 4, selected: 2, shifts: 0, care: 5 },
        { produced: 3, selected: 0, shifts: 0, care: 7 },
      ])(
        'counts weekly calendar conflicts sharing Sunday logistics slots ($selected of $produced selected)',
        async ({ produced, selected, shifts, care }) => {
          vi.stubEnv('OWNER_EMAIL', ownerEmail);
          await withFixture(driver, '2026-11-21T20:00:00Z', async (f) => {
            const store = f.store;
            if (!store) throw new Error('Missing test store');
            f.source.conflictPairs = produced;
            if (care > 2) {
              // Each planned closure adds three gaps. One leaves two slots for
              // conflicts, while two fill all seven slots with care needs.
              const days = care === 7 ? ['2026-11-26', '2026-11-29'] : ['2026-11-26'];
              await f.save(
                firstWeek,
                days.map((date) => ({
                  ...confirmed(date, { camp: true }),
                  ownerCare: { start: '10:00', end: '11:00' },
                })),
              );
            }
            await f.prepareSchedules();
            const task = await f.admit(firstSunday);
            expect(await f.execute(task.id)).toMatchObject({ outcome: 'done' });
            const { messages, cursor } = await f.readback(task.id);
            expect(messages).toHaveLength(1);
            const [saved] = messages;
            if (!saved) throw new Error('Missing weekly review');
            const text = saved.text ?? '';
            expect(text.match(/ overlaps /g) ?? []).toHaveLength(selected);
            expect(text.match(/Secondary on-call duty/g) ?? []).toHaveLength(shifts);
            expect(text.match(/School closed|Care coverage needed/g) ?? []).toHaveLength(care);
            const asOf = new Date(+f.clock() + 1);
            const report = (id = f.ownerId) =>
              firestoreBriefingPublicationEvidence(store, true)(id, asOf);
            const counts = { produced, capacityHeld: produced - selected };
            const evidence = await report();
            expect(evidence).toMatchObject({
              weeklyConflictCandidates: counts,
              weeklyOnCallCandidates: { produced: 1, capacityHeld: 1 - shifts },
            });
            expect(await report(randomUUID())).toMatchObject({ weeklyConflictCandidates: null });
            // Weekly conflict evidence must not spend the standalone Pulse daily cap.
            const moments = await store
              .collection('proactiveMoments')
              .where('agentId', '==', f.ownerId)
              .get();
            expect(moments.docs.some((d) => d.get('kind') === 'weekly-calendar-conflict')).toBe(
              false,
            );
            const keys = evidence.publications.flatMap(({ cardKeys }) =>
              cardKeys.filter((key) => key.startsWith('weekly-calendar-conflict:')),
            );
            expect(keys).toHaveLength(selected);
            expect(new Set(keys).size).toBe(selected);
            expect(cursor).toMatchObject({
              messageId: saved.id,
              conflictCounts: { produced, keys },
            });
            const activity = await savedPulseDeliveriesView(
              firestoreSavedPulseDeliveryClaims(store),
              f.ownerId,
              asOf,
              savedScheduledPublicationClaims(evidence.publications),
            );
            const label = 'Weekly calendar conflicts';
            if (selected) {
              expect(activity.byKind).toContainEqual({ label, delivered: selected, recordOnly: 0 });
            } else {
              expect(activity.byKind).not.toContainEqual(expect.objectContaining({ label }));
            }
            await f.execute(task.id);
            expect(await f.readback(task.id)).toMatchObject({ messages, cursor });
            expect(await report()).toMatchObject({ weeklyConflictCandidates: counts });

            // A different row key or a missing decision cannot establish a capacity hold.
            const decision = store.doc('maintenanceCursors', `weekly-review-v1:${f.ownerId}`);
            const wrong = `weekly-calendar-conflict:${'0'.repeat(64)}`;
            await decision.update({
              cursor: JSON.stringify({
                ...cursor,
                conflictCounts: selected
                  ? {
                      ...JSON.parse((await decision.get()).get('cursor')).conflictCounts,
                      keys: [wrong, ...keys.slice(1)],
                    }
                  : undefined,
              }),
            });
            expect(await report()).toMatchObject({ weeklyConflictCandidates: null });
            expect(f.pushCalls()).toBe(0);
          });
        },
        60000,
      );

      it('counts unique on-call shifts held by the weekly limit once and requires the saved receipts', async () => {
        await withFixture(driver, '2026-11-21T20:00:00Z', async (f) => {
          const store = f.store;
          if (!store) throw new Error('Missing test store');
          f.source.overflow = true;
          await f.prepareSchedules();
          const task = await f.admit(firstSunday);
          expect(await f.execute(task.id)).toMatchObject({ outcome: 'done' });
          const { messages } = await f.readback(task.id);
          const [saved] = messages;
          if (!saved) throw new Error('Missing weekly message');
          expect(messages).toHaveLength(1);
          const receipts = (
            await store.collection('proactiveMoments').where('agentId', '==', f.ownerId).get()
          ).docs.filter((d) => d.get('kind') === 'weekly-on-call');
          // Two school closures share the seven logistics slots with the rota.
          expect((saved.text ?? '').match(/Secondary on-call duty/g)).toHaveLength(5);
          expect(receipts).toHaveLength(5);
          const report = (id = f.ownerId) =>
            firestoreBriefingPublicationEvidence(store, true)(id, new Date(+f.clock() + 1));
          const counts = { produced: 8, capacityHeld: 3 };
          expect(await report()).toMatchObject({ weeklyOnCallCandidates: counts });
          await f.execute(task.id);
          expect(await report()).toMatchObject({ weeklyOnCallCandidates: counts });
          expect(await report(randomUUID())).toMatchObject({ weeklyOnCallCandidates: null });
          expect((await f.readback(task.id)).messages).toEqual(messages);
          const receipt = receipts[0];
          if (!receipt) throw new Error('Missing shift');
          await receipt.ref.update({ messageId: randomUUID() });
          expect(await report()).toMatchObject({ weeklyOnCallCandidates: null });
          await receipt.ref.update({ messageId: saved.id });
          const doc = store.doc('messages', saved.id);
          const original = (await doc.get()).data();
          if (!original) throw new Error('Missing saved weekly review');
          const copyId = randomUUID();
          const copy = store.doc('messages', copyId);
          await copy.create({ ...original, id: copyId });
          try {
            expect((await report()).weeklyOnCallCandidates).toBeNull();
            await copy.update({ hiddenAt: f.clock() });
            expect((await report()).weeklyOnCallCandidates).toEqual(counts);
          } finally {
            await copy.delete();
          }
          expect((await report()).weeklyOnCallCandidates).toEqual(counts);
          const parts = original.parts as {
            type: string;
            data?: Record<string, unknown>;
          }[];
          await doc.update({
            parts: parts.map((part) =>
              part.type === 'data-weekly-review-publication'
                ? {
                    ...part,
                    data: {
                      ...part.data,
                      onCallCandidates: { messageId: saved.id, produced: 4, selected: 5 },
                    },
                  }
                : part,
            ),
          });
          expect(await report()).toMatchObject({ weeklyOnCallCandidates: null });
          expect(f.pushCalls()).toBe(0);
        });
      }, 60000);
    }

    it.each([false, true])(
      'reads both dated shifts and separates owner choice %s',
      async (blocks) => {
        await withFixture(driver, '2026-11-21T20:00:00Z', async (f) => {
          await f.save(firstWeek, [confirmed('2026-11-29')]);
          let rejectedCareChoice: string | null = null;
          const saved = await f
            .save(secondWeek, [confirmed('2026-12-03', { blocks, camp: true })])
            .catch(async (error: unknown) => {
              if (
                f.hasRotaSettings ||
                !blocks ||
                !(error instanceof Error) ||
                error.message !== 'The weekly care plan changed'
              )
                throw error;
              rejectedCareChoice = error.message;
              return f.save(secondWeek, [confirmed('2026-12-03', { camp: true })]);
            });
          await f.prepareSchedules();
          if (!f.hasRotaSettings) {
            const lead = saved.days?.find(({ date }) => date === '2026-12-03');
            const observations = [];
            for (const [name, date, week] of [
              [onCallReplay.secondary, firstSunday, firstWeek],
              [onCallReplay.primary, secondSunday, secondWeek],
            ] as const) {
              const task = await f.admit(date);
              const pushes = f.pushCalls();
              const result = await f.execute(task.id);
              const savedResult = await f.readback(task.id);
              if (blocks)
                ticks.push(
                  onCallObservation(
                    name,
                    date,
                    f.clock(),
                    week,
                    savedResult,
                    result,
                    false,
                    f.pushCalls() - pushes,
                  ),
                );
              const retryPushes = f.pushCalls();
              const repeated = await f.execute(task.id);
              const after = await f.readback(task.id);
              expect(after).toEqual(savedResult);
              observations.push({ name, task, result, savedResult, repeated });
              if (blocks && name === onCallReplay.primary)
                ticks.push(
                  quietObservation(
                    'repeat Sunday task',
                    'already published',
                    0,
                    f.pushCalls() - retryPushes,
                  ),
                );
            }
            Object.assign(facts, {
              rotaSettingsAvailable: false,
              rejectedCareChoice,
              authorizedFamilyReads: f.reads().familyReads,
              confirmedCamp:
                lead?.kind === 'confirmed' &&
                lead.camp?.start === '13:00' &&
                lead.camp.end === '14:00',
              [blocks ? 'explicitBlockingChoice' : 'absentBlockingChoice']:
                lead?.kind === 'confirmed' &&
                (blocks ? 'primaryDutyBlocksCare' in lead : !('primaryDutyBlocksCare' in lead)),
              [blocks ? 'explicitChoiceObservations' : 'absentChoiceObservations']:
                JSON.stringify(observations),
            });
            return;
          }
          expect(saved.days).toEqual([confirmed('2026-12-03', { blocks, camp: true })]);
          const first = await f.admit(firstSunday);
          const firstExecutedAt = f.clock();
          const firstOutcome = await f.execute(first.id);
          expect(firstOutcome).toMatchObject({ outcome: 'done' });
          const secondary = await f.readback(first.id);
          expect(secondary.messages).toHaveLength(1);
          expect(secondary.messages[0]?.text).toMatch(
            /Secondary on-call duty.*Sun, Nov 29.*10:00 AM PST.*6:00 PM PST/,
          );
          expect(secondary.messages[0]?.text).not.toMatch(
            /Primary|Care coverage need|Private|picnic/i,
          );
          expect(secondary.cursor).toMatchObject({
            week: firstWeek,
            messageId: secondary.messages[0]?.id,
          });

          if (f.store) {
            const asOf = new Date(+f.clock() + 1);
            const publications = await firestoreBriefingCostPublications(f.store)(f.ownerId, asOf);
            const claims = await firestoreSavedPulseDeliveryClaims(f.store)(f.ownerId, asOf);
            const activity = await savedPulseDeliveriesView(
              async () => [...claims, ...savedScheduledPublicationClaims(publications)],
              f.ownerId,
              asOf,
            );
            const costs = proactivePublishingCostsView(claims, publications);
            expect(activity.byKind).toContainEqual({
              label: 'On-call duty',
              delivered: 1,
              recordOnly: 0,
            });
            expect(costs.byKind).toContainEqual({
              label: 'On-call duty',
              saved: 1,
              shared: 1,
              unknown: 0,
            });
            await recordProof(driver, 'on-call-activity', { taskId: first.id, activity, costs });
          }

          const secondaryPushes = f.pushCalls();
          if (blocks) {
            ticks.push(
              onCallObservation(
                onCallReplay.secondary,
                firstSunday,
                firstExecutedAt,
                firstWeek,
                secondary,
                firstOutcome,
                await f.hasRotaGrant(),
                secondaryPushes,
              ),
            );
          }
          const second = await f.admit(secondSunday);
          const secondExecutedAt = f.clock();
          const secondOutcome = await f.execute(second.id);
          expect(secondOutcome).toMatchObject({ outcome: 'done' });
          const primary = await f.readback(second.id);
          expect(primary.messages).toHaveLength(1);
          const message = primary.messages[0];
          expect(message?.text).toMatch(
            /Primary on-call duty.*Thu, Dec 3.*11:00 AM PST.*6:00 PM PST/,
          );
          expect(message?.text).not.toMatch(/Secondary|PRIVATE ROTA TITLE|picnic/);
          const phrase = blocks ? 'Care coverage needed' : 'Care coverage needs confirmation';
          expect(message?.text?.split(phrase)).toHaveLength(3);
          expect(message?.text).toMatch(/11:00 AM PST.*1:00 PM PST.*2:00 PM PST.*5:00 PM PST/);
          expect(message?.text).not.toContain(blocks ? 'needs confirmation' : 'blocking your care');
          expect(primary.cursor).toMatchObject({ week: secondWeek, messageId: message?.id });
          expect(primary.receipts).toEqual(secondary.receipts);
          const primaryPushes = f.pushCalls();
          const repeat = await f.executor.weeklyReviewJob?.(second);
          expect(repeat).toMatchObject({ summary: 'Weekly review saved' });
          const repeated = await f.readback(second.id);
          expect(repeated).toEqual(primary);
          const repeatPushes = f.pushCalls() - primaryPushes;
          expect(f.pushCalls()).toBe(0);
          const reads = f.reads();
          expect(reads.familyReads).toBe(2);
          expect(reads.rotaWindows).toEqual([
            ...Array(2).fill({ min: '2026-11-23T08:00:00.000Z', max: '2026-11-30T08:00:00.000Z' }),
            ...Array(2).fill({ min: '2026-11-30T08:00:00.000Z', max: '2026-12-07T08:00:00.000Z' }),
          ]);
          const care = saved.days?.[0];
          if (blocks) {
            ticks.push(
              onCallObservation(
                onCallReplay.primary,
                secondSunday,
                secondExecutedAt,
                secondWeek,
                primary,
                secondOutcome,
                await f.hasRotaGrant(),
                primaryPushes - secondaryPushes,
              ),
              quietObservation(
                'repeat Sunday task',
                repeat?.summary === 'Weekly review saved'
                  ? 'already published'
                  : (repeat?.summary ?? null),
                repeated.messages.filter(({ id }) => !primary.messages.some((row) => row.id === id))
                  .length,
                repeatPushes,
              ),
            );
            Object.assign(facts, {
              rotaCalendar: rotaId,
              authorizedFamilyCalendar: familyId,
              authorizedFamilyReads: reads.familyReads,
              rotaReadWindows: JSON.stringify(reads.rotaWindows),
              secondaryMessageId: secondary.messages[0]?.id ?? null,
              primaryMessageId: message?.id ?? null,
              secondaryCursor: JSON.stringify(secondary.cursor),
              primaryCursor: JSON.stringify(primary.cursor),
              secondaryTaskId: first.id,
              primaryTaskId: second.id,
              confirmedCamp:
                care?.kind === 'confirmed' &&
                care.camp?.start === '13:00' &&
                care.camp.end === '14:00',
              explicitBlockingChoice:
                care?.kind === 'confirmed' &&
                'primaryDutyBlocksCare' in care &&
                care.primaryDutyBlocksCare === true,
              explicitChoiceNeedsCare: message?.text?.split('Care coverage needed').length === 3,
              explicitChoiceCard: message?.text ?? null,
            });
          } else {
            facts.absentBlockingChoice =
              care?.kind === 'confirmed' && !Object.hasOwn(care, 'primaryDutyBlocksCare');
            facts.absentChoiceNeedsConfirmation =
              message?.text?.split('Care coverage needs confirmation').length === 3;
            facts.absentChoiceCard = message?.text ?? null;
          }
          await recordProof(driver, blocks ? 'blocking-choice' : 'needs-confirmation', {
            saved,
            secondary,
            primary,
            reads,
          });
        });
      },
      120_000,
    );

    it.each([
      'cleared-before-read',
      'cancelled-before-read',
      'corrected-on-recheck',
      'complete-empty',
      'missing-coverage',
      'stale-coverage',
      'cancelled-on-recheck',
      'withdrawn-during-provider-read',
      'expired-before-recheck',
      'cleared-in-transaction',
      'plan-changed-in-transaction',
      'expired-in-transaction',
    ] as const)(
      'keeps authority and care distinct when %s',
      async (scenario) => {
        await withFixture(driver, '2026-11-28T20:00:00Z', async (f) => {
          if (!f.hasRotaSettings) {
            f.source.cancelled = scenario === 'cancelled-before-read';
            f.source.cancelOnRecheck = scenario === 'cancelled-on-recheck';
            await f.clearRota();
            await f.prepareSchedules();
            const task = await f.admit(secondSunday);
            const result = await f.execute(task.id);
            const savedResult = await f.readback(task.id);
            const label = quietScenarios[scenario as keyof typeof quietScenarios];
            if (label) {
              const quiet = onCallReplayCase.ticks[label];
              ticks.push(
                quietObservation(label, quiet.reason, savedResult.messages.length, f.pushCalls()),
              );
            }
            facts[`control-${scenario}`] = JSON.stringify({
              task,
              result,
              savedResult,
              rotaSettingsAvailable: false,
            });
            return;
          }

          await f.save(secondWeek, [confirmed('2026-12-03', { blocks: true })]);
          await f.prepareSchedules();
          const task = await f.admit(secondSunday);
          switch (scenario) {
            case 'cleared-before-read':
              await f.clearRota();
              break;
            case 'cancelled-before-read':
              f.source.cancelled = true;
              break;
            case 'corrected-on-recheck':
              f.source.correctOnRecheck = true;
              break;
            case 'complete-empty':
              f.source.empty = true;
              break;
            case 'missing-coverage':
              f.source.missing = true;
              break;
            case 'stale-coverage':
              f.source.stale = true;
              break;
            case 'cancelled-on-recheck':
              f.source.cancelOnRecheck = true;
              break;
            case 'withdrawn-during-provider-read':
              f.source.withdrawDuringRead = true;
              break;
            case 'expired-before-recheck':
              f.source.expireAfterRead = true;
              break;
            case 'cleared-in-transaction':
              f.arm(f.clearRota);
              break;
            case 'plan-changed-in-transaction':
              f.arm(() => f.save(secondWeek, null));
              break;
            case 'expired-in-transaction':
              f.arm(async () => {
                f.setClock(new Date(+f.clock() + 60_000));
              });
          }
          const outcome = await f.execute(task.id);
          const saved = await f.readback(task.id);
          expect(f.hookConsumed()).toBe(true);
          expect(saved.ledger).toEqual(
            driver === 'firestore' && scenario === 'plan-changed-in-transaction'
              ? [{ kind: 'weekly-on-call' }]
              : [],
          );
          expect(saved.outbox).toEqual([]);
          expect(f.pushCalls()).toBe(0);
          if (scenario === 'plan-changed-in-transaction') {
            expect(saved.messages).toHaveLength(1);
            expect(saved.messages[0]?.text).toContain('Primary on-call duty');
            expect(saved.messages[0]?.text).toContain('Some care coverage could not be verified.');
            expect(saved.messages[0]?.text).not.toMatch(/Care coverage need|blocking your care/);
            expect(saved.receipts?.every(({ cursor }) => cursor === saved.messages[0]?.id)).toBe(
              true,
            );
          } else {
            expect(saved.receipts).toEqual([]);
            expect(saved.messages).toHaveLength(0);
            if (scenario === 'cancelled-before-read' || scenario === 'complete-empty') {
              expect(outcome).toMatchObject({ outcome: 'done', detail: 'Weekly review quiet' });
              expect(saved.cursor).toMatchObject({ week: secondWeek, messageId: null });
            } else {
              expect(outcome).toMatchObject({
                outcome: 'sleeping',
                detail: 'Weekly review waiting for source coverage',
              });
              expect(saved.cursor).toBeNull();
            }
          }
          const reads = f.reads();
          expect(reads.rotaReads).toBe(
            scenario === 'cleared-before-read'
              ? 0
              : scenario === 'stale-coverage' ||
                  scenario === 'missing-coverage' ||
                  scenario === 'expired-before-recheck' ||
                  scenario === 'withdrawn-during-provider-read'
                ? 1
                : 2,
          );
          if (scenario === 'cleared-before-read') expect(reads.rotaAuthorityReads).toBe(0);
          if (Object.hasOwn(quietScenarios, scenario)) {
            const name = quietScenarios[scenario as keyof typeof quietScenarios];
            const reason =
              outcome.detail === 'Weekly review waiting for source coverage'
                ? 'waiting for source coverage'
                : outcome.detail === 'Weekly review quiet'
                  ? 'weekly review quiet'
                  : (outcome.detail ?? null);
            ticks.push(quietObservation(name, reason, saved.messages.length, f.pushCalls()));
            facts[`control:${name}:cursor`] = JSON.stringify(saved.cursor);
          }
          if (scenario === 'cancelled-on-recheck') {
            f.setClock(new Date(+f.clock() + 15 * 60_000));
            expect(await f.executor.weeklyReviewJob?.(task)).toMatchObject({
              summary: 'Weekly review quiet',
            });
            const retry = await f.readback(task.id);
            expect(retry).toMatchObject({
              messages: [],
              cursor: { week: secondWeek, messageId: null },
            });
            await recordProof(driver, scenario, { outcome, saved, reads, retry });
          } else if (scenario === 'corrected-on-recheck') {
            f.setClock(new Date(+f.clock() + 15 * 60_000));
            expect(await f.executor.weeklyReviewJob?.(task)).toMatchObject({
              summary: 'Weekly review saved',
            });
            const retry = await f.readback(task.id);
            expect(retry.messages).toHaveLength(1);
            expect(retry.messages[0]?.text).toMatch(/Primary on-call duty.*12:00 PM/);
            expect(retry.messages[0]?.text).not.toContain('11:00 AM');
            await recordProof(driver, scenario, { outcome, saved, reads, retry });
          } else {
            await recordProof(driver, scenario, { outcome, saved, reads });
          }
        });
      },
      120_000,
    );

    it('retains an independently authorized closure with unknown care after rota cancellation', async () => {
      await withFixture(driver, '2026-11-28T20:00:00Z', async (f) => {
        f.source.cancelled = true;
        await f.prepareSchedules();
        const task = await f.admit(secondSunday);
        expect(await f.execute(task.id)).toMatchObject({
          outcome: 'done',
          detail: 'Weekly review saved',
        });
        const saved = await f.readback(task.id);
        expect(saved.messages).toHaveLength(1);
        expect(saved.messages[0]?.text).toContain(
          'School closed. Thu, Dec 3. Care coverage is unverified.',
        );
        expect(saved.messages[0]?.text).not.toMatch(/Primary on-call duty|Care coverage needed/);
        expect(saved.cursor?.messageId).toBe(saved.messages[0]?.id);
        expect(saved.receipts).toEqual([
          expect.objectContaining({ cursor: saved.messages[0]?.id }),
        ]);
        expect(saved.ledger).toEqual([]);
        expect(saved.outbox).toEqual([]);
        expect(f.reads().familyReads).toBe(1);
        expect(f.pushCalls()).toBe(0);
        await recordProof(driver, 'independent-closure-with-cancelled-rota', saved);
      });
    }, 120_000);

    it.each(['timely', 'missed'])(
      'retains D8’s %s lead policy',
      async (mode) => {
        await withFixture(driver, '2026-11-08T15:00:00Z', async (f) => {
          await f.save(firstWeek, [
            ...['2026-11-23', '2026-11-24', '2026-11-25'].map((date) => ({
              date,
              kind: 'confirmed' as const,
              ownerCare: null,
              camp: ownerCare,
            })),
            confirmed('2026-11-26'),
            { date: '2026-11-27', kind: 'confirmed', ownerCare: null, camp: null },
          ]);
          await f.prepareSchedules(true);
          let lead: Awaited<ReturnType<typeof f.readback>> | undefined;
          if (mode === 'timely') {
            const task = await f.admit(leadAt, CARE_LEAD_SCHEDULE.name);
            expect(await f.execute(task.id)).toMatchObject({ outcome: 'done' });
            lead = await f.readback(task.id, true);
            expect(lead.messages).toHaveLength(1);
            expect(lead.messages[0]?.text).toMatch(
              /Care coverage needed.*Fri, Nov 27.*9:00 AM.*5:00 PM/,
            );
            expect(lead.receipts?.filter(({ name }) => name === f.fridayGapReceipt)).toEqual([
              expect.objectContaining({ cursor: lead.messages[0]?.id }),
            ]);
            expect(f.reads().rotaReads).toBe(0);
          }
          const task = await f.admit(firstSunday);
          expect(await f.execute(task.id)).toMatchObject({ outcome: 'done' });
          const sunday = await f.readback(task.id);
          expect(sunday.messages).toHaveLength(1);
          const text = sunday.messages[0]?.text;
          expect(text).toContain('Secondary on-call duty');
          if (mode === 'missed')
            expect(text).toMatch(/Care coverage needed.*Fri, Nov 27.*9:00 AM.*5:00 PM/);
          else expect(text).not.toContain('Care coverage needed');
          expect(sunday.receipts?.filter(({ name }) => name === f.fridayGapReceipt)).toEqual([
            expect.objectContaining({ cursor: lead?.messages[0]?.id ?? sunday.messages[0]?.id }),
          ]);
          await recordProof(driver, `d8-${mode}`, { lead, sunday, reads: f.reads() });
        });
      },
      120_000,
    );
  });
}
