import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreConversationSearchRepository,
  FirestoreScheduleRepository,
  type InstallationStore,
} from '@assistant/firestore';
import {
  DAILY_BRIEFING,
  matchesPayrollMessage,
  type PayrollTransaction,
} from '@assistant/persistence';
import { describe, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/mobile/v1/payroll/route';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from '../../../scripts/isolated-test-database.fixture.js';

const fixture = vi.hoisted(() => ({
  db: undefined as import('@assistant/db').Db | undefined,
  agentId: '',
  store: undefined as InstallationStore | undefined,
}));
vi.mock('./server', () => ({
  getDb: () => fixture.db,
  getFirestoreInstallationStore: () => fixture.store,
  getPayrollSource: async () => {
    if (fixture.store)
      return (await import('@assistant/firestore')).createFirestorePayrollSourceRepository(
        fixture.store,
        fixture.agentId,
      );
    if (!fixture.db) throw new Error('Missing payroll test database');
    return (await import('@assistant/db')).createPostgresPayrollSourceRepository(
      fixture.db,
      fixture.agentId,
    );
  },
}));
vi.mock('@/auth', () => ({ isAuthed: async () => null }));
vi.mock('./mobile-access-token', () => ({
  getMobileAccessToken: async () => 'fictional-installation-owner-token',
}));

const url = 'http://localhost:3000/api/mobile/v1/payroll';
const headers = {
  authorization: 'Bearer fictional-installation-owner-token',
  'content-type': 'application/json',
};
const space = { provider: 'synthetic', model: 'payroll-fixture', dimensions: 1536, revision: '1' };
const key = generateKeyPairSync('ed25519');
const publicKey = key.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const post = (value: unknown) =>
  POST(new Request(url, { method: 'POST', headers, body: JSON.stringify(value) }));

async function read(id: string) {
  const response = await GET(new Request(`${url}?id=${id}`, { headers }));
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  return (await response.json()).record;
}

async function importRow(row: PayrollTransaction, status = 201) {
  const raw = Buffer.from(JSON.stringify(row));
  const response = await post({
    action: 'import',
    transaction: {
      payload: raw.toString('base64url'),
      signature: sign(null, raw, key.privateKey).toString('base64url'),
    },
  });
  expect(response.status).toBe(status);
  return response.json();
}

for (const driver of ['postgres', 'firestore'] as const) {
  describe(`payroll through mobile import and the scheduled briefing on ${driver}`, () => {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'binds settlement, notices and revisions to the same owner-visible records',
      async () => {
        const { executeTask, runBriefing, runDueSchedules } = await import('@assistant/core');
        const {
          agents,
          createPostgresApplicationChatPersistence,
          createPostgresConversationSearchRepository,
          createPostgresExecutionPersistence,
          createPostgresScheduleRepository,
          schedules,
        } = await import('@assistant/db');
        const { eq } = await import('drizzle-orm');
        const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
        const store = driver === 'firestore' ? emulatorStore(() => new Date()) : undefined;
        const db =
          sql?.db ??
          new Proxy({} as import('@assistant/db').Db, {
            get() {
              throw new Error('Unexpected PostgreSQL use on Firestore');
            },
          });
        fixture.db = sql?.db;
        fixture.store = store;
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-01T06:00:00.000Z'));
        try {
          let agentId: string;
          if (store) {
            agentId = randomUUID();
            await store.doc('agents', agentId).set({
              id: agentId,
              name: 'Synthetic owner',
              email: 'payroll@example.test',
              timezone: 'UTC',
            });
          } else {
            const [owner] = await db.select({ id: agents.id }).from(agents).limit(1);
            if (!owner) throw new Error('Missing disposable owner');
            agentId = owner.id;
            await db.update(agents).set({ timezone: 'UTC' }).where(eq(agents.id, agentId));
            await db.update(schedules).set({ enabled: false });
          }
          fixture.agentId = agentId;
          vi.stubEnv('PERSISTENCE_DRIVER', driver);
          vi.stubEnv('FIRESTORE_AGENT_ID', agentId);
          vi.stubEnv('AUTH_URL', 'http://localhost:3000');
          vi.stubEnv('K_SERVICE', undefined);
          resetConfigForTest();

          const unauthenticated = await POST(
            new Request(url, { method: 'POST', body: JSON.stringify({ action: 'disable' }) }),
          );
          expect(unauthenticated.status).toBe(401);
          const response = await post({
            action: 'configure',
            grant: {
              enabled: true,
              sourceId: 'fictional-gateway',
              accountId: 'fictional-account',
              originatorId: 'fictional-employer',
              publicKey,
            },
          });
          expect(response.status).toBe(200);
          const { audience } = await response.json();
          const row: PayrollTransaction = {
            version: 1,
            audience,
            sourceId: 'fictional-gateway',
            accountId: 'fictional-account',
            originatorId: 'fictional-employer',
            transactionId: 'pay-1',
            classification: 'payroll',
            direction: 'credit',
            status: 'settled',
            revision: 2,
            amountMinor: 125000,
            currency: 'USD',
            observedAt: '2026-12-01T07:00:00.000Z',
            postedAt: '2026-12-01T06:30:00.000Z',
          };
          vi.setSystemTime(new Date(row.observedAt));
          const { record: pending } = await importRow({
            ...row,
            revision: 1,
            status: 'pending',
            postedAt: null,
          });
          const { record: transfer } = await importRow({
            ...row,
            transactionId: 'transfer',
            classification: 'transfer',
          });
          const { record: reversed } = await importRow({ ...row, transactionId: 'returned' });
          await importRow({ ...row, transactionId: 'returned', revision: 3, status: 'reversed' });
          const { record: waiting } = await importRow({
            ...row,
            transactionId: 'waiting',
            status: 'pending',
            postedAt: null,
          });
          await importRow({ ...row, accountId: 'foreign-account' }, 400);
          await importRow({ ...row, audience: 'foreign-owner-grant' }, 400);
          const { record: settled } = await importRow(row);
          expect(settled.id).toBe(pending.id);
          expect((await importRow(row, 200)).status).toBe('replay');
          const { record: other } = await importRow({ ...row, transactionId: 'pay-2' });
          expect(other.id).not.toBe(settled.id);
          expect((await read(settled.id)).receipt).toBeNull();

          const persistence = store
            ? createFirestoreExecutionPersistence(store, agentId, space)
            : createPostgresExecutionPersistence(db);
          const scheduleRepo = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          const notifyOwner = vi.fn(async () => {
            throw new Error('Unexpected outbound payroll delivery');
          });
          const router = new Proxy(
            {},
            {
              get() {
                throw new Error('Unexpected payroll model use');
              },
            },
          ) as Parameters<typeof runBriefing>[0]['router'];

          async function due() {
            const existing = await scheduleRepo.getByName(agentId, DAILY_BRIEFING);
            if (!existing) {
              await scheduleRepo.ensure({
                agentId,
                name: DAILY_BRIEFING,
                enabled: true,
                cron: '45 7 * * *',
                nextRunAt: new Date(),
                taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
              });
            } else if (!existing.enabled && sql) {
              await db
                .update(schedules)
                .set({ enabled: true, nextRunAt: new Date() })
                .where(eq(schedules.id, existing.id));
            }
            const fired = await runDueSchedules(scheduleRepo, 'UTC', { now: new Date() });
            const saved = fired.find(({ schedule }) => schedule === DAILY_BRIEFING);
            if (!saved) throw new Error('Ordinary daily briefing did not fire');
            const task = await persistence.tasks.getTask(saved.taskId);
            if (!task) throw new Error('Scheduled briefing task not found');
            return task;
          }

          const run = (task: Awaited<ReturnType<typeof due>>) =>
            runBriefing(
              { db, persistence, router, notifyOwner },
              {
                agentId,
                taskId: task.id,
                trigger: task.trigger,
                now: new Date(),
              },
            );

          vi.setSystemTime(new Date('2026-12-01T07:45:00.000Z'));
          const first = await due();
          const execute = (taskId: string) =>
            executeTask(
              {
                db,
                persistence,
                router,
                notifyOwner,
                dispatcher: {
                  toolDefs: () => [],
                  resultIsUntrusted: () => false,
                  dispatch: async () => {
                    throw new Error('Payroll publication must not dispatch tools');
                  },
                  executeApproved: async () => {
                    throw new Error('Payroll publication must not execute tools');
                  },
                },
              },
              taskId,
            );
          const executed = await execute(first.id);
          expect(executed).toMatchObject({ outcome: 'done' });
          expect(await execute(first.id)).toMatchObject({ outcome: 'not_claimable' });
          await run(first);
          const firstRead = await read(settled.id);
          const otherRead = await read(other.id);
          expect(firstRead.receipt).toMatchObject({
            taskId: first.id,
            revision: 2,
            postedAt: row.postedAt,
          });
          expect(otherRead.receipt).toEqual(firstRead.receipt);
          const chat = store
            ? new FirestoreApplicationChatPersistence(store, agentId)
            : createPostgresApplicationChatPersistence(db);
          const page = await chat.listMessages(agentId, firstRead.receipt.conversationId);
          const notices = page?.messages.filter(({ id }) => id === firstRead.receipt.messageId);
          expect(notices).toHaveLength(1);
          expect(notices?.[0]?.text).toBe('');
          expect(notices?.[0]?.parts).toContainEqual({
            type: 'text',
            text: 'Paycheck posted on December 1, 2026.\nPaycheck posted on December 1, 2026.',
          });
          const ordinary = await chat.appendOwned(agentId, {
            conversationId: firstRead.receipt.conversationId,
            role: 'user',
            origin: 'owner',
            text: 'Ordinary fictional paycheck question.',
            parts: [],
          });
          const search = store
            ? new FirestoreConversationSearchRepository(store, space)
            : createPostgresConversationSearchRepository(db);
          expect(await search.text({ agentId, query: 'paycheck', limit: 5 })).toMatchObject([
            { messageId: ordinary?.id },
          ]);
          expect(matchesPayrollMessage(notices?.[0]?.parts, settled.id, 2)).toBe(true);
          expect(matchesPayrollMessage(notices?.[0]?.parts, other.id, 2)).toBe(true);
          expect(
            await chat.listMessages(randomUUID(), firstRead.receipt.conversationId),
          ).toBeNull();
          for (const id of [transfer.id, reversed.id, waiting.id])
            expect((await read(id)).receipt).toBeNull();

          await importRow({
            ...row,
            revision: 3,
            status: 'reversed',
            observedAt: new Date().toISOString(),
          });
          expect(await read(settled.id)).toMatchObject({
            revision: 3,
            status: 'reversed',
            receipt: firstRead.receipt,
          });
          expect((await importRow(row, 200)).status).toBe('stale');
          await run(first);
          expect((await read(settled.id)).receipt).toEqual(firstRead.receipt);

          vi.setSystemTime(new Date('2026-12-02T07:45:00.000Z'));
          const { record: afterWithdrawal } = await importRow({
            ...row,
            transactionId: 'withdrawal',
            observedAt: new Date().toISOString(),
            postedAt: '2026-12-02T07:30:00.000Z',
          });
          const queued = await due();
          expect((await post({ action: 'disable' })).status).toBe(200);
          expect(await execute(queued.id)).toMatchObject({ outcome: 'done' });
          expect((await read(afterWithdrawal.id)).receipt).toBeNull();
          expect(
            (await chat.listMessages(agentId, firstRead.receipt.conversationId))?.messages,
          ).toHaveLength((page?.messages.length ?? 0) + 1);
          expect(notifyOwner).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
          vi.unstubAllEnvs();
          resetConfigForTest();
          fixture.db = undefined;
          fixture.store = undefined;
          await Promise.all([sql?.close(), store && disposeStore(store)]);
        }
      },
      60_000,
    );
  });
}
