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
import { ofxGrant, ofxImportRequests } from '../../../packages/application/src/ofx-receipts.js';
import {
  fictionalOfxPending,
  fictionalOfxRow as ofxRow,
  fictionalOfxSelection as ofxSelection,
  fictionalOfxStatement as ofxStatement,
} from '../../../packages/application/src/ofx-receipts.test-fixture.js';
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

function submitRow(row: PayrollTransaction, signer = key.privateKey) {
  const raw = Buffer.from(JSON.stringify(row));
  return post({
    action: 'import',
    transaction: {
      payload: raw.toString('base64url'),
      signature: sign(null, raw, signer).toString('base64url'),
    },
  });
}

async function importRow(row: PayrollTransaction, status = 201) {
  const response = await submitRow(row);
  expect(response.status).toBe(status);
  return response.json();
}

// The web's payroll source reads Firestore only (PostgreSQL retirement 2b).
// The PostgreSQL branches left in this file go in stage 4.
const drivers: readonly ('postgres' | 'firestore')[] = ['firestore'];
for (const driver of drivers) {
  describe(`financial signals through signed owner import and the scheduled briefing on ${driver}`, () => {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'binds payroll and threshold charges to their private notice and current source record',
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
          const grant = {
            enabled: true,
            sourceId: 'fictional-gateway',
            accountId: 'fictional-account',
            originatorId: 'fictional-employer',
            publicKey,
          };
          const configure = (settings: object) => post({ action: 'configure', grant: settings });
          const payrollOnly = await configure(grant);
          expect(payrollOnly.status).toBe(200);
          const defaultSettings = await payrollOnly.json();
          expect(defaultSettings).not.toHaveProperty('chargeReview');
          const purchase = {
            classification: 'purchase',
            direction: 'debit',
            originatorId: 'fictional-merchant',
            amountMinor: 95000,
          } as const;
          vi.setSystemTime(new Date('2026-12-01T06:10:00.000Z'));
          await importRow(
            {
              ...purchase,
              version: 1,
              sourceId: grant.sourceId,
              accountId: grant.accountId,
              audience: defaultSettings.audience,
              transactionId: 'purchase-without-consent',
              status: 'pending',
              revision: 1,
              currency: 'USD',
              observedAt: new Date().toISOString(),
              postedAt: null,
            },
            400,
          );
          const chargeReview = { currency: 'USD', thresholdMinor: 50000 };
          const settings = { ...grant, chargeReview };
          const response = await configure(settings);
          expect(response.status).toBe(200);
          const saved = await response.json();
          expect(saved).toMatchObject({ chargeReview });
          expect(saved.audience).not.toBe(defaultSettings.audience);
          expect(await (await configure(settings)).json()).toEqual(saved);
          const { audience } = saved;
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

          const chargeRow: PayrollTransaction = { ...row, ...purchase, transactionId: 'charge-1' };
          const { record: authorizedCharge } = await importRow({
            ...chargeRow,
            revision: 1,
            status: 'pending',
            postedAt: null,
          });
          expect(authorizedCharge.receipt).toBeNull();
          const competingImports = await Promise.all([submitRow(chargeRow), submitRow(chargeRow)]);
          expect(competingImports.map(({ status }) => status).sort()).toEqual([200, 201]);
          const chargeResults = await Promise.all(competingImports.map((result) => result.json()));
          expect(chargeResults.map(({ status }) => status).sort()).toEqual(['replay', 'saved']);
          expect(chargeResults.map(({ record }) => record.id)).toEqual([
            authorizedCharge.id,
            authorizedCharge.id,
          ]);
          const { record: matchingCharge } = await importRow({
            ...chargeRow,
            transactionId: 'charge-2',
          });
          expect(matchingCharge.id).not.toBe(authorizedCharge.id);

          const quietCharges = [];
          for (const [transactionId, patch] of [
            ['at-threshold', { amountMinor: chargeReview.thresholdMinor }],
            ['in-another-currency', { currency: 'CAD' }],
            ['same-signed-account-transfer', { classification: 'transfer' }],
            ['refund-credit', { direction: 'credit' }],
            ['unclassified-debit', { classification: 'other' }],
            ['charge-still-pending', { status: 'pending', postedAt: null }],
          ] as const) {
            const { record } = await importRow({ ...chargeRow, transactionId, ...patch });
            quietCharges.push(record.id);
          }
          for (const transactionId of ['corrected-down', 'reversed-before-briefing']) {
            const original = { ...chargeRow, transactionId };
            const { record } = await importRow(original);
            await importRow({
              ...original,
              revision: 3,
              ...(transactionId === 'corrected-down'
                ? { amountMinor: 49999 }
                : { status: 'reversed' }),
            });
            quietCharges.push(record.id);
          }
          await importRow({ ...chargeRow, accountId: 'foreign-account' }, 400);
          expect(
            (await submitRow(chargeRow, generateKeyPairSync('ed25519').privateKey)).status,
          ).toBe(400);
          expect((await submitRow({ ...chargeRow, amountMinor: 95100 })).status).toBe(409);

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
          const { record: lateCharge } = await importRow({
            ...chargeRow,
            transactionId: 'arrived-after-run',
          });
          await Promise.all([run(first), run(first)]);
          expect((await read(lateCharge.id)).receipt).toBeNull();
          const firstRead = await read(settled.id);
          const otherRead = await read(other.id);
          expect(firstRead.receipt).toMatchObject({
            taskId: first.id,
            revision: 2,
            postedAt: row.postedAt,
          });
          expect(otherRead.receipt).toEqual(firstRead.receipt);
          const chargeRead = await read(authorizedCharge.id);
          const chargeReceipt = {
            ...firstRead.receipt,
            purchase: { amountMinor: 95000, currency: 'USD' },
          };
          expect(chargeRead).toMatchObject({
            revision: 2,
            status: 'settled',
            payrollCredit: false,
            receipt: chargeReceipt,
          });
          expect((await read(matchingCharge.id)).receipt).toEqual(chargeReceipt);
          for (const id of quietCharges) expect((await read(id)).receipt).toBeNull();
          const chat = store
            ? new FirestoreApplicationChatPersistence(store, agentId)
            : createPostgresApplicationChatPersistence(db);
          const page = await chat.listMessages(agentId, firstRead.receipt.conversationId);
          const notices = page?.messages.filter(({ id }) => id === firstRead.receipt.messageId);
          expect(notices).toHaveLength(1);
          expect(notices?.[0]?.text).toBe('');
          const parts = notices?.[0]?.parts;
          const visible = Array.isArray(parts) ? parts.find(({ type }) => type === 'text') : null;
          const text = visible?.text ?? '';
          expect(text.match(/Paycheck posted on December 1, 2026\./g)).toHaveLength(2);
          expect(
            text.match(
              /Charge above your review threshold: USD\s950\.00 posted on December 1, 2026\./g,
            ),
          ).toHaveLength(2);
          expect(text).not.toMatch(/fraud|security/i);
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
          expect(await search.text({ agentId, query: 'review threshold', limit: 5 })).toEqual([]);
          expect(matchesPayrollMessage(notices?.[0]?.parts, authorizedCharge.id, 2, true)).toBe(
            true,
          );
          expect(matchesPayrollMessage(notices?.[0]?.parts, matchingCharge.id, 2, true)).toBe(true);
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

          await importRow({
            ...chargeRow,
            revision: 3,
            amountMinor: 97000,
            observedAt: new Date().toISOString(),
          });
          expect(await read(authorizedCharge.id)).toMatchObject({
            revision: 3,
            purchase: { amountMinor: 97000, currency: 'USD' },
            receipt: chargeReceipt,
          });
          await importRow({
            ...chargeRow,
            revision: 4,
            status: 'reversed',
            observedAt: new Date().toISOString(),
          });
          expect(await read(authorizedCharge.id)).toMatchObject({
            revision: 4,
            status: 'reversed',
            receipt: chargeReceipt,
          });
          expect((await importRow(chargeRow, 200)).status).toBe('stale');

          vi.setSystemTime(new Date('2026-12-02T07:45:00.000Z'));
          const { record: afterWithdrawal } = await importRow({
            ...row,
            transactionId: 'withdrawal',
            observedAt: new Date().toISOString(),
            postedAt: '2026-12-02T07:30:00.000Z',
          });
          const afterWithdrawalCharge = {
            ...chargeRow,
            transactionId: 'charge-withdrawal',
            observedAt: new Date().toISOString(),
            postedAt: '2026-12-02T07:30:00.000Z',
          };
          const { record: withdrawnCharge } = await importRow(afterWithdrawalCharge);
          const queued = await due();
          expect((await post({ action: 'disable' })).status).toBe(200);
          expect(await execute(queued.id)).toMatchObject({ outcome: 'done' });
          expect((await read(afterWithdrawal.id)).receipt).toBeNull();
          expect((await read(withdrawnCharge.id)).receipt).toBeNull();
          expect((await read(lateCharge.id)).receipt).toBeNull();
          await importRow(afterWithdrawalCharge, 400);
          expect(
            (await chat.listMessages(agentId, firstRead.receipt.conversationId))?.messages,
          ).toHaveLength((page?.messages.length ?? 0) + 1);
          const ofxKey = generateKeyPairSync('ed25519').privateKey;
          const selectedGrant = ofxGrant(ofxSelection, ofxKey);
          const { audience: bankAudience } = await (await configure(selectedGrant)).json();
          const bankRequests = (files: string[], scope = bankAudience) =>
            ofxImportRequests(files, ofxSelection, ofxKey, scope, new Date());
          const bankImport = async (files: string[], scope = bankAudience) => {
            const results = [];
            for (const request of bankRequests(files, scope)) {
              const response = await post(request);
              expect([200, 201]).toContain(response.status);
              results.push(await response.json());
            }
            return results;
          };
          vi.setSystemTime(new Date('2026-12-03T05:45:00.000Z'));
          expect(await bankImport([ofxStatement([], fictionalOfxPending)])).toEqual([]);

          const incoming = ofxStatement([
            ofxRow('bank-pay'),
            ofxRow('bank-correction'),
            ofxRow('bank-return'),
            ofxRow('bank-pos', { type: 'POS', amount: '-710.20' }),
            ofxRow('bank-internal-transfer', { type: 'XFER' }),
            ofxRow('bank-unrelated-direct-deposit', { payeeId: 'OTHER' }),
          ]);
          const corrections = ofxStatement([
            ofxRow('bank-correction-replace', {
              amount: '1300.00',
              date: '20261203063500[0:GMT]',
              extra:
                '<CORRECTFITID>bank-correction</CORRECTFITID><CORRECTACTION>REPLACE</CORRECTACTION>',
            }),
            ofxRow('bank-return-delete', {
              amount: '0',
              extra:
                '<CORRECTFITID>bank-return</CORRECTFITID><CORRECTACTION>DELETE</CORRECTACTION>',
            }),
          ]);
          vi.setSystemTime(new Date('2026-12-03T07:45:00.000Z'));
          const [
            { record: bankPay },
            { record: bankCorrection },
            { record: bankReturn },
            { record: bankPos },
          ] = await bankImport([incoming]);
          const revisedBank = await bankImport([corrections, incoming, incoming]);
          expect(revisedBank.map(({ status }) => status)).toEqual([
            'replay',
            'saved',
            'saved',
            'replay',
          ]);
          expect(await read(bankCorrection.id)).toMatchObject({
            revision: 2,
            postedAt: '2026-12-03T06:35:00.000Z',
            receipt: null,
          });
          expect(await read(bankReturn.id)).toMatchObject({
            revision: 2,
            status: 'reversed',
            receipt: null,
          });
          const bankTask = await due();
          expect(await execute(bankTask.id)).toMatchObject({ outcome: 'done' });
          const bankSaved = await read(bankPay.id);
          const bankCorrectedSaved = await read(bankCorrection.id);
          const bankChargeSaved = await read(bankPos.id);
          expect(bankSaved.receipt).toMatchObject({ taskId: bankTask.id, revision: 1 });
          expect(bankCorrectedSaved.receipt).toMatchObject({
            messageId: bankSaved.receipt.messageId,
            revision: 2,
            postedAt: '2026-12-03T06:35:00.000Z',
          });
          expect(bankChargeSaved.receipt).toMatchObject({
            messageId: bankSaved.receipt.messageId,
            purchase: { currency: 'USD', amountMinor: 71020 },
          });
          expect((await read(bankReturn.id)).receipt).toBeNull();
          const bankMessage = (
            await chat.listMessages(agentId, bankSaved.receipt.conversationId)
          )?.messages.find(({ id }) => id === bankSaved.receipt.messageId);
          expect(bankMessage?.text).toBe('');
          expect(matchesPayrollMessage(bankMessage?.parts, bankPay.id, 1)).toBe(true);
          expect(matchesPayrollMessage(bankMessage?.parts, bankCorrection.id, 2)).toBe(true);
          expect(matchesPayrollMessage(bankMessage?.parts, bankPos.id, 1, true)).toBe(true);

          const lateReturn = ofxStatement([
            ofxRow('bank-pay-delete', {
              amount: '0',
              extra: '<CORRECTFITID>bank-pay</CORRECTFITID><CORRECTACTION>DELETE</CORRECTACTION>',
            }),
          ]);
          await bankImport([incoming, lateReturn, corrections]);
          expect(await read(bankPay.id)).toMatchObject({
            revision: 2,
            status: 'reversed',
            receipt: bankSaved.receipt,
          });
          const [formerGrantRequest] = bankRequests([incoming]);
          expect((await post({ action: 'disable' })).status).toBe(200);
          expect((await post(formerGrantRequest)).status).toBe(400);
          const { audience: reconnect } = await (await configure(selectedGrant)).json();
          expect(reconnect).not.toBe(bankAudience);
          expect((await post(formerGrantRequest)).status).toBe(400);
          vi.setSystemTime(new Date('2026-12-04T07:45:00.000Z'));
          const subsequent = ofxStatement([
            ofxRow('bank-pay-new', { date: '20261204063000[0:GMT]' }),
          ]);
          const reconnected = await bankImport(
            [incoming, corrections, lateReturn, subsequent],
            reconnect,
          );
          const newPay = reconnected.at(-1)?.record;
          expect(newPay.id).not.toBe(bankPay.id);
          const reconnectedTask = await due();
          expect(await execute(reconnectedTask.id)).toMatchObject({ outcome: 'done' });
          const newSaved = await read(newPay.id);
          expect(newSaved.receipt).toMatchObject({ taskId: reconnectedTask.id, revision: 1 });
          expect((await read(bankPay.id)).receipt).toEqual(bankSaved.receipt);
          expect((await read(bankReturn.id)).receipt).toBeNull();
          const afterReconnect = await chat.listMessages(agentId, newSaved.receipt.conversationId);
          const newMessage = afterReconnect?.messages.find(
            ({ id }) => id === newSaved.receipt.messageId,
          );
          expect(matchesPayrollMessage(newMessage?.parts, newPay.id, 1)).toBe(true);
          expect(matchesPayrollMessage(newMessage?.parts, bankPay.id, 2)).toBe(false);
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
