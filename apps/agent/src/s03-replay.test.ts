import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { revokeLeaveTrip } from '@assistant/application/leave-trip';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { clearMapsTokenCache } from '@assistant/core/maps';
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
import { FirestoreScheduleRepository, readFirestoreSavedBriefing } from '@assistant/firestore';
import { calendarModule } from '@assistant/modules';
import {
  type BriefingWatchdogRecord,
  briefingCursorName,
  DAILY_BRIEFING,
  embeddingModelId,
  GOOGLE_CALENDAR_READ_SCOPE,
  leaveTripMomentKey,
  type Records,
  scheduledBriefingIdentity,
} from '@assistant/persistence';
import { householdHandoffCalendar } from '@assistant/tools/modules/google';
import { ApnsClient } from '@assistant/tools/modules/push';
import { and, eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { decodeRecord, encodeRecord } from '../../../packages/firestore/src/store.js';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';
import { approvedTripFixture } from './approved-trip.fixture.js';
import { buildDeps, composeFirestoreAgent } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { runFirestoreSweep } from './firestore-sweep.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { configuredLeaveTripWake } from './leave-trip-wake.js';
import { runPostgresSweep } from './postgres-sweep.js';
import { type ReplayTick, scoreReplayCase } from './proactive-replay-score.js';
import {
  conflictTick,
  departureTick,
  householdConflictReplay,
  s03Controls,
} from './s03-replay-case.js';
import { readFirestoreSweepHealth, readPostgresSweepHealth } from './sweep-heartbeat.js';
import { executeAgentTask } from './task-runner.js';

const zone = 'America/Los_Angeles';
const at = (hour: number, minute: number) => new Date(Date.UTC(2026, 11, 9, hour + 8, minute));
const ownerEmail = 's03-owner@example.test';
const calendarId = 's03-family@example.test';
const workId = 's03-work@example.test';
const secret = 'a'.repeat(64);
const token = 'c'.repeat(64);
const school = 'Paper Finch Elementary';
const origin = '1 Example Road, Juniper District, EX 10001, Exampleland';
const venue = '2 Example Road, Paper District, EX 10002, Exampleland';
const space = {
  provider: 'openai',
  model: 'text-embedding-3-small',
  dimensions: 1536,
  revision: '1',
};
const medical = {
  id: 's03-medical',
  iCalUID: 's03-medical@example.test',
  summary: 'Child A - Medical',
  status: 'confirmed',
  start: { dateTime: at(14, 50).toISOString(), timeZone: zone },
  end: { dateTime: at(15, 20).toISOString(), timeZone: zone },
  attendees: [{ email: ownerEmail, responseStatus: 'accepted', self: true }],
};
const conference = {
  id: 's03-conference',
  iCalUID: 's03-conference@example.test',
  summary: 'Child B: School conference',
  status: 'confirmed',
  location: school,
  start: { dateTime: at(15, 10).toISOString(), timeZone: zone },
  end: { dateTime: at(15, 30).toISOString(), timeZone: zone },
  attendees: [{ email: ownerEmail, responseStatus: 'accepted', self: true }],
};
type Part = {
  type: string;
  text?: string;
  contextCard?: { id?: string; details?: unknown; summary?: string };
  data?: {
    id?: string;
    kind?: string;
    title?: string;
    summary?: string;
    startsAt?: string;
    timeZone?: string;
    details?: unknown;
  };
};

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `replays both frozen S03 windows on ${driver}`,
    async () => {
      if (!process.env.ASSISTANT_TEST_TARGET_TOKEN) throw new Error('Use a disposable test target');
      let now = at(7, 44);
      const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const db = sql?.db;
      const fs = driver === 'firestore' ? emulatorStore(() => now) : null;
      const store = () => {
        if (!fs) throw new Error('Missing disposable Firestore');
        return fs;
      };
      let worker: ReturnType<typeof buildDeps> | undefined;
      try {
        const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        for (const [key, value] of Object.entries({
          PERSISTENCE_DRIVER: driver,
          QUEUE_DRIVER: 'local',
          ASSISTANT_MODULES: 'calendar,push,sms',
          METADATA_SERVER_DETECTION: 'none',
          OWNER_EMAIL: ownerEmail,
          OWNER_PHONE: '',
          GOOGLE_OAUTH_CLIENT_ID: 'fixture-google-client',
          GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-google-secret',
          BOT_GOOGLE_REFRESH_TOKEN: 'fixture-bot-refresh',
          GOOGLE_CALENDAR_OAUTH_CALLBACK_URL:
            'https://assistant.example.test/api/oauth/google-calendar/callback',
          GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED: 'true',
          GOOGLE_HOUSEHOLD_CONSENT_PREVIEW_ENABLED: 'true',
          TWILIO_ACCOUNT_SID: 'fixture-s03-account',
          TWILIO_AUTH_TOKEN: 'fixture-sms-disabled-transport',
          TWILIO_FROM_NUMBER: '+12025550100',
          MCP_ENC_KEY: secret,
          PROACTIVE_LEAVE_TRIPS_ENABLED: 'true',
          MAPKIT_TEAM_ID: 'fixture-team',
          MAPKIT_KEY_ID: 'fixture-key',
          MAPKIT_PRIVATE_KEY: Buffer.from(
            privateKey.export({ type: 'pkcs8', format: 'pem' }),
          ).toString('base64'),
          ...(sql ? { DATABASE_URL: sql.databaseUrl } : {}),
        }))
          vi.stubEnv(key, value);
        resetConfigForTest();
        vi.useFakeTimers({ toFake: ['Date'] });
        const clock = (time: Date) => {
          now = time;
          vi.setSystemTime(now);
        };
        clock(now);
        const id = db ? await assertPostgresInstallationOwner(db) : randomUUID();
        if (db) {
          await db
            .update(agents)
            .set({ email: ownerEmail, timezone: zone })
            .where(eq(agents.id, id));
          await db.update(schedules).set({ enabled: false });
        } else {
          await seedBudget(store());
          await store()
            .doc('modelRoles', 'embed')
            .set({ role: 'embed', primaryModel: embeddingModelId(space) });
          await store()
            .doc('agents', id)
            .set(
              encodeRecord({
                id,
                email: ownerEmail,
                name: 'Synthetic owner',
                timezone: zone,
                workspacePrefix: 's03',
                createdAt: now,
                updatedAt: now,
              }),
            );
        }
        const people = [
          {
            name: 'Owner',
            relationship: 'owner',
            trust: 'owner',
            emails: [ownerEmail],
            phones: [],
          },
          {
            name: 'Other parent',
            relationship: 'spouse',
            trust: 'known',
            emails: ['s03-spouse@example.test'],
            phones: ['+12025550101'],
          },
          { name: 'Child A', relationship: 'child', trust: 'known', emails: [], phones: [] },
          { name: 'Child B', relationship: 'child', trust: 'known', emails: [], phones: [] },
        ].map((p) => ({
          ...p,
          id: randomUUID(),
          aliases: [],
          identityAuthority: 'owner' as const,
        }));
        if (db) await db.insert(contacts).values(people);
        else
          for (const p of people)
            await store()
              .doc('contacts', p.id)
              .set({ ...p, agentId: id });
        const calls: Array<{ at: Date; id: string; body: string; data?: Record<string, string> }> =
          [];
        vi.spyOn(ApnsClient.prototype, 'configured').mockReturnValue(true);
        vi.spyOn(ApnsClient.prototype, 'send').mockImplementation(async (alert) => {
          expect(alert.token).toBe(token);
          const pushId = randomUUID();
          calls.push({ at: now, id: pushId, body: alert.body, data: alert.data });
          return { ok: true, apnsId: pushId };
        });
        worker = fs
          ? composeFirestoreAgent(
              loadConfig({
                ...process.env,
                ASSISTANT_WORKSPACE_ID: fs.installationId,
                FIRESTORE_AGENT_ID: id,
                FIRESTORE_EMBEDDING_SPACE: JSON.stringify(space),
                GCP_PROJECT: 'demo-assistant-test',
              }),
            )
          : buildDeps();
        const runtime = worker;
        const persistence = runtime.persistence;
        const connection = persistence?.googleCalendarConnection;
        if (!connection || !persistence?.deviceTokens)
          throw new Error('Missing normal calendar or push adapters');
        const executor = executorDeps(runtime);
        expect(executor.householdAgendaReader).toBeTypeOf('function');
        expect(executor.householdHandoffReader).toBeTypeOf('function');

        let cancelled = false;
        const requests: Array<{ at: Date; authority: string; path: string; query: string }> = [];
        const calendarRoster = {
          id: calendarId,
          summary: 'Family',
          dataOwner: ownerEmail,
          accessRole: 'owner',
          timeZone: zone,
        };
        const routeFrom = { latitude: 42.1, longitude: -103.1 };
        const routeTo = { latitude: 42.2, longitude: -102.8 };
        vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : input);
          const authority = new Headers(init?.headers).get('authorization') ?? '';
          requests.push({
            at: now,
            authority: authority === 'Bearer s03-access' ? 'personal-owner' : url.hostname,
            path: url.pathname,
            query: url.search,
          });
          if (url.hostname === 'maps-api.apple.com') {
            if (url.pathname.endsWith('/token'))
              return Response.json({ accessToken: 's03-maps', expiresInSeconds: 7200 });
            if (url.pathname.endsWith('/geocode')) {
              const address = url.searchParams.get('q');
              expect([origin, venue]).toContain(address);
              return Response.json({
                results: [
                  {
                    formattedAddressLines: [address],
                    structuredAddress: { subThoroughfare: '1', thoroughfare: 'Example Road' },
                    coordinate: address === origin ? routeFrom : routeTo,
                  },
                ],
              });
            }
            expect(url.pathname).toBe('/v1/directions');
            return Response.json({
              origin: { coordinate: routeFrom },
              destination: { coordinate: routeTo },
              routes: [
                { durationSeconds: 1200, distanceMeters: 8000, transportType: 'Automobile' },
              ],
            });
          }
          expect(url.hostname).toBe('www.googleapis.com');
          expect(authority).toBe('Bearer s03-access');
          if (url.pathname.endsWith('/calendarList'))
            return Response.json({
              items: [
                calendarRoster,
                { id: workId, summary: 'Work free/busy', accessRole: 'reader', timeZone: zone },
              ],
            });
          if (url.pathname.includes('/calendarList/')) return Response.json(calendarRoster);
          if (url.pathname.endsWith('/events'))
            return Response.json({
              items: [medical, { ...conference, status: cancelled ? 'cancelled' : 'confirmed' }],
            });
          if (url.pathname.endsWith(`/events/${conference.id}`))
            return Response.json({ ...conference, status: cancelled ? 'cancelled' : 'confirmed' });
          throw new Error('Unexpected synthetic provider request');
        });
        const calendar = runtime.modules.requireExports(calendarModule);
        const emptyRoster = {
          id: 's03-empty-primary',
          summary: 'Assistant calendar',
          primary: true,
          accessRole: 'owner',
          dataOwner: runtime.config.ASSISTANT_EMAIL,
          timeZone: zone,
        };
        vi.spyOn(calendar, 'api').mockImplementation(async (input) => {
          const url = new URL(input);
          requests.push({
            at: now,
            authority: 'assistant-empty',
            path: url.pathname,
            query: url.search,
          });
          if (url.pathname.endsWith('/calendarList')) return { items: [emptyRoster] };
          if (url.pathname.endsWith('/calendarList/s03-empty-primary')) return emptyRoster;
          if (url.pathname.endsWith('/calendars/s03-empty-primary/events')) return { items: [] };
          throw new Error('Unexpected assistant calendar read');
        });
        vi.spyOn(runtime.router, 'embeddingSpace').mockResolvedValue(space);
        vi.spyOn(runtime.router, 'embed').mockImplementation(async (texts) =>
          texts.map(() => Array(space.dimensions).fill(0.01)),
        );
        vi.spyOn(runtime.router, 'object').mockResolvedValue({
          ok: true,
          modelId: 'synthetic',
          object: { lead: 'Here are today’s appointments.' },
        } as never);
        await persistence.deviceTokens.register(id, {
          token,
          platform: 'ios',
          environment: 'sandbox',
        });
        const connectionId = randomUUID();
        await connection.begin(id, {
          id: connectionId,
          stateHash: secret,
          nonce: 'synthetic',
          verifierEncrypted: 'synthetic',
          expiresAt: new Date(+now + 7200_000).toISOString(),
          outcome: 'pending',
        });
        const claim = await connection.consume(id, connectionId, secret, now);
        if (!claim) throw new Error('Missing connection claim');
        expect(
          await connection.finish(
            id,
            connectionId,
            claim.revision,
            'connected',
            {
              id: connectionId,
              credentialVersion: 0,
              refreshLease: null,
              status: 'connected',
              account: { subject: 's03-subject', email: ownerEmail },
              scopes: ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE],
              refreshTokenEncrypted: encryptStoredCredential('s03-refresh'),
              accessTokenEncrypted: encryptStoredCredential('s03-access'),
              connectedAt: now.toISOString(),
              accessTokenExpiresAt: new Date(+now + 12 * 3600_000).toISOString(),
            },
            now,
          ),
        ).toBe(true);
        const selectionRevision = randomUUID();
        expect(
          await connection.saveHousehold(
            id,
            connectionId,
            null,
            {
              revision: selectionRevision,
              choices: [
                { id: calendarId, purpose: 'household' },
                { id: workId, purpose: 'work_free_busy' },
              ],
              roles: people.map((p) => ({
                contactId: p.id,
                role: p.relationship as 'owner' | 'spouse' | 'child',
              })),
            },
            true,
          ),
        ).toBe(true);

        const handoff = await householdHandoffCalendar(runtime.config, persistence)(
          id,
          now,
          at(18, 0),
        );
        if (!handoff?.agenda) throw new Error('Ordinary selected household agenda unavailable');
        const observedAgenda = handoff.agenda.events;
        for (const [i, source] of [medical, conference].entries()) {
          const observed = observedAgenda.find(({ eventId }) => eventId === source.id);
          expect(observed).toMatchObject({
            calendarId,
            eventId: source.id,
            start: source.start.dateTime,
            end: source.end.dateTime,
            subjectAttribution: {
              state: 'attributed',
              people: [expect.objectContaining({ id: people[i + 2]?.id })],
            },
          });
        }
        expect(observedAgenda.find(({ eventId }) => eventId === medical.id)?.location).toBe('');
        const admission = handoff.appointments.map(({ eventId }) => eventId);
        const { prepare, trips } = approvedTripFixture(runtime, id);
        const approve = await prepare({
          calendarId,
          eventId: conference.id,
          start: at(15, 10),
          zone,
          origin,
          originLabel: 'Home',
          venue: school,
          address: venue,
        });
        const approved = await approve(now);
        const wake = configuredLeaveTripWake(runtime);
        if (!wake) throw new Error('Ordinary leave-trip wake unavailable');

        const scheduler = db
          ? createPostgresScheduleRepository(db)
          : new FirestoreScheduleRepository(store());
        const schedule = await scheduler.ensure({
          agentId: id,
          name: DAILY_BRIEFING,
          cron: '45 7 * * *',
          taskTemplate: { type: 'scheduled', job: 'briefing.compose', budgetUsdLimit: '0.10' },
          nextRunAt: null,
        });
        expect(await scheduler.setOwnerEnabled(id, schedule.id, true)).toBe(true);
        expect(await runScheduleBatch(scheduler, zone, { now })).toEqual([]);
        clock(at(7, 45));
        const dailyTaskId = (await runScheduleBatch(scheduler, zone, { now }))[0]?.taskId;
        if (!dailyTaskId) throw new Error('No scheduled briefing occurrence');
        const task = await persistence.tasks.getTask(dailyTaskId);
        expect(task?.externalEventId).toBe(`schedule:${schedule.id}:${now.toISOString()}`);
        expect(task && scheduledBriefingIdentity(task)).toEqual({
          agentId: id,
          scheduleId: schedule.id,
          taskId: dailyTaskId,
        });
        const briefingResult = await executeAgentTask(runtime, dailyTaskId);
        const cursor = briefingCursorName(id, schedule.id);
        const raw = db
          ? (
              await db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, cursor))
            )[0]?.cursor
          : (await store().doc('maintenanceCursors', cursor).get()).get('cursor');
        const checkpoint = JSON.parse(raw ?? 'null') as BriefingWatchdogRecord | null;
        expect(checkpoint).toMatchObject({ taskId: dailyTaskId, scheduleId: schedule.id });
        const readMessages = async () =>
          db
            ? await db.select().from(messages)
            : (await store().collection('messages').get()).docs.map((doc) =>
                decodeRecord<Records['messages']>(doc.data()),
              );
        const published = db
          ? await readPostgresSavedBriefing(db, id, dailyTaskId)
          : await readFirestoreSavedBriefing(store(), id, dailyTaskId);
        const morningMessages = (await readMessages()).filter(
          ({ taskId }) => taskId === dailyTaskId,
        );
        const morningParts = morningMessages.find(
          ({ id: messageId }) => messageId === published?.messageId,
        )?.parts as Part[] | undefined;
        const proposal = morningParts?.find(
          ({ type, contextCard }) =>
            type === 'suggestion' && contextCard?.id?.startsWith('household-handoff:'),
        );
        const proposalText = JSON.stringify(proposal ?? null);
        const morningCalls = calls.length;

        const readLedger = async () =>
          db
            ? await db.select().from(proactiveMoments).where(eq(proactiveMoments.agentId, id))
            : (
                await store().collection('proactiveMoments').where('agentId', '==', id).get()
              ).docs.map((doc) => decodeRecord<Records['proactiveMoments']>(doc.data()));
        const readPush = async () =>
          db
            ? await db
                .select()
                .from(notificationOutbox)
                .where(
                  and(eq(notificationOutbox.agentId, id), eq(notificationOutbox.adapter, 'push')),
                )
            : (
                await store()
                  .collection('notificationOutbox')
                  .where('agentId', '==', id)
                  .where('adapter', '==', 'push')
                  .get()
              ).docs.map((doc) => decodeRecord<Records['notificationOutbox']>(doc.data()));
        const snapshot = async () => ({
          messages: await readMessages(),
          ledger: await readLedger(),
          push: await readPush(),
          calls: calls.length,
        });
        const before = await snapshot();
        const calendarAuthority = {
          baseRevision: (await connection.get(id))?.household?.revision ?? null,
          attributedRevision: (await connection.getHousehold?.(id))?.household?.revision ?? null,
        };
        const tick = async () => {
          const outcome = await wake();
          const sweep = await (driver === 'firestore'
            ? runFirestoreSweep(runtime, { clock: () => now })
            : runPostgresSweep(runtime, { clock: () => now, notifyDueTasks: false }));
          if ('ready' in sweep) expect(sweep.ready).toBe(true);
          const health = db
            ? await readPostgresSweepHealth(db, now)
            : await readFirestoreSweepHealth(store(), id, now);
          expect(health).toMatchObject({
            state: 'healthy',
            completedAt: now.toISOString(),
            failedSteps: [],
            skippedSteps: [],
          });
          return { sweep, outcome };
        };
        clock(at(14, 37));
        cancelled = true;
        const cancellation = await tick();
        const cancelledState = await snapshot();
        cancelled = false;
        clock(at(14, 38));
        const active = await approve(now);
        expect(await revokeLeaveTrip(trips, id, active.plan.grantId)).toHaveProperty('record');
        const withdrawal = await tick();
        const withdrawnState = await snapshot();
        clock(at(14, 39));
        const latest = await approve(now);
        const early = await tick();
        const earlyState = await snapshot();
        clock(at(14, 40));
        const result = await tick();
        const due = await snapshot();
        const key = due.ledger.find(
          (row) =>
            row.kind === 'leave-by' &&
            !earlyState.ledger.some(({ momentKey }) => momentKey === row.momentKey),
        )?.momentKey;
        const ledger = key ? due.ledger.find(({ momentKey }) => momentKey === key) : undefined;
        const saved = due.messages.find(({ parts }) =>
          (parts as Part[] | undefined)?.some(
            (part) => part.type === 'data-card' && part.data?.id === key,
          ),
        );
        const card = (saved?.parts as Part[] | undefined)?.find(
          ({ data }) => data?.id === key,
        )?.data;
        const submitted = calls[earlyState.calls];
        const acknowledgment = due.push.find(
          ({ status, providerMessageId }) =>
            status === 'delivered' && providerMessageId === submitted?.id,
        );
        const replay = await tick();
        const repeated = await snapshot();

        const suppression = (
          name: keyof typeof s03Controls,
          first: typeof due,
          next: typeof due,
        ): ReplayTick => ({
          name,
          elapsedMinutes: 0,
          candidates: null,
          selected: null,
          reason: s03Controls[name],
          moments: [],
          ownerNotices: Math.max(
            next.messages.length - first.messages.length,
            next.ledger.length - first.ledger.length,
          ),
          pushSinkCalls: next.calls - first.calls,
          pushAcknowledged: false,
        });
        const difference = (actual: Date | number | undefined, expected: Date) =>
          (Number(actual) - +expected) / 60_000;
        const scored = scoreReplayCase(
          householdConflictReplay,
          [
            {
              name: conflictTick,
              elapsedMinutes: difference(checkpoint?.recordedAtMs, at(6, 42)),
              candidates: observedAgenda.length,
              selected: proposal ? 'conflict-proposal' : null,
              reason: null,
              briefing: { outcome: checkpoint?.outcome.kind ?? null, mailScanned: 0 },
              ownerNotices: morningMessages.length,
              pushSinkCalls: morningCalls,
              pushAcknowledged: morningCalls > 0,
              moments: proposal
                ? [
                    {
                      kind: 'conflict-proposal',
                      exactSource:
                        proposalText.includes(medical.summary) &&
                        proposalText.includes(conference.summary),
                      durableCard: Boolean(published && proposal.contextCard),
                      groundedCard:
                        /overlap/i.test(proposalText) && /free|available/i.test(proposalText),
                      durablePushAcknowledged: false,
                      elapsedMinutes: difference(checkpoint?.recordedAtMs, at(6, 42)),
                    },
                  ]
                : [],
            },
            {
              name: departureTick,
              elapsedMinutes: 0,
              candidates: 1,
              selected: ledger ? 'leave-by' : null,
              reason: null,
              ownerNotices: due.messages.length - earlyState.messages.length,
              pushSinkCalls: due.calls - earlyState.calls,
              pushAcknowledged: Boolean(submitted),
              moments: ledger
                ? [
                    {
                      kind: ledger.kind,
                      elapsedMinutes: difference(ledger.deliveredAt, at(14, 40)),
                      exactSource:
                        key === leaveTripMomentKey(id, latest.plan) &&
                        latest.plan.occurrence.eventId === conference.id &&
                        latest.plan.occurrence.calendarId === calendarId,
                      durableCard: Boolean(saved && card),
                      groundedCard:
                        card?.title === conference.summary &&
                        card.startsAt === conference.start.dateTime &&
                        card.timeZone === zone &&
                        JSON.stringify(card.details).includes('20 min drive + 10 min buffer'),
                      durablePushAcknowledged: Boolean(acknowledgment),
                    },
                  ]
                : [],
            },
            suppression('cancelled conference', before, cancelledState),
            suppression('withdrawn trip grant', cancelledState, withdrawnState),
            suppression('before leave-by', withdrawnState, earlyState),
            suppression('same occurrence retry', due, repeated),
          ],
          {
            conferenceTripAdmitted: approved.plan.occurrence.eventId === conference.id,
            leaveTripApprovalAvailable: true,
            input: JSON.stringify({
              medical,
              conference,
              selectionRevision,
              observedAgenda,
              admission,
            }),
            morning: JSON.stringify({
              task,
              checkpoint,
              briefingResult,
              published,
              morningMessages,
              morningCalls,
              morningPushCalls: calls.slice(0, morningCalls),
              morningPushOutbox: before.push,
            }),
            departure: JSON.stringify({
              calendarAuthority,
              early,
              earlyState,
              result,
              due,
              key,
              ledger,
              card,
              saved,
              submitted,
              acknowledgment,
            }),
            controls: JSON.stringify({
              cancellation,
              cancelledState,
              withdrawal,
              withdrawnState,
              replay,
              repeated,
            }),
            transport: JSON.stringify({ requests, calls }),
          },
        );
        const output = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
        if (output)
          writeFileSync(
            join(output, `${driver}-household-conflict.json`),
            `${JSON.stringify([scored], null, 2)}\n`,
            { flag: 'wx' },
          );

        const morningElapsed = difference(published?.createdAt, at(6, 42));
        const departureElapsed = difference(ledger?.deliveredAt, at(14, 40));
        // The grant binds the conference occurrence. The saved card key binds the
        // grant and exact overlapping occurrence, even when its title is masked.
        expect(approved.plan.occurrence).toMatchObject({
          calendarId,
          eventId: conference.id,
          start: conference.start.dateTime,
        });
        const reviewKey = createHash('sha256')
          .update(
            JSON.stringify([
              approved.plan.grantId,
              conference.start.dateTime,
              calendarId,
              medical.id,
              medical.start.dateTime,
              medical.end.dateTime,
              '2026-12-09',
              'morning',
            ]),
          )
          .digest('hex');
        const reviews = (morningParts ?? []).filter(
          ({ type, data }) => type === 'data-card' && data?.id?.startsWith('conflict-proposal:'),
        );
        expect(morningMessages).toHaveLength(1);
        expect(checkpoint?.outcome).toMatchObject({
          kind: 'delivered',
          messageId: published?.messageId,
        });
        expect(morningElapsed).toBeGreaterThanOrEqual(0);
        expect(morningElapsed).toBeLessThanOrEqual(138);
        expect(reviews).toHaveLength(1);
        expect(reviews[0]?.data).toMatchObject({
          id: `conflict-proposal:${reviewKey}`,
          kind: 'proactive-alert',
          summary: `Busy overlaps ${conference.summary} at 3:10 PM (${school}). Confirm the location for Busy and who can cover each commitment.`,
        });
        const morningText = (morningParts ?? []).map(({ text }) => text ?? '').join(' ');
        expect(morningText).toMatch(/Busy .*overlaps .*School conference.*3:10 PM.*3:20 PM/);
        expect(JSON.stringify(morningParts ?? [])).not.toMatch(/medical|Child A|Other parent/i);
        const namedDriverCount = (morningParts ?? []).filter(({ contextCard }) =>
          contextCard?.id?.startsWith('household-handoff:'),
        ).length;
        expect(namedDriverCount).toBe(0);
        expect(morningCalls).toBe(0);
        expect(before.push).toHaveLength(0);

        const departureMessages = due.messages.length - earlyState.messages.length;
        const departurePushCalls = due.calls - earlyState.calls;
        expect(departureMessages).toBe(1);
        expect(departurePushCalls).toBe(1);
        expect(key).toBe(leaveTripMomentKey(id, latest.plan));
        expect(latest.plan.occurrence).toMatchObject(approved.plan.occurrence);
        expect(card).toMatchObject({
          kind: 'proactive-alert',
          title: conference.summary,
          startsAt: conference.start.dateTime,
          timeZone: zone,
          details: expect.arrayContaining([
            { label: 'Drive and buffer', value: '20 min drive + 10 min buffer' },
          ]),
        });
        expect(departureElapsed).toBeGreaterThanOrEqual(0);
        expect(departureElapsed).toBeLessThan(1);
        expect(submitted?.at).toEqual(at(14, 40));
        expect(submitted?.data?.messageId).toBe(saved?.id);
        expect(acknowledgment).toMatchObject({
          status: 'delivered',
          providerMessageId: submitted?.id,
          payload: { purpose: 'leave-by', data: { messageId: saved?.id } },
        });

        if (output) {
          const contract = {
            id: 'S03',
            driver,
            evidence: {
              morning: {
                elapsedMinutes: morningElapsed,
                messages: morningMessages.length,
                reviews: reviews.length,
                exactOccurrenceCount: 2,
                privateTitleMasked: true,
                namedDriverCount,
                pushCalls: morningCalls,
                pushOutboxRows: before.push.length,
              },
              departure: {
                elapsedMinutes: departureElapsed,
                messages: departureMessages,
                pushCalls: departurePushCalls,
                acknowledged: true,
                exactOccurrenceCount: 1,
              },
            },
          };
          writeFileSync(
            join(output, `${driver}-S03-contract.json`),
            `${JSON.stringify(contract, null, 2)}\n`,
            { flag: 'wx' },
          );
        }
      } finally {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        vi.useRealTimers();
        vi.unstubAllEnvs();
        resetConfigForTest();
        clearMapsTokenCache();
        if (db && worker) await worker.db.$client.end();
        await Promise.all([sql?.close(), fs && disposeStore(fs)]);
      }
    },
    120_000,
  );
}
