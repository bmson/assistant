import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleChatTurn } from '@assistant/application';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { calendarChangeDigestEnabled } from '@assistant/config/google-calendar';
import { type ModelRouter, runDueSchedules } from '@assistant/core';
import { resetQueueNotifierForTest } from '@assistant/core/queue';
import { type ExecutorDeps, executeTask } from '@assistant/core/workflow/executor';
import {
  agents,
  commitmentDigestMentions,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  googleCalendarConnections,
  googleHouseholdCalendarChoices,
  messages,
  proactiveMoments,
  schedules,
  updatePostgresDefaultPulseCadence,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import { calendarModule } from '@assistant/modules';
import {
  CALENDAR_CHANGE_HISTORY_TOOL,
  CALENDAR_DIGEST_LOOKAHEAD_MS,
  CALENDAR_DIGEST_PULSE_SCHEDULE,
  calendarDigestInterrupts,
  calendarDigestPulseKeys,
  currentMorningCalendarChanges,
  type GoogleCalendarConnectionState,
  groupedCalendarChanges,
  momentReceiptId,
  type PulseNoticeInput,
  type Records,
  upcomingMorningCalendarChanges,
} from '@assistant/persistence';
import { ToolDispatcher, ToolRegistry } from '@assistant/tools';
import { GoogleClient } from '@assistant/tools/modules/google';
import { LocalWorkspaceStore } from '@assistant/tools/workspace';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { postgresPulseRepository } from '../../../packages/core/src/proactive/pulse.js';
import type { BriefingCalendarEvent } from '../../../packages/core/src/workflow/briefing.js';
import { readFirestoreMorningCalendarChanges } from '../../../packages/firestore/src/morning-calendar-changes.js';
import {
  decodeRecord,
  encodeRecord,
  type InstallationStore,
} from '../../../packages/firestore/src/store.js';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from '../../../scripts/isolated-test-database.fixture.js';
import { calendarDigestObserver } from './calendar-change-digest.js';
import { withDigestBrowser } from './calendar-change-digest-browser.fixture.js';
import type { AgentDeps } from './deps.js';

const resolver = vi.hoisted(() => vi.fn());
vi.mock('@assistant/tools/modules/google', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@assistant/tools/modules/google')>()),
  personalCalendarAccountResolver: () => resolver,
}));

const minute = 60_000;
const interval = 10 * minute;
const initial = Math.floor(Date.now() / interval) * interval - 3 * interval;
const boundary = initial + 2 * minute + CALENDAR_DIGEST_LOOKAHEAD_MS;
const instant = (ms: number) => new Date(ms).toISOString();
const definition = CALENDAR_DIGEST_PULSE_SCHEDULE;

