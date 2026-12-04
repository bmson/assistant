import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { handleChatTurn } from '@assistant/application';
import { createSchoolRhythmService } from '@assistant/application/school-rhythm';
import { createWeeklyCarePlanService } from '@assistant/application/weekly-care-plan';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { executeTask, runDueSchedules } from '@assistant/core';
import { encryptStoredCredential } from '@assistant/core/mcp-secrets';
import type {
  CareAvailabilityEvidence,
  CareCoverageGrants,
  CareCoverageReaders,
  CareInterval,
  CareWeekPlan,
} from '@assistant/core/proactive/care-coverage';
import {
  agents,
  contacts,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresSchoolRhythmRepository,
  createPostgresWeeklyCarePlanRepository,
  maintenanceCursors,
  proactiveMoments,
  readPostgresSavedBriefing,
  schedules,
  tasks,
} from '@assistant/db';
import {
  createFirestoreSchoolRhythmRepository,
  createFirestoreWeeklyCarePlanRepository,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
  readFirestoreSavedBriefing,
} from '@assistant/firestore';
import { calendarModule } from '@assistant/modules';
import {
  CARE_LEAD_SCHEDULE,
  DAILY_BRIEFING,
  GOOGLE_CALENDAR_READ_SCOPE,
  type PhoneCalendarSnapshotInput,
  savedBriefingMatches,
  scheduledBriefingIdentity,
  WEEKLY_REVIEW_SCHEDULE,
  type WeeklyCarePlanInput,
} from '@assistant/persistence';
import { GoogleClient } from '@assistant/tools/modules/google';
import { eq, like } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { ensureCareLeadSchedule, ensureWeeklyReviewSchedule } from './awareness-schedule.js';
import { type OwnerCareSources, readOwnerWeeklyCareCoverage } from './care-coverage.js';
import { buildDeps, composeFirestoreAgent } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import {
  careReplay,
  careReplayCase,
  dismissalReplay,
  dismissalReplayCase,
} from './proactive-replay-cases.js';
import { type ReplayTick, scoreReplayCase, writeReplayEvidence } from './proactive-replay-score.js';
import { savedSchoolCareSources } from './saved-school-care.js';
import { weeklyReviewJob } from './weekly-review-job.js';

const timeZone = 'America/Los_Angeles';
const weekStart = '2026-11-23';
const now = new Date('2026-11-18T17:00:00Z');
const expiresAt = new Date('2026-11-19T00:00:00Z');
const thursday = '2026-11-26';
const friday = '2026-11-27';
const care = (date: string, start = '09', end = '17'): CareInterval => ({
  start: `${date}T${start}:00:00-08:00`,
  end: `${date}T${end}:00:00-08:00`,
});
const gap = (start: string, end: string) => ({
  start: new Date(start).toISOString(),
  end: new Date(end).toISOString(),
});
const calendars = ['school', 'camp', 'holiday', 'ignored'].map((id) => ({
  id,
  name: id,
  purpose: 'reference' as const,
  timeZone,
}));
const event = (calendarId: string, summary: string, start: string, end: string, allDay = true) => ({
  calendarId,
  summary,
  eventId: `${calendarId}:${start}`,
  start,
  end,
  allDay,
  status: 'confirmed' as const,
  blocksTime: false,
  location: '',
});

