import { randomUUID } from 'node:crypto';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { calendarChangeDigestEnabled } from '@assistant/config/google-calendar';
import { runDueSchedules } from '@assistant/core';
import { type ExecutorDeps, executeTask } from '@assistant/core/workflow/executor';
import {
  agents,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  googleCalendarConnections,
  googleHouseholdCalendarChoices,
  schedules,
  updatePostgresDefaultPulseCadence,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import {
  CALENDAR_DIGEST_LOOKAHEAD_MS,
  CALENDAR_DIGEST_PULSE_SCHEDULE,
  type GoogleCalendarConnectionState,
} from '@assistant/persistence';
import { GoogleClient } from '@assistant/tools/modules/google';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { postgresPulseRepository } from '../../../packages/core/src/proactive/pulse.js';
import { encodeRecord, type InstallationStore } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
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
          const run = async (scheduledAt: number) => {
            vi.setSystemTime(scheduledAt);
            const firings = await runDueSchedules(scheduleRepository, 'UTC', { now: new Date() });
            const fired = firings.find(({ schedule }) => schedule === definition.name);
            if (!fired) throw new Error('Scheduled Pulse did not fire');
            const task = await persistence.tasks.getTask(fired.taskId);
            if (!task) throw new Error('Scheduled task missing');
            vi.setSystemTime(scheduledAt + 2 * minute);
            const result = await executeTask(
              {
                db,
                router: undefined as unknown as ExecutorDeps['router'],
                dispatcher: undefined as unknown as ExecutorDeps['dispatcher'],
                persistence: {
                  ...persistence,
                  pulse: Object.assign(
                    Object.create(persistence.pulse ?? postgresPulseRepository(db)),
                    { ambientDailyCap: async () => 0 },
                  ),
                },
                notifyOwner,
                observeCalendarDigest,
              },
              task.id,
              task.queueGeneration,
            );
            expect(result).toMatchObject({
              outcome: 'done',
              detail: expect.stringContaining('daily-cap'),
            });
          };

          await run(initial);
          const baseline = await read(id);
          expect(baseline?.state.changes).toEqual([]);
          expect(baseline?.state.baseline).toHaveLength(51);
          expect(openNotifications).not.toHaveBeenCalled();
          version = 2;
          await run(initial + 10 * minute);
          const readback = await read(id);
          expect(openNotifications).toHaveBeenCalledExactlyOnceWith(id);
          const conversationId = await openNotifications.mock.results[0]?.value;
          if (!conversationId) throw new Error('Scheduled digest did not open Notifications');
          expect(readback?.state.changes).toHaveLength(1);
          expect(readback?.state.changes[0]).toMatchObject({
            previous: { start: instant(boundary), location: 'South Field' },
            current: { start: instant(boundary + 60 * minute), location: 'North Field' },
            detectedAt: initial + 12 * minute,
          });
          expect(
            (readback?.state.changes[0]?.detectedAt ?? Infinity) - availabilityAt,
          ).toBeLessThanOrEqual(20 * minute);
          expect(notifyOwner).not.toHaveBeenCalled();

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
          if (process.env.D2_LOCAL_CHROMIUM) {
            const browser = {
              driver,
              databaseUrl: isolated?.databaseUrl,
              token: isolated?.token,
              installationId: store?.installationId,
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
        } finally {
          resolver.mockReset();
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
