import { randomUUID } from 'node:crypto';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { executeTask, getAgent } from '@assistant/core';
import {
  agents,
  createDb,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresSignalRepository,
  type Db,
  maintenanceCursors,
  proactiveMoments,
  readPostgresRenewalSource,
  schedules,
  tasks,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSignalRepository,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
  readFirestoreRenewalSource,
} from '@assistant/firestore';
import { googleModule, installModules, type OwnerNotifier } from '@assistant/modules';
import {
  embeddingModelId,
  PROACTIVE_AWARENESS_SCHEDULE,
  RENEWAL_DIGEST_MESSAGE_PART,
  RENEWAL_DIGEST_SCHEDULE,
  renewalDigestMomentKey,
  renewalMomentKey,
  WEEKLY_RECONNECT_SCHEDULE,
} from '@assistant/persistence';
import { ToolRegistry } from '@assistant/tools/registry';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import type { AgentDeps } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { runFirestoreSweep } from './firestore-sweep.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { runPostgresSweep } from './postgres-sweep.js';
import { renewalReplay, renewalReplayCase } from './proactive-replay-cases.js';
import { type ReplayTick, scoreReplayCase, writeReplayEvidence } from './proactive-replay-score.js';

const space = { provider: 'synthetic', model: 'renewal-sweep', dimensions: 1536, revision: '1' };
const timeZone = 'America/Los_Angeles';
const issuer = 'subscriptions@example.test';

function hasDigestPart(parts: unknown): boolean {
  return Array.isArray(parts) && parts.some((part) => part?.type === RENEWAL_DIGEST_MESSAGE_PART);
}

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

