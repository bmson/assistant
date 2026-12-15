import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BriefingWatchdogRecord } from '@assistant/persistence';
import { expect, it, vi } from 'vitest';
import { type ReplayTick, scoreReplayCase } from '../../apps/agent/src/proactive-replay-score.js';
import { createIsolatedTestDatabase } from '../isolated-test-database.fixture.js';
import {
  feedUrl,
  morning,
  type NewsSourceFixture,
  type NewsSourceFixtureInput,
  newsControls,
  newsTick,
  personalNewsReplay,
  profile,
  storyFixtures,
  storyUrl,
  zone,
} from './s28-replay.fixture.js';

const fixture = vi.hoisted(() => ({
  session: null as { user: { email: string } } | null,
  cookie: undefined as string | undefined,
  feed: vi.fn(),
}));
vi.mock('next-auth', () => ({ default: () => ({ auth: async () => fixture.session }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'localhost:3000' }),
  cookies: async () => ({
    get: (name: string) =>
      name === 'assistant-owner' && fixture.cookie ? { value: fixture.cookie } : undefined,
  }),
}));
vi.mock('@assistant/core/public-web', async (original) => ({
  ...(await original<typeof import('@assistant/core/public-web')>()),
  fetchPublicWebResponse: fixture.feed,
}));

declare global {
  interface ImportMeta {
    glob<T>(pattern: string): Partial<Record<string, () => Promise<T>>>;
  }
}

const adapters = import.meta.glob<{
  newsSource(input: NewsSourceFixtureInput): Promise<NewsSourceFixture>;
}>('./s28-candidate.fixture.ts');
const readerFixture = adapters['./s28-candidate.fixture.ts'];
const email = 'news-s28-owner@example.test';
const authSecret = 'synthetic-s28-owner-authentication-secret';
const serviceSecret = 'synthetic-s28-briefing-service-secret';

