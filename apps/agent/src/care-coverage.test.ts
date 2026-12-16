import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { handleChatTurn } from '@assistant/application';
import { createGoogleHouseholdCalendarService } from '@assistant/application/google-household-calendar';
import { pulseCardRatingsView } from '@assistant/application/proactive-health';
import { createSchoolRhythmService } from '@assistant/application/school-rhythm';
import {
  proactivePublishingCostsView,
  savedPulseDeliveriesView,
} from '@assistant/application/tasks';
import { createWeeklyCarePlanService } from '@assistant/application/weekly-care-plan';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import {
  executeTask,
  ownerNoticeObservationFence,
  postOwnerNoticeWithDecisionFence,
  runDueSchedules,
} from '@assistant/core';
import { encryptStoredCredential } from '@assistant/core/mcp-secrets';
import type {
  CareAvailabilityEvidence,
  CareCoverageGrants,
  CareCoverageReaders,
  CareCoverageWitness,
  CareInterval,
  CareWeekPlan,
  CareWeekRequest,
} from '@assistant/core/proactive/care-coverage';
import {
  agents,
  contacts,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  createPostgresHouseholdCalendarConsentRepository,
  createPostgresScheduleRepository,
  createPostgresSchoolRhythmRepository,
  createPostgresWeeklyCarePlanRepository,
  maintenanceCursors,
  messages,
  postgresSavedPulseDeliveryClaims,
  prepareRestoredHouseholdCalendarConsent as preparePostgresCalendarConsent,
  readPostgresSavedBriefing,
  schedules,
  tasks,
} from '@assistant/db';
import {
  createFirestoreHouseholdCalendarConsentRepository,
  createFirestoreSchoolRhythmRepository,
  createFirestoreWeeklyCarePlanRepository,
  FirestoreApplicationChatPersistence,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  firestoreBriefingCostPublications,
  firestoreBriefingPublicationEvidence,
  firestorePulseCardRatings,
  firestoreSavedCostCardClaims,
  firestoreSavedPulseDeliveryClaims,
  type InstallationStore,
  prepareRestoredHouseholdCalendarConsent as prepareFirestoreCalendarConsent,
  readFirestoreSavedBriefing,
} from '@assistant/firestore';
import {
  CARE_LEAD_SCHEDULE,
  DAILY_BRIEFING,
  eveningPublicationKey,
  GOOGLE_CALENDAR_READ_SCOPE,
  type PhoneCalendarSnapshotInput,
  savedScheduledPublicationClaims,
  savedWeeklyReviewEvidence,
  schoolCareDeliveryReceiptName,
  schoolCareRatingKind,
  TOMORROW_CHECK_SCHEDULE,
  WEEKLY_REVIEW_SCHEDULE,
  type WeeklyCarePlanInput,
} from '@assistant/persistence';
import { GoogleApiError, GoogleClient } from '@assistant/tools/modules/google';
import { eq, inArray, sql as statement } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { ensureCareLeadSchedule, ensureWeeklyReviewSchedule } from './awareness-schedule.js';
import { type OwnerCareSources, readOwnerWeeklyCareCoverage } from './care-coverage.js';
import { buildDeps, composeFirestoreAgent } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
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

async function schoolCareCosts(store: InstallationStore, ownerId: string, asOf: Date) {
  const [supplement, publications] = await Promise.all([
    firestoreSavedCostCardClaims(store)(ownerId, asOf),
    firestoreBriefingCostPublications(store)(ownerId, asOf),
  ]);
  if (!supplement.school) throw new Error('Missing school cost claims');
  return {
    leads: publications.filter(({ kind }) => kind === 'school-care-lead'),
    notices: savedScheduledPublicationClaims(publications).filter(
      ({ kind }) => kind === 'school-care-lead',
    ),
    costs: proactivePublishingCostsView(supplement.school, publications),
  };
}

async function checkLeadCostEvidence(
  store: InstallationStore,
  ownerId: string,
  asOf: Date,
  messageId: string,
  taskId: string,
  closureCount: number,
) {
  const read = () => schoolCareCosts(store, ownerId, asOf);
  const taskRef = store.doc('tasks', taskId);
  const task = (await taskRef.get()).data();
  if (!task) throw new Error('Missing persisted care task');
  expect(task).toMatchObject({ id: taskId, agentId: ownerId, status: 'done' });
  const verified = await read();
  expect(verified.leads).toMatchObject([
    {
      taskId,
      messageId,
      publicationKey: `school-care-lead:${task.externalEventId}`,
      canonicalPublication: true,
      taskDone: true,
      noModelDispatch: true,
      events: [],
      attempts: [],
    },
  ]);
  expect(verified.notices).toEqual([
    {
      kind: 'school-care-lead',
      momentKey: `school-care-lead:${task.externalEventId}:14`,
      hasSavedNotice: true,
    },
  ]);
  const keys = verified.leads[0]?.cardKeys ?? [];
  expect(new Set(keys).size).toBe(closureCount + 1);
  expect(keys).toHaveLength(closureCount + 1);
  expect(verified.costs).toMatchObject({
    schoolCareLeads: { saved: 1, known: 1, provenZero: 1, unknown: 0 },
    weeklyReviews: { saved: 0 },
    byKind: [
      { label: 'School break coverage', saved: 1, shared: 1, unknown: 0 },
      { label: 'School closure leads', saved: closureCount, shared: closureCount, unknown: 0 },
    ],
    sharedWithoutDispatch: [
      { label: 'School break coverage', saved: 1, covered: 1 },
      { label: 'School closure leads', saved: closureCount, covered: closureCount },
    ],
  });
  expect((await schoolCareCosts(store, randomUUID(), asOf)).leads).toEqual([]);

  const bindingRef = store.doc('pulseCardRatings', messageId);
  const binding = (await bindingRef.get()).data();
  if (!binding) throw new Error('Missing private school publication proof');
  const { schoolCarePublicationDigest, ...legacy } = binding;
  expect(schoolCarePublicationDigest).toMatch(/^[a-f0-9]{64}$/u);
  try {
    for (const altered of [legacy, { ...legacy, schoolCarePublicationDigest: '0'.repeat(64) }]) {
      await bindingRef.set(altered);
      const unpriced = await read();
      expect(unpriced.leads).toEqual([]);
      expect(unpriced.notices).toEqual([]);
      expect(unpriced.costs).toMatchObject({
        schoolCareLeads: { saved: 0, provenZero: 0 },
        sharedWithoutDispatch: [],
        byKind: [
          { label: 'School break coverage', saved: 1, shared: 0, unknown: 1 },
          { label: 'School closure leads', saved: closureCount, shared: 0, unknown: closureCount },
        ],
      });
    }
  } finally {
    await bindingRef.set(binding);
  }
  try {
    for (const change of [
      { status: 'running' },
      { agentId: randomUUID() },
      { externalEventId: 'schedule:other:2026-11-09T16:00:00.000Z' },
    ]) {
      await taskRef.set({ ...task, ...change });
      expect((await read()).leads).toEqual([]);
    }
  } finally {
    await taskRef.set(task);
  }
  const id = randomUUID();
  const call = store.doc('modelCalls', id);
  try {
    await call.create({ id, taskId: randomUUID() });
    expect(await read()).toEqual(verified);
    await call.update({ taskId });
    const disputed = await read();
    expect(disputed.leads).toMatchObject([{ taskId, modelCallObserved: true }]);
    expect(disputed.notices).toEqual(verified.notices);
    expect(disputed.costs).toMatchObject({
      schoolCareLeads: { saved: 1, known: 0, provenZero: 0, unknown: 1 },
      sharedWithoutDispatch: [],
      byKind: verified.costs.byKind,
    });
  } finally {
    await call.delete();
  }
  expect(await read()).toEqual(verified);
}