describe('monthly renewal digest through the scheduler', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `sweeps due slots and respects stored opt-in on ${driver}`,
      async () => {
        let now = new Date('2026-10-31T17:00:00Z');
        const clock = () => now;
        const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
        const store = driver === 'firestore' ? emulatorStore(clock) : undefined;
        let db = sql?.db ?? forbidden<Db>('PostgreSQL');
        try {
          if (sql) {
            // PostgreSQL's due-task query and lease use the server clock. Override
            // only this disposable pool's clock functions, leaving task rows intact.
            await sql.db.$client.unsafe(`
              CREATE SCHEMA h1_replay_clock;
              CREATE TABLE h1_replay_clock.instant (value timestamptz NOT NULL);
              CREATE FUNCTION h1_replay_clock.now() RETURNS timestamptz
                LANGUAGE sql STABLE AS 'SELECT value FROM h1_replay_clock.instant';
              CREATE FUNCTION h1_replay_clock.clock_timestamp() RETURNS timestamptz
                LANGUAGE sql STABLE AS 'SELECT value FROM h1_replay_clock.instant';
            `);
            await sql.db
              .$client`INSERT INTO h1_replay_clock.instant VALUES (${now.toISOString()}::timestamptz)`;
            const clockedUrl = new URL(sql.databaseUrl);
            clockedUrl.searchParams.set('search_path', 'h1_replay_clock,pg_catalog,public');
            db = createDb(clockedUrl.toString());
          }
          const agentId = sql ? (await getAgent(db)).id : randomUUID();
          const ownerEmail = 'synthetic-owner@example.test';
          if (store) {
            await store.doc('agents', agentId).set({
              id: agentId,
              name: 'Synthetic owner',
              email: ownerEmail,
              timezone: timeZone,
            });
            await seedBudget(store);
            await store
              .doc('modelRoles', 'embed')
              .set({ role: 'embed', primaryModel: embeddingModelId(space) });
          } else {
            await db.update(agents).set({ timezone: timeZone }).where(eq(agents.id, agentId));
            await db.update(schedules).set({ enabled: false });
          }

          resetConfigForTest();
          const config = loadConfig({
            PERSISTENCE_DRIVER: driver,
            FIRESTORE_AGENT_ID: agentId,
            FIRESTORE_EMBEDDING_SPACE: JSON.stringify(space),
            ASSISTANT_MODULES: 'google',
            GMAIL_SYNC_ENABLED: 'true',
            EMAIL_INGEST_MODE: 'direct',
            GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client',
            GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
            BOT_GOOGLE_REFRESH_TOKEN: 'synthetic-disabled-egress',
          });
          const scheduleRepo = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          const persistence = store
            ? createFirestoreExecutionPersistence(store, agentId, space)
            : {
                ...createPostgresExecutionPersistence(db),
                emailSync: createPostgresEmailSyncRepository(db, agentId),
              };
          const registry = new ToolRegistry();
          const embed = vi.fn(async (texts: string[]) =>
            texts.map(() => Array.from({ length: 1536 }, () => 1)),
          );
          const router = {
            embed,
            embeddingSpace: async () => space,
          } as unknown as AgentDeps['router'];
          const workspace = forbidden<AgentDeps['workspace']>('workspace');
          const notify = vi.fn(async () => {
            throw new Error('Unexpected outward notification');
          });
          const outOfBandNotifier: OwnerNotifier = { notifyOwner: notify, notifyApprovals: notify };
          const modules = installModules([googleModule], {
            config,
            db,
            registry,
            router,
            workspace,
            persistence,
            workspacePrefix: 'test',
            workspaceRoot: '/tmp/test',
            repoRoot: '/tmp/test',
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
            // Only the platform sweep runs. Mail ingress is driven explicitly by the fixture.
            modules: { ...modules, sweepSteps: [] },
            outOfBandNotifier,
          };
          async function sweep() {
            const report = store
              ? await runFirestoreSweep(deps, { clock })
              : await runPostgresSweep(deps, { clock });
            if ('ready' in report) {
              if (!report.ready) throw new Error(report.error);
              return report.report.schedulesFired;
            }
            expect(report.failedSteps).toEqual([]);
            return report.schedulesFired;
          }

          async function admit(reference: string, evidence: string) {
            const id = randomUUID();
            const body = `Subscription ID: ${reference}.\n${evidence}`;
            const fixtureClient = {
              configured: () => true,
              api: async (path: string) => {
                expect(path).toContain(`/messages/${id}?`);
                return {
                  id,
                  threadId: id,
                  internalDate: String(now.getTime()),
                  labelIds: ['INBOX'],
                  payload: {
                    headers: [
                      { name: 'From', value: issuer },
                      { name: 'Subject', value: 'Subscription update' },
                      {
                        name: 'Authentication-Results',
                        value: 'mx.google.com; dmarc=pass header.from=example.test',
                      },
                    ],
                    mimeType: 'text/plain',
                    body: { data: Buffer.from(body).toString('base64url') },
                  },
                };
              },
            };
            const scoring = async () => ({
              ok: true,
              object: {
                category: 'other',
                importance: 3,
                actionable: false,
                dates: [],
                reason: 'Synthetic classification',
              },
            });
            const emailDeps = {
              config,
              persistence,
              googleClient: fixtureClient,
              durableEmailObservers: [
                {
                  identity: {
                    key: 'google.direct-email-routing',
                    version: 1,
                    workClass: 'idempotent_db',
                  },
                },
              ],
              router: { object: scoring },
              workspace,
              notifyOwner: notify,
              observeInboundEmail: notify,
              operationalReady: async () => true,
            } as unknown as EmailSyncDeps;
            expect(
              await processMessage(
                emailDeps,
                agentId,
                ownerEmail,
                new Map([[issuer, 'known']]),
                id,
              ),
            ).toBe('triaged');
            return id;
          }

          expect(await sweep()).toBe(0);
          // The causal fixture advances over weeks between monthly sweeps.
          // Opt out of unrelated cadences while retaining the real renewal scheduler.
          for (const name of [PROACTIVE_AWARENESS_SCHEDULE.name, WEEKLY_RECONNECT_SCHEDULE.name]) {
            const unrelated = await scheduleRepo.getByName(agentId, name);
            if (unrelated)
              expect(await scheduleRepo.setOwnerEnabled(agentId, unrelated.id, false)).toBe(true);
          }
          const optIn = await scheduleRepo.getByName(agentId, RENEWAL_DIGEST_SCHEDULE.name);
          expect(optIn).toMatchObject({ enabled: false, nextRunAt: null });
          if (!optIn) throw new Error('Renewal opt-in missing');
          const enable = (enabled: boolean) =>
            scheduleRepo.setOwnerEnabled(agentId, optIn.id, enabled);
          await admit('SYN-DEFAULT-OFF', 'Renewal date: 2026-11-21.');
          expect(await sweepAt('2026-11-01T17:00:00Z')).toBe(0);
          const disabledMessages = await readDigest();
          expect(disabledMessages).toEqual([]);
          expect(await scheduleRepo.getByName(agentId, optIn.name)).toMatchObject({
            enabled: false,
          });
          const offTick = quietTick(
            'default-off monthly slot',
            'schedule disabled',
            disabledMessages.length,
          );
          const signalReader = store
            ? createFirestoreSignalRepository(store)
            : createPostgresSignalRepository(db);
          expect(await signalReader.list({ agentId, kind: 'renewal', asOf: now })).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ subscriptionReference: 'SYN-DEFAULT-OFF' }),
            ]),
          );

          expect(await enable(true)).toBe(true);
          expect(await sweepAt('2026-11-30T17:00:00Z')).toBe(0);
          const nextRun = async () =>
            (await scheduleRepo.getByName(agentId, optIn.name))?.nextRunAt?.toISOString();
          expect(await nextRun()).toBe(renewalReplay.slot);

          async function sweepAt(date: string) {
            now = new Date(date);
            if (sql)
              await db.$client`UPDATE h1_replay_clock.instant SET value = ${now.toISOString()}::timestamptz`;
            // Fixture time jumps omit routine sweeps. Clear their heartbeat so
            // this run does not simulate an unrelated scheduler outage.
            const heartbeat = 'scheduler-sweep-heartbeat-v1';
            if (store) await store.doc('maintenanceCursors', heartbeat).delete();
            else await db.delete(maintenanceCursors).where(eq(maintenanceCursors.name, heartbeat));
            return sweep();
          }

          async function runSlot(date: string) {
            expect(await sweepAt(date)).toBe(1);
            const externalEventId = `schedule:${optIn?.id}:${now.toISOString()}`;
            const matches = store
              ? (
                  await store
                    .collection('tasks')
                    .where('externalEventId', '==', externalEventId)
                    .get()
                ).docs.map((doc) => ({ id: doc.get('id') }))
              : await db.select().from(tasks).where(eq(tasks.externalEventId, externalEventId));
            expect(matches).toHaveLength(1);
            const id = matches[0]?.id;
            if (typeof id !== 'string') throw new Error('Scheduled task missing');
            return id;
          }

          async function readDigest() {
            const chat = store
              ? new FirestoreApplicationChatPersistence(store, agentId)
              : createPostgresApplicationChatPersistence(db);
            const list = await chat.listConversations(agentId, { archived: false });
            const notifications = list.conversations.find(({ title }) => title === 'Notifications');
            if (!notifications) return [];
            const page = await chat.listMessages(agentId, notifications.id);
            return (
              page?.messages.filter(
                ({ parts, text }) =>
                  hasDigestPart(parts) || text?.startsWith('**Upcoming renewal**'),
              ) ?? []
            );
          }

          function quietTick(name: string, reason: string, ownerNotices: number): ReplayTick {
            return {
              name,
              elapsedMinutes: (+now - +new Date(renewalReplay.slot)) / 60_000,
              candidates: null,
              selected: null,
              reason,
              moments: [],
              ownerNotices,
              pushSinkCalls: 0,
              pushAcknowledged: false,
            };
          }

          const link = (id: string) => `https://mail.google.com/mail/u/0/#all/${id}`;
          const domainRef = 'SYN-DOMAIN-S15';
          const storageRef = 'SYN-STORAGE-S15';
          const domainMail = await admit(
            domainRef,
            'Your annual renewal price will increase from USD 12.00 to USD 15.00.',
          );
          const storageMail = await admit(storageRef, 'Renewal date: 2026-12-30.');
          const sourceFor = async (providerId: string) => {
            const ingest = await persistence.emailSync?.ingestRecord(`gmail:${providerId}`);
            if (!ingest?.admittedSourceId) return null;
            return store
              ? readFirestoreRenewalSource(store, agentId, ingest.admittedSourceId)
              : readPostgresRenewalSource(db, agentId, ingest.admittedSourceId);
          };
          const [domainSource, storageSource] = await Promise.all([
            sourceFor(domainMail),
            sourceFor(storageMail),
          ]);
          expect(domainSource).toMatchObject({ agentId, issuer, providerMessageId: domainMail });
          expect(storageSource).toMatchObject({ agentId, issuer, providerMessageId: storageMail });

          const first = await runSlot(renewalReplay.slot);
          const enabledAtRun =
            (await scheduleRepo.getByName(agentId, optIn.name))?.enabled === true;
          const activeSignals = await signalReader.list({ agentId, kind: 'renewal', asOf: now });
          const ledger = async () =>
            store
              ? (
                  await store.collection('proactiveMoments').where('kind', '==', 'renewal').get()
                ).docs.map((doc) => ({
                  key: doc.get('momentKey') as string,
                  summary: doc.get('summary') as string,
                  at: doc.get('deliveredAt').toDate() as Date,
                  pinged: doc.get('pinged') as boolean,
                }))
              : (
                  await db
                    .select()
                    .from(proactiveMoments)
                    .where(eq(proactiveMoments.kind, 'renewal'))
                ).map(({ momentKey, deliveredAt, pinged, summary }) => ({
                  key: momentKey,
                  summary,
                  at: deliveredAt,
                  pinged,
                }));
          expect(await ledger()).toEqual([]);
          const initial = await executeTask(executorDeps(deps, clock), first);
          const parked = await persistence.tasks.getTask(first);
          const retryAt =
            parked?.status === 'sleeping' ? (parked.runAfter?.toISOString() ?? null) : null;
          const firstMessages = await readDigest();
          const firstReceipts = await ledger();
          let result = initial;
          let resumedTaskId: string | null = null;
          if (retryAt) {
            expect((await persistence.tasks.findDueTasks(50)).some(({ id }) => id === first)).toBe(
              false,
            );
            expect(await sweepAt(retryAt)).toBe(0);
            const due = (await persistence.tasks.findDueTasks(50)).find(({ id }) => id === first);
            if (!due) throw new Error('A persisted monthly retry did not become due');
            expect(due).toMatchObject({
              id: first,
              status: 'sleeping',
              runAfter: parked?.runAfter,
            });
            resumedTaskId = due.id;
            result = await executeTask(executorDeps(deps, clock), due.id, due.queueGeneration);
          }
          expect(await persistence.tasks.getTask(first)).toMatchObject({
            id: first,
            status: 'done',
          });
          const saved = await readDigest();
          const receipts = await ledger();
          const storageSignal = activeSignals.find(
            (signal) =>
              signal.kind === 'renewal' &&
              signal.renewalDate === '2026-12-30' &&
              signal.sourceRefs[0]?.id === storageSource?.id,
          );
          const groupedKey = renewalDigestMomentKey(timeZone, new Date(renewalReplay.slot));
          const findReceipt = (itemKey: string) =>
            receipts.find(({ key, pinged, summary }) => {
              if (pinged) return false;
              if (key === itemKey) return true;
              const prefix = 'renewal-items:v1:';
              if (key !== groupedKey || !summary?.startsWith(prefix)) return false;
              const keys: unknown = JSON.parse(summary.slice(prefix.length));
              return Array.isArray(keys) && keys.includes(itemKey);
            });
          const storageReceipt =
            storageSignal?.kind === 'renewal' && storageSource
              ? findReceipt(
                  renewalMomentKey(agentId, {
                    issuer,
                    subscriptionReference: storageRef,
                    renewalDate: '2026-12-30',
                    signalId: storageSignal.id,
                    sourceId: storageSource.id,
                    providerMessageId: storageMail,
                    revision: '',
                  }),
                )
              : undefined;
          const domainSignal = activeSignals.find(
            (signal) =>
              signal.kind === 'renewal' &&
              signal.renewalDate === null &&
              signal.sourceRefs[0]?.id === domainSource?.id,
          );
          const domainReceipt =
            domainSignal && domainSource
              ? findReceipt(
                  renewalMomentKey(agentId, {
                    issuer,
                    subscriptionReference: domainRef,
                    renewalDate: null,
                    priceChange: {
                      effectiveDate: null,
                      previousAmountMinor: 1200,
                      newAmountMinor: 1500,
                      currency: 'USD',
                      cadence: 'year',
                    },
                    signalId: domainSignal.id,
                    sourceId: domainSource.id,
                    providerMessageId: domainMail,
                    revision: '',
                  }),
                )
              : undefined;
          const current = saved.filter(({ taskId }) => taskId === first);
          expect(current).toHaveLength(saved.length);
          const physicalIds = current.map(({ id }) => id);
          const evidenceFor = (
            name: string,
            mail: string,
            reference: string,
            canonical: Awaited<ReturnType<typeof sourceFor>>,
            matchesFact: (text: string) => boolean,
            signalId: string | undefined,
            receipt: ReturnType<typeof findReceipt>,
          ): ReplayTick => {
            const attributed = current.filter(
              ({ text }) => text?.includes(reference) || text?.includes(link(mail)),
            );
            return {
              ...quietTick(name, result.detail ?? 'monthly slot executed', attributed.length),
              selected: attributed.length ? 'renewal' : null,
              monthlyDigest: {
                messageIds: attributed.map(({ id }) => id),
                signals: attributed.map(({ parts, createdAt, text }) => ({
                  kind: 'renewal',
                  exactSource:
                    canonical?.providerMessageId === mail &&
                    !!text?.includes(link(mail)) &&
                    !!receipt &&
                    +receipt.at === +createdAt &&
                    (receipt.key !== groupedKey ||
                      (Array.isArray(parts) &&
                        parts.some(
                          (part) =>
                            part?.type === RENEWAL_DIGEST_MESSAGE_PART &&
                            Array.isArray(part.data?.items) &&
                            part.data.items.some(
                              (item: Record<string, unknown>) =>
                                item.signalId === signalId &&
                                item.sourceId === canonical.id &&
                                typeof item.revision === 'string' &&
                                /^[a-f0-9]{64}$/u.test(item.revision),
                            ),
                        ))),
                  elapsedMinutes: (+createdAt - +new Date(renewalReplay.slot)) / 60_000,
                  durableCard: hasDigestPart(parts),
                  groundedCard: !!text?.includes(reference) && matchesFact(text),
                })),
              },
            };
          };
          const domain = evidenceFor(
            renewalReplay.domain,
            domainMail,
            domainRef,
            domainSource,
            (text) =>
              text.includes('Stated price change: $12.00 USD to $15.00 USD per year') &&
              text.includes('Effective date not stated.'),
            domainSignal?.id,
            domainReceipt,
          );
          const storage = evidenceFor(
            renewalReplay.storage,
            storageMail,
            storageRef,
            storageSource,
            (text) => text.includes('December 30, 2026'),
            storageSignal?.id,
            storageReceipt,
          );
          const foundIds = new Set([
            ...(domain.monthlyDigest?.messageIds ?? []),
            ...(storage.monthlyDigest?.messageIds ?? []),
          ]);
          const unmatched = physicalIds.filter((id) => !foundIds.has(id));

          expect(await sweep()).toBe(0);
          const repeat = await executeTask(executorDeps(deps, clock), first);
          const repeated = await readDigest();
          const repeatedReceipts = await ledger();
          const repeats = repeated.filter(({ id }) => !physicalIds.includes(id));
          const repeatTick = quietTick(
            'repeat monthly slot',
            repeat.outcome === 'not_claimable' ? 'already executed' : repeat.outcome,
            repeats.length,
          );
          const nextMonthlySlot = await nextRun();

          const nextMail = await admit('SYN-JAN-01', 'Renewal date: 2027-01-21.');
          const next = await runSlot('2027-01-01T17:00:00.000Z');
          await executeTask(executorDeps(deps, clock), next);
          const beforeWithdrawal = await readDigest();
          const receiptsBeforeWithdrawal = await ledger();
          expect(beforeWithdrawal.some(({ text }) => text?.includes(link(nextMail)))).toBe(true);

          const revokedMail = await admit('SYN-FEB-01', 'Renewal date: 2027-02-19.');
          const revoked = await runSlot('2027-02-01T17:00:00.000Z');
          const withdrawalSourceEligible = (
            await signalReader.list({ agentId, kind: 'renewal', asOf: now })
          ).some(
            (signal) => signal.kind === 'renewal' && signal.subscriptionReference === 'SYN-FEB-01',
          );
          expect(await nextRun()).toBe('2027-03-01T17:00:00.000Z');
          expect(await enable(false)).toBe(true);
          expect(await scheduleRepo.getByName(agentId, optIn.name)).toMatchObject({
            enabled: false,
          });
          const withdrawal = await executeTask(executorDeps(deps, clock), revoked);
          const afterWithdrawal = await readDigest();
          const receiptsAfterWithdrawal = await ledger();
          const withdrawals = afterWithdrawal.filter(
            ({ id }) => !beforeWithdrawal.some((msg) => msg.id === id),
          );
          expect(afterWithdrawal.some(({ text }) => text?.includes(link(revokedMail)))).toBe(false);
          const withdrawalTick = quietTick(
            'withdrawal after queue',
            withdrawal.detail === 'Renewal digest quiet (permission unavailable)'
              ? 'permission unavailable'
              : (withdrawal.detail ?? withdrawal.outcome),
            withdrawals.length,
          );

          writeReplayEvidence(
            driver,
            [
              scoreReplayCase(
                renewalReplayCase,
                [
                  offTick,
                  domain,
                  storage,
                  repeatTick,
                  withdrawalTick,
                  ...(unmatched.length
                    ? [
                        {
                          ...quietTick(
                            'unattributed digest message',
                            'unexpected source',
                            unmatched.length,
                          ),
                          monthlyDigest: { messageIds: unmatched, signals: [] },
                        },
                      ]
                    : []),
                ],
                {
                  domainAdmitted: domainSource?.providerMessageId === domainMail,
                  domainMail,
                  domainCanonicalSource: domainSource?.id ?? null,
                  storageMail,
                  storageCanonicalSource: storageSource?.id ?? null,
                  storageReceiptKey: storageReceipt?.key ?? null,
                  storageAdmitted: storageSource?.providerMessageId === storageMail,
                  domainSignalProjected: domainSignal !== undefined,
                  domainReceiptKey: domainReceipt?.key ?? null,
                  domainReceiptAt: domainReceipt?.at.toISOString() ?? null,
                  domainReceiptBound:
                    !!domainReceipt &&
                    current.some(
                      ({ createdAt, text }) =>
                        +createdAt === +domainReceipt.at && !!text?.includes(link(domainMail)),
                    ),
                  storageReceiptAt: storageReceipt?.at.toISOString() ?? null,
                  retryAt,
                  resumedTaskId,
                  initialOutcome: initial.outcome,
                  resumedSameTask: resumedTaskId === first,
                  retryPreservedIfSleeping:
                    initial.outcome !== 'sleeping' || resumedTaskId === first,
                  ledgerReadback: JSON.stringify(receipts),
                  firstAttemptMessageCount: firstMessages.length,
                  firstAttemptReceiptCount: firstReceipts.length,
                  firstAttemptReceiptKey: firstReceipts[0]?.key ?? null,
                  storageSignalBound: storageSignal !== undefined,
                  storageReceiptBound:
                    !!storageReceipt &&
                    current.some(
                      ({ createdAt, text }) =>
                        +createdAt === +storageReceipt.at && !!text?.includes(link(storageMail)),
                    ),
                  physicalRenewalReceipts: receipts.length,
                  notificationCalls: notify.mock.calls.length,
                  enabledAtRun,
                  nextMonthlySlot: nextMonthlySlot ?? null,
                  repeatReceiptDelta: repeatedReceipts.length - receipts.length,
                  withdrawalReceiptDelta:
                    receiptsAfterWithdrawal.length - receiptsBeforeWithdrawal.length,
                  repeatTaskClaimed: repeat.outcome !== 'not_claimable',
                  withdrawalSourceEligible,
                  physicalDigestMessages: physicalIds.length,
                  monthlyTaskId: first,
                  monthlySlot: renewalReplay.slot,
                },
              ),
            ],
            'renewal',
          );
          expect(repeatTick).toMatchObject({ ownerNotices: 0, reason: 'already executed' });
          expect(withdrawalTick).toMatchObject({
            ownerNotices: 0,
            reason: 'permission unavailable',
          });
          expect(notify).not.toHaveBeenCalled();
          expect(
            embed.mock.calls
              .flatMap(([texts]) => texts)
              .some((text) => text.startsWith('**Upcoming renewal**')),
          ).toBe(false);
        } finally {
          resetConfigForTest();
          if (sql && db !== sql.db) await db.$client.end();
          await Promise.all([sql?.close(), store && disposeStore(store)]);
        }
      },
      120_000,
    );
  }
});