describe('D2 through the normal schedule and code job', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `records a grouped boundary change under pacing and fences withdrawal on ${driver}`,
      async () => {
        vi.stubEnv('CALENDAR_CHANGE_DIGEST_PREVIEW_ENABLED', 'true');
        vi.stubEnv('QUEUE_DRIVER', 'local');
        resetQueueNotifierForTest();
        resetConfigForTest();
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(initial - minute);
        let isolated: Awaited<ReturnType<typeof createIsolatedTestDatabase>> | undefined;
        let store: InstallationStore | undefined;
        try {
          isolated = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
          const [seededOwner] = isolated ? await isolated.db.select().from(agents) : [];
          if (isolated && !seededOwner) throw new Error('Missing seeded owner');
          const id = seededOwner?.id ?? randomUUID();
          const seededPulse = isolated
            ? await createPostgresScheduleRepository(isolated.db).getByName(id, definition.name)
            : null;
          const sourceId = randomUUID();
          const selectionRevision = randomUUID();
          const owner = {
            id,
            name: 'Fixture Owner',
            email: 'owner@example.test',
            timezone: 'UTC',
            workspacePrefix: id,
          };
          const school = 'school@example.test';
          const work = 'work@example.test';
          const connection: GoogleCalendarConnectionState = {
            version: 1,
            adopted: true,
            ownerId: id,
            revision: 1,
            flow: null,
            connection: {
              id: sourceId,
              credentialVersion: 0,
              status: 'connected',
              account: { subject: 'fixture-owner', email: owner.email },
              scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
              connectedAt: instant(initial),
              refreshLease: null,
              refreshTokenEncrypted: 'fixture-token',
              accessTokenEncrypted: null,
              accessTokenExpiresAt: null,
            },
          };
          const settings = {
            connectionId: sourceId,
            revision: selectionRevision,
            choices: [
              { id: school, purpose: 'school' },
              { id: work, purpose: 'work_free_busy' },
            ],
          };
          const schedule = {
            id: seededPulse?.id ?? randomUUID(),
            agentId: id,
            name: definition.name,
            enabled: true,
            cron: definition.previousCron,
            nextRunAt: new Date(initial + 10 * minute),
            lastRunAt: null,
            taskTemplate: definition.taskTemplate,
            seedTemplateKey: 'assistant.schedule.pulse',
            seedTemplateRevision: 1,
            seedDefinition: {
              cron: definition.previousCron,
              taskTemplate: definition.taskTemplate,
            },
            seedReviewRequired: false,
          };

          if (isolated && !seededPulse) throw new Error('Missing seeded Pulse');
          if (isolated && seededPulse) {
            expect(seededPulse.cron).toBe(definition.cron);
            expect(seededPulse.seedTemplateRevision).toBe(2);
            await isolated.db
              .insert(googleCalendarConnections)
              .values({ agentId: id, state: connection });
            await isolated.db
              .insert(googleHouseholdCalendarChoices)
              .values({ agentId: id, settings });
            await isolated.db
              .update(schedules)
              .set(schedule)
              .where(eq(schedules.id, seededPulse.id));
          } else {
            store = emulatorStore();
            await store.doc('agents', id).set(encodeRecord(owner));
            await seedBudget(store);
            await store
              .doc('googleCalendarConnections', id)
              .set(encodeRecord({ agentId: id, state: connection }));
            await store
              .doc('googleHouseholdCalendarChoices', id)
              .set(encodeRecord({ agentId: id, settings }));
            const fresh = new FirestoreScheduleRepository(store);
            await fresh.ensureCalendarDigestPulseCadence(id, new Date(initial));
            const seeded = await fresh.getByName(id, definition.name);
            expect(seeded).toMatchObject({ cron: definition.cron, seedTemplateRevision: 2 });
            if (!seeded) throw new Error('Missing fresh Firestore Pulse');
            schedule.id = seeded.id;
            await store.doc('schedules', schedule.id).set(
              encodeRecord({
                ...schedule,
                createdAt: new Date(),
                updatedAt: new Date(),
              }),
            );
          }
          const db = isolated?.db ?? (undefined as unknown as Db);
          // The process stays a test while preparing the disposable store. The
          // installed scheduler composes the observer and adapter after boot.
          vi.stubEnv('NODE_ENV', 'production');
          const config = loadConfig();
          const digestEnabled = calendarChangeDigestEnabled(config);
          expect(digestEnabled).toBe(true);
          const persistence = store
            ? createFirestoreExecutionPersistence(
                store,
                id,
                {
                  provider: 'synthetic',
                  model: 'digest',
                  dimensions: 1536,
                  revision: '1',
                },
                digestEnabled,
              )
            : createPostgresExecutionPersistence(db, digestEnabled);
          const calendar = persistence.googleCalendarConnection;
          if (!calendar?.readCalendarDigest || !calendar.commitCalendarDigest)
            throw new Error('Missing D2 repository');
          const read = calendar.readCalendarDigest;
          const commit = calendar.commitCalendarDigest;
          const scheduledCommit = vi.spyOn(calendar, 'commitCalendarDigest');
          const scheduleRepository = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          const reconcileSchedule = () =>
            store
              ? new FirestoreScheduleRepository(store).ensureCalendarDigestPulseCadence(
                  id,
                  new Date(initial),
                )
              : updatePostgresDefaultPulseCadence(db, id, new Date(initial));
          const editSchedule = async (fields: { enabled: boolean; cron: string }) => {
            if (store) await store.doc('schedules', schedule.id).update(fields);
            else await db.update(schedules).set(fields).where(eq(schedules.id, schedule.id));
          };
          for (const fields of [
            { enabled: false, cron: definition.previousCron },
            { enabled: true, cron: '*/23 * * * *' },
          ]) {
            await editSchedule(fields);
            await reconcileSchedule();
            expect(await scheduleRepository.getByName(id, definition.name)).toMatchObject({
              ...fields,
              seedTemplateRevision: 1,
            });
          }
          await editSchedule({ enabled: true, cron: definition.previousCron });
          await reconcileSchedule();
          expect(await scheduleRepository.getByName(id, definition.name)).toMatchObject({
            id: schedule.id,
            cron: definition.cron,
            seedTemplateRevision: 2,
          });

          let rosterAuthority: 'owner' | 'foreign' | 'missing' = 'owner';
          let version = 1;
          let addSecondPage = true;
          let interruptEvents: ReturnType<typeof practice>[] | undefined;
          let interruptPartial = false;
          const availabilityAt = initial + 1;
          const practice = () => ({
            id: 'practice',
            etag: `revision-${version}`,
            updated: instant(version === 1 ? initial - minute : availabilityAt),
            summary: 'Practice',
            location: version === 1 ? 'South Field' : 'North Field',
            status: 'confirmed',
            start: { dateTime: instant(boundary + (version === 1 ? 0 : 60 * minute)) },
            end: { dateTime: instant(boundary + (version === 1 ? 60 : 120) * minute) },
          });
          const provider = vi.fn(async (request: Parameters<typeof fetch>[0]) => {
            const url = new URL(request instanceof Request ? request.url : request.toString());
            if (decodeURIComponent(url.pathname).includes(work))
              throw new Error('Work details were requested');
            if (url.pathname.includes('/calendarList/')) {
              if (rosterAuthority === 'missing') return new Response(null, { status: 404 });
              return Response.json({
                id: school,
                primary: false,
                dataOwner:
                  rosterAuthority === 'owner' ? owner.email : 'different-owner@example.test',
                accessRole: 'owner',
                timeZone: 'UTC',
              });
            }
            if (interruptEvents) {
              if (url.pathname.endsWith('/events')) {
                if (url.searchParams.has('pageToken')) return new Response(null, { status: 503 });
                return Response.json({
                  items: interruptEvents,
                  ...(interruptPartial ? { nextPageToken: 'partial' } : {}),
                });
              }
              const item = interruptEvents.find(({ id }) => url.pathname.endsWith(`/events/${id}`));
              return item ? Response.json(item) : new Response(null, { status: 404 });
            }
            if (url.pathname.endsWith('/events/practice')) return Response.json(practice());
            if (!url.pathname.endsWith('/events')) throw new Error('Unexpected provider request');
            if (url.searchParams.get('pageToken') === 'overflow') {
              if (!addSecondPage) return new Response(null, { status: 503 });
              return Response.json({ items: version === 1 ? [practice()] : [] });
            }
            expect(Number(url.searchParams.get('maxResults'))).toBe(50);
            expect(Date.parse(url.searchParams.get('timeMax') ?? '')).toBe(
              Date.now() + CALENDAR_DIGEST_LOOKAHEAD_MS + 1000,
            );
            const rows = Array.from({ length: 50 }, (_, index) => ({
              ...practice(),
              id: `unrelated-${index}`,
              summary: 'Unchanged fixture',
              location: null,
              etag: 'unchanged',
              updated: instant(initial - minute),
              start: { dateTime: instant(initial + (24 * 60 + index) * minute) },
              end: { dateTime: instant(initial + (25 * 60 + index) * minute) },
            }));
            return Response.json({ items: rows, nextPageToken: 'overflow' });
          });
          const google = new GoogleClient({
            clientId: '',
            clientSecret: '',
            refreshToken: '',
            tokenProvider: { cursorSecret: 'fixture', accessToken: async () => 'fixture-token' },
            maxRetries: 0,
            fetch: provider,
          });
          let afterProviderRead: (() => Promise<void>) | undefined;
          resolver.mockResolvedValue({
            client: google,
            email: owner.email,
            connectionId: sourceId,
            assertCalendarSettingsCurrent: async () => {
              await afterProviderRead?.();
            },
          });
          const observeCalendarDigest = calendarDigestObserver({
            config,
            persistence,
          } as AgentDeps);
          expect(observeCalendarDigest).toBeDefined();
          for (const controls of [
            { CALENDAR_CHANGE_DIGEST_PREVIEW_ENABLED: false },
            { RESTORE_REHEARSAL: true },
            { ASSISTANT_RELEASE_WRITES_PAUSED: true },
          ]) {
            expect(
              calendarDigestObserver({
                config: { ...config, ...controls },
                persistence,
              } as AgentDeps),
            ).toBeUndefined();
          }
          const notifyOwner = vi.fn(async () => undefined);
          const openNotifications = vi.spyOn(persistence.notifications, 'getOrCreate');
          const run = async (
            scheduledAt: number,
            interruption?: {
              detail: string;
              nearEvents?: BriefingCalendarEvent[];
              dailyCap?: number;
              beforeAdmission?: (input: PulseNoticeInput) => Promise<void>;
            },
          ) => {
            vi.setSystemTime(scheduledAt);
            const firings = await runDueSchedules(scheduleRepository, 'UTC', { now: new Date() });
            const fired = firings.find(({ schedule }) => schedule === definition.name);
            if (!fired) throw new Error('Scheduled Pulse did not fire');
            const task = await persistence.tasks.getTask(fired.taskId);
            if (!task) throw new Error('Scheduled task missing');
            vi.setSystemTime(scheduledAt + 2 * minute);
            const pulse = persistence.pulse ?? postgresPulseRepository(db);
            const result = await executeTask(
              {
                db,
                router: undefined as unknown as ExecutorDeps['router'],
                dispatcher: undefined as unknown as ExecutorDeps['dispatcher'],
                persistence: {
                  ...persistence,
                  pulse: Object.assign(Object.create(pulse), {
                    ambientDailyCap: async () => (interruption ? (interruption.dailyCap ?? 3) : 0),
                    admitNotice: async (input: PulseNoticeInput) => {
                      await interruption?.beforeAdmission?.(input);
                      return pulse.admitNotice(input);
                    },
                  }),
                },
                ...(interruption
                  ? {
                      calendarReader: async ({
                        timeMin,
                        timeMax,
                      }: {
                        timeMin: Date;
                        timeMax: Date;
                      }) => {
                        expect(+timeMax - +timeMin).toBe(6 * 60 * minute);
                        return { events: interruption.nearEvents ?? [], complete: true };
                      },
                    }
                  : {}),
                notifyOwner,
                observeCalendarDigest,
              },
              task.id,
              task.queueGeneration,
            );
            expect(result).toMatchObject({
              outcome: 'done',
              detail: expect.stringContaining(interruption?.detail ?? 'daily-cap'),
            });
            return task.id;
          };

          const chat = store
            ? new FirestoreApplicationChatPersistence(store, id)
            : createPostgresApplicationChatPersistence(db);
          const chatConfig: ReturnType<typeof loadConfig> = {
            ...config,
            PERSISTENCE_DRIVER: driver,
            ASSISTANT_MODULES: ['calendar'],
            QUEUE_DRIVER: 'local',
            CHAT_RECALL_ENABLED: false,
            GRAPH_RAG_ENABLED: false,
          };
          const unexpectedModel = vi.fn(async () => {
            throw new Error('Calendar change chat should use its deterministic read and reply');
          });
          const router = {
            route: async () => ({
              ok: true,
              modelId: 'synthetic/digest',
              degraded: false,
              promptCostPerMTok: 0,
              completionCostPerMTok: 0,
            }),
            object: unexpectedModel,
            step: unexpectedModel,
            stream: unexpectedModel,
          } as unknown as ModelRouter;
          const readSchedules = async () =>
            store
              ? (await store.collection('schedules').get()).docs.map((doc) => [doc.id, doc.data()])
              : db.select().from(schedules).orderBy(schedules.id);
          const ask = async (inputConfig = chatConfig) => {
            const registry = new ToolRegistry();
            const workspaceRoot = join(tmpdir(), id);
            calendarModule.create({
              config: inputConfig,
              db,
              persistence,
              registry,
              router,
              workspace: new LocalWorkspaceStore(workspaceRoot),
              workspacePrefix: id,
              workspaceRoot,
              repoRoot: process.cwd(),
            });
            const dispatcher = new ToolDispatcher(
              db,
              registry,
              persistence.toolExecution,
              persistence.costs,
              persistence.approvals,
              persistence.approvalPolicies,
            );
            const scheduleSnapshot = await readSchedules();
            const providerRequests = provider.mock.calls.length;
            const accountLookups = resolver.mock.calls.length;
            const digestSnapshot = await read(id);
            const turn = await chat.createConversation(id);
            const response = await handleChatTurn(
              new Request('http://assistant.local/api/chat', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  conversationId: turn.id,
                  clientOperationId: randomUUID(),
                  messages: [
                    {
                      id: randomUUID(),
                      role: 'user',
                      parts: [{ type: 'text', text: 'What changed on my calendar?' }],
                    },
                  ],
                }),
              }),
              { config: inputConfig, chat, db, persistence, router },
            );
            const wire = await response.text();
            const taskId = response.headers.get('x-async-task');
            if (!taskId)
              throw new Error(`Calendar change chat was not queued: ${wire.slice(0, 300)}`);
            await executeTask({ db, persistence, router, dispatcher }, taskId);
            const saved = await chat.listMessages(id, turn.id, { limit: 10 });
            const replies = saved?.messages.filter(
              (entry) => entry.role === 'assistant' && entry.taskId === taskId,
            );
            expect(replies).toHaveLength(1);
            expect(provider).toHaveBeenCalledTimes(providerRequests);
            expect(resolver).toHaveBeenCalledTimes(accountLookups);
            expect(await readSchedules()).toEqual(scheduleSnapshot);
            expect(await read(id)).toEqual(digestSnapshot);
            expect(unexpectedModel).not.toHaveBeenCalled();
            const ledger = await persistence.executionEvidence.taskEvidence({
              agentId: id,
              taskId,
            });
            return { reply: replies?.[0]?.text, ledger, taskId, conversationId: turn.id };
          };

          const unchecked = await ask();
          expect(unchecked.reply).toContain('saved change history is unavailable');
          await run(initial);
          const baseline = await read(id);
          expect(baseline?.state.changes).toEqual([]);
          expect(baseline?.state.baseline).toHaveLength(51);
          expect(openNotifications).not.toHaveBeenCalled();
          const unchanged = await ask();
          expect(unchanged.reply).toContain('recorded no changes to upcoming events');
          expect(unchanged.reply).not.toContain('unavailable');
          version = 2;
          await run(initial + 10 * minute);
          const readback = await read(id);
          expect(openNotifications).toHaveBeenCalledExactlyOnceWith(id);
          const conversationId = await openNotifications.mock.results[0]?.value;
          if (!conversationId) throw new Error('Scheduled digest did not open Notifications');
          expect(readback?.state.changes).toHaveLength(1);
          expect(readback?.state.changes[0]).toMatchObject({
            previous: { title: 'Practice', start: instant(boundary), location: 'South Field' },
            current: {
              title: 'Practice',
              start: instant(boundary + 60 * minute),
              location: 'North Field',
            },
            detectedAt: initial + 12 * minute,
          });
          expect(
            (readback?.state.changes[0]?.detectedAt ?? Infinity) - availabilityAt,
          ).toBeLessThanOrEqual(20 * minute);
          expect(notifyOwner).not.toHaveBeenCalled();

          if (!readback) throw new Error('Missing observed digest');
          const detected = initial + 12 * minute;
          expect(groupedCalendarChanges(readback, new Date(detected - 1))).toEqual([]);
          expect(groupedCalendarChanges(readback, new Date(detected))).toEqual(
            readback.state.changes,
          );
          expect(groupedCalendarChanges(readback, new Date(detected + 1))).toEqual(
            readback.state.changes,
          );
          const occurrence = readback?.state.changes[0]?.occurrence;
          expect(occurrence?.occurrenceId).toBe(
            baseline?.state.baseline.find((row) => row.providerEventId === 'practice')
              ?.occurrenceId,
          );
          expect(occurrence?.providerEventId).toBe('practice');
          const reply = await ask();
          expect(reply.reply).toContain('**Practice**');
          const utcClock = new Intl.DateTimeFormat('en-US', {
            timeZone: 'UTC',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            timeZoneName: 'short',
          });
          const interval = (start: number, end: number) =>
            `${utcClock.format(start)} to ${utcClock.format(end)}`;
          expect(reply.reply).toContain(
            `Before: ${interval(boundary, boundary + 60 * minute)} at South Field`,
          );
          expect(reply.reply).toContain(
            `After: ${interval(boundary + 60 * minute, boundary + 120 * minute)} at North Field`,
          );
          const tool = reply.ledger.find((row) => row.toolName === CALENDAR_CHANGE_HISTORY_TOOL);
          expect(tool?.result).toEqual({
            status: 'observed',
            observedAt: instant(initial + 12 * minute),
            truncated: false,
            changes: [
              {
                title: 'Practice',
                previous: {
                  start: instant(boundary),
                  end: instant(boundary + 60 * minute),
                  location: 'South Field',
                },
                current: {
                  start: instant(boundary + 60 * minute),
                  end: instant(boundary + 120 * minute),
                  location: 'North Field',
                },
              },
            ],
          });
          for (const id of [sourceId, school, work, selectionRevision, occurrence?.occurrenceId]) {
            if (id) expect(reply.reply).not.toContain(id);
          }
          const disabled = await ask({
            ...chatConfig,
            CALENDAR_CHANGE_DIGEST_PREVIEW_ENABLED: false,
          });
          expect(disabled.reply).toContain('saved change history is unavailable');
          expect(disabled.ledger.some((row) => row.toolName === CALENDAR_CHANGE_HISTORY_TOOL)).toBe(
            false,
          );
          vi.setSystemTime(initial + 33 * minute);
          const stale = await ask();
          expect(stale.reply).toContain('saved change history is unavailable');
          expect(stale.reply).not.toContain('South Field');

          version = 1;
          addSecondPage = false;
          await run(initial + 20 * minute);
          expect((await read(id))?.state.changes).toEqual(readback?.state.changes);
          if (!readback) throw new Error('Missing digest after commit');
          const old = baseline?.state.baseline.find((row) => row.providerEventId === 'practice');
          const current = readback.state.baseline.find((row) => row.providerEventId === 'practice');
          if (!old || !current) throw new Error('Missing versioned practice');
          const context = {
            authority: readback.authority,
            erasureFence: readback.erasureFence,
            revokedCalendarIds: [],
          };
          // A late retry of an older provider revision cannot overwrite the
          // current occurrence even when the observation timestamps tie.
          await Promise.all([
            commit(id, { ...context, observedAt: Date.now(), occurrences: [old] }),
            commit(id, { ...context, observedAt: Date.now(), occurrences: [current] }),
          ]);
          expect((await read(id))?.state).toEqual(readback.state);
          const overflow = Array.from({ length: 1500 }, (_, number) => ({
            ...old,
            occurrenceId: `overflow-${number}`,
            event: {
              title: 'T'.repeat(160),
              location: 'L'.repeat(240),
              start: instant(initial + 24 * 60 * minute),
              end: instant(initial + 25 * 60 * minute),
            },
          }));
          await expect(
            commit(id, {
              ...context,
              observedAt: Date.now(),
              occurrences: overflow,
            }),
          ).rejects.toThrow('Calendar digest storage capacity exceeded');
          expect((await read(id))?.state).toEqual(readback.state);
          expect(
            await commit(id, {
              ...context,
              observedAt: Date.now(),
              occurrences: [current],
            }),
          ).toBe(true);

          const withdraw = async () => {
            // Withdraw after the next scheduled worker has read the synthetic
            // provider and before it commits under the old selection revision.
            afterProviderRead = async () => {
              expect(
                await calendar.saveHousehold(id, sourceId, selectionRevision, {
                  revision: randomUUID(),
                  choices: [{ id: school, purpose: 'work_free_busy' }],
                }),
              ).toBe(true);
            };
            addSecondPage = true;
            version = 2;
            try {
              await run(initial + 30 * minute);
            } finally {
              afterProviderRead = undefined;
            }
            expect(scheduledCommit).toHaveBeenLastCalledWith(
              id,
              expect.objectContaining({ authority: readback.authority }),
            );
            expect(await scheduledCommit.mock.results.at(-1)?.value).toBe(false);
            expect((await read(id))?.state).toEqual({ baseline: [], changes: [] });
            const requestsAfterWithdrawal = provider.mock.calls.length;
            await run(initial + 40 * minute);
            expect(provider).toHaveBeenCalledTimes(requestsAfterWithdrawal);
            expect(notifyOwner).not.toHaveBeenCalled();
            expect(
              provider.mock.calls.some(([request]) => {
                const url = request instanceof Request ? request.url : request.toString();
                return decodeURIComponent(url).includes(work);
              }),
            ).toBe(false);
          };
          // Both repositories must reopen the saved group. The installed chat
          // application now serves Firestore installations exclusively.
          const reopened = await read(id);
          if (!reopened) throw new Error('Missing reopened Calendar digest');
          expect(groupedCalendarChanges(reopened, new Date())).toEqual(readback.state.changes);
          if (process.env.D2_LOCAL_CHROMIUM && driver === 'firestore') {
            if (!store) throw new Error('Missing browser installation');
            const browser = {
              installationId: store.installationId,
              ownerId: id,
              ownerEmail: owner.email,
              assistantEmail: seededOwner?.email ?? owner.email,
              conversationId,
            };
            await withDigestBrowser({ ...browser, enabled: false }, async (reopen) => {
              const unconfigured = await reopen();
              expect(
                await unconfigured.getByText('Calendar changes', { exact: true }).count(),
              ).toBe(0);
              expect(await unconfigured.getByText(/South Field|North Field/).count()).toBe(0);
            });
            await withDigestBrowser({ ...browser, enabled: true }, async (reopen) => {
              const before = await reopen();
              expect(await before.getByText('Calendar changes', { exact: true }).count()).toBe(1);
              expect(
                await before.getByText(/Moved from .* at South Field to .* at North Field/).count(),
              ).toBe(1);
              await withdraw();
              const after = await reopen();
              expect(await after.getByText('Calendar changes', { exact: true }).count()).toBe(0);
              expect(await after.getByText(/South Field|North Field/).count()).toBe(0);
            });
          } else await withdraw();
          const afterWithdrawal = await read(id);
          if (!afterWithdrawal) throw new Error('Missing withdrawn selection');
          expect(groupedCalendarChanges(afterWithdrawal, new Date())).toEqual([]);
          const withdrawn = await ask();
          expect(withdrawn.reply).toContain('saved change history is unavailable');
          expect(withdrawn.reply).not.toMatch(/Practice|South Field|North Field/);

          const withdrawnSelection = (await calendar.get(id))?.household?.revision;
          expect(typeof withdrawnSelection).toBe('string');
          expect(
            await calendar.saveHousehold(id, sourceId, withdrawnSelection ?? null, {
              revision: randomUUID(),
              choices: [{ id: school, purpose: 'school' }],
            }),
          ).toBe(true);
          const openedBeforeRejectedSources = openNotifications.mock.calls.length;
          for (const [index, authority] of (['foreign', 'missing'] as const).entries()) {
            rosterAuthority = authority;
            const before = provider.mock.calls.length;
            await run(initial + (50 + index * 10) * minute);
            const paths = provider.mock.calls
              .slice(before)
              .map(
                ([request]) =>
                  new URL(request instanceof Request ? request.url : request.toString()).pathname,
              );
            expect(paths).toHaveLength(1);
            expect(paths[0]).toContain('/calendarList/');
            expect((await read(id))?.state).toEqual({ baseline: [], changes: [] });
            expect(openNotifications).toHaveBeenCalledTimes(openedBeforeRejectedSources);
            expect(notifyOwner).not.toHaveBeenCalled();
          }

          const selected = await read(id);
          if (!selected || !old.event) throw new Error('Missing restored calendar selection');
          const checkedAt = Date.now();
          const originalAt = checkedAt + 60 * minute;
          const replacementAt = checkedAt + 3 * 24 * 60 * minute;
          const original = {
            ...old,
            updatedAt: checkedAt,
            event: {
              ...old.event,
              start: instant(originalAt),
              end: instant(originalAt + 60 * minute),
            },
          };
          const replacement = {
            ...original,
            updatedAt: checkedAt + 1,
            revision: 'moved-out-of-today',
            event: {
              ...original.event,
              start: instant(replacementAt),
              end: instant(replacementAt + 60 * minute),
            },
          };
          for (const observation of [original, replacement]) {
            expect(
              await commit(id, {
                authority: selected.authority,
                erasureFence: selected.erasureFence,
                revokedCalendarIds: [],
                observedAt: observation.updatedAt,
                occurrences: [observation],
              }),
            ).toBe(true);
          }

          const committed = await read(id);
          if (!committed) throw new Error('Missing committed moved event');
          const originalTime = new Date(originalAt);
          const nextMorning = new Date(originalAt + 1);
          const [change] = currentMorningCalendarChanges(committed, originalTime);
          expect(change?.key).toMatch(/^change-digest:/);
          expect(upcomingMorningCalendarChanges(committed, originalTime)).toEqual([]);
          expect(upcomingMorningCalendarChanges(committed, nextMorning)).toMatchObject([
            { key: change?.key, startsAt: instant(replacementAt) },
          ]);
          if (store) {
            const firestore = store;
            const eligible = await firestore.db.runTransaction((tx) =>
              readFirestoreMorningCalendarChanges(tx, firestore, id, nextMorning),
            );
            expect(eligible).toEqual([{ key: change?.key, startsAt: instant(replacementAt) }]);
            const pulse = persistence.pulse;
            if (!pulse) throw new Error('Missing Firestore Pulse repository');
            const noticeAt = new Date(checkedAt + 1);
            const notice = await pulse.admitNotice({
              agentId: id,
              now: noticeAt,
              observationFence: await pulse.observationFence(id),
              pacing: {
                gapSince: new Date(+noticeAt - 60 * minute),
                windowSince: new Date(+noticeAt - 24 * 60 * minute),
                dailyCap: 5,
              },
              moment: {
                kind: 'calendar-moved',
                key: `calendar-moved:${school}:${old.providerEventId}:${instant(replacementAt)}`,
                summary: 'Fixture practice moved.',
              },
              notice: { text: 'Fixture practice moved.', extraParts: [] },
            });
            if (notice.status !== 'persisted') throw new Error('Missing saved Pulse notice');
            expect((await firestore.doc('messages', notice.messageId).get()).exists).toBe(true);
            expect(
              await firestore.db.runTransaction((tx) =>
                readFirestoreMorningCalendarChanges(tx, firestore, id, nextMorning),
              ),
            ).toEqual([]);
            const distinct = {
              ...original,
              occurrenceId: 'morning-repeat',
              providerEventId: 'morning-repeat',
            };
            const distinctMoved = {
              ...distinct,
              revision: replacement.revision,
              updatedAt: checkedAt + 2,
              event: replacement.event,
            };
            const commitRevision = (observation: typeof distinct) =>
              commit(id, {
                authority: selected.authority,
                erasureFence: selected.erasureFence,
                revokedCalendarIds: [],
                observedAt: observation.updatedAt,
                occurrences: [observation],
              });
            expect(await commitRevision({ ...distinct, updatedAt: checkedAt + 1 })).toBe(true);
            expect(await commitRevision(distinctMoved)).toBe(true);
            const distinctDigest = await read(id);
            if (!distinctDigest) throw new Error('Missing selected digest');
            const exact = calendarDigestInterrupts(distinctDigest, new Date(checkedAt + 2)).find(
              ({ change }) => change.occurrence.occurrenceId === distinct.occurrenceId,
            );
            if (!exact) throw new Error('Missing original exact revision');
            const exactNoticeAt = new Date(checkedAt + 2);
            const exactNotice = await pulse.admitNotice({
              agentId: id,
              now: exactNoticeAt,
              observationFence: await pulse.observationFence(id),
              pacing: {
                gapSince: exactNoticeAt,
                windowSince: new Date(checkedAt - 24 * 60 * minute),
                dailyCap: 5,
              },
              moment: { kind: exact.kind, key: exact.momentKey, summary: 'Calendar changed.' },
              notice: { text: 'Calendar changed.', extraParts: [] },
              calendarDigestInterrupt: exact.witness,
            });
            expect(exactNotice.status).toBe('persisted');
            const morning = () =>
              firestore.db.runTransaction((tx) =>
                readFirestoreMorningCalendarChanges(tx, firestore, id, nextMorning),
              );
            expect(await morning()).toEqual([]);
            expect(
              await commitRevision({ ...distinct, revision: 'returned', updatedAt: checkedAt + 3 }),
            ).toBe(true);
            expect(
              await commitRevision({
                ...distinctMoved,
                revision: 'moved-again',
                updatedAt: checkedAt + 4,
              }),
            ).toBe(true);
            const repeatedDigest = await read(id);
            if (!repeatedDigest) throw new Error('Missing repeated selected digest');
            const revision = currentMorningCalendarChanges(repeatedDigest, nextMorning).find(
              ({ change }) => change.occurrence.occurrenceId === distinct.occurrenceId,
            );
            if (!revision) throw new Error('Missing repeated Morning change');
            expect(calendarDigestPulseKeys(revision)[0]).not.toBe(exact.momentKey);
            expect(await morning()).toEqual([
              { key: revision.key, startsAt: instant(replacementAt) },
            ]);
          }
          if (driver === 'postgres') {
            // The legacy admission adapter must also honor an imported exact
            // digest receipt. The current Morning publisher runs on Firestore.
            const at = new Date(checkedAt + 1);
            const [candidate] = calendarDigestInterrupts(committed, at);
            if (!candidate) throw new Error('Missing current Calendar revision');
            const momentKey = candidate.witness.digestKey;
            await db.insert(commitmentDigestMentions).values({
              id: momentReceiptId(id, momentKey),
              agentId: id,
              momentKey,
              messageId: randomUUID(),
              deliveredAt: at,
            });
            const pulse = postgresPulseRepository(db);
            const admitted = await pulse.admitNotice({
              agentId: id,
              now: at,
              observationFence: await pulse.observationFence(id),
              pacing: {
                gapSince: new Date(+at - 60 * minute),
                windowSince: new Date(+at - 24 * 60 * minute),
                dailyCap: 5,
              },
              moment: { kind: candidate.kind, key: candidate.momentKey, summary: 'Practice moved' },
              notice: { text: 'Practice moved', extraParts: [] },
              calendarDigestInterrupt: candidate.witness,
            });
            expect(admitted.status).toBe('already-said');
          }
          // A later ordinary sequence uses the actual D2 scan, normal task
          // issuance, and the existing interrupt transaction on both stores.
          rosterAuthority = 'owner';
          const start = initial + 20 * 24 * 60 * minute;
          const atHour = (hours: number) => start + hours * 60 * minute;
          const timed = (eventId: string, hours: number, revision: string, updatedAt: number) => ({
            ...practice(),
            id: eventId,
            summary: 'Fictional private agenda details',
            location: 'Fictional venue',
            etag: revision,
            updated: instant(updatedAt),
            start: { dateTime: instant(atHour(hours)) },
            end: { dateTime: instant(atHour(hours + 1)) },
          });
          const move = timed('positive-move', 12, 'one', start - minute);
          const cancel = timed('positive-cancellation', 15, 'one', start - minute);
          const absent = timed('absent-event', 18, 'one', start - minute);
          const revoke = timed('revoked-move', 19, 'one', start - minute);
          interruptEvents = [move, cancel, absent, revoke];
          if (store)
            await store.doc('schedules', schedule.id).update({ nextRunAt: new Date(start) });
          else
            await db
              .update(schedules)
              .set({ nextRunAt: new Date(start) })
              .where(eq(schedules.id, schedule.id));

          const receipts = async () =>
            store
              ? (
                  await store.collection('proactiveMoments').where('agentId', '==', id).get()
                ).docs.map((doc) => decodeRecord<Records['proactiveMoments']>(doc.data()))
              : db.select().from(proactiveMoments).where(eq(proactiveMoments.agentId, id));
          const messagesFor = async (taskId: string) =>
            store
              ? (await store.collection('messages').where('taskId', '==', taskId).get()).docs.map(
                  (doc) => decodeRecord<Records['messages']>(doc.data()),
                )
              : db.select().from(messages).where(eq(messages.taskId, taskId));
          const baselineTask = await run(start, { detail: 'no-candidates' });
          expect(await messagesFor(baselineTask)).toEqual([]);
          const before = (await receipts()).map(({ momentKey }) => momentKey);
          const moved = timed(move.id, 16, 'two', start + 7 * minute);
          interruptEvents = [moved, cancel, absent, revoke];
          interruptPartial = true;
          const partialTask = await run(start + 10 * minute, { detail: 'no-candidates' });
          expect(await messagesFor(partialTask)).toEqual([]);
          expect((await receipts()).map(({ momentKey }) => momentKey)).toEqual(before);

          interruptPartial = false;
          const movedTask = await run(start + 20 * minute, { detail: 'calendar-moved delivered' });
          const [movedNotice] = await messagesFor(movedTask);
          const digestAfterMove = await read(id);
          const moveKey =
            digestAfterMove && calendarDigestInterrupts(digestAfterMove, new Date())[0]?.momentKey;
          expect(moveKey).toMatch(/^calendar-moved:d2:[a-f0-9]{64}$/);
          expect(await messagesFor(movedTask)).toHaveLength(1);
          expect(movedNotice?.text).toContain('A selected Calendar event moved');
          expect(JSON.stringify(movedNotice?.parts)).toContain(moveKey);
          expect(JSON.stringify(movedNotice?.parts)).not.toContain(
            'Fictional private agenda details',
          );
          expect((await receipts()).filter(({ momentKey }) => momentKey === moveKey)).toHaveLength(
            1,
          );
          const replayTask = await run(start + 30 * minute, { detail: 'min-gap' });
          expect(await messagesFor(replayTask)).toEqual([]);

          interruptEvents = [moved, cancel, revoke];
          const missingTask = await run(start + 90 * minute, { detail: 'no-candidates' });
          expect(await messagesFor(missingTask)).toEqual([]);
          expect((await receipts()).length).toBe(before.length + 1);

          // An explicit tombstone on the still-selected source is different
          // from the absent point read. Leave the absent event unchanged here.
          const tombstone = {
            ...cancel,
            status: 'cancelled',
            etag: 'cancelled',
            updated: instant(start + 95 * minute),
          };
          interruptEvents = [moved, tombstone, absent, revoke];
          const cancelledTask = await run(start + 100 * minute, {
            detail: 'calendar-cancelled delivered',
          });
          const cancelledRows = await messagesFor(cancelledTask);
          expect(cancelledRows).toHaveLength(1);
          expect(cancelledRows[0]?.text).toContain('A selected Calendar event was cancelled');
          const cancelledKey = `calendar-cancelled:${school}:${cancel.id}`;
          expect(
            (await receipts()).filter(({ momentKey }) => momentKey === cancelledKey),
          ).toHaveLength(1);

          const formattingOnly = {
            ...moved,
            etag: 'venue-format',
            updated: instant(start + 165 * minute),
            location: '  Fictional   VENUE ',
          };
          const unavailableVenue = {
            ...absent,
            etag: 'venue-unavailable',
            updated: instant(start + 165 * minute),
            location: '',
          };
          interruptEvents = [formattingOnly, tombstone, unavailableVenue, revoke];
          const unchangedVenue = await run(start + 170 * minute, { detail: 'no-candidates' });
          expect(await messagesFor(unchangedVenue)).toEqual([]);
          expect((await receipts()).length).toBe(before.length + 2);

          const venueMove = {
            ...formattingOnly,
            etag: 'venue-move',
            updated: instant(start + 175 * minute),
            location: 'Fictional east grounds',
          };
          interruptEvents = [venueMove, tombstone, unavailableVenue, revoke];
          const venueTask = await run(start + 180 * minute, { detail: 'calendar-moved delivered' });
          const venueMessages = await messagesFor(venueTask);
          expect(venueMessages).toHaveLength(1);
          expect(venueMessages[0]?.text).toContain('A selected Calendar event changed location');
          expect(JSON.stringify(venueMessages[0]?.parts)).toContain('Location changed');
          expect(JSON.stringify(venueMessages[0])).not.toContain(venueMove.location);
          expect(JSON.stringify(venueMessages[0])).not.toContain(
            'Fictional private agenda details',
          );
          const venueDigest = await read(id);
          const venueCandidate =
            venueDigest &&
            calendarDigestInterrupts(venueDigest, new Date()).find(
              ({ change }) => change.occurrence.providerEventId === venueMove.id,
            );
          if (!venueCandidate) throw new Error('Missing exact venue witness');
          expect(venueCandidate.venueMove).toBe(true);
          expect(venueCandidate.keys).toEqual([venueCandidate.momentKey]);
          expect(venueCandidate.momentKey).not.toBe(moveKey);
          expect(venueCandidate.change).toMatchObject({
            previous: { start: formattingOnly.start.dateTime, location: 'Fictional   VENUE' },
            current: { start: formattingOnly.start.dateTime, location: venueMove.location },
          });
          expect(JSON.stringify(venueMessages[0]?.parts)).toContain(venueCandidate.momentKey);
          expect(
            (await receipts()).filter(
              ({ momentKey }) => momentKey === moveKey || momentKey === venueCandidate.momentKey,
            ),
          ).toHaveLength(2);

          const heldVenueRetry = await run(start + 190 * minute, {
            detail: 'min-gap',
            dailyCap: 4,
          });
          expect(await messagesFor(heldVenueRetry)).toEqual([]);
          const oldVenueRetry = await run(start + 250 * minute, {
            detail: 'no-candidates',
            dailyCap: 4,
          });
          expect(await messagesFor(oldVenueRetry)).toEqual([]);
          expect((await receipts()).length).toBe(before.length + 3);

          interruptEvents = [
            {
              ...venueMove,
              etag: 'withdrawn-venue',
              updated: instant(start + 255 * minute),
              location: 'Fictional west grounds',
            },
            tombstone,
            unavailableVenue,
            revoke,
          ];
          let withdrawnAtAdmission = false;
          const revokedTask = await run(start + 260 * minute, {
            detail: 'stale-source',
            dailyCap: 4,
            beforeAdmission: async (input) => {
              if (!input.calendarDigestInterrupt || withdrawnAtAdmission) return;
              withdrawnAtAdmission = true;
              const currentRevision = (await calendar.get(id))?.household?.revision;
              expect(
                await calendar.saveHousehold(id, sourceId, currentRevision ?? null, {
                  revision: randomUUID(),
                  choices: [{ id: school, purpose: 'ignore' }],
                }),
              ).toBe(true);
            },
          });
          expect(withdrawnAtAdmission).toBe(true);
          expect(await messagesFor(revokedTask)).toEqual([]);
          expect((await receipts()).length).toBe(before.length + 3);
          // Both readers see identical moves in the six-hour window. The
          // revision receipt settles the ordinary snapshot exactly once.
          const resume = start + 27 * 60 * minute;
          const savedRevision = (await calendar.get(id))?.household?.revision;
          expect(
            await calendar.saveHousehold(id, sourceId, savedRevision ?? null, {
              revision: randomUUID(),
              choices: [{ id: school, purpose: 'school' }],
            }),
          ).toBe(true);
          if (store)
            await store.doc('schedules', schedule.id).update({ nextRunAt: new Date(resume) });
          else
            await db
              .update(schedules)
              .set({ nextRunAt: new Date(resume) })
              .where(eq(schedules.id, schedule.id));

          const near = (rows: ReturnType<typeof timed>[]): BriefingCalendarEvent[] =>
            rows.map((row) => ({
              calendar: 'Fixture Calendar',
              calendarId: school,
              eventId: row.id,
              summary: row.summary,
              status: row.status,
              start: row.start.dateTime,
              end: row.end.dateTime,
              allDay: false,
            }));
          const reviewed = timed('repeat-move', 31, 'one', resume - minute);
          const historical = timed('legacy-move', 31, 'one', resume - minute);
          interruptEvents = [reviewed, historical];
          await run(resume, { detail: 'no-candidates', nearEvents: near(interruptEvents) });

          const legacyMove = timed(historical.id, 32, 'two', resume + minute);
          const legacyKey = `calendar-moved:${school}:${historical.id}:${legacyMove.start.dateTime}`;
          const prior = {
            id: randomUUID(),
            agentId: id,
            kind: 'calendar-moved',
            momentKey: legacyKey,
            summary: 'Previously recorded destination.',
            pinged: false,
            deliveredAt: new Date(resume - 26 * 60 * minute),
          };
          if (store) await store.doc('proactiveMoments', prior.id).set(encodeRecord(prior));
          else await db.insert(proactiveMoments).values(prior);
          interruptEvents = [reviewed, legacyMove];
          const suppressed = await run(resume + 10 * minute, {
            detail: 'already-said',
            nearEvents: near(interruptEvents),
          });
          expect(await messagesFor(suppressed)).toEqual([]);
          const historicalCount = (await receipts()).length;
          const revisionKeys: string[] = [];
          for (const [offset, hours, revision] of [
            [20, 32, 'two'],
            [100, 31, 'three'],
            [180, 32, 'four'],
          ] as const) {
            const tick = resume + offset * minute;
            const revised = timed(reviewed.id, hours, revision, tick - 3 * minute);
            interruptEvents = [revised, legacyMove];
            const delivered = await run(tick, {
              detail: 'calendar-moved delivered',
              nearEvents: near(interruptEvents),
            });
            const digest = await read(id);
            const candidates = digest ? calendarDigestInterrupts(digest, new Date()) : [];
            const exact = candidates.find(
              ({ change }) => change.occurrence.providerEventId === revised.id,
            );
            if (!exact) throw new Error('Missing exact selected revision');
            revisionKeys.push(exact.momentKey);
            const rows = await messagesFor(delivered);
            expect(rows).toHaveLength(1);
            expect(rows[0]?.text).toContain('Fictional private agenda details');
            expect(JSON.stringify(rows[0]?.parts)).toContain(exact.momentKey);
            expect(
              (await receipts()).filter(({ momentKey }) => momentKey === exact.momentKey),
            ).toHaveLength(1);
            if (offset !== 180) {
              const quietRetry = await run(tick + 70 * minute, {
                detail: 'no-candidates',
                nearEvents: near(interruptEvents),
              });
              expect(await messagesFor(quietRetry)).toEqual([]);
            }
          }
          expect(new Set(revisionKeys).size).toBe(3);
          expect((await receipts()).length).toBe(historicalCount + 3);
          expect(
            (await receipts()).filter(({ momentKey }) => momentKey === legacyKey),
          ).toHaveLength(1);
        } finally {
          resolver.mockReset();
          resetQueueNotifierForTest();
          vi.useRealTimers();
          vi.unstubAllEnvs();
          resetConfigForTest();
          if (store) await disposeStore(store);
          await isolated?.close();
        }
      },
      420_000,
    );
  }
});