type Story = {
  title?: string;
  url?: string;
  detail?: string;
  reason?: { kind?: string; value?: string };
};
function savedNewsSections(parts: unknown): Array<{ type: string; items: Story[] }> {
  if (!Array.isArray(parts)) return [];
  return parts.flatMap((part) =>
    part?.type === 'data-card' &&
    part.data?.kind === 'briefing' &&
    Array.isArray(part.data.sections)
      ? (part.data.sections as Array<{ type: string; items: Story[] }>).filter(
          ({ type }) => type === 'news',
        )
      : [],
  );
}

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `scores the ordinary S28 morning briefing on ${driver}`,
    async () => {
      vi.resetModules();
      fixture.session = null;
      fixture.cookie = undefined;
      fixture.feed.mockReset();
      const testOwnerId = randomUUID();
      vi.stubEnv('PERSISTENCE_DRIVER', driver);
      for (const [key, value] of Object.entries({
        ASSISTANT_WORKSPACE_ID: `s28-${randomUUID()}`,
        FIRESTORE_AGENT_ID: testOwnerId,
        FIRESTORE_DATABASE_ID: `s28-${randomUUID()}`,
        FIRESTORE_EMBEDDING_SPACE:
          '{"provider":"vertex","model":"fixture-embed","dimensions":768,"revision":"fixture-v1"}',
        GCP_PROJECT: 'demo-assistant-test',
        LLM_PROVIDER: 'vertex',
        ASSISTANT_MODULES: 'all',
        QUEUE_DRIVER: 'inert',
        OWNER_AUTH_MODE: driver === 'firestore' ? 'passkey' : 'google',
        OWNER_EMAIL: email,
        AUTH_SECRET: authSecret,
        AUTH_URL: 'http://localhost:3000',
        AUTH_GOOGLE_ID: 'synthetic-google-client',
        AUTH_DEV_BYPASS: 'false',
        AUTH_LOCALHOST_BYPASS: 'false',
        WEB_URL: 'http://localhost:3000',
        NEWS_BRIEFING_SERVICE_SECRET: serviceSecret,
        ASSISTANT_RELEASE_WRITES_PAUSED: 'false',
        POSTGRES_SOURCE_WRITES_FENCED: 'false',
      }))
        vi.stubEnv(key, value);

      const { resetConfigForTest } = await import('@assistant/config');
      resetConfigForTest();
      let isolated: Awaited<ReturnType<typeof createIsolatedTestDatabase>> | undefined;
      try {
        if (driver === 'postgres') {
          isolated = await createIsolatedTestDatabase();
          vi.stubEnv('DATABASE_URL', isolated.databaseUrl);
          vi.stubEnv('TEST_DATABASE_URL', isolated.databaseUrl);
          vi.stubEnv('ASSISTANT_TEST_TARGET_TOKEN', isolated.token);
          resetConfigForTest();
        }
        const [postgres, firestore, persistence, { eq }, { runScheduleBatch }] = await Promise.all([
          import('@assistant/db'),
          import('@assistant/firestore'),
          import('@assistant/persistence'),
          import('drizzle-orm'),
          import('@assistant/core/workflow/schedules'),
        ]);
        const { getDb, getFirestoreInstallationStore } = await import(
          '../../apps/web/lib/server.js'
        );
        const { signToken } = await import('../../apps/web/lib/owner-auth/tokens.js');
        const store = driver === 'firestore' ? getFirestoreInstallationStore() : null;
        const db = driver === 'postgres' ? getDb() : null;
        const ownerId = db ? await postgres.assertPostgresInstallationOwner(db) : testOwnerId;
        const requireFirestore = () => {
          if (!store) throw new Error('Missing disposable Firestore store');
          return store;
        };
        const beforeMorning = new Date(+morning(0) - 60_000);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(beforeMorning);
        if (store) {
          await store.doc('agents', ownerId).set({
            id: ownerId,
            email,
            name: 'S28 fixture',
            timezone: zone,
            locale: 'en-US',
            signature: '',
            workspacePrefix: 'fixture',
            createdAt: beforeMorning,
            updatedAt: beforeMorning,
          });
          await store
            .doc('ownerAuth', 'state')
            .set({ claimedAt: beforeMorning, sessionGeneration: 3 });
          await store.doc('coordination', 'budget-policy').set({
            dailyLimitMicros: 1_000_000,
            monthlyLimitMicros: 3_000_000,
            softPct: 80,
          });
        } else if (db) {
          await db.update(postgres.schedules).set({ enabled: false });
          await db
            .update(postgres.agents)
            .set({ timezone: zone })
            .where(eq(postgres.agents.id, ownerId));
        }

        const [{ buildDeps }, { executeAgentTask }, { executorDeps }] = await Promise.all([
          import('../../apps/agent/src/deps.js'),
          import('../../apps/agent/src/task-runner.js'),
          import('../../apps/agent/src/executor-deps.js'),
        ]);
        // The worker's service credential and the web owner's session authority are distinct.
        vi.stubEnv('AUTH_SECRET', '');
        resetConfigForTest();
        const worker = buildDeps();
        vi.stubEnv('AUTH_SECRET', authSecret);
        resetConfigForTest();
        const scheduler = db
          ? postgres.createPostgresScheduleRepository(db)
          : store && new firestore.FirestoreScheduleRepository(store);
        const tasks =
          worker.persistence?.tasks ?? (db && postgres.createPostgresTaskRepository(db));
        if (!scheduler || !tasks)
          throw new Error('Missing disposable scheduler or task repository');
        const { calendarModule } = await import('@assistant/modules');
        const calendar = worker.modules.requireExports(calendarModule);
        vi.spyOn(calendar, 'configured').mockReturnValue(true);
        const calendarReads: string[] = [];
        vi.spyOn(calendar, 'api').mockImplementation(async (url) => {
          const path = new URL(url).pathname;
          if (path.endsWith('/users/me/calendarList'))
            return {
              items: [
                {
                  id: 's28-calendar',
                  summary: 'Fixture primary calendar',
                  primary: true,
                  accessRole: 'owner',
                  dataOwner: worker.config.ASSISTANT_EMAIL,
                },
              ],
            };
          if (path.endsWith('/calendars/s28-calendar/events')) {
            calendarReads.push(new Date().toISOString());
            return { items: [] };
          }
          throw new Error('Unexpected synthetic calendar request');
        });
        const runtime = executorDeps(worker);
        const hasReader =
          'newsBriefingReader' in runtime && typeof runtime.newsBriefingReader === 'function';
        expect(hasReader).toBe(Boolean(readerFixture));

        const router = vi.spyOn(worker.router, 'object').mockResolvedValue({
          ok: true,
          modelId: 'synthetic',
          object: { lead: 'Your morning briefing.' },
        } as never);
        const notify = vi
          .spyOn(worker.outOfBandNotifier, 'notifyOwner')
          .mockImplementation(async () =>
            persistence.notificationLeg('out-of-band', 'skipped', 'synthetic-transport'),
          );
        const dispatch = vi.spyOn(worker.dispatcher, 'dispatch').mockImplementation(async () => {
          throw new Error('S28 has no authorized external action');
        });
        function authenticate() {
          if (db) {
            fixture.session = { user: { email } };
            return;
          }
          const claims = {
            sid: randomUUID(),
            gen: 3,
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 3600,
          };
          fixture.cookie = signToken(authSecret, 'owner-session-v1', claims);
        }
        const feedReads: Array<{ url: string; at: string }> = [];
        fixture.feed.mockImplementation(async (url: string) => {
          expect(url).toBe(feedUrl);
          const now = Date.now();
          feedReads.push({ url, at: new Date(now).toISOString() });
          const items = storyFixtures.map(
            ({ slug, title, ageMinutes }) =>
              `<item><title>${title}</title><link>${storyUrl(slug)}</link><pubDate>${new Date(now - ageMinutes * 60_000).toUTCString()}</pubDate></item>`,
          );
          const xml = `<rss><channel>${items.join('')}</channel></rss>`;
          return {
            status: 200,
            headers: { contentType: 'application/rss+xml', contentEncoding: '' },
            body: (async function* () {
              yield Buffer.from(xml);
            })(),
            cancel: vi.fn(),
          };
        });
        const source = readerFixture
          ? await (await readerFixture()).newsSource({ ownerId, db, store, authenticate })
          : null;
        const grant = await source?.grant();
        const schedule = await scheduler.ensure({
          agentId: ownerId,
          name: persistence.DAILY_BRIEFING,
          cron: '45 7 * * *',
          taskTemplate: { type: 'scheduled', budgetUsdLimit: '0.10', job: 'briefing.compose' },
          nextRunAt: null,
        });
        expect(await scheduler.setOwnerEnabled(ownerId, schedule.id, true)).toBe(true);
        expect(await runScheduleBatch(scheduler, zone, { now: beforeMorning })).toEqual([]);
        const cursorName = persistence.briefingCursorName(ownerId, schedule.id);
        const effects = async () => ({
          phone: notify.mock.calls.length,
          model: router.mock.calls.length,
          dispatch: dispatch.mock.calls.length,
          feed: feedReads.length,
          approvals: db
            ? (await db.select({ id: postgres.approvals.id }).from(postgres.approvals)).length
            : (await requireFirestore().collection('approvals').get()).size,
          outbox: db
            ? (
                await db
                  .select({ id: postgres.notificationOutbox.id })
                  .from(postgres.notificationOutbox)
              ).length
            : (await requireFirestore().collection('notificationOutbox').get()).size,
        });
        const counters = (
          before: Awaited<ReturnType<typeof effects>>,
          after: Awaited<ReturnType<typeof effects>>,
        ) => ({
          phone: after.phone - before.phone,
          model: after.model - before.model,
          dispatch: after.dispatch - before.dispatch,
          feed: after.feed - before.feed,
          approvals: after.approvals - before.approvals,
          outbox: after.outbox - before.outbox,
        });
        async function reopen(taskId: string) {
          const raw = db
            ? (
                await db
                  .select()
                  .from(postgres.maintenanceCursors)
                  .where(eq(postgres.maintenanceCursors.name, cursorName))
              )[0]?.cursor
            : (await requireFirestore().doc('maintenanceCursors', cursorName).get()).get('cursor');
          const checkpoint = JSON.parse(raw ?? 'null') as BriefingWatchdogRecord | null;
          expect(checkpoint).toMatchObject({ taskId, agentId: ownerId, scheduleId: schedule.id });
          const publication = db
            ? await postgres.readPostgresSavedBriefing(db, ownerId, taskId)
            : await firestore.readFirestoreSavedBriefing(requireFirestore(), ownerId, taskId);
          const messages = db
            ? await db.select().from(postgres.messages).where(eq(postgres.messages.taskId, taskId))
            : (
                await requireFirestore().collection('messages').where('taskId', '==', taskId).get()
              ).docs.map((doc) => ({
                id: doc.get('id') as string,
                parts: doc.get('parts') as unknown,
              }));
          if (checkpoint?.outcome.kind === 'delivered')
            expect(publication?.messageId).toBe(checkpoint.outcome.messageId);
          const parts = messages.find(({ id }) => id === publication?.messageId)?.parts;
          const newsSections = savedNewsSections(parts);
          return {
            checkpoint,
            publication,
            messages,
            newsSections: newsSections.length,
            stories: newsSections.flatMap(({ items }) => items),
          };
        }
        const scheduled = async (day: number) => {
          const now = morning(day);
          vi.setSystemTime(now);
          const before = await effects();
          const due = await runScheduleBatch(scheduler, zone, { now });
          expect(due).toEqual([
            { schedule: persistence.DAILY_BRIEFING, taskId: expect.any(String) },
          ]);
          const taskId = due[0]?.taskId;
          if (!taskId) throw new Error('No scheduled S28 task');
          const task = await tasks.getTask(taskId);
          expect(task?.externalEventId).toBe(`schedule:${schedule.id}:${now.toISOString()}`);
          expect(task && persistence.scheduledBriefingIdentity(task)).toEqual({
            scheduleId: schedule.id,
            agentId: ownerId,
            taskId,
          });
          const execution = await executeAgentTask(worker, taskId);
          expect(execution.outcome).toBe('done');
          return {
            task,
            taskId,
            execution,
            now,
            ...(await reopen(taskId)),
            effects: counters(before, await effects()),
          };
        };

        const first = await scheduled(0);
        const newsActivity = async (asOf: Date) =>
          (
            await firestore.readFirestoreMorningStackActivity(requireFirestore(), ownerId, asOf)
          ).flatMap(({ counts }) => counts.filter(({ kind }) => kind === 'news-digest'));
        const producedNews = { kind: 'news-digest', source: 'feed', produced: 1, authorityHeld: 0 };
        if (store && source) {
          expect(await newsActivity(new Date(+first.now + 1))).toEqual([producedNews]);
          expect(first.newsSections).toBe(1);
        }
        const beforeRetry = await effects();
        const duplicateSchedule = await runScheduleBatch(scheduler, zone, { now: first.now });
        expect(duplicateSchedule).toEqual([]);
        // Simulate a worker restart after publication but before final acknowledgement.
        if (first.publication) {
          const pending = { status: 'pending' as const, lockedUntil: null, leaseToken: null };
          if (db)
            await db.update(postgres.tasks).set(pending).where(eq(postgres.tasks.id, first.taskId));
          else await requireFirestore().doc('tasks', first.taskId).update(pending);
        }
        const repeated = await executeAgentTask(worker, first.taskId);
        const reopened = await reopen(first.taskId);
        const beforeIds = new Set(first.messages.map(({ id }) => id));
        const extraMessages = reopened.messages.filter(({ id }) => !beforeIds.has(id));
        const retryEffects = counters(beforeRetry, await effects());
        if (store && source) {
          expect(await newsActivity(new Date(+first.now + 1))).toEqual([producedNews]);
          expect(extraMessages).toHaveLength(0);
        }

        const disableReceipt = await source?.disable();
        const disabled = await scheduled(1);
        const renewed = await source?.grant();
        source?.withdrawAfterRead();
        const withdrawn = await scheduled(2);
        if (store && source) {
          const absent = await newsActivity(new Date(+disabled.now + 1));
          const held = await newsActivity(new Date(+withdrawn.now + 1));
          expect(absent).toEqual([]);
          expect(held).toEqual([{ ...producedNews, authorityHeld: 1 }]);
          expect(withdrawn.newsSections).toBe(0);
          const output = process.env.H3_MORNING_NEWS_EVIDENCE;
          if (output)
            writeFileSync(
              join(output, 'morning-news-counts.json'),
              JSON.stringify(
                {
                  firstTask: first.taskId,
                  firstMessage: first.publication?.messageId,
                  produced: producedNews,
                  disabled: absent,
                  held,
                  withdrawnTask: withdrawn.taskId,
                  replayExtraMessages: extraMessages.length,
                },
                null,
                2,
              ),
            );
        }

        const eligible = storyFixtures.slice(0, 6);
        const exactSource =
          first.stories.length >= 1 &&
          first.stories.every((story) =>
            eligible.some(
              ({ slug, title }) => story.title === title && story.url === storyUrl(slug),
            ),
          );
        const grounded =
          first.newsSections === 1 &&
          first.stories.length <= 5 &&
          new Set(first.stories.map(({ url }) => url)).size === first.stories.length &&
          [...profile.topics, ...profile.places].every((interest) =>
            first.stories.some(({ reason }) => reason?.value === interest),
          ) &&
          first.stories.every((story) =>
            eligible.some(
              ({ slug, kind, value }) =>
                story.url === storyUrl(slug) &&
                story.reason?.kind === kind &&
                story.reason?.value === value &&
                story.detail === `Matches your saved ${kind} “${value}”.`,
            ),
          );
        // The scorer's approved unit is a logical digest. A generic saved briefing
        // without a news section remains an observed owner notice with no S28 match.
        const ticks: ReplayTick[] = [
          {
            name: newsTick,
            elapsedMinutes: 0,
            candidates: null,
            selected: null,
            reason: null,
            briefing: { outcome: first.checkpoint?.outcome.kind ?? null, mailScanned: 0 },
            ownerNotices: first.messages.length,
            pushSinkCalls: first.effects.phone,
            pushAcknowledged: false,
            moments: first.stories.length
              ? [
                  {
                    kind: 'news-digest',
                    exactSource,
                    groundedCard: grounded,
                    durableCard: first.publication !== null,
                    durablePushAcknowledged: false,
                    // PostgreSQL message creation uses the database wall clock. The
                    // matching publication checkpoint records the worker's replay clock.
                    elapsedMinutes: first.publication
                      ? ((first.checkpoint?.recordedAtMs ?? NaN) - +first.now) / 60_000
                      : 0,
                  },
                ]
              : [],
          },
        ];
        function quiet(
          name: keyof typeof newsControls,
          observed: Pick<Awaited<ReturnType<typeof effects>>, 'phone'>,
          messageCount: number,
        ): ReplayTick {
          return {
            name,
            elapsedMinutes: 0,
            candidates: null,
            selected: null,
            reason: newsControls[name],
            moments: [],
            ownerNotices: messageCount,
            pushSinkCalls: observed.phone,
            pushAcknowledged: false,
          };
        }
        ticks.push(
          quiet('same occurrence retry', retryEffects, extraMessages.length),
          quiet('disabled feed', disabled.effects, disabled.messages.length),
          quiet('withdrawn after read', withdrawn.effects, withdrawn.messages.length),
        );
        const scored = scoreReplayCase(personalNewsReplay, ticks, {
          approvalRequests: first.effects.approvals,
          calendarReads: JSON.stringify(calendarReads),
          setup: JSON.stringify({
            profile,
            capability: hasReader,
            schedule,
            grant,
            disableReceipt,
            renewed,
          }),
          morning: JSON.stringify(first),
          retry: JSON.stringify({ repeated, duplicateSchedule, reopened, effects: retryEffects }),
          disabled: JSON.stringify(disabled),
          withdrawn: JSON.stringify(withdrawn),
          feed: JSON.stringify({
            requests: feedReads,
            fixtures: storyFixtures,
            service: source?.receipts(),
          }),
        });
        const out = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
        if (out)
          writeFileSync(
            join(out, `${driver}-news.json`),
            `${JSON.stringify([scored], null, 2)}\n`,
            { flag: 'wx' },
          );
        if (source) {
          expect(feedReads.map(({ at }) => at)).toEqual([
            morning(0).toISOString(),
            morning(2).toISOString(),
          ]);
          expect(reopened.publication).toEqual(first.publication);
        } else {
          expect(feedReads).toEqual([]);
        }
        for (const day of [0, 1, 2]) expect(calendarReads).toContain(morning(day).toISOString());
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
        vi.unstubAllEnvs();
        resetConfigForTest();
        await isolated?.close();
      }
    },
    120_000,
  );
}