for (const driver of ['PostgreSQL', 'Firestore'] as const) {
  it
    .skipIf(driver === 'Firestore' && !process.env.FIRESTORE_EMULATOR_HOST)
    .each(['timely', 'missed', 'Sunday dismissal'] as const)(
    `replays saved care and Sunday dismissal on ${driver} (%s)`,
    async (scenario) => {
      const leadCase = scenario;
      if (!process.env.ASSISTANT_TEST_TARGET_TOKEN || process.env.NODE_ENV === 'production')
        throw new Error('Use pnpm test with isolated targets');
      let fixtureTime = now;
      const store = driver === 'Firestore' ? emulatorStore(() => fixtureTime) : null;
      const sql = store ? null : await createIsolatedTestDatabase();
      const ownerId =
        (sql && (await sql.db.select({ id: agents.id }).from(agents).limit(1))[0]?.id) ||
        randomUUID();
      const owner = {
        id: ownerId,
        name: 'Synthetic Owner',
        email: 'synthetic@example.test',
        timezone: timeZone,
        workspacePrefix: `care/${ownerId}`,
      };
      try {
        vi.stubEnv('ASSISTANT_MODULES', 'calendar');
        vi.stubEnv('GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED', 'true');
        vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'synthetic');
        vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'synthetic');
        vi.stubEnv(
          'GOOGLE_CALENDAR_OAUTH_CALLBACK_URL',
          'https://assistant.example.test/api/oauth/google-calendar/callback',
        );
        vi.stubEnv('MCP_ENC_KEY', 'a'.repeat(64));
        resetConfigForTest();
        if (store) await store.doc('agents', ownerId).set(owner);
        if (sql) await sql.db.update(agents).set({ timezone: timeZone });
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
        const chat = sql
          ? createPostgresApplicationChatPersistence(sql.db)
          : store && new FirestoreApplicationChatPersistence(store, ownerId);
        if (!persistence || !chat) throw new Error('Missing product test adapters');
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(now);
        const cache = persistence?.toolExecution;
        const sharing = cache?.phoneCalendarSharing;
        if (!sharing || !cache) throw new Error('Consent-aware calendar persistence unavailable');
        const publisherId = 'synthetic-phone';
        expect(
          await sharing.apply(
            ownerId,
            {
              command: 'enable',
              publisherId,
              expectedGeneration: 0,
              mutationId: 'enable',
              consentVersion: 1,
              calendars,
            },
            now,
          ),
        ).toMatchObject({ ok: true });

        const snapshot: PhoneCalendarSnapshotInput = {
          timeZone,
          calendars,
          complete: true,
          truncated: false,
          selectionRevision: 1,
          capturedAt: now.toISOString(),
          timeMin: '2026-11-23T08:00:00.000Z',
          timeMax: '2026-11-30T08:00:00.000Z',
          sourceAvailability: calendars.map(({ id }) => ({
            calendarId: id,
            status: 'available',
            complete: true,
          })),
          events: [
            event('school', 'Break', weekStart, '2026-11-28'),
            ...['2026-11-23', '2026-11-24', '2026-11-25'].map((date) => {
              const { start, end } = care(date);
              return event('camp', 'Confirmed enrollment', start, end, false);
            }),
            event('holiday', 'Thanksgiving', thursday, friday),
            event('ignored', 'PRIVATE WORK EVENT', friday, '2026-11-28'),
          ],
        };
        let generation = 1;
        const publish = async (value: PhoneCalendarSnapshotInput, at = now) =>
          expect(
            await sharing.apply(
              ownerId,
              {
                command: 'snapshot',
                publisherId,
                expectedGeneration: generation,
                snapshot: { ...value, selectionRevision: generation },
              },
              at,
            ),
          ).toMatchObject({ ok: true });
        await publish(snapshot);

        const child = {
          id: 'childB',
          school: 'iphone:school',
          camp: 'iphone:camp',
          days: Object.fromEntries(
            ['23', '24', '25', '26', '27'].map((date) => [
              `2026-11-${date}`,
              care(`2026-11-${date}`),
            ]),
          ),
          caregivers: [
            { availability: 'owner-care', work: 'google:owner-work', onCall: 'owner-rota' },
          ],
        };
        let plan: CareWeekPlan = {
          revision: 'plan-1',
          expiresAt,
          holiday: 'iphone:holiday',
          children: [child],
        };
        const allGrants: CareCoverageGrants = {
          revision: 'grant-1',
          sources: {
            'iphone:school': 'school',
            'iphone:camp': 'camp',
            'iphone:holiday': 'holiday',
            'owner-care': 'caregiver',
            'google:owner-work': 'work',
            'owner-rota': 'on-call',
          },
        };
        let grants = allGrants;
        type Availability = Record<string, CareAvailabilityEvidence | null>;
        const validity = {
          observedAt: now,
          expiresAt,
          complete: true,
          window: {
            start: snapshot.timeMin,
            end: snapshot.timeMax,
          },
        };
        const evidence: Availability = {
          'owner-care': {
            ...validity,
            kind: 'caregiver',
            intervals: [care(thursday), care(friday)],
          },
          'owner-rota': { ...validity, kind: 'on-call', intervals: [] },
        };
        const initialCare = evidence['owner-care'] ?? null;
        let busy: Array<CareInterval & { summary: string }> | null = [
          { ...care(friday), summary: 'PRIVATE WORK EVENT' },
        ];
        const initialWork = busy;
        const workApi = vi.fn(async (_path: string, _options?: RequestInit) => ({
          calendars: busy ? { 'owner-work': { busy } } : {},
        }));
        const readAvailability = vi.fn<CareCoverageReaders['readAvailability']>(
          async (_request, source) => evidence[source] ?? null,
        );
        const readers: OwnerCareSources = {
          readPlan: async () => plan,
          readGrants: async () => grants,
          readAvailability,
          workClient: async (owner, source) => {
            expect(owner).toBe(ownerId);
            expect(source).toBe('google:owner-work');
            const api: GoogleClient['api'] = async <T>(path: string, options?: RequestInit) =>
              (await workApi(path, options)) as T;
            return { api };
          },
        };
        const read = (at = now) =>
          readOwnerWeeklyCareCoverage({ ownerId, weekStart, timeZone, now: at }, readers, cache);
        const days = async (at = now) => {
          const result = await read(at);
          expect(result.status).toBe('assessed');
          if (result.status !== 'assessed') throw new Error('Expected assessed week');
          expect(JSON.stringify(result)).not.toMatch(/PRIVATE WORK EVENT|owner-work|owner-rota/);
          return Object.fromEntries(result.days.map((day) => [day.date, day]));
        };

        const readInChat = async (
          text = 'Show me school and care next week',
          askedAt = now,
          source: 'fixture' | 'durable' = 'fixture',
          beforeMessage?: () => Promise<unknown>,
        ) => {
          fixtureTime = askedAt;
          const router = new Proxy(agent.router, {
            get() {
              throw new Error('A deterministic care read must not call the model');
            },
          });
          const response = await handleChatTurn(
            new Request('http://localhost/api/chat', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                messages: [{ id: randomUUID(), role: 'user', parts: [{ type: 'text', text }] }],
              }),
            }),
            { config: agent.config, router, chat, persistence },
          );
          const taskId = response.headers.get('x-async-task');
          const conversationId = response.headers.get('x-conversation-id');
          if (response.status !== 200) throw new Error(await response.text());
          if (!taskId || !conversationId) throw new Error('Expected ordinary chat admission');
          // PostgreSQL task admission takes its timestamp from the database clock.
          // Bind the admitted fixture to D0 before executing its relative request.
          if (sql)
            await sql.db.update(tasks).set({ createdAt: askedAt }).where(eq(tasks.id, taskId));
          const reply = await executeTask(
            executorDeps({
              ...agent,
              router,
              persistence: beforeMessage
                ? {
                    ...persistence,
                    messages: {
                      ...persistence.messages,
                      async append(input) {
                        if (input.weeklyCareFences?.length) await beforeMessage();
                        return persistence.messages.append(input);
                      },
                    },
                  }
                : persistence,
              ...(sql ? { db: sql.db } : {}),
              careCoverageSources: source === 'fixture' ? readers : undefined,
            }),
            taskId,
          );
          expect(reply).toMatchObject({ outcome: 'done' });
          const history = await chat.listMessages(ownerId, conversationId);
          const answer = history?.messages.findLast(
            (message) => message.taskId === taskId && message.role === 'assistant',
          )?.text;
          if (!answer) throw new Error('Expected a persisted chat answer');
          return answer;
        };

        // Use the persisted C6/B2 settings path with only the provider emulated.
        const earlyPrep = new Date(Date.parse(careReplay.priorSunday) - 5 * 60_000);
        vi.setSystemTime(earlyPrep);
        fixtureTime = earlyPrep;
        const selected = 'fixture-school@example.test';
        const childId = randomUUID();
        const durableChild = {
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
        if (sql) await sql.db.insert(contacts).values(durableChild);
        else await store?.doc('contacts', childId).set({ ...durableChild, agentId: ownerId });
        const connection = persistence.googleCalendarConnection;
        const schoolRhythm = sql
          ? createPostgresSchoolRhythmRepository(sql.db)
          : agent.firestoreStore && createFirestoreSchoolRhythmRepository(agent.firestoreStore);
        if (!connection?.getHousehold || !schoolRhythm) throw new Error('Missing C6 composition');
        const connectionId = randomUUID();
        const hash = 'a'.repeat(64);
        await connection.begin(ownerId, {
          id: connectionId,
          nonce: 'fixture',
          verifierEncrypted: 'fixture',
          stateHash: hash,
          expiresAt: new Date(+earlyPrep + 60_000).toISOString(),
          outcome: 'pending',
        });
        const consent = await connection.consume(ownerId, connectionId, hash, earlyPrep);
        if (!consent) throw new Error('Expected synthetic owner connection');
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
              account: { subject: 'fixture-owner', email: 'synthetic@example.test' },
              refreshTokenEncrypted: encryptStoredCredential('fixture-refresh'),
              accessTokenEncrypted: encryptStoredCredential('fixture-access'),
              scopes: ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE],
              connectedAt: earlyPrep.toISOString(),
              accessTokenExpiresAt:
                scenario === 'Sunday dismissal'
                  ? '2026-11-30T00:00:00.000Z'
                  : new Date(+earlyPrep + 3_600_000).toISOString(),
            },
            earlyPrep,
          ),
        ).toBe(true);
        const selectionRevision = randomUUID();
        expect(
          await connection.saveHousehold(ownerId, connectionId, null, {
            revision: selectionRevision,
            choices: [{ id: selected, purpose: 'school' }],
          }),
        ).toBe(true);
        const attributionRevision = randomUUID();
        expect(
          await connection.saveHouseholdRole?.(
            ownerId,
            connectionId,
            selectionRevision,
            attributionRevision,
            childId,
            'child',
          ),
        ).toBe(true);
        expect(await readInChat(undefined, now, 'durable')).toContain('School status unverified');
        const readContacts = persistence.listHouseholdCalendarContacts;
        if (!readContacts) throw new Error('Missing owner-scoped contacts reader');
        const schoolSettings = createSchoolRhythmService({
          repository: schoolRhythm,
          connections: connection,
          contacts: readContacts,
          schoolSources: async () => [{ id: selected, name: 'Fixture School' }],
        });
        const before = await schoolSettings.setup(ownerId, childId);
        const saved = await schoolSettings.save(
          ownerId,
          childId,
          before.revision,
          before.authorityRevision,
          {
            schoolName: 'Fixture School',
            calendarId: selected,
            placeId: null,
            timeZone,
            weekdays: [1, 2, 3, 4, 5],
            careStart: '09:00',
            dismissal: '15:00',
            careEnd: '17:00',
            adjustments: [
              { date: '2026-11-24', kind: 'early-dismissal', dismissal: '13:10' },
              { date: friday, kind: 'closed' },
            ],
          },
        );
        expect(saved.active).toBe(true);
        const schoolZone = 'America/New_York';
        const decoyId = 'same-name-decoy@example.test';
        const eventPath = `/calendars/${encodeURIComponent(selected)}/events?`;
        const notice = (overrides: Record<string, unknown> = {}) => ({
          id: 'school-break-hours',
          etag: '"revision-1"',
          summary: 'School-wide early dismissal — pickup 1:00 PM',
          status: 'confirmed',
          start: { date: weekStart },
          end: { date: '2026-11-28' },
          ...overrides,
        });
        const pages: unknown[] = [];
        let activeMorningEvent: ReturnType<typeof notice> | undefined;
        const botCalendar =
          scenario === 'Sunday dismissal' ? agent.modules.requireExports(calendarModule) : null;
        // The process-cached PostgreSQL module may already exist from S05.
        // Attach the synthetic connection at the provider boundary for S04 only.
        const primaryConnection =
          botCalendar && vi.spyOn(botCalendar, 'configured').mockReturnValue(true);
        const primaryId = 'fixture-briefing-primary@example.test';
        const primaryPath = `/calendars/${encodeURIComponent(primaryId)}/events?`;
        let primaryCalendarReads = 0;
        let exactCalendarReads = 0;
        let providerReads = 0;
        let revokeOnRead = false;
        const provider = vi.spyOn(GoogleClient.prototype, 'api').mockImplementation(async function (
          this: GoogleClient,
          path,
        ) {
          if (this === botCalendar) {
            if (path.startsWith('https://www.googleapis.com/calendar/v3/users/me/calendarList?'))
              return {
                items: [
                  {
                    id: primaryId,
                    summary: 'Fixture Primary',
                    primary: true,
                    accessRole: 'owner',
                    dataOwner: agent.config.ASSISTANT_EMAIL,
                  },
                ],
              };
            if (path.startsWith(`https://www.googleapis.com/calendar/v3${primaryPath}`)) {
              primaryCalendarReads++;
              return { items: [] };
            }
            throw new Error('Unexpected request on the synthetic primary calendar');
          }
          if (path.startsWith(`https://www.googleapis.com/calendar/v3${eventPath}`)) {
            exactCalendarReads++;
            if (scenario === 'Sunday dismissal' && !activeMorningEvent) {
              const request = new URL(path);
              expect(request.searchParams.get('timeMin')).toBe('2026-11-23T05:00:00.000Z');
              expect(request.searchParams.get('timeMax')).toBe('2026-11-30T05:00:00.000Z');
              expect(request.searchParams.get('showDeleted')).toBe('true');
            }
            return pages.shift() ?? { items: activeMorningEvent ? [activeMorningEvent] : [] };
          }
          if (path.includes(`/calendars/${encodeURIComponent(decoyId)}/events?`)) {
            return {
              items: [notice({ summary: 'School-wide early dismissal — pickup 2:30 PM' })],
            };
          }
          if (!path.startsWith('https://www.googleapis.com/calendar/v3/users/me/calendarList?'))
            throw new Error('Only the current Calendar roster is read for saved school settings');
          providerReads++;
          if (revokeOnRead && providerReads === 2) {
            expect(
              await connection.saveHousehold(ownerId, connectionId, selectionRevision, {
                revision: randomUUID(),
                choices: [{ id: selected, purpose: 'ignore' }],
              }),
            ).toBe(true);
          }
          return {
            items: [
              {
                id: selected,
                summary: 'Fixture School',
                accessRole: 'owner',
                dataOwner: 'synthetic@example.test',
              },
              ...(scenario === 'Sunday dismissal'
                ? [
                    {
                      id: decoyId,
                      summary: 'Fixture School',
                      accessRole: 'owner',
                      dataOwner: 'synthetic@example.test',
                    },
                  ]
                : []),
            ],
          };
        });
        try {
          if (scenario === 'Sunday dismissal') {
            if (!saved.settings) throw new Error('Missing school settings');
            await schoolSettings.save(ownerId, childId, saved.revision, saved.authorityRevision, {
              ...saved.settings,
              timeZone: schoolZone,
              adjustments: [],
            });
            const sunday = new Date('2026-11-23T02:00:00Z'); // Sunday 18:00 Pacific
            const sundayClock = () => sunday;
            vi.setSystemTime(sunday);
            fixtureTime = sunday;
            const push = vi.fn(async () => {
              throw new Error('Unexpected notification');
            });
            const runtime = {
              ...agent,
              persistence,
              ...(sql ? { db: sql.db } : {}),
              outOfBandNotifier: { notifyOwner: push, notifyApprovals: push },
            };
            const school = savedSchoolCareSources(runtime);
            if (!school) throw new Error('Missing selected school scope');
            const request = { ownerId, weekStart, timeZone, now: sunday };
            const ticks: ReplayTick[] = [];
            const quiet = (name: string, reason: string) => {
              ticks.push({
                name,
                elapsedMinutes: 0,
                candidates: 0,
                selected: null,
                reason,
                moments: [],
                ownerNotices: 0,
                pushSinkCalls: 0,
                pushAcknowledged: false,
              });
            };
            const old = notice({ summary: 'School-wide early dismissal — pickup 12:30 PM' });
            const corrected = notice({ etag: '"revision-2"' });
            const occurrences = dismissalReplay.mornings.map(({ date }) => ({
              date,
              pickupAt: `${date}T18:00:00.000Z`,
              eventId: corrected.id,
              revision: corrected.etag,
            }));
            const schoolRecord = await schoolRhythm.read(ownerId, childId);
            const expectedPublication = {
              ownerId,
              childId,
              schoolId: schoolRecord?.schoolId,
              schoolRevision: schoolRecord?.revision,
              calendarId: selected,
              weekStart,
              timeZone: schoolZone,
              pickup: '13:00',
              occurrences,
              expiresAt,
            };
            const dismissalReader = (
              school as OwnerCareSources & {
                readDismissals?: (
                  scope: typeof request,
                ) => Promise<Array<typeof expectedPublication>>;
              }
            ).readDismissals?.bind(school);
            if (dismissalReader) {
              pages.push({ items: [] }, { items: [] });
              expect(await dismissalReader(request)).toEqual([]);
            }
            quiet('same-name decoy', 'calendar not selected');
            if (dismissalReader) {
              pages.push(
                { items: [notice()] },
                { items: [notice({ summary: 'Early dismissal' })] },
              );
              expect(await dismissalReader(request)).toEqual([]);
              pages.push({ items: [old] }, { items: [corrected] });
            }
            quiet('withheld or conflicting evidence', 'source withheld');
            const correctedEvidence = dismissalReader ? await dismissalReader(request) : [];
            if (correctedEvidence.length)
              expect(correctedEvidence).toMatchObject([
                {
                  ownerId,
                  childId,
                  calendarId: selected,
                  weekStart,
                  timeZone: schoolZone,
                  pickup: '13:00',
                  occurrences,
                },
              ]);
            quiet('obsolete amended pickup', 'revision superseded');
            const publication = correctedEvidence[0] ?? expectedPublication;
            const exactFinding = createHash('sha256')
              .update(
                JSON.stringify([
                  'school-dismissal',
                  childId,
                  publication.schoolId,
                  publication.schoolRevision,
                  selected,
                  weekStart,
                  schoolZone,
                  publication.occurrences,
                ]),
              )
              .digest('hex');
            const actualStore = runtime.firestoreStore;
            const schedulesRepo = sql
              ? createPostgresScheduleRepository(sql.db)
              : actualStore && new FirestoreScheduleRepository(actualStore);
            if (!schedulesRepo) throw new Error('Missing schedule store');
            const prep = new Date(+sunday - 60_000);
            if (sql) {
              await sql.db.update(schedules).set({ enabled: false });
              await sql.db
                .update(schedules)
                .set({ enabled: true, nextRunAt: null })
                .where(eq(schedules.name, WEEKLY_REVIEW_SCHEDULE.name));
            } else if (actualStore) {
              await ensureWeeklyReviewSchedule(actualStore, ownerId, prep);
            }
            await runDueSchedules(schedulesRepo, timeZone, { now: prep });
            const [scheduled] = await runDueSchedules(schedulesRepo, timeZone, { now: sunday });
            if (!scheduled) throw new Error('Missing Sunday occurrence');
            const task = await persistence.executionContext.getTask(ownerId, scheduled.taskId);
            if (!task) throw new Error('Missing Sunday task');
            const readCursor = async (name: string) =>
              actualStore
                ? (await actualStore.doc('maintenanceCursors', name).get()).get('cursor')
                : sql &&
                  (
                    await sql.db
                      .select()
                      .from(maintenanceCursors)
                      .where(eq(maintenanceCursors.name, name))
                  )[0]?.cursor;
            const readTaskMessages = async (taskId: string) => {
              const { conversations } = await chat.listConversations(ownerId, { archived: false });
              return (
                await Promise.all(conversations.map(({ id }) => chat.listMessages(ownerId, id)))
              )
                .flatMap((page) => page?.messages ?? [])
                .filter((message) => message.taskId === taskId);
            };
            const cursorKey = `weekly-review-v1:${ownerId}`;
            expect(task.externalEventId?.endsWith(`:${sunday.toISOString()}`)).toBe(true);
            const executor = executorDeps(runtime, sundayClock);
            const run = executor.weeklyReviewJob;
            if (!run) throw new Error('Missing Sunday job');
            const cancellation = { items: [{ id: 'school-break-hours', status: 'cancelled' }] };
            pages.push(...Array.from({ length: 4 }, () => ({ items: [corrected] })));
            const sundayResult = await executeTask(executor, task.id);
            const cursor = await readCursor(cursorKey);
            const decision = JSON.parse(cursor ?? 'null') as {
              messageId: string | null;
              delivered: string[];
              week: string;
            } | null;
            const messages = await readTaskMessages(task.id);
            const sundayMessage = messages.find(({ id }) => id === decision?.messageId);
            const repeated = await run(task);
            expect(await readTaskMessages(task.id)).toEqual(messages);
            const sundayText = JSON.stringify(sundayMessage?.parts ?? []);
            const sundayGrounded = sundayText.includes(
              'Early dismissal all week, pickups at 1:00 PM EST',
            );
            ticks.push({
              name: dismissalReplay.sunday,
              elapsedMinutes: 0,
              candidates: correctedEvidence.length,
              selected: null,
              reason: null,
              moments: [],
              weeklyReview: {
                channel: 'stack',
                outcome: sundayResult.outcome,
                detail: sundayResult.detail ?? null,
                occurrenceAt: sunday.toISOString(),
                executedAt: sundayMessage?.createdAt.toISOString() ?? sunday.toISOString(),
                cursorWeek: decision?.week ?? null,
                cards:
                  sundayGrounded && sundayMessage
                    ? [
                        {
                          kind: 'school-day-change',
                          exactSource: decision?.delivered.includes(exactFinding) === true,
                          elapsedMinutes: (+sundayMessage.createdAt - +sunday) / 60_000,
                          durableCard: sundayMessage.id === decision?.messageId,
                          groundedCard: sundayGrounded,
                        },
                      ]
                    : [],
              },
              ownerNotices: messages.length,
              pushSinkCalls: push.mock.calls.length,
              pushAcknowledged: false,
            });
            quiet('repeat Sunday occurrence', 'already published');
            expect(
              provider.mock.calls.some(([path]) => path.includes(encodeURIComponent(decoyId))),
            ).toBe(false);
            expect(push).not.toHaveBeenCalled();
            // A new source read sees the cancellation, while the committed Sunday
            // occurrence is stable across retries.
            pages.push(cancellation, cancellation);
            if (dismissalReader) expect(await dismissalReader(request)).toEqual([]);
            quiet('cancelled school notice', 'event cancelled');
            const proof = process.env.ASSISTANT_D8_DISMISSAL_PROOF_DIR;
            if (proof) {
              await writeFile(
                join(proof, `sunday-${driver.toLowerCase()}.json`),
                JSON.stringify(
                  {
                    occurrence: task.externalEventId,
                    ownerTimeZone: timeZone,
                    schoolTimeZone: schoolZone,
                    decision,
                    publication,
                    message: sundayMessage,
                    pushCalls: push.mock.calls.length,
                  },
                  null,
                  2,
                ),
              );
            }
            // The school source stays authorized. The separate S05 phone snapshot
            // is stale by these mornings and is unnecessary for the S04 owner.
            expect(
              await sharing.apply(
                ownerId,
                { command: 'revoke', publisherId, expectedGeneration: generation },
                sunday,
              ),
            ).toMatchObject({ ok: true });
            activeMorningEvent = corrected;
            const daily = await schedulesRepo.ensure({
              agentId: ownerId,
              name: DAILY_BRIEFING,
              cron: '45 7 * * *',
              taskTemplate: { type: 'scheduled', budgetUsdLimit: '0.10', job: 'briefing.compose' },
              nextRunAt: null,
            });
            expect(daily.cron).toBe('45 7 * * *');
            expect(await schedulesRepo.setOwnerEnabled(ownerId, daily.id, true)).toBe(true);
            expect(await runDueSchedules(schedulesRepo, timeZone, { now: sunday })).toEqual([]);

            const morningEvidence = [];
            for (const { tick, date, at } of dismissalReplay.mornings) {
              const morning = new Date(at);
              vi.setSystemTime(morning);
              fixtureTime = morning;
              const occurrence = publication.occurrences.find((item) => item.date === date);
              const currentSchool = await schoolRhythm.read(ownerId, childId);
              const activeConnection = await connection.getHousehold(ownerId);
              expect(currentSchool).toMatchObject({
                revision: publication.schoolRevision,
                settings: { weekdays: [1, 2, 3, 4, 5], timeZone: schoolZone, adjustments: [] },
                permission: { calendarId: selected },
              });
              expect(activeConnection?.household?.choices).toContainEqual({
                id: selected,
                purpose: 'school',
              });
              expect(occurrence).toMatchObject({
                date,
                eventId: corrected.id,
                revision: corrected.etag,
                pickupAt: `${date}T18:00:00.000Z`,
              });
              if (!occurrence) throw new Error('Missing eligible pickup');
              const scheduledMornings = await runDueSchedules(schedulesRepo, timeZone, {
                now: morning,
              });
              const due = scheduledMornings.filter(({ schedule }) => schedule === DAILY_BRIEFING);
              expect(due).toHaveLength(1);
              const [scheduledBriefing] = due;
              if (!scheduledBriefing) throw new Error('Missing Daily Briefing occurrence');
              const morningTask = await persistence.executionContext.getTask(
                ownerId,
                scheduledBriefing.taskId,
              );
              if (!morningTask) throw new Error('Missing scheduled Daily Briefing task');
              expect(scheduledBriefingIdentity(morningTask)).toEqual({
                scheduleId: daily.id,
                agentId: ownerId,
                taskId: morningTask.id,
              });
              expect(morningTask.externalEventId).toBe(`schedule:${daily.id}:${at}`);
              const sourceReadsBefore = exactCalendarReads;
              const primaryReadsBefore = primaryCalendarReads;
              const pushesBefore = push.mock.calls.length;
              const execution = await executeTask(
                executorDeps(runtime, () => morning),
                morningTask.id,
              );
              expect(execution.outcome).toBe('done');
              const reopened = await persistence.executionContext.getTask(ownerId, morningTask.id);
              expect(reopened?.status).toBe('done');
              expect(reopened?.progress?.slice(0, 200)).toBe(execution.detail);
              if (dismissalReader)
                expect(exactCalendarReads - sourceReadsBefore).toBeGreaterThan(0);
              expect(reopened?.progress).not.toContain('calendar_unavailable');
              const savedBriefings = (await readTaskMessages(morningTask.id)).filter((message) =>
                savedBriefingMatches(message, morningTask.id),
              );
              const savedPublication = sql
                ? await readPostgresSavedBriefing(sql.db, ownerId, morningTask.id)
                : actualStore &&
                  (await readFirestoreSavedBriefing(actualStore, ownerId, morningTask.id));
              type DismissalItem = {
                title: string;
                detail?: string;
                note?: string;
                date?: string;
                pickupAt?: string;
                source?: { calendarId: string; eventId: string; revision: string };
              };
              const items = savedBriefings.flatMap((message) =>
                (
                  message.parts as Array<{
                    type: string;
                    data?: { kind: string; sections: Array<{ items?: DismissalItem[] }> };
                  }>
                ).flatMap(({ type, data }) => {
                  if (type !== 'data-card' || data?.kind !== 'briefing') return [];
                  return data.sections.flatMap(({ items = [] }) =>
                    items
                      .filter(({ title, detail, note }) =>
                        /early dismissal|\bpick[ -]?up\b/i.test([title, detail, note].join(' ')),
                      )
                      .map((item) => ({ item, message })),
                  );
                }),
              );
              const cards = items.map(({ item, message }) => ({
                kind: 'school-day-change',
                exactSource:
                  item.source?.calendarId === selected &&
                  item.source?.eventId === occurrence.eventId &&
                  item.source?.revision === occurrence.revision,
                elapsedMinutes: (+message.createdAt - +morning) / 60_000,
                durableCard: savedPublication?.messageId === message.id,
                groundedCard: item.date === date && item.pickupAt === occurrence.pickupAt,
              }));
              ticks.push({
                name: tick,
                elapsedMinutes: 0,
                candidates: null,
                selected: null,
                reason: null,
                moments: [],
                briefing: {
                  outcome: savedPublication ? 'delivered' : null,
                  occurrenceAt: at,
                  detail: execution.detail,
                  taskId: morningTask.id,
                  messageIds: savedBriefings.map(({ id }) => id),
                  cards,
                },
                ownerNotices: new Set(items.map(({ message }) => message.id)).size,
                pushSinkCalls: push.mock.calls.length - pushesBefore,
                pushAcknowledged: false,
              });
              morningEvidence.push({
                ...occurrence,
                occurrenceAt: at,
                taskId: morningTask.id,
                externalEventId: morningTask.externalEventId,
                completedStatus: reopened?.status,
                completedProgress: reopened?.progress,
                savedPublication,
                savedBriefings: savedBriefings.map(({ id, createdAt, parts, text }) => ({
                  id,
                  createdAt,
                  parts,
                  text,
                })),
                selectedCalendarReads: exactCalendarReads - sourceReadsBefore,
                primaryCalendarReads: primaryCalendarReads - primaryReadsBefore,
                items,
              });
            }

            // Reopen the Sunday decision after all morning jobs. A later
            // authorization change must also prevent a fresh source read.
            expect(await readCursor(cursorKey)).toBe(cursor);
            expect(await readTaskMessages(task.id)).toEqual(messages);
            expect(
              Object.values(
                (await school.readGrants({ ...request, now: fixtureTime }))?.sources ?? {},
              ),
            ).toEqual(['school']);
            const readsBeforeWithdrawal = exactCalendarReads;
            expect(
              await connection.saveHousehold(ownerId, connectionId, selectionRevision, {
                revision: randomUUID(),
                choices: [{ id: selected, purpose: 'ignore' }],
              }),
            ).toBe(true);
            expect((await school.readGrants({ ...request, now: fixtureTime }))?.sources).toEqual(
              {},
            );
            if (dismissalReader)
              expect(await dismissalReader({ ...request, now: fixtureTime })).toEqual([]);
            expect(exactCalendarReads).toBe(readsBeforeWithdrawal);
            expect(await readCursor(cursorKey)).toBe(cursor);
            expect(await readTaskMessages(task.id)).toEqual(messages);
            quiet('withdrawn school selection', 'authorization unavailable');
            const decoyReads = provider.mock.calls.filter(([path]) =>
              path.includes(encodeURIComponent(decoyId)),
            ).length;
            expect(decoyReads).toBe(0);

            writeReplayEvidence(
              driver === 'PostgreSQL' ? 'postgres' : 'firestore',
              [
                scoreReplayCase(dismissalReplayCase, ticks, {
                  schoolZone: publication.timeZone,
                  pickup: publication.pickup,
                  eligibleDays: publication.occurrences.length,
                  selectedCalendar: publication.calendarId,
                  schoolRevision: publication.schoolRevision ?? null,
                  sundayOccurrence: task.externalEventId,
                  sundayMessageId: sundayMessage?.id ?? null,
                  sundayRetry: JSON.stringify(repeated),
                  dismissalReaderAvailable: Boolean(dismissalReader),
                  sundayDecision: cursor,
                  morningReadbacks: JSON.stringify(morningEvidence),
                  decoyReads,
                  pushCalls: push.mock.calls.length,
                }),
              ],
              'school-dismissal',
            );
            return;
          }
          const durable = await readInChat(undefined, now, 'durable');
          expect(durable).toContain(
            '2026-11-24 · Fixture Child · Early dismissal · Pick up at 1:10 PM',
          );
          expect(durable).toContain('Coverage unverified for 1:10 PM–5:00 PM');
          expect(durable).toContain('2026-11-27 · Fixture Child · School closed');
          expect(durable).not.toMatch(/Uncovered|No camp during care hours/);
          expect(providerReads).toBe(2);
          if (!saved.settings) throw new Error('The synthetic school settings were not saved');
          const dates = ['2026-11-23', '2026-11-24', '2026-11-25', thursday, friday];
          const full = await schoolSettings.save(
            ownerId,
            childId,
            saved.revision,
            saved.authorityRevision,
            {
              ...saved.settings,
              adjustments: dates.map((date) => ({ date, kind: 'closed' })),
            },
          );
          const actualStore = agent.firestoreStore;
          const carePlans = sql
            ? createPostgresWeeklyCarePlanRepository(sql.db)
            : actualStore && createFirestoreWeeklyCarePlanRepository(actualStore);
          if (!carePlans || !full.revision) throw new Error('Weekly care repository unavailable');
          const settings = createWeeklyCarePlanService({
            repository: carePlans,
            readSchool: async (...args) => (await schoolSettings.readDay(...args)).care,
          });
          let revision: string | null = null;
          const savePlan = async (days: WeeklyCarePlanInput | null) => {
            const result = await settings.save(
              ownerId,
              childId,
              weekStart,
              revision,
              full.revision,
              days,
            );
            revision = result.revision;
            return result;
          };
          const hours = { start: '09:00', end: '17:00' };
          const partial: WeeklyCarePlanInput = [
            ...dates
              .slice(0, 3)
              .map((date) => ({ date, kind: 'confirmed' as const, camp: hours, ownerCare: null })),
            { date: thursday, kind: 'confirmed', camp: null, ownerCare: hours },
          ];
          const complete: WeeklyCarePlanInput = [
            ...partial,
            { date: friday, kind: 'confirmed', camp: null, ownerCare: null },
          ];
          const push = vi.fn(async () => undefined);
          const weeklyRuntime = {
            ...agent,
            persistence,
            outOfBandNotifier: { ...agent.outOfBandNotifier, notifyOwner: push },
            ...(sql ? { db: sql.db } : {}),
          };
          const scheduleRepository = sql
            ? createPostgresScheduleRepository(sql.db)
            : actualStore && new FirestoreScheduleRepository(actualStore);
          if (!scheduleRepository) throw new Error('Weekly schedule repository unavailable');
          if (sql) {
            await sql.db.update(schedules).set({ enabled: false });
            await sql.db
              .update(schedules)
              .set({ enabled: true, nextRunAt: null })
              .where(eq(schedules.name, WEEKLY_REVIEW_SCHEDULE.name));
            await sql.db
              .update(schedules)
              .set({ enabled: true, nextRunAt: new Date(careReplay.missedLeadSlot) })
              .where(eq(schedules.name, CARE_LEAD_SCHEDULE.name));
          } else if (actualStore) {
            await ensureWeeklyReviewSchedule(actualStore, ownerId, earlyPrep);
            await ensureCareLeadSchedule(
              actualStore,
              ownerId,
              new Date(Date.parse(careReplay.missedLeadSlot) - 60_000),
            );
          }
          const setClock = (at: Date) => {
            vi.setSystemTime(at);
            fixtureTime = at;
          };
          const scheduleReview = async (
            at: Date,
            occurrenceAt: string,
            scheduleName: string = WEEKLY_REVIEW_SCHEDULE.name,
          ) => {
            setClock(at);
            const runs = (await runDueSchedules(scheduleRepository, timeZone, { now: at })).filter(
              ({ schedule }) => schedule === scheduleName,
            );
            expect(runs).toHaveLength(1);
            const id = runs[0]?.taskId;
            if (!id) throw new Error('Expected a weekly review schedule task');
            const task = await persistence.executionContext.getTask(ownerId, id);
            if (!task) throw new Error('Missing scheduled task readback');
            expect(task.externalEventId?.endsWith(`:${occurrenceAt}`)).toBe(true);
            return task;
          };
          const key = `weekly-review-v1:${ownerId}`;
          const readCursor = async (cursorKey = key) => {
            const cursor = actualStore
              ? (await actualStore.doc('maintenanceCursors', cursorKey).get()).get('cursor')
              : sql &&
                (
                  await sql.db
                    .select()
                    .from(maintenanceCursors)
                    .where(eq(maintenanceCursors.name, cursorKey))
                )[0]?.cursor;
            return typeof cursor === 'string'
              ? (JSON.parse(cursor) as {
                  week: string;
                  messageId: string | null;
                  delivered: string[];
                })
              : null;
          };
          const readWeeklyCards = async (taskId: string) => {
            const { conversations } = await chat.listConversations(ownerId, { archived: false });
            return (
              await Promise.all(
                conversations
                  .filter(({ channel }) => channel === 'chat')
                  .map(({ id }) => chat.listMessages(ownerId, id)),
              )
            )
              .flatMap((page) => page?.messages ?? [])
              .filter(({ taskId: id, role }) => id === taskId && role === 'assistant')
              .map((message) => {
                const parts = message.parts as Array<{
                  type: string;
                  data?: {
                    kind?: string;
                    id?: string;
                    review?: string;
                    date?: string;
                    sections?: Array<{ items?: Array<{ title: string; detail: string }> }>;
                  };
                }>;
                const weekly = parts.flatMap(({ type, data }) =>
                  type === 'data-card' &&
                  data?.kind === 'briefing' &&
                  (data.review === 'weekly' || data.id?.startsWith('break-coverage:'))
                    ? [data]
                    : [],
                );
                const items = weekly
                  .flatMap(({ sections }) => sections ?? [])
                  .flatMap(({ items }) => items ?? []);
                return {
                  message,
                  weekly,
                  items,
                  findings: items.filter(({ title }) => title.includes('Care coverage needed')),
                };
              });
          };
          const fridayGap = gap(care(friday).start, care(friday).end);
          const fridayKey = createHash('sha256')
            .update(JSON.stringify(['care', childId, fridayGap.start, fridayGap.end]))
            .digest('hex');
          const receiptKey = `break-coverage:${fridayKey}`;
          const receiptPrefix = `school-care-delivery:${ownerId}:`;
          const receiptName = `${receiptPrefix}${fridayKey}`;
          const readReceipts = async () =>
            actualStore
              ? (
                  await actualStore
                    .collection('maintenanceCursors')
                    .where('name', '>=', receiptPrefix)
                    .where('name', '<', `${receiptPrefix}\uffff`)
                    .get()
                ).docs.map((row) => ({
                  name: row.get('name'),
                  cursor: row.get('cursor'),
                  updatedAt: row.get('updatedAt').toDate(),
                }))
              : sql
                ? await sql.db
                    .select()
                    .from(maintenanceCursors)
                    .where(like(maintenanceCursors.name, `${receiptPrefix}%`))
                : [];
          const readPulseRows = async () =>
            actualStore
              ? (
                  await actualStore
                    .collection('proactiveMoments')
                    .where('agentId', '==', ownerId)
                    .get()
                ).size
              : sql
                ? (
                    await sql.db
                      .select()
                      .from(proactiveMoments)
                      .where(eq(proactiveMoments.agentId, ownerId))
                  ).length
                : 0;
          const formatStamp = new Intl.DateTimeFormat('en-US', {
            timeZone,
            weekday: 'short',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
          });
          const fridayDetail = `${formatStamp.format(new Date(fridayGap.start))} – ${formatStamp.format(new Date(fridayGap.end))}. Confirm who can cover this time.`;
          const elapsed = (at: Date) => (+at - Date.parse(careReplay.windowStart)) / 60_000;
          const observeWeekly = (
            name: string,
            at: Date,
            occurrenceAt: string,
            outcome: Awaited<ReturnType<typeof executeTask>>,
            notices: Awaited<ReturnType<typeof readWeeklyCards>>,
            cursor: Awaited<ReturnType<typeof readCursor>>,
            pushSinkCalls: number,
            receiptMatches = false,
          ): ReplayTick => ({
            name,
            elapsedMinutes: elapsed(at),
            candidates: null,
            selected: notices.length ? 'weekly-review' : null,
            reason: outcome.detail ?? null,
            moments: [],
            ownerNotices: notices.length,
            pushSinkCalls,
            pushAcknowledged: false,
            weeklyReview: {
              outcome: outcome.outcome,
              channel: 'stack',
              detail: outcome.detail ?? null,
              occurrenceAt,
              executedAt: at.toISOString(),
              cursorWeek: cursor?.week ?? null,
              cards: notices
                .filter(({ findings }) => findings.length > 0)
                .map(({ message, weekly, items, findings }) => ({
                  kind: 'break-coverage',
                  exactSource:
                    cursor?.messageId === message.id &&
                    cursor.week === (receiptMatches ? careReplay.earlySweep : weekStart) &&
                    cursor.delivered.length === 1 &&
                    cursor.delivered[0] === fridayKey &&
                    weekly[0]?.id === (receiptMatches ? receiptKey : `${key}:${weekStart}`) &&
                    weekly[0]?.date === `${weekStart} to 2026-11-29`,
                  elapsedMinutes: elapsed(message.createdAt),
                  durableCard: weekly.length === 1,
                  groundedCard: items.length === 1 && findings[0]?.detail === fridayDetail,
                })),
            },
          });

          const realSources = savedSchoolCareSources(weeklyRuntime);
          if (!realSources) throw new Error('Missing ordinary C7 source');
          const withdrawAfterRead = (
            task: Parameters<typeof weeklyReviewJob>[1],
            clock: () => Date,
          ) =>
            weeklyReviewJob(weeklyRuntime, task, clock, undefined, async (request) => {
              let witness:
                | import('@assistant/core/proactive/care-coverage').CareCoverageWitness
                | undefined;
              const result = await readOwnerWeeklyCareCoverage(
                request,
                realSources,
                cache,
                (value) => {
                  witness = value;
                },
              );
              if (!witness || result.status !== 'assessed') return null;
              const original = witness.isCurrent;
              return {
                ...witness,
                days: result.days,
                async isCurrent(at) {
                  const current = await original(at);
                  expect(current).toBe(true);
                  await savePlan(null);
                  return current;
                },
              };
            });
          setClock(earlyPrep);
          expect((await savePlan(complete)).days).toEqual(complete);
          let earlyTick: ReplayTick | undefined;
          if (leadCase === 'timely') {
            const early = new Date(careReplay.earlySweep);
            const earlyTask = await scheduleReview(
              early,
              careReplay.earlySweep,
              CARE_LEAD_SCHEDULE.name,
            );
            const leadCursorKey = `school-care-lead-v1:${ownerId}`;
            const earlyClock = () => early;
            const earlyExecutor = executorDeps(weeklyRuntime, earlyClock);
            const earlyJob = earlyExecutor.weeklyReviewJob;
            if (!earlyJob) throw new Error('Missing scheduled review job');
            const beforeEarlyPush = push.mock.calls.length;

            await savePlan(partial);
            expect(await earlyJob(earlyTask)).toMatchObject({ done: false });
            expect(await readWeeklyCards(earlyTask.id)).toEqual([]);
            expect(await readReceipts()).toEqual([]);
            expect(await readCursor(leadCursorKey)).toBeNull();

            await savePlan(complete);
            expect(await withdrawAfterRead(earlyTask, earlyClock)).toMatchObject({ done: false });
            expect(await readWeeklyCards(earlyTask.id)).toEqual([]);
            expect(await readReceipts()).toEqual([]);
            expect(await readCursor(leadCursorKey)).toBeNull();

            await savePlan(complete);
            const [earlyResult, concurrentResult] = await Promise.all([
              executeTask(earlyExecutor, earlyTask.id),
              earlyJob(earlyTask),
            ]);
            expect(earlyResult).toMatchObject({ outcome: 'done', detail: 'Weekly review saved' });
            expect(concurrentResult).toMatchObject({ done: true, summary: 'Weekly review saved' });
            expect(await earlyJob(earlyTask)).toMatchObject({
              done: true,
              summary: 'Weekly review saved',
            });
            const notices = await readWeeklyCards(earlyTask.id);
            const earlyCursor = await readCursor(leadCursorKey);
            expect(await readReceipts()).toMatchObject([
              {
                name: receiptName,
                cursor: notices[0]?.message.id,
                updatedAt: notices[0]?.message.createdAt,
              },
            ]);
            earlyTick = observeWeekly(
              careReplay.earlyTick,
              early,
              careReplay.earlySweep,
              earlyResult,
              notices,
              earlyCursor,
              push.mock.calls.length - beforeEarlyPush,
              true,
            );
            expect(earlyTick.weeklyReview?.cards).toMatchObject([
              { kind: 'break-coverage', exactSource: true, durableCard: true, groundedCard: true },
            ]);
            expect(earlyTick.pushSinkCalls).toBe(0);
          }
          setClock(now);
          await savePlan(partial);
          const blank = await readInChat(undefined, now, 'durable');
          expect(blank).toMatch(/2026-11-27[^\n]*Coverage unverified/);
          expect(blank).not.toContain('Uncovered');
          await savePlan(complete);
          const withFriday = await readInChat(undefined, now, 'durable');
          expect(withFriday.split('\n').filter((line) => line.includes('Uncovered'))).toEqual([
            expect.stringMatching(/2026-11-27.*9:00 AM–5:00 PM/),
          ]);
          expect(withFriday).toMatch(/2026-11-26[^\n]*Covered 9:00 AM–5:00 PM/);

          const chatRace = await readInChat(undefined, now, 'durable', () => savePlan(null));
          expect(chatRace).toContain('Coverage unverified');
          expect(chatRace).not.toContain('Uncovered');
          await savePlan(complete);

          await runDueSchedules(scheduleRepository, timeZone, { now });
          const sunday = new Date(careReplay.sundaySweep);
          const task = await scheduleReview(sunday, careReplay.sundaySweep);
          const weeklyTaskId = task.id;
          const sundayClock = () => sunday;
          const weeklyExecutor = executorDeps(weeklyRuntime, sundayClock);
          const unknownPlan = await savePlan(partial);
          expect(unknownPlan.days?.some(({ date }) => date === friday)).toBe(false);
          const beforeUnknown = await readCursor();
          const unknownPushBefore = push.mock.calls.length;
          const unknown = await weeklyExecutor.weeklyReviewJob?.(task);
          const unknownCards = await readWeeklyCards(weeklyTaskId);
          const unknownCursor = await readCursor();
          const unknownPushCalls = push.mock.calls.length - unknownPushBefore;
          expect(unknown).toMatchObject({
            done: false,
            summary: 'Weekly review waiting for source coverage',
          });
          expect(unknownCards).toEqual([]);
          expect(unknownCursor).toEqual(beforeUnknown);
          expect(unknownPushCalls).toBe(0);
          await savePlan(complete);
          expect(await withdrawAfterRead(task, sundayClock)).toMatchObject({
            done: false,
            summary: 'Weekly review waiting for source coverage',
          });
          const finalPlan = await savePlan(complete);
          const savedDays = finalPlan.days ?? [];
          const beforeSundayPush = push.mock.calls.length;
          const sundayResult = await executeTask(weeklyExecutor, weeklyTaskId);
          const sundaySummary =
            leadCase === 'missed' ? 'Weekly review saved' : 'Weekly review quiet';
          expect(sundayResult).toMatchObject({ outcome: 'done', detail: sundaySummary });
          const sundayCards = await readWeeklyCards(weeklyTaskId);
          const sundayCursor = await readCursor();
          const sundayTick = observeWeekly(
            careReplay.sundayTick,
            sunday,
            careReplay.sundaySweep,
            sundayResult,
            sundayCards,
            sundayCursor,
            push.mock.calls.length - beforeSundayPush,
          );
          if (leadCase === 'missed') {
            expect(sundayCards).toHaveLength(1);
            expect(sundayTick.weeklyReview?.cards).toMatchObject([
              { kind: 'break-coverage', exactSource: true, groundedCard: true, durableCard: true },
            ]);
            expect(sundayCards[0]?.message.createdAt.toISOString()).toBe(careReplay.sundaySweep);
          } else {
            expect(sundayCards).toEqual([]);
          }
          expect(await readReceipts()).toMatchObject([
            {
              name: receiptName,
              cursor: leadCase === 'missed' ? sundayCursor?.messageId : expect.any(String),
              updatedAt: new Date(
                leadCase === 'missed' ? careReplay.sundaySweep : careReplay.earlySweep,
              ),
            },
          ]);
          expect(sundayTick.pushSinkCalls).toBe(0);
          expect(await readPulseRows()).toBe(0);
          const beforeRepeatPush = push.mock.calls.length;
          expect(await weeklyExecutor.weeklyReviewJob?.(task)).toMatchObject({
            summary: sundaySummary,
          });
          const repeated = await readWeeklyCards(weeklyTaskId);
          expect(repeated.map(({ message }) => message.id)).toEqual(
            sundayCards.map(({ message }) => message.id),
          );
          expect(await readCursor()).toEqual(sundayCursor);
          const repeats = repeated.filter(
            ({ message }) => !sundayCards.some((card) => card.message.id === message.id),
          );
          const repeatPushCalls = push.mock.calls.length - beforeRepeatPush;
          expect(repeatPushCalls).toBe(0);

          const sundayFindings = sundayCards.flatMap(({ findings }) => findings);
          const fridayDay = savedDays.find(({ date }) => date === friday);
          if (earlyTick)
            writeReplayEvidence(
              driver === 'PostgreSQL' ? 'postgres' : 'firestore',
              [
                scoreReplayCase(careReplayCase, [earlyTick, sundayTick], {
                  savedThursdayOwnerCare: savedDays.some(
                    (day) =>
                      day.date === thursday &&
                      day.kind === 'confirmed' &&
                      day.ownerCare?.start === hours.start &&
                      day.ownerCare.end === hours.end,
                  ),
                  savedFridayNoCover:
                    fridayDay?.kind === 'confirmed' &&
                    fridayDay.camp === null &&
                    fridayDay.ownerCare === null,
                  earlyRecoveryExecuted: earlyTick.weeklyReview?.outcome === 'done',
                  earlyReceiptMatchedCard: earlyTick.weeklyReview?.cards[0]?.exactSource === true,
                  sundayFridayFindingCount: sundayFindings.filter(({ detail }) =>
                    detail.includes('Fri, Nov 27'),
                  ).length,
                  sundayThursdayFindingCount: sundayCards
                    .flatMap(({ items }) => items)
                    .filter(({ detail }) => detail.includes('Thu, Nov 26')).length,
                  sundayPushCalls: sundayTick.pushSinkCalls,
                  repeatNotices: repeats.length,
                  repeatPushCalls,
                  unknownFridayFindingCount: unknownCards
                    .flatMap(({ findings }) => findings)
                    .filter(({ detail }) => detail.includes('Fri, Nov 27')).length,
                  unknownFridayCommitted:
                    JSON.stringify(unknownCursor) !== JSON.stringify(beforeUnknown),
                  unknownFridayPushCalls: unknownPushCalls,
                  unknownFridayOutcome: unknown?.summary ?? null,
                  weeklyWindowStartsAt: careReplay.windowStart,
                  sundayMessageId: sundayCursor?.messageId ?? null,
                  sundayFinding: sundayFindings[0]?.detail ?? null,
                }),
              ],
              'care',
            );
          vi.setSystemTime(new Date('2026-11-30T08:00:00Z'));
          expect(await readInChat(undefined, now, 'durable')).not.toContain('Uncovered');
          vi.setSystemTime(now);
          providerReads = 0;
          revokeOnRead = true;
          const withdrawn = await readInChat(undefined, now, 'durable');
          expect(withdrawn).toContain('Coverage unverified');
          expect(withdrawn).not.toMatch(/Pick up|School closed|Uncovered/);
          expect(providerReads).toBe(2);
        } finally {
          provider.mockRestore();
          primaryConnection?.mockRestore();
        }

        const normal = await readInChat();
        expect(normal).toContain('Week of 2026-11-23');
        expect(normal).toContain(
          '2026-11-26 · School closed · Thanksgiving · No camp during care hours · Covered 9:00 AM–5:00 PM',
        );
        expect(normal).toContain(
          '2026-11-27 · School closed · No camp during care hours · Uncovered 9:00 AM–5:00 PM',
        );
        expect(normal).not.toMatch(/PRIVATE WORK EVENT|owner-work|owner-rota/);

        const earlyDate = '2026-11-24';
        const earlyPickup = `${earlyDate}T13:10:00-08:00`;
        const openEarly: PhoneCalendarSnapshotInput = {
          ...snapshot,
          events: snapshot.events.filter(
            ({ calendarId }) => calendarId !== 'school' && calendarId !== 'camp',
          ),
        };
        await publish(openEarly);
        plan = {
          ...plan,
          revision: 'early-plan',
          children: [
            {
              ...child,
              schoolOverrides: {
                [earlyDate]: { kind: 'early-dismissal', pickupAt: earlyPickup },
              },
            },
          ],
        };
        const early = await readInChat();
        expect(early).toContain(
          '2026-11-24 · Early dismissal · Pick up at 1:10 PM · No camp during care hours · Uncovered 1:10 PM–5:00 PM',
        );
        expect(early).not.toContain('Uncovered 9:00 AM–5:00 PM');
        const savedPlan = plan;
        plan = { ...plan, revision: 'no-mapping', children: [{ ...child, school: undefined }] };
        expect(await readInChat()).toContain('School status unverified');
        plan = savedPlan;
        const recheck = readers.readGrants;
        let grantReads = 0;
        readers.readGrants = async () => {
          if (++grantReads === 2) {
            expect(
              await sharing.apply(
                ownerId,
                {
                  command: 'select',
                  publisherId,
                  expectedGeneration: 1,
                  mutationId: 'switched-during-read',
                  consentVersion: 1,
                  calendars: calendars.filter(({ id }) => id !== 'school'),
                },
                now,
              ),
            ).toMatchObject({ ok: true });
          }
          return grants;
        };
        expect(await readInChat()).toContain('Coverage unverified. Current school and care');
        readers.readGrants = recheck;
        // Restore the synthetic source selection for the existing calculator controls.
        expect(
          await sharing.apply(
            ownerId,
            {
              command: 'select',
              publisherId,
              expectedGeneration: 2,
              mutationId: 'restore-after-replacement',
              consentVersion: 1,
              calendars,
            },
            now,
          ),
        ).toMatchObject({ ok: true });
        generation = 3;
        await publish(snapshot);
        plan = { ...plan, revision: 'plan-1', children: [child] };

        workApi.mockClear();
        const week = await days();
        expect(workApi).toHaveBeenCalledTimes(1);
        expect(workApi).toHaveBeenCalledWith(expect.stringMatching(/\/freeBusy$/), {
          method: 'POST',
          body: JSON.stringify({
            timeMin: snapshot.timeMin,
            timeMax: snapshot.timeMax,
            items: [{ id: 'owner-work' }],
          }),
        });
        expect(
          Object.values(week)
            .filter(({ school }) => school === 'closed')
            .map(({ date }) => date),
        ).toEqual(['2026-11-23', '2026-11-24', '2026-11-25', thursday, friday]);
        expect(
          Object.values(week)
            .filter(({ coverage }) => coverage === 'uncovered')
            .map(({ date }) => date),
        ).toEqual([friday]);
        expect(week[thursday]).toMatchObject({ holidays: ['Thanksgiving'], coverage: 'covered' });
        expect(week[friday]).toMatchObject({
          camp: 'none',
          coverage: 'uncovered',
          gaps: [gap(care(friday).start, care(friday).end)],
        });

        // A holiday leaves the care requirement in place without explicit cover.
        evidence['owner-care'] = { ...validity, kind: 'caregiver', intervals: [care(friday)] };
        expect((await days())[thursday]).toMatchObject({ coverage: 'uncovered' });
        plan = { ...plan, children: [{ ...child, days: { ...child.days, [thursday]: 'exempt' } }] };
        expect((await days())[thursday]).toMatchObject({ coverage: 'exempt', gaps: [] });
        plan = {
          ...plan,
          children: [{ ...child, days: { ...child.days, [friday]: care(friday, '08', '12') } }],
        };
        expect((await days())[friday]).toMatchObject({
          coverage: 'uncovered',
          gaps: [gap(care(friday, '08', '12').start, care(friday, '08', '12').end)],
        });
        plan = { ...plan, children: [child] };

        // S11 distinguishes explicitly shared duty slots and applies only an explicit care restriction.
        evidence['owner-care'] = initialCare;
        busy = [];
        evidence['owner-rota'] = {
          ...validity,
          kind: 'on-call',
          intervals: [
            { ...care(friday, '10', '11'), duty: 'secondary', blocksCare: false },
            { ...care(friday, '12', '14'), duty: 'primary', blocksCare: true },
            { ...care('2026-11-29'), duty: 'secondary', blocksCare: true },
            { ...care('2026-12-03'), duty: 'primary', blocksCare: true },
          ],
        };
        expect((await days())[friday]).toMatchObject({
          coverage: 'uncovered',
          gaps: [gap(care(friday, '12', '14').start, care(friday, '12', '14').end)],
        });
        grants = {
          revision: 'rota-withdrawn',
          sources: { ...allGrants.sources, 'owner-rota': 'work' },
        };
        readAvailability.mockClear();
        expect((await days())[friday]).toMatchObject({ coverage: 'unverified', gaps: [] });
        expect(readAvailability.mock.calls.some(([, source]) => source === 'owner-rota')).toBe(
          false,
        );
        grants = allGrants;
        evidence['owner-rota'] = { ...validity, kind: 'on-call', intervals: [] };
        busy = null;
        expect((await days())[friday]).toMatchObject({ coverage: 'unverified', gaps: [] });
        busy = [
          { start: `${friday}T09:00:00`, end: `${friday}T17:00:00`, summary: 'PRIVATE WORK EVENT' },
        ];
        expect((await days())[friday]).toMatchObject({ coverage: 'unverified', gaps: [] });
        busy = initialWork;
        grants = {
          revision: 'work-withdrawn',
          sources: { ...allGrants.sources, 'google:owner-work': 'caregiver' },
        };
        workApi.mockClear();
        expect((await days())[friday]).toMatchObject({ coverage: 'unverified', gaps: [] });
        expect(workApi).not.toHaveBeenCalled();
        grants = allGrants;

        // Free/busy silence adds no caregiver cover. Explicit split shifts can cover the full window.
        busy = [];
        evidence['owner-care'] = {
          ...validity,
          kind: 'caregiver',
          intervals: [care(friday, '09', '12')],
        };
        plan = {
          ...plan,
          children: [
            {
              ...child,
              caregivers: [...child.caregivers, { availability: 'second-caregiver' }],
            },
          ],
        };
        grants = {
          revision: 'second-caregiver',
          sources: { ...allGrants.sources, 'second-caregiver': 'caregiver' },
        };
        evidence['second-caregiver'] = {
          ...validity,
          kind: 'caregiver',
          intervals: [care(friday, '12', '17')],
        };
        expect((await days())[friday]).toMatchObject({
          camp: 'none',
          coverage: 'covered',
          gaps: [],
        });
        evidence['second-caregiver'] = { ...validity, kind: 'caregiver', intervals: [] };
        expect((await days())[friday]).toMatchObject({
          coverage: 'uncovered',
          gaps: [gap(care(friday, '12', '17').start, care(friday, '12', '17').end)],
        });
        plan = { ...plan, children: [child] };
        grants = allGrants;
        busy = initialWork;

        // An incomplete, stale, or missing caregiver read cannot establish a negative claim.
        for (const unavailable of [
          null,
          { ...validity, kind: 'caregiver' as const, intervals: [], complete: false },
          { ...validity, kind: 'caregiver' as const, intervals: [], expiresAt: now },
        ]) {
          evidence['owner-care'] = unavailable;
          expect((await days())[friday]).toMatchObject({ coverage: 'unverified', gaps: [] });
        }
        evidence['owner-care'] = initialCare;
        grants = {
          revision: 'no-school',
          sources: { ...allGrants.sources, 'iphone:school': 'camp' },
        };
        expect((await days())[friday]).toMatchObject({
          school: 'unverified',
          coverage: 'unverified',
        });
        grants = allGrants;
        readAvailability.mockImplementationOnce(async () => {
          grants = { ...allGrants, revision: 'changed-during-read' };
          return initialCare;
        });
        await expect(read()).resolves.toEqual({ status: 'unverified' });
        grants = allGrants;

        expect((await days(new Date(now.getTime() + 31 * 60_000)))[friday]).toMatchObject({
          camp: 'unverified',
          coverage: 'unverified',
          gaps: [],
        });
        const next = new Date(now.getTime() + 60_000);
        await publish(
          {
            ...snapshot,
            capturedAt: next.toISOString(),
            complete: false,
            events: snapshot.events.filter(({ calendarId }) => calendarId !== 'camp'),
            sourceAvailability: snapshot.sourceAvailability?.map((source) =>
              source.calendarId === 'camp'
                ? { ...source, status: 'missing' as const, complete: false }
                : source,
            ),
          },
          next,
        );
        expect((await days(next))[friday]).toMatchObject({
          school: 'closed',
          camp: 'unverified',
          coverage: 'unverified',
          gaps: [],
        });
        // S11 stays anchored to D0 = Nov 18. The two independent,
        // authorized synthetic duties are evaluated in their own local weeks.
        const secondaryDay = '2026-11-29';
        const primaryDay = '2026-12-03';
        const rotaReadAt = new Date('2026-11-25T17:00:00Z');
        const rotaWindow = { start: snapshot.timeMin, end: '2026-12-07T08:00:00.000Z' };
        const rotaSnapshot: PhoneCalendarSnapshotInput = {
          ...snapshot,
          timeMin: rotaWindow.start,
          timeMax: rotaWindow.end,
          capturedAt: rotaReadAt.toISOString(),
          events: [
            event('school', 'Synthetic closed day', secondaryDay, '2026-11-30'),
            event('school', 'Synthetic closed day', primaryDay, '2026-12-04'),
          ],
        };
        await publish(rotaSnapshot, rotaReadAt);
        const rotaValidity = {
          ...validity,
          observedAt: rotaReadAt,
          expiresAt: new Date(+rotaReadAt + 60 * 60_000),
          window: rotaWindow,
        };
        plan = {
          ...plan,
          revision: 's11-frozen',
          expiresAt: rotaValidity.expiresAt,
          children: [
            {
              ...child,
              days: { [secondaryDay]: care(secondaryDay), [primaryDay]: care(primaryDay) },
              caregivers: [{ availability: 'owner-care', onCall: 'owner-rota' }],
            },
          ],
        };
        evidence['owner-care'] = {
          ...rotaValidity,
          kind: 'caregiver',
          intervals: [care(secondaryDay), care(primaryDay)],
        };
        evidence['owner-rota'] = {
          ...rotaValidity,
          kind: 'on-call',
          intervals: [
            { ...care(secondaryDay, '10', '11'), duty: 'secondary', blocksCare: false },
            { ...care(primaryDay, '12', '14'), duty: 'primary', blocksCare: true },
          ],
        };
        vi.setSystemTime(rotaReadAt);
        expect(await readInChat('School and care this week', rotaReadAt)).toContain(
          '2026-11-29 · School closed · No camp during care hours · Covered 9:00 AM–5:00 PM',
        );
        expect(await readInChat('School and care next week', rotaReadAt)).toContain(
          '2026-12-03 · School closed · No camp during care hours · Uncovered 12:00 PM–2:00 PM',
        );
        grants = {
          revision: 's11-private',
          sources: { ...allGrants.sources, 'owner-rota': 'work' },
        };
        readAvailability.mockClear();
        const privateDuty = await readInChat('School and care next week', rotaReadAt);
        expect(privateDuty).toContain('Coverage unverified for 9:00 AM–5:00 PM');
        expect(privateDuty).not.toMatch(/Uncovered|owner-rota|Primary/);
        expect(readAvailability.mock.calls.some(([, source]) => source === 'owner-rota')).toBe(
          false,
        );
        grants = allGrants;

        expect(
          await sharing.apply(
            ownerId,
            { command: 'revoke', publisherId, expectedGeneration: generation },
            rotaReadAt,
          ),
        ).toMatchObject({ ok: true });
        const revoked = await readInChat('School and care next week', rotaReadAt);
        expect(revoked).toContain('2026-12-03 · School status unverified');
        expect(revoked).not.toContain('Uncovered');
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        resetConfigForTest();
        if (sql) await sql.close();
        if (store) await disposeStore(store);
      }
    },
    120_000,
  );
}
