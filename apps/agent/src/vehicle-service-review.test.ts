import { randomUUID } from 'node:crypto';
import { loadConfig } from '@assistant/config';
import { runDueSchedules } from '@assistant/core';
import {
  agents,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  maintenanceCursors,
  messages,
  proactiveMoments,
  schedules,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import { WEEKLY_REVIEW_SCHEDULE, WEEKLY_REVIEW_TEMPLATE_KEY } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { ensureWeeklyReviewSchedule } from './awareness-schedule.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { weeklyReviewJob } from './weekly-review-job.js';

const space = { provider: 'synthetic', model: 'service-review', dimensions: 1536, revision: '1' };
const from = 'service@dealer.example.test';
const currentLink = 'https://dealer.example.test/service/book';
const oldLink = 'https://dealer.example.test/service/old';
const firstSunday = new Date('2026-12-21T02:00:00.000Z');

describe('D9 maintenance-due Sunday review', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `publishes one current-link card and ledger entry on ${driver}`,
      async () => {
        let clock = new Date('2026-12-11T17:00:00Z');
        const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
        const store = driver === 'firestore' ? emulatorStore(() => clock) : undefined;
        const db =
          sql?.db ??
          new Proxy({} as Db, {
            get() {
              throw new Error('Unexpected PostgreSQL access in Firestore mode');
            },
          });
        const agentId = randomUUID();
        const owner = {
          id: agentId,
          email: 'maintenance-owner@example.test',
          name: 'Synthetic owner',
          timezone: 'America/Los_Angeles',
          workspacePrefix: `maintenance/${agentId}`,
        };
        try {
          if (store) {
            await store.doc('agents', agentId).set(owner);
            await ensureWeeklyReviewSchedule(store, agentId, new Date(+firstSunday - 60_000));
          } else {
            await db.insert(agents).values(owner);
            await db.insert(schedules).values({
              ...WEEKLY_REVIEW_SCHEDULE,
              agentId,
              seedTemplateKey: WEEKLY_REVIEW_TEMPLATE_KEY,
              nextRunAt: firstSunday,
            });
          }
          const persistence = store
            ? createFirestoreExecutionPersistence(store, agentId, space)
            : {
                ...createPostgresExecutionPersistence(db),
                emailSync: createPostgresEmailSyncRepository(db, agentId),
              };
          const config: ReturnType<typeof loadConfig> = {
            ...loadConfig(),
            PERSISTENCE_DRIVER: driver,
            FIRESTORE_AGENT_ID: agentId,
            EMAIL_INGEST_MODE: 'direct' as const,
            GMAIL_SYNC_ENABLED: 'true',
            ASSISTANT_MODULES: ['google'],
          };
          const notices = vi.fn(async () => {
            throw new Error('Unexpected notification');
          });
          const admit = async (cycle: string, revision: number, links: string[], day: number) => {
            clock = new Date(`2026-12-${day}T17:00:00Z`);
            const id = randomUUID();
            const body = [
              `Vehicle service: IONIQ 5; Vehicle: SYN-VEHICLE; Cycle: ${cycle}; Revision: ${revision}; Status: due.`,
              ...links.map((url) => `Dealer booking link: ${url}`),
            ].join('\n');
            const deps = {
              persistence,
              config,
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
                  threadId: `synthetic-${cycle}`,
                  internalDate: String(+clock),
                  labelIds: ['INBOX'],
                  payload: {
                    headers: [
                      { name: 'From', value: from },
                      { name: 'Subject', value: 'Synthetic service reminder' },
                      {
                        name: 'Authentication-Results',
                        value: 'mx.google.com; dmarc=pass header.from=dealer.example.test',
                      },
                    ],
                    mimeType: 'text/plain',
                    body: { data: Buffer.from(body).toString('base64url') },
                  },
                }),
              },
              router: {
                object: async () => ({
                  ok: true,
                  object: {
                    category: 'transactional',
                    actionable: false,
                    importance: 3,
                    dates: [],
                    reason: 'Synthetic maintenance reminder',
                  },
                }),
              },
              notifyOwner: notices,
              operationalReady: async () => true,
            } as unknown as EmailSyncDeps;
            expect(
              await processMessage(deps, agentId, owner.email, new Map([[from, 'known']]), id),
            ).toBe('triaged');
          };

          for (let index = 0; index < 6; index++) {
            const latest = index === 4;
            await admit('SYN-CYCLE', latest ? 2 : 1, [latest ? currentLink : oldLink], 11 + index);
          }
          await admit('AMBIGUOUS', 1, [currentLink, oldLink], 17);
          await admit('UNRELATED', 1, ['https://unrelated.example.test/book'], 18);

          const repo = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          const receipt = async () => {
            const key = `weekly-review-v1:${agentId}`;
            const cursor = store
              ? (await store.doc('maintenanceCursors', key).get()).get('cursor')
              : (
                  await db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, key))
                )[0]?.cursor;
            if (typeof cursor !== 'string') throw new Error('Missing weekly decision');
            return JSON.parse(cursor) as { messageId: string | null };
          };
          const runReview = async (now: Date, concurrent: boolean) => {
            clock = now;
            const fired = await runDueSchedules(repo, owner.timezone, {
              now,
              isJobEnabled: (job) => job === 'weekly-review.compose',
            });
            const tasks = await Promise.all(
              fired
                .filter(({ schedule }) => schedule === 'weekly-review')
                .map(({ taskId }) => persistence.executionContext.getTask(agentId, taskId)),
            );
            const task = tasks.find((candidate) => Boolean(candidate));
            if (!task) throw new Error('Missing scheduled Sunday task');
            const run = () =>
              weeklyReviewJob(
                { config, db, firestoreStore: store },
                task,
                () => clock,
                async () => ({ events: [], complete: true }),
              );
            if (concurrent) {
              expect(await Promise.all([run(), run()])).toEqual([
                { done: true, summary: 'Weekly review saved' },
                { done: true, summary: 'Weekly review saved' },
              ]);
              expect(await run()).toEqual({ done: true, summary: 'Weekly review saved' });
            } else expect(await run()).toEqual({ done: true, summary: 'Weekly review quiet' });
            const saved = store
              ? (await store.collection('messages').where('taskId', '==', task.id).get()).size
              : (
                  await db
                    .select({ id: messages.id })
                    .from(messages)
                    .where(eq(messages.taskId, task.id))
                ).length;
            expect(saved).toBe(concurrent ? 1 : 0);
            return receipt();
          };
          const first = await runReview(firstSunday, true);
          if (!first.messageId) throw new Error('Missing maintenance review message');
          const rawParts: unknown = store
            ? (await store.doc('messages', first.messageId).get()).get('parts')
            : (await db.select().from(messages).where(eq(messages.id, first.messageId)))[0]?.parts;
          if (!Array.isArray(rawParts)) throw new Error('Missing saved review card parts');
          const parts = rawParts as { type?: string; data?: { kind?: string; id?: string } }[];
          const cards = parts.filter(
            (part) => part.type === 'data-card' && part.data?.kind === 'status',
          );
          expect(cards).toEqual([
            {
              type: 'data-card',
              data: {
                kind: 'status',
                id: expect.stringMatching(/^vehicle-service:/),
                title: 'IONIQ 5 maintenance due',
                detail: 'A dealer reminder says this service is due.',
                link: { label: 'Book dealer service', url: currentLink },
              },
            },
          ]);
          expect((await runReview(new Date('2026-12-28T02:00:00Z'), false)).messageId).toBeNull();
          const ledger = store
            ? (
                await store.collection('proactiveMoments').where('agentId', '==', agentId).get()
              ).docs.map((doc) => doc.data())
            : await db.select().from(proactiveMoments).where(eq(proactiveMoments.agentId, agentId));
          expect(ledger).toEqual([
            expect.objectContaining({
              kind: 'vehicle-service',
              momentKey: cards[0]?.data?.id,
              pinged: false,
            }),
          ]);
          expect(notices).not.toHaveBeenCalled();
        } finally {
          if (store) await disposeStore(store);
          if (sql) await sql.close();
        }
      },
      90_000,
    );
  }
});
