import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import {
  type BriefingCalendarReader,
  executeTask,
  getAgent,
  runDueSchedules,
} from '@assistant/core';
import {
  agents,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  maintenanceCursors,
  schedules,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import { installModules } from '@assistant/modules';
import { embeddingModelId, WEEKLY_REVIEW_SCHEDULE } from '@assistant/persistence';
import { ToolRegistry } from '@assistant/tools/registry';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';
import { ensureWeeklyReviewSchedule } from './awareness-schedule.js';
import type { AgentDeps } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { weeklyReviewJob } from './weekly-review-job.js';

const space = { provider: 'synthetic', model: 'weekly-review', dimensions: 1536, revision: '1' };
const timeZone = 'America/Los_Angeles';
const ownerEmail = 'owner@example.test';

function forbidden<T>(name: string): T {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(`Unexpected ${name} access`);
      },
    },
  ) as T;
}

describe('E3 scheduled weekly review', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `saves once, suppresses unchanged findings, and recovers by civil week on ${driver}`,
      async () => {
        let now = new Date('2026-02-28T20:00:00Z');
        const clock = () => now;
        const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
        const store = driver === 'firestore' ? emulatorStore(clock) : undefined;
        const db = sql?.db ?? forbidden<Db>('PostgreSQL');
        try {
          const agentId = sql ? (await getAgent(db)).id : randomUUID();
          if (store) {
            await store
              .doc('agents', agentId)
              .set({ id: agentId, name: 'Synthetic owner', email: ownerEmail, timezone: timeZone });
            await seedBudget(store);
            await store
              .doc('modelRoles', 'embed')
              .set({ role: 'embed', primaryModel: embeddingModelId(space) });
            await ensureWeeklyReviewSchedule(store, agentId, now);
          } else {
            await db.update(agents).set({ timezone: timeZone }).where(eq(agents.id, agentId));
            await db.update(schedules).set({ enabled: false });
            await db
              .update(schedules)
              .set({ enabled: true, nextRunAt: null })
              .where(eq(schedules.name, WEEKLY_REVIEW_SCHEDULE.name));
          }
          resetConfigForTest();
          const config = loadConfig({
            PERSISTENCE_DRIVER: driver,
            FIRESTORE_AGENT_ID: agentId,
            FIRESTORE_EMBEDDING_SPACE: JSON.stringify(space),
            ASSISTANT_MODULES: '',
          });
          const persistence = store
            ? createFirestoreExecutionPersistence(store, agentId, space)
            : createPostgresExecutionPersistence(db);
          const repository = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          const registry = new ToolRegistry();
          const router = {
            embed: async (texts: string[]) =>
              texts.map(() => Array.from({ length: 1536 }, () => 1)),
            embeddingSpace: async () => space,
          } as unknown as AgentDeps['router'];
          const workspace = forbidden<AgentDeps['workspace']>('workspace');
          const notify = vi.fn(async () => {
            throw new Error('Unexpected outward notification');
          });
          const deps: AgentDeps = {
            config,
            db,
            persistence,
            firestoreStore: store,
            registry,
            router,
            workspace,
            dispatcher: forbidden('tool dispatcher'),
            modules: installModules([], {
              config,
              db,
              registry,
              router,
              persistence,
              workspace,
              workspacePrefix: 'test',
              workspaceRoot: '/tmp/test',
              repoRoot: '/tmp/test',
            }),
            outOfBandNotifier: { notifyOwner: notify, notifyApprovals: notify },
          };
          const executor = executorDeps(deps, clock);
          const tick = async (at: string) => {
            now = new Date(at);
            return runDueSchedules(repository, timeZone, { now });
          };
          const nextDue = async () =>
            (
              await repository.getByName(agentId, WEEKLY_REVIEW_SCHEDULE.name)
            )?.nextRunAt?.toISOString();
          const chat = store
            ? new FirestoreApplicationChatPersistence(store, agentId)
            : createPostgresApplicationChatPersistence(db);
          const saved = async () => {
            const { conversations } = await chat.listConversations(agentId, { archived: false });
            const pages = await Promise.all(
              conversations.map(({ id }) => chat.listMessages(agentId, id)),
            );
            return pages
              .flatMap((p) => p?.messages ?? [])
              .filter(({ text }) => text?.startsWith('Weekly review ·'));
          };
          async function taskFor(at: string, dueAt = at) {
            const fired = await tick(at);
            expect(fired).toHaveLength(1);
            const id = fired[0]?.taskId;
            if (!id) throw new Error('Expected one scheduled task');
            const task = await persistence.executionContext.getTask(agentId, id);
            if (!task) throw new Error('Expected task readback');
            const row = await repository.getByName(agentId, WEEKLY_REVIEW_SCHEDULE.name);
            expect(task.externalEventId).toBe(
              `schedule:${row?.id}:${new Date(dueAt).toISOString()}`,
            );
            return task;
          }

          // One overlap spans the next review window. Its title later changes,
          // without changing either event identity or the affected interval.
          const overlap = [
            {
              summary: 'Camp pickup plan',
              start: '2026-03-08T20:00:00Z',
              end: '2026-03-09T20:00:00Z',
              calendar: 'Family',
              allDay: false,
              calendarId: 'family',
              eventId: 'pickup',
              blocksTime: true,
              status: 'confirmed',
              calendarPurpose: 'commitments',
            },
            {
              summary: 'School travel',
              start: '2026-03-08T21:00:00Z',
              end: '2026-03-09T21:00:00Z',
              calendar: 'Family',
              allDay: false,
              calendarId: 'family',
              eventId: 'school',
              blocksTime: true,
              status: 'confirmed',
              calendarPurpose: 'commitments',
            },
          ] as const;
          const calendar: BriefingCalendarReader = async () => ({
            events: [...overlap],
            complete: false,
          });
          expect(await tick('2026-02-28T20:00:00Z')).toEqual([]);
          expect(await nextDue()).toBe('2026-03-02T02:00:00.000Z');
          const first = await taskFor('2026-03-02T02:00:00Z');
          const run = (task: typeof first) => weeklyReviewJob(deps, task, clock, calendar);
          expect(
            await Promise.all([
              executeTask({ ...executor, weeklyReviewJob: run }, first.id),
              run(first),
            ]),
          ).toEqual([
            expect.objectContaining({ outcome: 'done', detail: 'Weekly review saved' }),
            { done: true, summary: 'Weekly review saved' },
          ]);
          const initial = await saved();
          expect(initial).toHaveLength(1);
          expect(initial[0]?.parts).toContainEqual(
            expect.objectContaining({
              type: 'data-card',
              data: expect.objectContaining({
                review: 'weekly',
                date: '2026-03-02 to 2026-03-08',
                lead: 'Some calendars could not be checked.',
                sections: [
                  expect.objectContaining({
                    items: [
                      expect.objectContaining({
                        title: 'Camp pickup plan overlaps School travel',
                      }),
                    ],
                  }),
                ],
              }),
            }),
          );
          expect(await run(first)).toMatchObject({ summary: 'Weekly review saved' });
          expect((await saved()).map(({ id }) => id)).toEqual(initial.map(({ id }) => id));

          // Sunday 18:00 moves an hour in UTC as daylight saving starts.
          expect(await nextDue()).toBe('2026-03-09T01:00:00.000Z');
          const quiet = await taskFor('2026-03-09T01:00:00Z');
          const routine: BriefingCalendarReader = vi.fn(async () => ({
            complete: true,
            events: [{ ...overlap[0], summary: 'Pickup plan, confirmed' }, overlap[1]],
          }));
          const runQuiet = (task: typeof quiet) => weeklyReviewJob(deps, task, clock, routine);
          expect(
            await executeTask({ ...executor, weeklyReviewJob: runQuiet }, quiet.id),
          ).toMatchObject({
            outcome: 'done',
            detail: 'Weekly review quiet',
          });
          expect(await runQuiet(quiet)).toMatchObject({ summary: 'Weekly review quiet' });
          expect(routine).toHaveBeenCalledTimes(1);
          const key = `weekly-review-v1:${agentId}`;
          const cursor = store
            ? (await store.doc('maintenanceCursors', key).get()).get('cursor')
            : (
                await db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, key))
              )[0]?.cursor;
          if (typeof cursor !== 'string') throw new Error('Missing weekly decision');
          expect(JSON.parse(cursor)).toMatchObject({ week: '2026-03-09', messageId: null });
          expect(await saved()).toHaveLength(1);

          // Skip two stored Sundays. Monday 08:30 recovers the intended Monday.
          const late = await taskFor('2026-03-30T15:30:00Z', '2026-03-30T01:00:00Z');
          const readPlan = vi.fn(async () => ({
            revision: 'synthetic-school-v2',
            expiresAt: new Date('2026-03-30T16:00:00Z'),
            children: [
              {
                id: 'child-demo',
                label: 'Child A',
                timeZone,
                school: 'google:school-demo',
                days: {
                  '2026-03-31': { start: '2026-03-31T15:00:00Z', end: '2026-03-31T22:00:00Z' },
                },
                schoolOverrides: {
                  '2026-03-31': {
                    kind: 'early-dismissal' as const,
                    pickupAt: '2026-03-31T19:30:00Z',
                  },
                },
              },
            ],
          }));
          const grants = {
            revision: 'selected-school',
            sources: { 'google:school-demo': 'school' as const },
          };
          const readGrants = vi.fn(
            async (): Promise<
              import('@assistant/core/proactive/care-coverage').CareCoverageGrants
            > => grants,
          );
          const careExecutor = executorDeps(
            {
              ...deps,
              careCoverageSources: { readPlan, readGrants, readAvailability: async () => null },
            },
            clock,
          );
          // Withdraw the permission after C7 assesses the initial evidence.
          readGrants
            .mockResolvedValueOnce(grants)
            .mockResolvedValueOnce(grants)
            .mockResolvedValueOnce({ revision: 'withdrawn', sources: {} });
          expect(await careExecutor.weeklyReviewJob?.(late)).toMatchObject({
            done: false,
            summary: 'Weekly review waiting for source coverage',
          });
          expect(await saved()).toHaveLength(1);
          expect(await executeTask(careExecutor, late.id)).toMatchObject({
            outcome: 'done',
            detail: 'Weekly review saved',
          });
          expect(readPlan).toHaveBeenCalledWith({
            ownerId: agentId,
            weekStart: '2026-03-30',
            timeZone,
            now,
          });
          const recovered = (await saved()).find(({ text }) =>
            text?.startsWith('Weekly review · 2026-03-30'),
          );
          expect(recovered?.text).toContain(
            'Child A · Early pickup. Tue, Mar 31, 12:30 PM. Care after pickup is unverified.',
          );
          const recoveredCursor = store
            ? (await store.doc('maintenanceCursors', key).get()).get('cursor')
            : (
                await db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, key))
              )[0]?.cursor;
          const decision = JSON.parse(recoveredCursor ?? 'null');
          expect(decision).toMatchObject({ week: '2026-03-30', messageId: recovered?.id });
          const proofDirectory = process.env.ASSISTANT_SCHEMA152_PRODUCT_PROOF_DIR;
          if (proofDirectory) {
            await writeFile(
              join(proofDirectory, `catch-up-${driver}-readback.json`),
              JSON.stringify(
                {
                  executedAt: now.toISOString(),
                  occurrence: late.externalEventId,
                  recovered,
                  decision,
                },
                null,
                2,
              ),
              { mode: 0o600 },
            );
          }
          expect(await nextDue()).toBe('2026-04-06T01:00:00.000Z');
          expect(await tick('2026-04-06T16:00:00Z')).toEqual([]);
          expect(await nextDue()).toBe('2026-04-13T01:00:00.000Z');
          expect(await saved()).toHaveLength(2);
          expect(notify).not.toHaveBeenCalled();
        } finally {
          resetConfigForTest();
          await Promise.all([sql?.close(), store && disposeStore(store)]);
        }
      },
      120_000,
    );
  }
});