for (const driver of ['PostgreSQL', 'Firestore'] as const) {
  it
    .skipIf(driver === 'Firestore' && !process.env.FIRESTORE_EMULATOR_HOST)
    .each([
      'timely',
      'timely-covered',
      'missed',
      'unknown',
      'lead-unknown',
      'withdrawn',
      'plan-withdrawn',
      'crowded Sunday capacity',
      'Sunday dismissal',
      'Evening exceptions',
      'Caregiver covered',
      'Caregiver gap',
      'Caregiver revoked',
      'Caregiver revoked before morning',
      'Caregiver plan withdrawn',
      'Caregiver unselected',
      'Caregiver primary blocks',
      'Caregiver secondary duty',
      'Caregiver primary unconfirmed',
      'Caregiver rota withdrawn',
    ] as const)(
    `replays S05 and S11 through saved school care on ${driver} (%s lead)`,
    async (leadCase) => {
      const scenario = leadCase;
      const caregiverCase = scenario.startsWith('Caregiver');
      const withRota =
        scenario === 'Caregiver primary blocks' ||
        scenario === 'Caregiver secondary duty' ||
        scenario === 'Caregiver primary unconfirmed' ||
        scenario === 'Caregiver rota withdrawn';
      const blocksCare = withRota && scenario !== 'Caregiver primary unconfirmed';
      const caregiverEpoch = randomUUID();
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
        if (caregiverCase) {
          vi.stubEnv('GOOGLE_HOUSEHOLD_CONSENT_PREVIEW_ENABLED', 'true');
          vi.stubEnv('GOOGLE_HOUSEHOLD_CONSENT_EPOCH', caregiverEpoch);
          vi.stubEnv('OWNER_EMAIL', 'synthetic@example.test');
        }
        if (withRota) vi.stubEnv('GOOGLE_ON_CALL_ROTA_PREVIEW_ENABLED', 'true');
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
          : caregiverCase
            ? // buildDeps() caches the agent from an earlier case; caregiver
              // consent reads this case's stubbed household-consent settings.
              { ...buildDeps(), config: loadConfig() }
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
        // The early-dismissal case publishes a second capture at the fixture clock.
        await publish({ ...snapshot, capturedAt: new Date(now.getTime() - 1).toISOString() });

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
          beforeMessage?: (
            input: import('@assistant/persistence').AppendMessageInput,
          ) => Promise<unknown>,
          capture?: (reply: { id: string; taskId: string; text: string }) => void,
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
                        if (input.weeklyCareFences?.length) await beforeMessage(input);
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
          const answers =
            history?.messages.filter(
              (message) => message.taskId === taskId && message.role === 'assistant',
            ) ?? [];
          expect(answers).toHaveLength(1);
          const [answer] = answers;
          if (!answer?.text) throw new Error('Expected a persisted chat answer');
          const [reopened] =
            (await chat.listMessagesByIds(ownerId, conversationId, [answer.id])) ?? [];
          expect(reopened).toMatchObject({ id: answer.id, taskId, text: answer.text });
          capture?.({ id: answer.id, taskId, text: answer.text });
          return answer.text;
        };

        // Save school authority and the weekly plan before the morning lead slot.
        const leadAt = new Date('2026-11-09T16:00:00Z');
        const earlyPrep = new Date(+leadAt - 60_000);
        vi.setSystemTime(earlyPrep);
        fixtureTime = earlyPrep;
        // Use the persisted C6/B2 settings path with only the provider emulated.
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
          expiresAt: new Date(+leadAt + 60_000).toISOString(),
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
              accessTokenExpiresAt: new Date(
                +now +
                  (caregiverCase ||
                  scenario === 'Sunday dismissal' ||
                  scenario === 'Evening exceptions'
                    ? 30 * 86_400_000
                    : 3_600_000),
              ).toISOString(),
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
        const rotaId = 'fixture-on-call@example.test';
        const rotaCalendar = {
          id: rotaId,
          name: 'Fixture rota',
          summary: 'Fixture rota',
          primary: false,
          accessRole: 'owner',
          dataOwner: 'synthetic@example.test',
          timeZone,
        };
        const unused = async () => {
          throw new Error('Unexpected Rota preview');
        };
        const rotaService = createGoogleHouseholdCalendarService(
          connection,
          () => ({
            roster: async () => ({ calendars: [rotaCalendar], complete: true }),
            details: unused,
            busy: unused,
          }),
          false,
          persistence.listHouseholdCalendarContacts,
          false,
          true,
        );
        const schoolSelection = withRota
          ? (
              await rotaService.saveOnCall(ownerId, {
                connectionId,
                revision: selectionRevision,
                onCallCalendarId: rotaId,
              })
            ).revision
          : selectionRevision;
        const attributionRevision = randomUUID();
        expect(
          await connection.saveHouseholdRole?.(
            ownerId,
            connectionId,
            schoolSelection,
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
        let expectedReadDay: string | undefined;
        let exactCalendarReads = 0;
        let providerReads = 0;
        let revokeOnRead = false;
        let eveningEvents: unknown[] = [];
        let rosterUnavailable = false;
        const rotaReads: string[] = [];
        const provider = vi
          .spyOn(GoogleClient.prototype, 'api')
          .mockImplementation(async (path) => {
            const url = new URL(path);
            if (
              withRota &&
              url.pathname.endsWith(`/users/me/calendarList/${encodeURIComponent(rotaId)}`)
            )
              return rotaCalendar;
            if (
              withRota &&
              url.pathname.endsWith(`/calendars/${encodeURIComponent(rotaId)}/events`)
            ) {
              expect(url.searchParams.get('fields')).toContain('extendedProperties(private)');
              const timeMin = url.searchParams.get('timeMin');
              const timeMax = url.searchParams.get('timeMax');
              if (!timeMin || !timeMax) throw new Error('Unbounded rota read');
              rotaReads.push(timeMin);
              return {
                items: [
                  {
                    id: 'fixture-coverage',
                    status: 'confirmed',
                    start: { dateTime: timeMin },
                    end: { dateTime: timeMax },
                    extendedProperties: {
                      private: {
                        assistantRota: 'coverage-v1',
                        assistantRotaPublishedAt: '2026-11-23T01:00:00Z',
                      },
                    },
                  },
                  {
                    id: 'fixture-duty',
                    status: 'confirmed',
                    start: { dateTime: '2026-11-27T15:00:00-08:00' },
                    end: { dateTime: '2026-11-27T16:00:00-08:00' },
                    extendedProperties: {
                      private: {
                        assistantRota: 'shift-v1',
                        assistantRotaDuty:
                          scenario === 'Caregiver secondary duty' ? 'secondary' : 'primary',
                      },
                    },
                  },
                ],
              };
            }
            if (path.startsWith(`https://www.googleapis.com/calendar/v3${eventPath}`)) {
              exactCalendarReads++;
              if (scenario === 'Sunday dismissal') {
                const request = new URL(path);
                const expectedEnd = expectedReadDay
                  ? new Date(+new Date(expectedReadDay) + 86_400_000).toISOString().slice(0, 10)
                  : '2026-11-30';
                expect(request.searchParams.get('timeMin')).toBe(
                  `${expectedReadDay ?? weekStart}T05:00:00.000Z`,
                );
                expect(request.searchParams.get('timeMax')).toBe(`${expectedEnd}T05:00:00.000Z`);
                expect(request.searchParams.get('showDeleted')).toBe('true');
              }
              const page = pages.shift();
              if (page instanceof Error) throw page;
              return page ?? { items: eveningEvents };
            }
            if (!path.startsWith('https://www.googleapis.com/calendar/v3/users/me/calendarList?'))
              throw new Error('Only the current Calendar roster is read for saved school settings');
            providerReads++;
            if (rosterUnavailable) throw new Error('Synthetic school roster unavailable');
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
          if (caregiverCase) {
            const actualStore = agent.firestoreStore;
            const caregiverRepository = sql
              ? createPostgresHouseholdCalendarConsentRepository(sql.db, caregiverEpoch)
              : actualStore &&
                createFirestoreHouseholdCalendarConsentRepository(actualStore, caregiverEpoch);
            const carePlans = sql
              ? createPostgresWeeklyCarePlanRepository(sql.db)
              : actualStore && createFirestoreWeeklyCarePlanRepository(actualStore);
            const scheduleRepository = sql
              ? createPostgresScheduleRepository(sql.db)
              : actualStore && new FirestoreScheduleRepository(actualStore);
            if (!caregiverRepository || !carePlans || !scheduleRepository)
              throw new Error('Missing durable care fixture');
            if (sql) await preparePostgresCalendarConsent(sql.db, ownerId, caregiverEpoch);
            else if (actualStore)
              await prepareFirestoreCalendarConsent(actualStore, ownerId, caregiverEpoch);
            const reset = await caregiverRepository.read(ownerId);
            if (!reset) throw new Error('Missing recovered consent state');

            const participantEmail = 'caregiver-participant@example.test';
            const calendarId = 'caregiver-busy@example.test';
            const unselected = 'different-purpose@example.test';
            const consentRevision = randomUUID();
            const sourceId = randomUUID();
            const selectedGrant = {
              calendarId,
              label: 'PRIVATE CARE SOURCE',
              visibility: 'busy' as const,
              audienceEmail: 'synthetic@example.test',
            };
            const grant = {
              revision: consentRevision,
              invitation: { id: randomUUID(), email: participantEmail },
              participant: {
                email: participantEmail,
                subject: 'fixture-caregiver-identity',
                generation: randomUUID(),
                sealedRefreshToken: 'fixture-caregiver-refresh',
                confirmedCare: {
                  audienceEmail: 'synthetic@example.test',
                  sourceId,
                  selection: {
                    window: {
                      timeMin: '2026-11-27T19:00:00.000Z',
                      timeMax: '2026-11-27T23:00:00.000Z',
                    },
                    intervals:
                      scenario === 'Caregiver gap'
                        ? [care(friday, '11', '12'), care(friday, '14', '15')]
                        : [care(friday, '11', '15')],
                  },
                },
                grant: null,
                consumerGrants: {
                  agenda: { ...selectedGrant, calendarId: unselected },
                  briefing: null,
                  coverage: selectedGrant,
                },
              },
            };
            expect(await caregiverRepository.replace(ownerId, reset.revision, grant)).toBe(true);
            const revokeCaregiver = async () => {
              const prior = await caregiverRepository.read(ownerId);
              if (!prior?.participant?.confirmedCare) return;
              const participant = { ...prior.participant };
              delete participant.confirmedCare;
              expect(
                await caregiverRepository.replace(ownerId, prior.revision, {
                  ...prior,
                  revision: randomUUID(),
                  participant,
                }),
              ).toBe(true);
            };
            const fetcher = vi.fn(async () => {
              throw new Error('Confirmed care uses the participant’s saved selection.');
            });
            vi.stubGlobal('fetch', fetcher);

            const clockAt = (at: string) => {
              fixtureTime = new Date(at);
              vi.setSystemTime(fixtureTime);
            };
            const settings = createWeeklyCarePlanService({
              repository: carePlans,
              readSchool: async (...args) => (await schoolSettings.readDay(...args)).care,
              caregiverCoverage: async (id) => {
                const state = await caregiverRepository.read(id);
                const source = state?.participant?.confirmedCare;
                return state && source
                  ? {
                      revision: state.revision,
                      sourceId: source.sourceId,
                      expiresAt: source.selection.window.timeMax,
                    }
                  : null;
              },
            });
            const selectedDay = {
              date: friday,
              kind: 'confirmed' as const,
              ownerCare: { start: '09:00', end: '17:00' },
              ownerOutOfOffice: { start: '11:00', end: '15:00' },
              ...(blocksCare && { primaryDutyBlocksCare: true as const }),
              camp: { start: '13:00', end: '14:00' },
            };
            const caregiver = {
              consentRevision,
              sourceId,
              hours: { start: '11:00', end: '15:00' },
            };
            await expect(
              settings.save(ownerId, childId, weekStart, null, saved.revision, [
                { ...selectedDay, caregiver: { ...caregiver, consentRevision: randomUUID() } },
              ]),
            ).rejects.toThrow('The weekly care plan changed');
            const carePlan = await settings.save(
              ownerId,
              childId,
              weekStart,
              null,
              saved.revision,
              [{ ...selectedDay, ...(scenario === 'Caregiver unselected' ? {} : { caregiver }) }],
            );
            expect(carePlan).toMatchObject({ caregiverCoverage: { revision: consentRevision } });

            const runtime = { ...agent, persistence, ...(sql ? { db: sql.db } : {}) };
            const executor = executorDeps(runtime, () => fixtureTime);
            if (sql) await sql.db.update(schedules).set({ enabled: false });
            else if (actualStore)
              await ensureWeeklyReviewSchedule(actualStore, ownerId, fixtureTime);
            const sunday = '2026-11-23T02:00:00Z';
            clockAt('2026-11-23T01:59:00Z');
            const weekly = await scheduleRepository.ensure({
              ...WEEKLY_REVIEW_SCHEDULE,
              agentId: ownerId,
              enabled: true,
              nextRunAt: new Date(sunday),
            });
            await scheduleRepository.setOwnerEnabled(ownerId, weekly.id, true);
            await runDueSchedules(scheduleRepository, timeZone, { now: fixtureTime });
            const fire = async (at: string, schedule: string) => {
              clockAt(at);
              const admission = (
                await runDueSchedules(scheduleRepository, timeZone, {
                  now: fixtureTime,
                })
              ).find((row) => row.schedule === schedule);
              if (!admission) throw new Error(`Missing ${schedule} occurrence at ${at}`);
              expect(await executeTask(executor, admission.taskId)).toMatchObject({
                outcome: 'done',
              });
              const { conversations } = await chat.listConversations(ownerId, { archived: false });
              const output = (
                await Promise.all(conversations.map(({ id }) => chat.listMessages(ownerId, id)))
              )
                .flatMap((page) => page?.messages ?? [])
                .filter(({ taskId }) => taskId === admission.taskId);
              expect(output.length).toBeLessThanOrEqual(1);
              const [message] = output;
              const reopened = message
                ? (await chat.listMessagesByIds(ownerId, message.conversationId, [message.id]))?.[0]
                : undefined;
              if (message) {
                const { id, text, parts, taskId, conversationId, createdAt } = message;
                expect(reopened).toMatchObject({
                  id,
                  text,
                  parts,
                  taskId,
                  conversationId,
                  createdAt,
                });
              }
              expect(await executeTask(executor, admission.taskId)).toMatchObject({
                outcome: 'not_claimable',
              });
              return reopened;
            };

            if (scenario === 'Caregiver revoked') await revokeCaregiver();
            const sundayCard = await fire(sunday, WEEKLY_REVIEW_SCHEDULE.name);
            expect(sundayCard).toBeDefined();
            const expectedCare =
              scenario === 'Caregiver primary unconfirmed'
                ? /Care coverage needs confirmation/
                : scenario === 'Caregiver primary blocks' || scenario === 'Caregiver rota withdrawn'
                  ? /Care coverage needed.*3:00 PM.*4:00 PM/
                  : scenario === 'Caregiver gap'
                    ? /Care coverage needed.*12:00 PM.*1:00 PM/
                    : scenario === 'Caregiver unselected'
                      ? /Care coverage needed.*11:00 AM.*1:00 PM/
                      : /Care coverage confirmed.*9:00 AM.*5:00 PM/;
            if (scenario === 'Caregiver revoked') {
              expect(sundayCard?.text).toContain('Care coverage is unverified.');
              expect(sundayCard?.text).not.toMatch(/Care coverage (confirmed|needed)/);
            } else {
              expect(sundayCard?.text).toMatch(expectedCare);
            }
            if (withRota) {
              expect(sundayCard?.text).toContain(
                scenario === 'Caregiver secondary duty'
                  ? 'Secondary on-call duty'
                  : 'Primary on-call duty',
              );
              expect(
                sundayCard?.text?.match(/Care coverage (confirmed|needed|needs confirmation)/g) ??
                  [],
              ).toHaveLength(1);
              expect(rotaReads).toContain('2026-11-23T08:00:00.000Z');
            }

            if (scenario === 'Caregiver plan withdrawn') {
              await settings.save(
                ownerId,
                childId,
                weekStart,
                carePlan.revision,
                saved.revision,
                null,
              );
            }
            if (scenario === 'Caregiver revoked before morning') await revokeCaregiver();
            if (scenario === 'Caregiver rota withdrawn') {
              const current = await connection.getHousehold?.(ownerId);
              if (!current?.household) throw new Error('Missing saved rota');
              await rotaService.saveOnCall(ownerId, {
                connectionId,
                revision: current.household.revision,
                onCallCalendarId: null,
              });
            }
            const fridayMorning = '2026-11-27T15:45:00Z';
            clockAt('2026-11-27T15:44:00Z');
            if (scenario === 'Caregiver primary blocks') {
              const calendar = await connection.getHousehold?.(ownerId);
              const record = await carePlans.read(ownerId, childId, weekStart);
              const noticeStore = sql?.db ?? persistence.ownerNotices;
              if (!calendar?.connection || !calendar.household || !record || !noticeStore)
                throw new Error('Missing current publication evidence');
              const { days: _days, ...plan } = record;
              const binding = {
                ownerId,
                connectionId: calendar.connection.id,
                accountSubject: calendar.connection.account.subject,
                revision: calendar.household.revision,
                calendarId: rotaId,
              };
              const observationFence = await ownerNoticeObservationFence(noticeStore, ownerId);
              for (const onCall of [
                { binding: { ...binding, revision: randomUUID() }, expiresAt: fridayMorning },
                { binding, expiresAt: fixtureTime.toISOString() },
              ]) {
                expect(
                  await postOwnerNoticeWithDecisionFence(noticeStore, {
                    agentId: ownerId,
                    text: 'Synthetic stale school care',
                    now: fixtureTime,
                    observationFence,
                    suggestionSourceRefs: [],
                    requiredSuggestionSourceRefs: [],
                    securityIncidents: [],
                    schoolCare: [
                      {
                        plan,
                        onCall,
                        ownerDay: friday,
                        ownerTimeZone: timeZone,
                        schoolDay: friday,
                        schoolTimeZone: timeZone,
                        expiresAt: new Date(fridayMorning),
                        endsAt: '2026-11-27T23:00:00.000Z',
                      },
                    ],
                  }),
                ).toMatchObject({ status: 'stale', inactiveSchoolCareChildIds: [childId] });
              }
            }
            const morning = await scheduleRepository.ensure({
              agentId: ownerId,
              name: DAILY_BRIEFING,
              cron: '45 7 * * *',
              taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
              nextRunAt: new Date(fridayMorning),
            });
            await scheduleRepository.setOwnerEnabled(ownerId, morning.id, true);
            await runDueSchedules(scheduleRepository, timeZone, { now: fixtureTime });
            const morningCard = await fire(fridayMorning, DAILY_BRIEFING);
            const cards = JSON.stringify([sundayCard, morningCard]);
            expect(cards).not.toMatch(
              /PRIVATE CARE|caregiver-participant|caregiver-busy|different-purpose|fixture-caregiver/,
            );
            if (
              scenario === 'Caregiver revoked' ||
              scenario === 'Caregiver revoked before morning' ||
              scenario === 'Caregiver plan withdrawn' ||
              scenario === 'Caregiver rota withdrawn'
            ) {
              expect(JSON.stringify(morningCard ?? null)).not.toContain('School care');
            } else {
              expect(JSON.stringify(morningCard)).toMatch(expectedCare);
              if (withRota) {
                expect(rotaReads).toContain('2026-11-27T17:00:00.000Z');
                const parts: unknown[] = Array.isArray(morningCard?.parts) ? morningCard.parts : [];
                const morningText = JSON.stringify(
                  parts.filter(
                    (part) =>
                      typeof part === 'object' &&
                      part !== null &&
                      'type' in part &&
                      part.type === 'data-card',
                  ),
                );
                expect(
                  morningText.match(/Care coverage (confirmed|needed|needs confirmation)/g),
                ).toHaveLength(1);
              }
            }
            const chatReadbacks: Array<{ id: string; taskId: string; text: string }> = [];
            if (scenario === 'Caregiver covered') {
              const question = 'School and care this week';
              const assertFence = async (
                input: import('@assistant/persistence').AppendMessageInput,
              ) => {
                expect(input.weeklyCaregiverFences).toEqual([
                  {
                    ownerId,
                    revision: consentRevision,
                    recoveryEpoch: caregiverEpoch,
                    sourceId,
                    expiresAt: grant.participant.confirmedCare.selection.window.timeMax,
                  },
                ]);
              };
              const capture = (reply: (typeof chatReadbacks)[number]) => chatReadbacks.push(reply);
              const active = await readInChat(
                question,
                fixtureTime,
                'durable',
                assertFence,
                capture,
              );
              expect(active).toMatch(/2026-11-27[^\n]*Covered 9:00 AM–5:00 PM/);
              const stale = await readInChat(
                question,
                fixtureTime,
                'durable',
                async (input) => {
                  await assertFence(input);
                  expect(input.text).toMatch(/2026-11-27[^\n]*Covered 9:00 AM–5:00 PM/);
                  await revokeCaregiver();
                },
                capture,
              );
              expect(stale).toBe(
                'Coverage unverified. The care plan or sharing permission changed before this answer was saved.',
              );
              if (actualStore) {
                for (const reply of chatReadbacks) {
                  const record = (await actualStore.doc('messages', reply.id).get()).data();
                  expect(record?.text).toBe(reply.text);
                  expect(record).not.toHaveProperty('weeklyCareFences');
                  expect(record).not.toHaveProperty('weeklyCaregiverFences');
                }
              }
            }
            expect(fetcher).not.toHaveBeenCalled();
            const proof = process.env.ASSISTANT_C7_ROTA_PROOF_DIR;
            if (proof)
              await writeFile(
                join(
                  proof,
                  `${driver.toLowerCase()}-${scenario.toLowerCase().replaceAll(' ', '-')}.json`,
                ),
                JSON.stringify(
                  {
                    scenario,
                    sundayCard,
                    morningCard,
                    providerCalls: fetcher.mock.calls.length,
                    rotaReads,
                    chatReadbacks,
                  },
                  null,
                  2,
                ),
                { mode: 0o600 },
              );
            return;
          }
          if (scenario === 'Evening exceptions') {
            if (!saved.settings) throw new Error('Missing school settings');
            await schoolSettings.save(ownerId, childId, saved.revision, saved.authorityRevision, {
              ...saved.settings,
              timeZone: 'Asia/Tokyo',
            });
            const runtime = { ...agent, persistence, ...(sql ? { db: sql.db } : {}) };
            const actualStore = runtime.firestoreStore;
            const scheduleRepo = sql
              ? createPostgresScheduleRepository(sql.db)
              : actualStore && new FirestoreScheduleRepository(actualStore);
            if (!scheduleRepo) throw new Error('Missing schedule store');
            const clockAt = (time: Date) => {
              fixtureTime = time;
              vi.setSystemTime(time);
            };
            const first = new Date('2026-11-19T03:30:00Z');
            clockAt(new Date(+first - 60_000));
            const definition = TOMORROW_CHECK_SCHEDULE;
            const timer = await scheduleRepo.ensure({
              ...definition,
              agentId: ownerId,
              enabled: true,
              nextRunAt: first,
            });
            if (sql) {
              await sql.db.update(schedules).set({ enabled: false });
              await sql.db
                .update(schedules)
                .set({ enabled: true, nextRunAt: first })
                .where(eq(schedules.id, timer.id));
            }
            const runNight = async (offset: number, tomorrow: string) => {
              clockAt(new Date(+first + offset * 86_400_000));
              const runs = await runDueSchedules(scheduleRepo, timeZone, { now: fixtureTime });
              const found = runs.filter(({ schedule }) => schedule === definition.name);
              expect(found).toHaveLength(1);
              const [run] = found;
              if (!run) throw new Error('Missing default 19:30 evening run');
              const result = await executeTask(
                executorDeps(runtime, () => fixtureTime),
                run.taskId,
              );
              expect(result.outcome).toBe('done');
              expect(
                (await runDueSchedules(scheduleRepo, timeZone, { now: fixtureTime })).filter(
                  ({ schedule }) => schedule === definition.name,
                ),
              ).toEqual([]);
              const key = eveningPublicationKey(ownerId, {
                combined: true,
                scheduleId: timer.id,
                timeZone,
                tomorrow,
              });
              const receipt = sql
                ? (
                    await sql.db.select().from(messages).where(eq(messages.channelMessageId, key))
                  )[0]
                : (await actualStore?.doc('messages', key).get())?.data();
              const readback = receipt
                ? (await chat.listMessagesByIds(ownerId, receipt.conversationId, [receipt.id]))?.[0]
                : undefined;
              return { result, readback };
            };
            const closed = (start: string, end: string) =>
              notice({
                summary: 'No school',
                start: { date: start },
                end: { date: end },
              });
            eveningEvents = [closed('2026-11-20', '2026-11-21')];
            rosterUnavailable = true;
            const unverified = await runNight(0, '2026-11-19');
            expect(unverified).toMatchObject({
              result: { detail: 'evening: no verified findings' },
            });
            expect(unverified.readback).toBeUndefined();
            rosterUnavailable = false;
            eveningEvents = [closed('2026-11-21', '2026-11-23')];
            for (const [offset, date] of [
              [1, '2026-11-20'],
              [2, '2026-11-21'],
            ] as const) {
              const routine = await runNight(offset, date);
              expect(routine).toMatchObject({
                result: { detail: 'evening: no verified findings' },
              });
              expect(routine.readback).toBeUndefined();
            }
            eveningEvents = [closed('2026-11-23', '2026-11-24')];
            const exception = await runNight(3, '2026-11-22');
            expect(exception.readback?.parts).toContainEqual(
              expect.objectContaining({
                data: expect.objectContaining({
                  title: 'School closure on a selected calendar',
                  details: expect.arrayContaining([
                    { label: 'Date', value: 'Monday, November 23, 2026' },
                  ]),
                }),
              }),
            );
            eveningEvents = [];
            const early = await runNight(4, '2026-11-23');
            expect(early.readback?.parts).toContainEqual(
              expect.objectContaining({
                data: expect.objectContaining({
                  title: 'Earlier school pickup tomorrow',
                  details: [{ label: 'Pickup', value: 'Tomorrow 8:10 PM' }],
                }),
              }),
            );
            return;
          }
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
            // The roster contains the same-name decoy. Only the selected source
            // can supply its event data, even when that calendar is empty.
            pages.push({ items: [] }, { items: [] });
            expect(await school.readDismissals(request)).toEqual([]);
            for (const finalPage of [
              { items: [{ id: 'school-break-hours', status: 'cancelled' }] },
              { items: [notice()], nextPageToken: 'more' },
              { items: [notice({ end: { date: friday } })] },
              { items: [notice({ summary: 'Early dismissal' })] },
              { items: [notice({ summary: 'School closes at 1:00 PM' })] },
              { items: [notice({ summary: 'School-wide early dismissal — pickup 3:00 PM' })] },
              {
                items: [
                  notice(),
                  notice({
                    id: 'conflict',
                    summary: 'School-wide early dismissal — pickup 2:00 PM',
                  }),
                ],
              },
            ]) {
              pages.push({ items: [notice()] }, finalPage);
              expect(await school.readDismissals(request)).toEqual([]);
            }
            const old = notice({ summary: 'School-wide early dismissal — pickup 12:30 PM' });
            const corrected = notice({ etag: '"revision-2"' });
            pages.push({ items: [old] }, { items: [corrected] });
            const correctedEvidence = await school.readDismissals(request);
            expect(correctedEvidence).toMatchObject([
              {
                ownerId,
                childId,
                schoolId: expect.any(String),
                calendarId: selected,
                weekStart,
                timeZone: schoolZone,
                pickup: '13:00',
                occurrences: [
                  {
                    date: weekStart,
                    pickupAt: '2026-11-23T18:00:00.000Z',
                    eventId: 'school-break-hours',
                    revision: '"revision-2"',
                  },
                  ...['24', '25', '26', '27'].map((day) => ({
                    date: `2026-11-${day}`,
                    pickupAt: `2026-11-${day}T18:00:00.000Z`,
                    eventId: 'school-break-hours',
                    revision: '"revision-2"',
                  })),
                ],
              },
            ]);
            const [publication] = correctedEvidence;
            if (!publication) throw new Error('Missing corrected evidence');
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
            for (const invalidated of [
              { ...publication, schoolRevision: randomUUID() },
              { ...publication, expiresAt: sunday },
            ]) {
              expect(
                await weeklyReviewJob(
                  runtime,
                  task,
                  sundayClock,
                  undefined,
                  async () => null,
                  async () => [invalidated],
                ),
              ).toMatchObject({
                done: false,
                summary: 'Weekly review waiting for source coverage',
              });
            }
            const executor = executorDeps(runtime, sundayClock);
            const run = executor.weeklyReviewJob;
            if (!run) throw new Error('Missing Sunday job');
            // Both concurrent readers receive the same authoritative publication.
            pages.push(...Array.from({ length: 4 }, () => ({ items: [corrected] })));
            const results = await Promise.all([executeTask(executor, task.id), run(task)]);
            expect(results).toMatchObject([
              { outcome: 'done', detail: 'Weekly review saved' },
              { done: true, summary: 'Weekly review saved' },
            ]);
            const readsBeforeRetry = exactCalendarReads;
            const cancellation = { items: [{ id: 'school-break-hours', status: 'cancelled' }] };
            pages.push(cancellation, cancellation);
            expect(await run(task)).toMatchObject({ done: true, summary: 'Weekly review saved' });
            expect(exactCalendarReads).toBe(readsBeforeRetry);
            const cursorKey = `weekly-review-v1:${ownerId}`;
            const cursor = actualStore
              ? (await actualStore.doc('maintenanceCursors', cursorKey).get()).get('cursor')
              : sql &&
                (
                  await sql.db
                    .select()
                    .from(maintenanceCursors)
                    .where(eq(maintenanceCursors.name, cursorKey))
                )[0]?.cursor;
            const decision = JSON.parse(cursor ?? 'null');
            const { conversations: threads } = await chat.listConversations(ownerId, {
              archived: false,
            });
            const messages = (
              await Promise.all(threads.map(({ id }) => chat.listMessages(ownerId, id)))
            )
              .flatMap((page) => page?.messages ?? [])
              .filter(({ taskId }) => taskId === task.id);
            expect(messages).toHaveLength(1);
            expect(messages[0]).toMatchObject({
              id: decision.messageId,
              parts: expect.arrayContaining([
                {
                  type: 'data-card',
                  data: expect.objectContaining({
                    review: 'weekly',
                    date: '2026-11-23 to 2026-11-29',
                    sections: [
                      {
                        type: 'attention',
                        title: 'Week-ahead logistics',
                        items: [
                          {
                            title: 'Early dismissal all week, pickups at 1:00 PM EST',
                            detail: 'Fixture Child',
                          },
                        ],
                      },
                    ],
                  }),
                },
              ]),
              createdAt: sunday,
            });
            expect(decision).toMatchObject({ week: weekStart, delivered: [exactFinding] });
            expect(
              provider.mock.calls.some(([path]) => path.includes(encodeURIComponent(decoyId))),
            ).toBe(false);
            expect(push).not.toHaveBeenCalled();
            // A new source read sees the cancellation, while the committed Sunday
            // occurrence is stable across retries.
            expect(await school.readDismissals(request)).toEqual([]);

            const daily = await schedulesRepo.ensure({
              agentId: ownerId,
              name: DAILY_BRIEFING,
              cron: '45 7 * * *',
              taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
              nextRunAt: null,
            });
            await schedulesRepo.setOwnerEnabled(ownerId, daily.id, true);
            await runDueSchedules(schedulesRepo, timeZone, { now: sunday });
            const morningExecutor = executorDeps(runtime, () => fixtureTime);
            const fireMorning = async (date: string) => {
              expectedReadDay = date;
              fixtureTime = new Date(`${date}T15:45:00Z`);
              vi.setSystemTime(fixtureTime);
              const fires = (
                await runDueSchedules(schedulesRepo, timeZone, {
                  now: fixtureTime,
                })
              ).filter(({ schedule }) => schedule === DAILY_BRIEFING);
              expect(fires).toHaveLength(1);
              const [fired] = fires;
              if (!fired) throw new Error('Missing scheduled morning occurrence');
              return fired.taskId;
            };
            const readMorning = (taskId: string) =>
              sql
                ? readPostgresSavedBriefing(sql.db, ownerId, taskId)
                : actualStore && readFirestoreSavedBriefing(actualStore, ownerId, taskId);
            const mornings = [];
            const initial = notice({ summary: 'School-wide early dismissal — pickup 12:30 PM' });
            for (const { date, pickupAt } of publication.occurrences) {
              const taskId = await fireMorning(date);
              pages.push({ items: [initial] }, { items: [corrected] });
              expect(await executeTask(morningExecutor, taskId)).toMatchObject({ outcome: 'done' });
              const morning = await readMorning(taskId);
              if (!morning) throw new Error('Missing scheduled morning pickup publication');
              const [saved] =
                (await chat.listMessagesByIds(ownerId, morning.conversationId, [
                  morning.messageId,
                ])) ?? [];
              expect(saved).toMatchObject({
                taskId,
                text: expect.stringContaining('Early dismissal · pickup at 1:00 PM EST'),
                parts: expect.arrayContaining([
                  expect.objectContaining({
                    type: 'data-card',
                    data: expect.objectContaining({
                      sections: expect.arrayContaining([
                        {
                          type: 'attention',
                          title: 'School pickup',
                          items: [
                            {
                              title: 'Early dismissal · pickup at 1:00 PM EST',
                              detail: 'Fixture Child',
                              date,
                              pickupAt,
                              schoolOccurrence: {
                                calendarId: selected,
                                eventId: corrected.id,
                                revision: corrected.etag,
                              },
                            },
                          ],
                        },
                      ]),
                    }),
                  }),
                ]),
              });
              expect(saved?.text).not.toMatch(/12:30|school-break-hours/);
              expect(pages).toHaveLength(0);
              expect(await readMorning(taskId)).toEqual(morning);
              mornings.push({ date, taskId, publication: morning, saved });
            }
            const cancelledTaskId = await fireMorning('2026-11-30');
            pages.push(
              { items: [notice({ start: { date: '2026-11-30' }, end: { date: '2026-12-05' } })] },
              cancellation,
            );
            expect(await executeTask(morningExecutor, cancelledTaskId)).toMatchObject({
              outcome: 'done',
            });
            expect(pages).toHaveLength(0);
            expect(await readMorning(cancelledTaskId)).toBeNull();

            const ownerAdjustedDate = '2026-12-01';
            const ownerAdjustedTask = await fireMorning(ownerAdjustedDate);
            pages.push({ items: [] });
            expect(
              await school.readMorningDismissals({
                ownerId,
                now: fixtureTime,
                scheduledAt: fixtureTime,
              }),
            ).toEqual([]);
            const current = await schoolSettings.setup(ownerId, childId);
            if (!current.settings) throw new Error('Missing current school settings');
            const adjusted = await schoolSettings.save(
              ownerId,
              childId,
              current.revision,
              current.authorityRevision,
              {
                ...current.settings,
                adjustments: ['01', '02', '03', '04'].map((day) => ({
                  date: `2026-12-${day}`,
                  kind: 'early-dismissal' as const,
                  dismissal: '13:10',
                })),
              },
            );
            const adjustedSettings = adjusted.settings;
            if (!adjustedSettings) throw new Error('Missing owner adjustment');
            pages.push(
              new GoogleApiError(
                503,
                'Synthetic school events unavailable',
                'https://www.googleapis.com',
              ),
              {
                items: [
                  { id: 'unrelated-tombstone', status: 'cancelled' },
                  notice({
                    visibility: 'private',
                    summary: 'School-wide early dismissal — pickup 2:00 PM',
                  }),
                ],
              },
            );
            expect(await executeTask(morningExecutor, ownerAdjustedTask)).toMatchObject({
              outcome: 'done',
            });
            const ownerPickup = await readMorning(ownerAdjustedTask);
            if (!ownerPickup) throw new Error('Missing saved owner-adjusted pickup');
            const [reopenedPickup] =
              (await chat.listMessagesByIds(ownerId, ownerPickup.conversationId, [
                ownerPickup.messageId,
              ])) ?? [];
            expect(reopenedPickup).toMatchObject({
              id: ownerPickup.messageId,
              taskId: ownerAdjustedTask,
              parts: expect.arrayContaining([
                expect.objectContaining({
                  type: 'data-card',
                  data: expect.objectContaining({
                    sections: expect.arrayContaining([
                      {
                        type: 'attention',
                        title: 'School pickup',
                        items: [
                          {
                            title: 'Early dismissal · pickup at 1:10 PM EST',
                            detail: 'Owner-confirmed school schedule',
                            date: ownerAdjustedDate,
                            pickupAt: `${ownerAdjustedDate}T18:10:00.000Z`,
                            schoolOccurrence: { kind: 'owner-adjustment' },
                          },
                        ],
                      },
                    ]),
                  }),
                }),
              ]),
            });
            expect(JSON.stringify(reopenedPickup?.parts)).not.toContain(selected);
            expect(JSON.stringify(reopenedPickup?.parts)).not.toContain('Fixture Child');
            expect(JSON.stringify(reopenedPickup?.parts)).not.toContain(adjusted.revision);
            const readsAtPublication = exactCalendarReads;
            expect(await executeTask(morningExecutor, ownerAdjustedTask)).toMatchObject({
              outcome: 'not_claimable',
            });
            expect(await readMorning(ownerAdjustedTask)).toEqual(ownerPickup);
            expect(exactCalendarReads).toBe(readsAtPublication);

            const contradictingTask = await fireMorning('2026-12-02');
            const laterNotice = notice({
              start: { date: '2026-12-02' },
              end: { date: '2026-12-05' },
            });
            pages.push({ items: [laterNotice] });
            expect(await executeTask(morningExecutor, contradictingTask)).toMatchObject({
              outcome: 'done',
            });
            expect(await readMorning(contradictingTask)).toBeNull();

            const corroboratedTask = await fireMorning('2026-12-03');
            const agreed = {
              ...laterNotice,
              summary: 'School-wide early dismissal — pickup 1:10 PM',
            };
            pages.push({ items: [agreed] }, { items: [agreed] });
            expect(await executeTask(morningExecutor, corroboratedTask)).toMatchObject({
              outcome: 'done',
            });
            const corroborated = await readMorning(corroboratedTask);
            if (!corroborated) throw new Error('Missing corroborated provider pickup');
            const corroboratedParts = JSON.stringify(
              await chat.listMessagesByIds(ownerId, corroborated.conversationId, [
                corroborated.messageId,
              ]),
            );
            expect(corroboratedParts).toContain(agreed.id);
            expect(corroboratedParts).not.toContain('Owner-confirmed school schedule');

            const withdrawnTask = await fireMorning('2026-12-04');
            const readPickup = morningExecutor.schoolPickupReader;
            if (!readPickup) throw new Error('Missing ordinary Morning pickup reader');
            let pickupReads = 0;
            pages.push({ items: [] }, { items: [] });
            expect(
              await executeTask(
                {
                  ...morningExecutor,
                  async schoolPickupReader(input) {
                    const observed = await readPickup(input);
                    if (++pickupReads === 2) {
                      expect(observed[0]?.source.kind).toBe('owner-adjustment');
                      await schoolSettings.save(
                        ownerId,
                        childId,
                        adjusted.revision,
                        adjusted.authorityRevision,
                        {
                          ...adjustedSettings,
                          adjustments: [],
                        },
                      );
                    }
                    return observed;
                  },
                },
                withdrawnTask,
              ),
            ).toMatchObject({ outcome: 'done' });
            expect(pickupReads).toBe(2);
            expect(await readMorning(withdrawnTask)).toBeNull();
            expect(pages).toHaveLength(0);
            expect(push).not.toHaveBeenCalled();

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
                    message: messages[0],
                    mornings,
                    cancelledTaskId,
                    pushCalls: push.mock.calls.length,
                  },
                  null,
                  2,
                ),
              );
            }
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
          await savePlan(partial);
          const blank = await readInChat(undefined, now, 'durable');
          expect(blank).toMatch(/2026-11-27[^\n]*Coverage unverified/);
          expect(blank).not.toContain('Uncovered');
          await savePlan(complete);
          const withFriday = await readInChat(undefined, now, 'durable');
          expect(withFriday.split('\n').filter((line) => line.includes('Uncovered'))).toEqual([
            expect.stringMatching(/2026-11-27.*9:00 AM–5:00 PM/),
          ]);
          for (const date of dates.slice(0, 4)) {
            expect(withFriday.split('\n').find((line) => line.startsWith(`- ${date}`))).toContain(
              'Covered 9:00 AM–5:00 PM',
            );
          }

          const chatRace = await readInChat(undefined, now, 'durable', () => savePlan(null));
          expect(chatRace).toContain('Coverage unverified');
          expect(chatRace).not.toContain('Uncovered');
          await savePlan(partial);

          const weeklyRuntime = { ...agent, persistence, ...(sql ? { db: sql.db } : {}) };
          const scheduleRepository = sql
            ? createPostgresScheduleRepository(sql.db)
            : actualStore && new FirestoreScheduleRepository(actualStore);
          if (!scheduleRepository) throw new Error('Weekly schedule repository unavailable');
          if (sql) {
            await sql.db.update(schedules).set({ enabled: false });
            await sql.db
              .update(schedules)
              .set({ enabled: true, nextRunAt: null })
              .where(
                inArray(schedules.name, [WEEKLY_REVIEW_SCHEDULE.name, CARE_LEAD_SCHEDULE.name]),
              );
          } else if (actualStore) {
            await ensureCareLeadSchedule(actualStore, ownerId, earlyPrep);
            await ensureWeeklyReviewSchedule(actualStore, ownerId, earlyPrep);
          }
          const clockAt = (date: Date) => {
            vi.setSystemTime(date);
            fixtureTime = date;
          };
          clockAt(earlyPrep);
          expect(await runDueSchedules(scheduleRepository, timeZone, { now: earlyPrep })).toEqual(
            [],
          );
          const readCursor = async (name: string): Promise<string | null> =>
            (sql
              ? (
                  await sql.db
                    .select()
                    .from(maintenanceCursors)
                    .where(eq(maintenanceCursors.name, name))
                )[0]?.cursor
              : (await actualStore?.doc('maintenanceCursors', name).get())?.get('cursor')) ?? null;
          const readPublication = async (
            prefix = 'Weekly review',
            cursorName = `weekly-review-v1:${ownerId}`,
          ) => {
            const reviewChats = await chat.listConversations(ownerId, { archived: false });
            const summaries = (
              await Promise.all(
                reviewChats.conversations.map(({ id }) => chat.listMessages(ownerId, id)),
              )
            )
              .flatMap((page) => page?.messages ?? [])
              .filter(({ text }) => text?.startsWith(`${prefix} ·`));
            const rawCursor = await readCursor(cursorName);
            return { summaries, cursor: JSON.parse(rawCursor ?? 'null') };
          };

          const { start, end } = care(friday);
          const fridayGapKey = createHash('sha256')
            .update(
              JSON.stringify([
                'care',
                childId,
                new Date(start).toISOString(),
                new Date(end).toISOString(),
              ]),
            )
            .digest('hex');
          const receipt = `school-care-delivery:${ownerId}:${fridayGapKey}`;
          const proofDirectory = process.env.ASSISTANT_SCHEMA152_PRODUCT_PROOF_DIR;
          const earlyCursor = `school-care-lead-v1:${ownerId}`;
          const readLead = () => readPublication('School break coverage', earlyCursor);
          const sunday = new Date('2026-11-23T02:00:00Z');
          if (
            leadCase === 'timely' ||
            leadCase === 'timely-covered' ||
            leadCase === 'lead-unknown'
          ) {
            clockAt(leadAt);
            const runs = await runDueSchedules(scheduleRepository, timeZone, { now: leadAt });
            expect(runs).toHaveLength(1);
            const leadRun = runs.find(({ schedule }) => schedule === CARE_LEAD_SCHEDULE.name);
            if (!leadRun) throw new Error('Expected the morning lead to fire');
            const leadTask = await persistence.executionContext.getTask(ownerId, leadRun.taskId);
            if (!leadTask) throw new Error('Expected the morning task to reopen');
            expect(leadTask.externalEventId).toMatch(/:2026-11-09T16:00:00.000Z$/);
            const earlyExecutor = executorDeps(weeklyRuntime, () => leadAt);
            if (leadCase === 'lead-unknown') {
              expect(await executeTask(earlyExecutor, leadTask.id)).toMatchObject({
                outcome: 'done',
                detail: 'Weekly review saved',
              });
              const lead = await readLead();
              const [earlyMessage] = lead.summaries;
              expect(lead.summaries).toHaveLength(1);
              expect(earlyMessage?.text).toContain(
                'School closed. Fri, Nov 27. Care coverage is unverified.',
              );
              expect(earlyMessage?.text).not.toContain('Care coverage needed');
              expect(lead.cursor.messageId).toBe(earlyMessage?.id);
              await savePlan(complete);
              clockAt(sunday);
              const runs = await runDueSchedules(scheduleRepository, timeZone, { now: sunday });
              const sundayTask = runs.find(
                ({ schedule }) => schedule === WEEKLY_REVIEW_SCHEDULE.name,
              );
              if (!sundayTask) throw new Error('Missing scheduled Sunday fallback');
              expect(
                await executeTask(
                  executorDeps(weeklyRuntime, () => sunday),
                  sundayTask.taskId,
                ),
              ).toMatchObject({
                outcome: 'done',
                detail: 'Weekly review saved',
              });
              const fallback = await readPublication();
              const [message] = fallback.summaries;
              expect(fallback.summaries).toHaveLength(1);
              expect(message?.text).toMatch(/Care coverage needed.*Fri, Nov 27.*9:00 AM.*5:00 PM/u);
              expect(message?.text).not.toContain('School closed.');
              expect(fallback.cursor).toMatchObject({
                messageId: message?.id,
                delivered: [fridayGapKey],
              });
              expect(await readCursor(receipt)).toBe(message?.id);
              expect(await readLead()).toEqual(lead);
              if (proofDirectory)
                await writeFile(
                  join(
                    proofDirectory,
                    `closure-lead-unknown-${driver.toLowerCase()}-readback.json`,
                  ),
                  JSON.stringify(
                    { lead, fallback, leadOccurrence: leadTask.externalEventId },
                    null,
                    2,
                  ),
                  { mode: 0o600 },
                );
              return;
            }
            expect(
              await weeklyReviewJob(
                weeklyRuntime,
                leadTask,
                () => leadAt,
                undefined,
                async () => null,
              ),
            ).toMatchObject({ done: false });
            expect(await readLead()).toEqual({ summaries: [], cursor: null });
            const confirmed = await savePlan(complete);
            expect(await executeTask(earlyExecutor, leadTask.id)).toMatchObject({
              outcome: 'done',
              detail: 'Weekly review saved',
            });
            const lead = await readLead();
            expect(lead.summaries).toHaveLength(1);
            const message = lead.summaries[0];
            expect(message?.text).toMatch(/Fri, Nov 27.*9:00 AM.*5:00 PM/);
            expect(message?.text).toContain('School closed. Mon, Nov 23.');
            expect(message?.parts).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  type: 'data-card',
                  data: expect.objectContaining({ id: expect.stringMatching(/^school-closure:/u) }),
                }),
              ]),
            );
            expect(message?.createdAt.toISOString()).toBe(leadAt.toISOString());
            expect(lead.cursor).toMatchObject({
              messageId: message?.id,
              delivered: dates.map(() => expect.any(String)).concat(expect.any(String)),
            });
            expect(await earlyExecutor.weeklyReviewJob?.(leadTask)).toMatchObject({ done: true });
            expect(await readLead()).toEqual(lead);
            expect(lead.cursor.delivered).toContain(fridayGapKey);
            expect(await readCursor(receipt)).toBe(message?.id);

            const deliveries = sql
              ? postgresSavedPulseDeliveryClaims(sql.db)
              : actualStore && firestoreSavedPulseDeliveryClaims(actualStore);
            if (!deliveries) throw new Error('Missing saved Activity reader');
            const gapClaims = async (asOf: Date, owner = ownerId) =>
              (await deliveries(owner, asOf)).filter(({ kind }) => kind === 'break-coverage');
            const expectedGapClaim = (key: string) => ({
              momentKey: `break-coverage:${key}`,
              kind: 'break-coverage',
              hasSavedNotice: true,
            });
            const afterLead = new Date(+leadAt + 60_000);
            expect(await gapClaims(afterLead)).toEqual([expectedGapClaim(fridayGapKey)]);
            expect(await gapClaims(afterLead, randomUUID())).toEqual([]);
            const costCards = actualStore && firestoreSavedCostCardClaims(actualStore);
            const ratings = actualStore && new FirestorePulseCardRatingRepository(actualStore);
            const leadGap = message && {
              agentId: ownerId,
              conversationId: message.conversationId,
              messageId: message.id,
              cardId: `break-coverage:${fridayGapKey}`,
            };
            if (actualStore && ratings && leadGap && leadCase === 'timely') {
              if (!costCards) throw new Error('Missing Costs reader');
              const leadClaims = (await costCards(ownerId, afterLead)).school;
              if (!leadClaims) throw new Error('Missing school lead claims');
              expect(leadClaims).toContainEqual(expectedGapClaim(fridayGapKey));
              expect((await costCards(randomUUID(), afterLead)).school).toEqual([]);
              expect((await costCards(ownerId, leadAt)).school).toEqual([]);
              expect((await costCards(ownerId, new Date(+leadAt + 86_400_000))).school).toEqual(
                leadClaims,
              );
              expect((await costCards(ownerId, new Date(+leadAt + 86_400_001))).school).toEqual([]);
              await checkLeadCostEvidence(
                actualStore,
                ownerId,
                afterLead,
                leadGap.messageId,
                leadTask.id,
                dates.length,
              );
              const choice = {
                verdict: 'not_useful' as const,
                expectedRevision: 0,
                reason: 'already_knew' as const,
                operationId: randomUUID(),
              };
              const rated = await ratings.rating(leadGap, choice);
              expect(rated).toMatchObject({
                receipt: { verdict: 'not_useful', revision: 1 },
                feedback: { reason: 'already_knew', operationId: choice.operationId },
              });
              expect(await ratings.rating(leadGap, choice)).toEqual(rated);
              expect(
                await ratings.rating({ ...leadGap, agentId: randomUUID() }, choice),
              ).toBeNull();
              const closureKey = createHash('sha256')
                .update(JSON.stringify(['school-closure', childId, friday]))
                .digest('hex');
              const readClosures = async (asOf = afterLead, owner = ownerId) =>
                (await savedPulseDeliveriesView(deliveries, owner, asOf)).byKind.find(
                  ({ label }) => label === 'School closure leads',
                );
              const closureCount = {
                label: 'School closure leads',
                delivered: dates.length,
                recordOnly: 0,
              };
              expect(await readClosures()).toEqual(closureCount);
              expect(await readClosures(afterLead, randomUUID())).toBeUndefined();
              expect(await readClosures(leadAt)).toBeUndefined();
              expect(await readClosures(new Date(+leadAt + 86_400_000))).toEqual(closureCount);
              expect(await readClosures(new Date(+leadAt + 86_400_001))).toBeUndefined();
              expect(await earlyExecutor.weeklyReviewJob?.(leadTask)).toMatchObject({ done: true });
              expect(await readClosures()).toEqual(closureCount);

              const messageRef = actualStore.doc('messages', leadGap.messageId);
              const original = (await messageRef.get()).data();
              if (!original) throw new Error('Missing saved school closure publication');
              const copyId = randomUUID();
              const copy = actualStore.doc('messages', copyId);
              await copy.create({ ...original, id: copyId });
              try {
                expect((await costCards(ownerId, afterLead)).school).toEqual(leadClaims);
                const copied = await schoolCareCosts(actualStore, ownerId, afterLead);
                expect(copied.leads).toMatchObject([{ messageId: leadGap.messageId }]);
                expect(copied.notices).toHaveLength(1);
                expect(copied.costs.schoolCareLeads).toMatchObject({ saved: 1, provenZero: 1 });
                await messageRef.update({ hiddenAt: afterLead });
                expect(await schoolCareCosts(actualStore, ownerId, afterLead)).toMatchObject({
                  leads: [],
                  notices: [],
                });
                expect(await readClosures()).toBeUndefined();
                expect((await costCards(ownerId, afterLead)).school).toEqual([]);
              } finally {
                await messageRef.set(original);
                await copy.delete();
              }
              const closureReceipt = actualStore.doc(
                'maintenanceCursors',
                `school-care-delivery:${ownerId}:${closureKey}`,
              );
              const witness = (await closureReceipt.get()).data();
              if (!witness) throw new Error('Missing exact school closure receipt');
              await closureReceipt.delete();
              try {
                expect(await readClosures()).toEqual({
                  ...closureCount,
                  delivered: dates.length - 1,
                });
                const partial = await schoolCareCosts(actualStore, ownerId, afterLead);
                const keys = partial.leads[0]?.cardKeys ?? [];
                expect(keys).toHaveLength(dates.length);
                expect(keys).not.toContain(`school-closure:${closureKey}`);
                expect(keys).toContain(leadGap.cardId);
                expect(partial.costs.sharedWithoutDispatch).toContainEqual({
                  label: 'School closure leads',
                  saved: dates.length - 1,
                  covered: dates.length - 1,
                });
              } finally {
                await closureReceipt.set(witness);
              }
              expect(await readClosures()).toEqual(closureCount);
              expect(
                await ratings.rating({
                  ...leadGap,
                  cardId: `school-closure:${closureKey}`,
                }),
              ).toMatchObject({ receipt: { revision: 0, verdict: null } });
              expect(
                await pulseCardRatingsView(
                  firestorePulseCardRatings(actualStore),
                  ownerId,
                  afterLead,
                ),
              ).toContainEqual({
                label: 'School break coverage',
                eligible: 1,
                rated: 1,
                useful: 0,
              });
            } else if (sql) {
              expect(message?.parts).not.toEqual(
                expect.arrayContaining([
                  expect.objectContaining({
                    data: expect.objectContaining({ pulseRatingAvailable: true }),
                  }),
                ]),
              );
            }

            const reminderAt = new Date('2026-11-20T16:00:00Z');
            const reminderCursor = `school-care-reminder-v1:${ownerId}`;
            const readReminder = () =>
              readPublication('School break care reminder', reminderCursor);
            const fridayReminderKey = createHash('sha256')
              .update(
                JSON.stringify([
                  'school-care-reminder',
                  childId,
                  new Date(start).toISOString(),
                  new Date(end).toISOString(),
                ]),
              )
              .digest('hex');
            const reminderReceipt = `school-care-delivery:${ownerId}:${fridayReminderKey}`;
            const runCareLead = async (at: Date) => {
              clockAt(at);
              const runs = await runDueSchedules(scheduleRepository, timeZone, { now: at });
              const run = runs.find(({ schedule }) => schedule === CARE_LEAD_SCHEDULE.name);
              if (!run) throw new Error('Expected the morning lead schedule to fire');
              const task = await persistence.executionContext.getTask(ownerId, run.taskId);
              if (!task) throw new Error('Expected the saved morning lead task');
              const executor = executorDeps(weeklyRuntime, () => at);
              await executeTask(executor, task.id);
              return { executor, task };
            };
            const day = 24 * 60 * 60_000;
            await runCareLead(new Date(+reminderAt - day));
            expect((await readReminder()).summaries).toEqual([]);
            expect(await readCursor(reminderReceipt)).toBeNull();
            if (leadCase === 'timely-covered') {
              const covered = complete.map((entry) =>
                entry.date === friday ? { ...entry, ownerCare: hours } : entry,
              );
              await savePlan(covered);
            }
            const reminderRun = await runCareLead(reminderAt);
            expect(reminderRun.task.externalEventId).toMatch(/:2026-11-20T16:00:00\.000Z$/u);
            const reminder = await readReminder();
            const afterReminder = new Date(+reminderAt + 60_000);
            if (leadCase === 'timely-covered') {
              expect(await gapClaims(afterReminder)).toEqual([]);
              expect(reminder.summaries).toEqual([]);
              expect(await readCursor(reminderReceipt)).toBeNull();
            } else {
              expect(reminder.summaries).toHaveLength(1);
              const [followUp] = reminder.summaries;
              expect(followUp?.id).not.toBe(message?.id);
              expect(followUp?.taskId).toBe(reminderRun.task.id);
              expect(followUp?.createdAt.toISOString()).toBe(reminderAt.toISOString());
              expect(followUp?.text).toMatch(
                /Care coverage needed.*Fri, Nov 27.*9:00 AM.*5:00 PM/u,
              );
              expect(followUp?.text).not.toContain('School closed.');
              expect(reminder.cursor).toMatchObject({
                messageId: followUp?.id,
                delivered: [fridayReminderKey],
              });
              expect(await readCursor(reminderReceipt)).toBe(followUp?.id);
              if (!followUp || !message) throw new Error('Missing saved school-break messages');
              expect(await gapClaims(afterReminder)).toEqual([expectedGapClaim(fridayReminderKey)]);
              if (costCards && actualStore) {
                const reminderClaims = (await costCards(ownerId, afterReminder)).school;
                expect(reminderClaims).toEqual([expectedGapClaim(fridayReminderKey)]);
                expect(proactivePublishingCostsView(reminderClaims ?? [], []).byKind).toEqual([
                  { label: 'School break coverage', saved: 1, shared: 0, unknown: 1 },
                ]);
                // The same schedule is still waiting for coverage in the other week.
                // A delivery receipt alone cannot establish a finished task's costs.
                expect(
                  (await actualStore.doc('tasks', reminderRun.task.id).get()).get('status'),
                ).toBe('sleeping');
                const pending = await schoolCareCosts(actualStore, ownerId, afterReminder);
                expect(pending.leads).toEqual([]);
                expect(pending.costs.byKind).toEqual([
                  { label: 'School break coverage', saved: 1, shared: 0, unknown: 1 },
                ]);
              }
              expect(
                (await savedPulseDeliveriesView(deliveries, ownerId, afterReminder)).byKind,
              ).toContainEqual({
                label: 'School break coverage',
                delivered: 1,
                recordOnly: 0,
              });
              expect(
                await chat.setMessageHidden(ownerId, followUp.conversationId, followUp.id, true),
              ).toBe(true);
              expect(await gapClaims(afterReminder)).toEqual([]);
              expect(
                await chat.setMessageHidden(ownerId, followUp.conversationId, followUp.id, false),
              ).toBe(true);
              const rewriteReceipt = async (id: string) => {
                if (sql)
                  await sql.db
                    .update(maintenanceCursors)
                    .set({ cursor: id })
                    .where(eq(maintenanceCursors.name, reminderReceipt));
                else
                  await actualStore
                    ?.doc('maintenanceCursors', reminderReceipt)
                    .update({ cursor: id });
              };
              await rewriteReceipt(message.id);
              expect(await gapClaims(afterReminder)).toEqual([]);
              if (costCards && actualStore) {
                expect((await costCards(ownerId, afterReminder)).school).toEqual([]);
                expect((await schoolCareCosts(actualStore, ownerId, afterReminder)).leads).toEqual(
                  [],
                );
              }
              if (ratings && leadGap) {
                expect(
                  await ratings.rating({
                    ...leadGap,
                    messageId: followUp.id,
                    cardId: `break-coverage:${fridayReminderKey}`,
                  }),
                ).toBeNull();
              }
              await rewriteReceipt(followUp.id);
              expect(await gapClaims(afterReminder)).toEqual([expectedGapClaim(fridayReminderKey)]);
              if (ratings && leadGap) {
                const target = {
                  ...leadGap,
                  messageId: followUp.id,
                  cardId: `break-coverage:${fridayReminderKey}`,
                };
                expect(await ratings.rating(target)).toMatchObject({
                  receipt: { revision: 0, verdict: null },
                });
                expect(await ratings.rating({ ...target, cardId: leadGap.cardId })).toBeNull();
              }
            }
            await reminderRun.executor.weeklyReviewJob?.(reminderRun.task);
            expect(await readReminder()).toEqual(reminder);
            if (actualStore) {
              if (leadCase === 'timely-covered') {
                expect((await schoolCareCosts(actualStore, ownerId, afterReminder)).leads).toEqual(
                  [],
                );
              } else {
                // The last retry of the local day can no longer defer to another slot.
                const lastSlot = new Date('2026-11-21T07:45:00Z');
                clockAt(lastSlot);
                const lastExecutor = executorDeps(weeklyRuntime, () => lastSlot);
                expect(await executeTask(lastExecutor, reminderRun.task.id)).toMatchObject({
                  outcome: 'done',
                });
                expect(await readReminder()).toEqual(reminder);
                const afterCompletion = new Date(+lastSlot + 60_000);
                const { leads, costs, notices } = await schoolCareCosts(
                  actualStore,
                  ownerId,
                  afterCompletion,
                );
                expect(notices).toEqual([
                  {
                    kind: 'school-care-lead',
                    momentKey: `school-care-lead:${reminderRun.task.externalEventId}:3`,
                    hasSavedNotice: true,
                  },
                ]);
                expect(leads).toMatchObject([
                  {
                    taskId: reminderRun.task.id,
                    messageId: reminder.summaries[0]?.id,
                    cardKeys: [`break-coverage:${fridayReminderKey}`],
                    taskDone: true,
                    noModelDispatch: true,
                  },
                ]);
                expect(costs).toMatchObject({
                  schoolCareLeads: { saved: 1, known: 1, provenZero: 1, unknown: 0 },
                  byKind: [{ label: 'School break coverage', saved: 1, shared: 1, unknown: 0 }],
                  sharedWithoutDispatch: [{ label: 'School break coverage', saved: 1, covered: 1 }],
                });
              }
            }
            await runCareLead(new Date(+reminderAt + day));
            expect((await readReminder()).summaries).toEqual(reminder.summaries);
            expect(await readLead()).toMatchObject({ summaries: lead.summaries });
            expect(await readCursor(receipt)).toBe(message?.id);
            if (leadCase === 'timely-covered') return;

            clockAt(sunday);
            const due = await runDueSchedules(scheduleRepository, timeZone, { now: sunday });
            const sundayRun = due.find(({ schedule }) => schedule === WEEKLY_REVIEW_SCHEDULE.name);
            if (!sundayRun) throw new Error('Expected the Sunday schedule to fire');
            const sundayExecutor = executorDeps(weeklyRuntime, () => sunday);
            expect(await executeTask(sundayExecutor, sundayRun.taskId)).toMatchObject({
              outcome: 'done',
              detail: 'Weekly review quiet',
            });
            const sundayReadback = await readPublication();
            expect(sundayReadback.summaries).toEqual([]);
            expect(sundayReadback.cursor).toMatchObject({ week: weekStart, messageId: null });
            expect((await readLead()).summaries).toEqual(lead.summaries);
            expect(await readCursor(receipt)).toBe(message?.id);
            expect(await readCursor(reminderReceipt)).toBe(reminder.summaries[0]?.id);
            expect(await carePlans.read(ownerId, childId, weekStart)).toMatchObject({
              revision: confirmed.revision,
              days: complete,
            });
            if (proofDirectory) {
              await writeFile(
                join(proofDirectory, `lead-${driver.toLowerCase()}-readback.json`),
                JSON.stringify(
                  { lead, sunday: sundayReadback, receipt, receiptValue: message?.id },
                  null,
                  2,
                ),
                { mode: 0o600 },
              );
            }
            if (ratings && leadGap) {
              await savePlan(null);
              expect(await ratings.rating(leadGap)).toBeNull();
              const [followUp] = reminder.summaries;
              if (!followUp) throw new Error('Missing saved follow-up');
              expect(
                await ratings.rating({
                  ...leadGap,
                  messageId: followUp.id,
                  cardId: `break-coverage:${fridayReminderKey}`,
                }),
              ).toBeNull();
            }
            return;
          }
          const afterMissedLead = new Date('2026-11-10T15:59:00Z');
          clockAt(afterMissedLead);
          expect(
            await runDueSchedules(scheduleRepository, timeZone, { now: afterMissedLead }),
          ).toEqual([]);
          expect(await readLead()).toEqual({ summaries: [], cursor: null });
          clockAt(sunday);
          const runs = await runDueSchedules(scheduleRepository, timeZone, { now: sunday });
          const weeklyTaskId = runs.find(
            ({ schedule }) => schedule === WEEKLY_REVIEW_SCHEDULE.name,
          )?.taskId;
          if (!weeklyTaskId) throw new Error('Expected the Sunday schedule to fire');
          const task = await persistence.executionContext.getTask(ownerId, weeklyTaskId);
          if (!task) throw new Error('Missing scheduled task');

          let publicationClock = sunday;
          const sundayClock = () => publicationClock;
          const weeklyExecutor = executorDeps(weeklyRuntime, sundayClock);
          if (leadCase === 'crowded Sunday capacity') {
            await savePlan(
              dates.map((date) => ({
                date,
                kind: 'confirmed',
                camp: { start: '12:00', end: '13:00' },
                ownerCare: null,
              })),
            );
            expect(await executeTask(weeklyExecutor, task.id)).toMatchObject({
              outcome: 'done',
              detail: 'Weekly review saved',
            });
            const publication = await readPublication();
            const [message] = publication.summaries;
            if (!message) throw new Error('Missing crowded Sunday publication');
            expect(publication.summaries).toHaveLength(1);
            expect(publication.cursor.delivered).toHaveLength(7);
            expect(await weeklyExecutor.weeklyReviewJob?.(task)).toMatchObject({ done: true });
            expect(await readPublication()).toEqual(publication);
            if (actualStore) {
              const manifest = savedWeeklyReviewEvidence(message.parts, task)?.schoolCandidates;
              expect(manifest?.messageId).toBe(message.id);
              const rating = await actualStore.doc('pulseCardRatings', message.id).get();
              const ids = (rating.get('cards') as { cardId: string }[]).map(({ cardId }) => cardId);
              expect(ids).toHaveLength(7);
              const closureSaved = ids.filter(
                (id) => schoolCareRatingKind(id) === 'school-day-change',
              ).length;
              const gapSaved = ids.filter(
                (id) => schoolCareRatingKind(id) === 'break-coverage',
              ).length;
              const expected = {
                'school-day-change': { produced: 5, capacityHeld: 5 - closureSaved },
                'break-coverage': { produced: 10, capacityHeld: 10 - gapSaved },
              };
              const view = async (owner = ownerId) =>
                (
                  await firestoreBriefingPublicationEvidence(actualStore, true)(
                    owner,
                    new Date(+sunday + 1),
                  )
                ).weeklySchoolCandidates;
              expect(await view()).toEqual(expected);
              expect(await view(randomUUID())).toEqual({
                'school-day-change': null,
                'break-coverage': null,
              });
              const costKeys = async () => {
                const asOf = new Date(+sunday + 1);
                const publications = await firestoreBriefingCostPublications(actualStore)(
                  ownerId,
                  asOf,
                );
                return publications.find((item) => item.messageId === message.id)?.cardKeys;
              };
              const asOf = new Date(+sunday + 1);
              const publications = await firestoreBriefingCostPublications(actualStore)(
                ownerId,
                asOf,
              );
              // Weekly rows already come from scheduled publications, never the supplement.
              const supplement = await firestoreSavedCostCardClaims(actualStore)(ownerId, asOf);
              expect(supplement.school).toEqual([]);
              for (const deliveryClaims of [
                supplement.school ?? [],
                await firestoreSavedPulseDeliveryClaims(actualStore)(ownerId, asOf),
              ]) {
                expect(
                  proactivePublishingCostsView(deliveryClaims, publications).byKind,
                ).toContainEqual({
                  label: 'School break coverage',
                  saved: gapSaved,
                  shared: gapSaved,
                  unknown: 0,
                });
              }
              expect(await costKeys()).toEqual(expect.arrayContaining(ids));
              const gapId = ids.find((id) => schoolCareRatingKind(id) === 'break-coverage');
              if (!gapId) throw new Error('Missing saved care gap');
              const gapReceipt = actualStore.doc(
                'maintenanceCursors',
                schoolCareDeliveryReceiptName(ownerId, gapId.slice(gapId.indexOf(':') + 1)),
              );
              const receiptData = (await gapReceipt.get()).data();
              if (!receiptData) throw new Error('Missing exact gap delivery receipt');
              await gapReceipt.delete();
              try {
                expect(await view()).toEqual({ ...expected, 'break-coverage': null });
                const remaining = await costKeys();
                expect(remaining).not.toContain(gapId);
                expect(remaining).toEqual(expect.arrayContaining(ids.filter((id) => id !== gapId)));
              } finally {
                await gapReceipt.create(receiptData);
              }
              const messageRef = actualStore.doc('messages', message.id);
              const parts = (await messageRef.get()).get('parts') as {
                type: string;
                data?: Record<string, unknown>;
              }[];
              await messageRef.update({
                parts: parts.map((part) =>
                  part.type === 'data-weekly-review-publication'
                    ? {
                        ...part,
                        data: {
                          ...part.data,
                          schoolCandidates: { messageId: message.id, kinds: 'invalid' },
                        },
                      }
                    : part,
                ),
              });
              try {
                expect(await view()).toEqual({ 'school-day-change': null, 'break-coverage': null });
                expect((await readPublication()).cursor).toEqual(publication.cursor);
                expect(await costKeys()).toEqual(expect.arrayContaining(ids));
              } finally {
                await messageRef.update({ parts });
              }
              await messageRef.update({ hiddenAt: sunday });
              try {
                expect(await costKeys()).toBeUndefined();
                expect(await view()).toEqual({ 'school-day-change': null, 'break-coverage': null });
              } finally {
                await messageRef.update({ hiddenAt: null });
              }
              expect(await view()).toEqual(expected);
              const capacityEvidence = process.env.H3_WEEKLY_SCHOOL_CAPACITY_EVIDENCE;
              if (capacityEvidence)
                await writeFile(
                  join(capacityEvidence, 'school-capacity.json'),
                  JSON.stringify(
                    {
                      publicationId: message.id,
                      counts: expected,
                      saved: { 'school-day-change': closureSaved, 'break-coverage': gapSaved },
                    },
                    null,
                    2,
                  ),
                  { mode: 0o600 },
                );
            }
            return;
          }
          if (leadCase === 'unknown') {
            expect(await executeTask(weeklyExecutor, task.id)).toMatchObject({
              outcome: 'done',
              detail: 'Weekly review saved',
            });
            const review = await readPublication();
            const [message] = review.summaries;
            expect(review.summaries).toHaveLength(1);
            expect(message?.text).toContain(
              'School closed. Fri, Nov 27. Care coverage is unverified.',
            );
            expect(message?.text).not.toContain('Care coverage needed');
            expect(review.cursor.messageId).toBe(message?.id);
            expect(await weeklyExecutor.weeklyReviewJob?.(task)).toMatchObject({ done: true });
            expect(await readPublication()).toEqual(review);
            for (const key of review.cursor.delivered)
              expect(await readCursor(`school-care-delivery:${ownerId}:${key}`)).toBe(message?.id);
            if (actualStore && message) {
              const key = createHash('sha256')
                .update(JSON.stringify(['school-closure', childId, friday]))
                .digest('hex');
              const claims = firestoreSavedPulseDeliveryClaims(actualStore);
              const asOf = new Date(+message.createdAt + 1);
              const closureClaims = async (agentId = ownerId) =>
                (await claims(agentId, asOf)).filter(({ kind }) => kind === 'school-day-change');
              const expected = [
                {
                  momentKey: `school-closure:${key}`,
                  kind: 'school-day-change',
                  hasSavedNotice: true,
                },
              ];
              expect(await closureClaims()).toEqual(expected);
              expect(await closureClaims(randomUUID())).toEqual([]);
              const publications = await firestoreBriefingCostPublications(actualStore)(
                ownerId,
                asOf,
              );
              // Costs uses scheduled rows directly. Activity combines them with delivery claims.
              for (const deliveryClaims of [[], await claims(ownerId, asOf)]) {
                expect(
                  proactivePublishingCostsView(deliveryClaims, publications).byKind,
                ).toContainEqual({
                  label: 'School closure leads',
                  saved: 1,
                  shared: 1,
                  unknown: 0,
                });
              }
              expect((await savedPulseDeliveriesView(claims, ownerId, asOf)).byKind).toContainEqual(
                {
                  label: 'School closure leads',
                  delivered: 1,
                  recordOnly: 0,
                },
              );
              const receiptRef = actualStore.doc(
                'maintenanceCursors',
                `school-care-delivery:${ownerId}:${key}`,
              );
              const wrongKey = createHash('sha256')
                .update(JSON.stringify(['school-closure', childId, thursday]))
                .digest('hex');
              await receiptRef.update({ name: `school-care-delivery:${ownerId}:${wrongKey}` });
              try {
                expect(await closureClaims()).toEqual([]);
              } finally {
                await receiptRef.update({ name: `school-care-delivery:${ownerId}:${key}` });
              }
              expect(await closureClaims()).toEqual(expected);
              const rating = new FirestorePulseCardRatingRepository(actualStore);
              expect(
                await rating.rating({
                  agentId: ownerId,
                  conversationId: message.conversationId,
                  messageId: message.id,
                  cardId: `school-closure:${key}`,
                }),
              ).toMatchObject({ receipt: { verdict: null, revision: 0 } });
            }
            if (proofDirectory)
              await writeFile(
                join(proofDirectory, `closure-unknown-${driver.toLowerCase()}-readback.json`),
                JSON.stringify({ review, occurrence: task.externalEventId }, null, 2),
                { mode: 0o600 },
              );
            return;
          }

          if (leadCase === 'withdrawn') {
            await savePlan(complete);
            const sources = savedSchoolCareSources(weeklyRuntime);
            if (!sources) throw new Error('Missing ordinary C7 source');
            const independentEvents = ['Dentist appointment', 'Repair appointment'].map(
              (summary, index) => ({
                summary,
                start: '2026-11-23T19:00:00Z',
                end: '2026-11-23T20:00:00Z',
                calendar: 'Commitments',
                allDay: false,
                calendarId: 'appointments',
                eventId: `appointment-${index}`,
                blocksTime: true,
                status: 'confirmed' as const,
                calendarPurpose: 'commitments' as const,
              }),
            );
            const run = (scheduled: typeof task) =>
              weeklyReviewJob(
                weeklyRuntime,
                scheduled,
                sundayClock,
                async () => ({ complete: true, events: independentEvents }),
                async (request) => {
                  let witness:
                    | import('@assistant/core/proactive/care-coverage').CareCoverageWitness
                    | undefined;
                  const result = await readOwnerWeeklyCareCoverage(
                    request,
                    sources,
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
                      expect(
                        await connection.saveHousehold(ownerId, connectionId, selectionRevision, {
                          revision: randomUUID(),
                          choices: [{ id: selected, purpose: 'ignore' }],
                        }),
                      ).toBe(true);
                      return current;
                    },
                  };
                },
              );
            expect(
              await executeTask({ ...weeklyExecutor, weeklyReviewJob: run }, task.id),
            ).toMatchObject({
              outcome: 'done',
              detail: 'Weekly review saved',
            });
            const review = await readPublication();
            const [message] = review.summaries;
            expect(review.summaries).toHaveLength(1);
            expect(message?.text).toMatch(
              /Dentist appointment.*Repair appointment|Repair appointment.*Dentist appointment/u,
            );
            expect(message?.text).not.toMatch(/School closed|Care coverage needed/u);
            expect(review.cursor.messageId).toBe(message?.id);
            expect(await run(task)).toMatchObject({ done: true });
            expect(await readPublication()).toEqual(review);
            if (proofDirectory)
              await writeFile(
                join(proofDirectory, `closure-withdrawn-${driver.toLowerCase()}-readback.json`),
                JSON.stringify({ review, occurrence: task.externalEventId }, null, 2),
                { mode: 0o600 },
              );
            return;
          }

          expect(
            await weeklyReviewJob(weeklyRuntime, task, sundayClock, undefined, async () => null),
          ).toMatchObject({
            done: false,
            summary: 'Weekly review waiting for source coverage',
          });
          const afterBlank = await readPublication();
          expect(afterBlank).toEqual({ summaries: [], cursor: null });
          await savePlan(complete);

          const realSources = savedSchoolCareSources(weeklyRuntime);
          if (!realSources) throw new Error('Missing ordinary C7 source');
          const readCurrentCare = async (request: CareWeekRequest) => {
            let witness: CareCoverageWitness | undefined;
            const result = await readOwnerWeeklyCareCoverage(
              request,
              realSources,
              cache,
              (value) => {
                witness = value;
              },
            );
            return witness && result.status === 'assessed'
              ? { ...witness, days: result.days }
              : null;
          };
          const stalePlan = await weeklyReviewJob(
            weeklyRuntime,
            task,
            sundayClock,
            undefined,
            async (request) => {
              const assessment = await readCurrentCare(request);
              if (!assessment) throw new Error('Expected current care evidence');
              expect(assessment.carePlanFences?.map(({ childId }) => childId)).toEqual([childId]);
              expect(assessment.schoolAuthorities?.map(({ childId }) => childId)).toEqual([
                childId,
              ]);
              return {
                ...assessment,
                // The care-only control supplies no independent authority to announce a closure.
                ...(leadCase === 'missed' ? { schoolAuthorities: [] } : {}),
                async isCurrent(at) {
                  const current = await assessment.isCurrent(at);
                  expect(current).toBe(true);
                  await savePlan(null);
                  return current;
                },
              };
            },
          );
          const afterStale = await readPublication();
          expect(await readCursor(receipt)).toBeNull();
          expect(await carePlans.read(ownerId, childId, weekStart)).toMatchObject({
            revision,
            days: null,
          });
          if (leadCase === 'plan-withdrawn') {
            expect(stalePlan).toMatchObject({ done: true, summary: 'Weekly review saved' });
            expect(afterStale.summaries).toHaveLength(1);
            const [message] = afterStale.summaries;
            if (!message) throw new Error('Missing saved weekly closure notice');
            const closureDates = [
              'Mon, Nov 23',
              'Tue, Nov 24',
              'Wed, Nov 25',
              'Thu, Nov 26',
              'Fri, Nov 27',
            ];
            expect(
              message.text?.split('\n').filter((line) => line.includes('School closed.')),
            ).toEqual(
              closureDates.map((date) =>
                expect.stringContaining(`School closed. ${date}. Care coverage is unverified.`),
              ),
            );
            expect(message.text).not.toMatch(/Care coverage needed|Early pickup/u);
            const keys = dates.map((date) =>
              createHash('sha256')
                .update(JSON.stringify(['school-closure', childId, date]))
                .digest('hex'),
            );
            expect(afterStale.cursor).toEqual({
              week: weekStart,
              messageId: message.id,
              delivered: keys,
            });
            const closures = await Promise.all(
              keys.map((key) => readCursor(`school-care-delivery:${ownerId}:${key}`)),
            );
            expect(closures).toEqual(keys.map(() => message.id));
            expect(await weeklyExecutor.weeklyReviewJob?.(task)).toMatchObject({
              done: true,
              summary: 'Weekly review saved',
            });
            expect(await readPublication()).toEqual(afterStale);
            expect(await readCursor(receipt)).toBeNull();
            expect(await readLead()).toEqual({ summaries: [], cursor: null });
            if (proofDirectory)
              await writeFile(
                join(
                  proofDirectory,
                  `closure-care-withdrawn-${driver.toLowerCase()}-readback.json`,
                ),
                JSON.stringify(
                  { review: afterStale, closures, occurrence: task.externalEventId },
                  null,
                  2,
                ),
                { mode: 0o600 },
              );
            return;
          }
          expect(stalePlan).toMatchObject({
            done: false,
            summary: 'Weekly review waiting for source coverage',
          });
          expect(afterStale).toEqual(afterBlank);
          await savePlan(complete);

          const expired = await weeklyReviewJob(
            weeklyRuntime,
            task,
            sundayClock,
            undefined,
            async (request) => {
              const assessment = await readCurrentCare(request);
              if (!assessment) throw new Error('Expected current care evidence');
              const { carePlanFences, expiresAt } = assessment;
              expect(carePlanFences).toHaveLength(1);
              return {
                ...assessment,
                get carePlanFences() {
                  // Cross the evidence deadline when the transaction starts checking the plan.
                  publicationClock = expiresAt;
                  return carePlanFences;
                },
              };
            },
          );
          const retryAt = new Date(+publicationClock + 15 * 60_000);
          expect(expired).toMatchObject({
            done: false,
            summary: 'Weekly review waiting for source coverage',
            runAfter: retryAt,
          });
          const afterExpiry = await readPublication();
          expect(afterExpiry).toEqual(afterBlank);

          publicationClock = retryAt;
          clockAt(retryAt);
          const savedPlan = await carePlans.read(ownerId, childId, weekStart);
          expect(savedPlan).toMatchObject({ revision, days: complete });
          const failure = 'Synthetic weekly commit failure';
          if (sql) {
            // Fail the cursor write after the message has been staged.
            await sql.db.execute(
              statement.raw(`
              CREATE FUNCTION reject_weekly_cursor() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'Synthetic weekly commit failure'; END; $$;
            `),
            );
            await sql.db.execute(
              statement.raw(`
              CREATE TRIGGER reject_weekly_cursor BEFORE INSERT ON maintenance_cursors
                FOR EACH ROW WHEN (NEW.name LIKE 'weekly-review-v1:%')
                EXECUTE FUNCTION reject_weekly_cursor();
            `),
            );
            try {
              await expect(weeklyExecutor.weeklyReviewJob?.(task)).rejects.toThrow();
            } finally {
              await sql.db.execute(
                statement.raw('DROP TRIGGER reject_weekly_cursor ON maintenance_cursors'),
              );
            }
          } else if (actualStore) {
            const runTransaction = actualStore.db.runTransaction.bind(actualStore.db);
            const failCommit = vi
              .spyOn(actualStore.db, 'runTransaction')
              .mockImplementation((operation, options) =>
                runTransaction(async (tx) => {
                  const result = await operation(tx);
                  if (
                    result &&
                    typeof result === 'object' &&
                    'week' in result &&
                    result.week === weekStart &&
                    'messageId' in result &&
                    result.messageId
                  )
                    throw new Error(failure);
                  return result;
                }, options),
              );
            try {
              await expect(weeklyExecutor.weeklyReviewJob?.(task)).rejects.toThrow(failure);
            } finally {
              failCommit.mockRestore();
            }
          }
          const afterRollback = await readPublication();
          expect(afterRollback).toEqual(afterBlank);
          expect(await executeTask(weeklyExecutor, weeklyTaskId)).toMatchObject({
            outcome: 'done',
            detail: 'Weekly review saved',
          });
          const firstPublication = await readPublication();
          expect(await weeklyExecutor.weeklyReviewJob?.(task)).toMatchObject({
            summary: 'Weekly review saved',
          });
          const repeatedPublication = await readPublication();
          expect(repeatedPublication).toEqual(firstPublication);
          expect(await carePlans.read(ownerId, childId, weekStart)).toEqual(savedPlan);
          const { summaries, cursor } = repeatedPublication;
          expect(summaries).toHaveLength(1);
          const review = summaries[0]?.text ?? '';
          expect(
            review.split('\n').filter((line) => line.includes('Care coverage needed')),
          ).toEqual([expect.stringMatching(/Fri, Nov 27.*9:00 AM.*5:00 PM/)]);
          const weeklyMessage = summaries[0];
          expect(weeklyMessage?.createdAt).toEqual(retryAt);
          expect(weeklyMessage?.parts).toContainEqual(
            expect.objectContaining({
              type: 'data-card',
              data: expect.objectContaining({
                review: 'weekly',
                date: '2026-11-23 to 2026-11-29',
                timeZone,
                lead: '',
              }),
            }),
          );
          expect(cursor).toMatchObject({ week: weekStart, messageId: weeklyMessage?.id });
          expect(cursor.delivered).toContain(fridayGapKey);
          expect(await readCursor(receipt)).toBe(weeklyMessage?.id);
          expect(await readLead()).toEqual({ summaries: [], cursor: null });
          if (actualStore && weeklyMessage) {
            const readsBeforeFeedback = providerReads;
            const rating = new FirestorePulseCardRatingRepository(actualStore);
            const target = {
              agentId: ownerId,
              conversationId: weeklyMessage.conversationId,
              messageId: weeklyMessage.id,
              cardId: `break-coverage:${fridayGapKey}`,
            };
            const claims = firestoreSavedPulseDeliveryClaims(actualStore);
            const asOf = new Date(+weeklyMessage.createdAt + 1);
            const coverage = async () =>
              (await claims(ownerId, asOf)).filter(({ kind }) => kind === 'break-coverage');
            const expectedCoverage = [
              { momentKey: target.cardId, kind: 'break-coverage', hasSavedNotice: true },
            ];
            expect(await coverage()).toEqual(expectedCoverage);
            const messageRef = actualStore.doc('messages', weeklyMessage.id);
            const original = (await messageRef.get()).data();
            if (!original) throw new Error('Missing saved Weekly Review');
            const copyId = randomUUID();
            const copyRef = actualStore.doc('messages', copyId);
            await copyRef.create({ ...original, id: copyId });
            try {
              expect(await coverage()).toEqual(expectedCoverage);
              await messageRef.update({ hiddenAt: asOf });
              expect(await coverage()).toEqual([]);
            } finally {
              await messageRef.set(original);
              await copyRef.delete();
            }
            expect(await coverage()).toEqual(expectedCoverage);
            const choice = {
              verdict: 'not_useful',
              expectedRevision: 0,
              reason: 'already_knew',
              operationId: randomUUID(),
            } as const;
            const saved = await rating.rating(target, choice);
            expect(saved).toMatchObject({
              receipt: { verdict: 'not_useful', revision: 1 },
              feedback: { operationId: choice.operationId, reason: 'already_knew' },
            });
            expect(await rating.rating(target, choice)).toEqual(saved);
            expect(
              await rating.rating({ ...target, cardId: `break-coverage:${'a'.repeat(64)}` }),
            ).toBeNull();
            expect(await rating.rating({ ...target, agentId: randomUUID() })).toBeNull();
            const receiptRef = actualStore.doc('maintenanceCursors', receipt);
            await receiptRef.update({ cursor: randomUUID() });
            try {
              expect(await rating.rating(target)).toBeNull();
            } finally {
              await receiptRef.update({ cursor: weeklyMessage.id });
            }
            expect(await rating.rating(target)).toMatchObject({ receipt: saved?.receipt });
            expect(providerReads).toBe(readsBeforeFeedback);
          }
          if (proofDirectory) {
            await writeFile(
              join(proofDirectory, `scheduled-${driver.toLowerCase()}-readback.json`),
              JSON.stringify(
                {
                  blank,
                  withFriday,
                  chatRace,
                  afterBlank,
                  afterStale,
                  afterExpiry,
                  afterRollback,
                  savedPlan,
                  receipt,
                  receiptValue: weeklyMessage?.id,
                  occurrenceId: task.externalEventId,
                  weeklyMessage,
                  cursor,
                  repeated: { messageId: repeatedPublication.summaries[0]?.id, cursor },
                },
                null,
                2,
              ),
              { mode: 0o600 },
            );
          }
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
        vi.unstubAllGlobals();
        resetConfigForTest();
        if (sql) await sql.close();
        if (store) await disposeStore(store);
      }
    },
    120_000,
  );
}
