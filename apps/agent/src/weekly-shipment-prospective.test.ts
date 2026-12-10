import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadConfig } from '@assistant/config';
import { type ExecutorDeps, executeTask, readPostgresShipmentAuditSource } from '@assistant/core';
import {
  agents,
  createDb,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresWeeklySignalAudit,
  createPostgresWeeklySignalCollection,
  emailIngest,
  schedules,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreWeeklySignalAudit,
  createFirestoreWeeklySignalCollection,
  FirestoreBriefingRepository,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import {
  DAILY_BRIEFING,
  deliveryShipmentIdentity,
  notificationLeg,
  WEEKLY_SHIPMENT_AUDIT,
  WEEKLY_SHIPMENT_SOURCE,
  weeklyAuditHash,
  weeklyCollectorDefinition,
} from '@assistant/persistence';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { runScheduleBatch } from '../../../packages/core/src/workflow/schedule-runner.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { assertAllocatedTestTargetMarker } from '../../../scripts/test-target.js';
import { prospectiveSettingsBrowser } from './weekly-signal-prospective-browser.fixture.js';

const fixtureSender = 'dispatch@example.test';
const ownerEmail = 'shipment-owner@example.test';
const zone = 'America/Los_Angeles';
const space = { provider: 'synthetic', model: 'shipment-audit', dimensions: 1536, revision: '1' };
const collector = weeklyCollectorDefinition('shipment');

describe('weekly shipment audit', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `files the authorized shipment week from ordinary deliveries on ${driver}`,
      { timeout: 1_200_000 },
      async () => {
        let clock = new Date('2026-10-24T19:00:00Z');
        const fs = driver === 'firestore' ? emulatorStore(() => clock) : undefined;
        const target = fs
          ? null
          : assertAllocatedTestTargetMarker({
              databaseUrl: process.env.DATABASE_URL,
              testDatabaseUrl: process.env.TEST_DATABASE_URL,
              token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
            });
        const db = target ? createDb(target.databaseUrl) : (undefined as never);
        let browser: Awaited<ReturnType<typeof prospectiveSettingsBrowser>> | undefined;
        const output = process.env.H2_PROSPECTIVE_PROOF_DIR;
        const agentId = fs ? randomUUID() : (await db.select().from(agents).limit(1))[0]?.id;
        if (!agentId) throw new Error('Expected the disposable installation owner');
        const owner = {
          id: agentId,
          email: ownerEmail,
          timezone: zone,
          name: 'Synthetic Owner',
          locale: 'en-US',
          signature: 'Synthetic',
          createdAt: clock,
          updatedAt: clock,
        };
        try {
          if (fs) await fs.doc('agents', agentId).set(owner);
          else {
            await db.update(agents).set(owner).where(eq(agents.id, agentId));
            await db
              .update(schedules)
              .set({ enabled: false })
              .where(eq(schedules.agentId, agentId));
          }
          const scheduleStore = fs
            ? new FirestoreScheduleRepository(fs)
            : createPostgresScheduleRepository(db);
          const collection = fs
            ? createFirestoreWeeklySignalCollection(fs, 'shipment')
            : createPostgresWeeklySignalCollection(db, 'shipment');
          const reportStore = fs
            ? createFirestoreWeeklySignalAudit(fs)
            : createPostgresWeeklySignalAudit(db);
          const briefingOptions = {
            agentId,
            name: DAILY_BRIEFING,
            cron: '45 7 * * *',
            nextRunAt: new Date('2026-10-26T14:45:00Z'),
            taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
          };
          const briefing = await scheduleStore.ensure(briefingOptions);
          if (!fs)
            await db
              .update(schedules)
              .set({
                enabled: true,
                cron: briefingOptions.cron,
                nextRunAt: briefingOptions.nextRunAt,
                taskTemplate: briefingOptions.taskTemplate,
              })
              .where(eq(schedules.id, briefing.id));
          await scheduleStore.ensure({
            agentId,
            ...collector,
            nextRunAt: clock,
            taskTemplate: { type: 'scheduled', job: collector.job },
          });
          const persistent = () =>
            fs
              ? createFirestoreExecutionPersistence(fs, agentId, space)
              : {
                  ...createPostgresExecutionPersistence(db),
                  emailSync: createPostgresEmailSyncRepository(db, agentId),
                };
          const runtimePersistence = persistent();
          let sourceReads = 0;
          let heldPhone = 0;
          const worker = (): ExecutorDeps => ({
            db,
            persistence: persistent(),
            router: {} as ExecutorDeps['router'],
            dispatcher: { toolDefs: () => [] } as unknown as ExecutorDeps['dispatcher'],
            notifyOwner: async () => {
              heldPhone++;
              return notificationLeg('push', 'held', 'quiet-hours');
            },
            weeklyShipmentRuntime: {
              family: 'shipment',
              accountKey: WEEKLY_SHIPMENT_SOURCE,
              now: () => clock,
              pulseSchedule: async () => null,
              collection,
              shipmentSource: (id, day, now) => {
                sourceReads++;
                return fs
                  ? new FirestoreBriefingRepository(fs).shipmentAuditSource(id, now, day)
                  : readPostgresShipmentAuditSource(db, id, now, day);
              },
            },
          });
          let activeWorker = worker();
          const executeAt = async (taskId: string) => {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(clock);
            try {
              return await executeTask(activeWorker, taskId);
            } finally {
              vi.useRealTimers();
            }
          };
          const sweep = (at: string) => {
            clock = new Date(at);
            return runScheduleBatch(scheduleStore, zone, { now: clock });
          };
          const collect = async (at: string) => {
            await sweep(new Date(Date.parse(at) - 20 * 60_000).toISOString());
            for (const task of await sweep(at)) {
              if (task.schedule !== collector.name) continue;
              const result = await executeAt(task.taskId);
              expect(result.outcome, result.detail).toBe('done');
            }
          };
          for (const task of await sweep(clock.toISOString()))
            if (task.schedule === collector.name) await executeAt(task.taskId);
          expect(sourceReads).toBe(0);
          expect(
            await collection.change(
              agentId,
              null,
              {
                family: 'shipment',
                revision: randomUUID(),
                accountId: WEEKLY_SHIPMENT_SOURCE,
                calendarId: WEEKLY_SHIPMENT_SOURCE,
                briefingScheduleId: briefing.id,
                timeZone: zone,
                enrolledAt: clock.toISOString(),
              },
              clock,
            ),
          ).toBe(true);
          const mail = new Map<string, { thread: string; body: string; at: Date }>();
          const provider = async (path: string) => {
            const id = /\/messages\/([^?]+)\?/.exec(path)?.[1];
            const item = id && mail.get(id);
            if (!item) throw new Error('Unexpected provider operation');
            return {
              id,
              threadId: item.thread,
              internalDate: String(+item.at),
              labelIds: ['INBOX'],
              payload: {
                headers: [
                  { name: 'From', value: `Fixture Dispatch <${fixtureSender}>` },
                  { name: 'Subject', value: 'Store delivery date' },
                  {
                    name: 'Authentication-Results',
                    value: 'mx.google.com; dmarc=pass header.from=example.test',
                  },
                ],
                mimeType: 'text/plain',
                body: { data: Buffer.from(item.body).toString('base64url') },
              },
            };
          };
          const ingest = async (at: string, reference: string, day: string, previous?: string) => {
            clock = new Date(at);
            const id = randomUUID();
            mail.set(id, {
              thread: reference,
              at: clock,
              body: previous
                ? `Store delivery ${reference} was moved from ${previous}. The current delivery date is ${day}.`
                : `Store delivery ${reference} is scheduled for ${day}.`,
            });
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(clock);
            try {
              expect(
                await processMessage(
                  {
                    persistence: runtimePersistence,
                    config: {
                      ...loadConfig(),
                      EMAIL_INGEST_MODE: 'direct',
                      GMAIL_SYNC_ENABLED: 'true',
                      ASSISTANT_MODULES: ['google'],
                    },
                    durableEmailObservers: [
                      {
                        identity: {
                          key: 'google.direct-email-routing',
                          version: 1,
                          workClass: 'idempotent_db',
                        },
                      },
                    ],
                    googleClient: { configured: () => true, api: provider },
                    router: {
                      object: async () => ({
                        ok: true,
                        object: {
                          category: 'transactional',
                          actionable: false,
                          importance: 3,
                          dates: [],
                          reason: 'Fictional shipment',
                        },
                      }),
                    },
                    operationalReady: async () => true,
                  } as unknown as EmailSyncDeps,
                  agentId,
                  ownerEmail,
                  new Map([[fixtureSender, 'known']]),
                  id,
                ),
              ).toBe('triaged');
            } finally {
              vi.useRealTimers();
            }
            if (!fs)
              await db
                .update(emailIngest)
                .set({ createdAt: clock })
                .where(eq(emailIngest.channelMessageId, `gmail:${id}`));
          };
          const runBriefing = async (at: string, expected: 'done' | 'failed' | 'skip') => {
            const ready = await sweep(at);
            const task = ready.find(({ schedule }) => schedule === DAILY_BRIEFING);
            if (!task) throw new Error(`No Daily Briefing task at ${at}`);
            if (expected !== 'skip') {
              const result = await executeAt(task.taskId);
              expect(result.outcome, result.detail).toBe(expected);
            }
            return task;
          };
          await ingest('2026-10-25T20:00:00Z', 'SYN-DELIVERY-01', '2026-10-26');
          await collect('2026-10-25T20:20:00Z');
          await ingest('2026-10-26T09:00:00Z', 'SYN-DELIVERY-01', '2026-10-27', '2026-10-26');
          await collect('2026-10-26T09:20:00Z');
          await runBriefing('2026-10-26T14:45:00Z', 'skip');
          await runBriefing('2026-10-27T14:45:00Z', 'done');

          await ingest('2026-10-27T21:00:00Z', 'SYN-DELIVERY-02', '2026-10-28');
          await collect('2026-10-27T21:20:00Z');
          await runBriefing('2026-10-28T14:45:00Z', 'skip');

          const rejectedRefs = Array.from(
            { length: 6 },
            (_, offset) => `SYN-DELIVERY-${10 + offset}`,
          );
          for (const reference of rejectedRefs)
            await ingest('2026-10-28T21:00:00Z', reference, '2026-10-29');
          await collect('2026-10-28T21:20:00Z');
          // Fail the actual transaction after the shipment fence and before commit. The
          // PostgreSQL constraint belongs only to this disposable fixture.
          if (!fs)
            await db.execute(sql`ALTER TABLE proactive_moments ADD CONSTRAINT h2_fixture_rollback
            CHECK (kind <> 'delivery-today') NOT VALID`);
          const actualTransaction = fs?.db.runTransaction.bind(fs.db);
          const rejectCommit = fs ? vi.spyOn(fs.db, 'runTransaction') : undefined;
          if (rejectCommit && fs && actualTransaction) {
            rejectCommit.mockImplementation((operation, options) =>
              actualTransaction(async (tx) => {
                let shipmentWrite = false;
                const create = tx.create.bind(tx);
                const hook = (ref: { path: string }, row: unknown) => {
                  if (
                    ref.path.includes('/proactiveMoments/') &&
                    (row as { kind?: string })?.kind === 'delivery-today'
                  )
                    shipmentWrite = true;
                };
                tx.create = ((ref, row) => {
                  hook(ref, row);
                  return create(ref, row);
                }) as typeof tx.create;
                const outcome = await operation(tx);
                if (shipmentWrite)
                  throw Object.assign(new Error('Synthetic atomic rollback'), { code: 3 });
                return outcome;
              }, options),
            );
          }
          try {
            await runBriefing('2026-10-29T14:45:00Z', 'failed');
          } finally {
            rejectCommit?.mockRestore();
            if (!fs)
              await db.execute(
                sql`ALTER TABLE proactive_moments DROP CONSTRAINT h2_fixture_rollback`,
              );
          }
          activeWorker = worker();
          const filing = (await sweep('2026-11-02T20:00:00Z')).find(
            ({ schedule }) => schedule === WEEKLY_SHIPMENT_AUDIT.name,
          );
          if (!filing) throw new Error('Expected the normal Monday filing task');
          const result = await executeAt(filing.taskId);
          expect(result.outcome, result.detail).toBe('done');
          expect(await executeAt(filing.taskId)).toMatchObject({ outcome: 'not_claimable' });
          const filed = await reportStore.listReports(agentId, null, 'shipment');
          expect(filed).toHaveLength(1);
          const [report] = filed;
          expect(report).toMatchObject({
            family: 'shipment',
            startDate: '2026-10-26',
            eligible: 9,
            delivered: 1,
            quiet: 1,
            misses: 6,
            unresolved: 1,
            coverage: 'partial',
          });
          if (!report) throw new Error('Scheduled shipment report unavailable');
          expect(report.top).toHaveLength(5);
          expect(report.top.every(({ stage }) => stage === 'delivery')).toBe(true);
          const ranked = rejectedRefs
            .map((reference) =>
              weeklyAuditHash(
                agentId,
                'shipment',
                deliveryShipmentIdentity(agentId, fixtureSender, reference),
                '2026-10-29',
              ),
            )
            .sort();
          expect(report.top.map(({ key }) => key)).toEqual(ranked.slice(0, 5));
          if (output) {
            const receipt = {
              report,
              sourceReads,
              heldPhone,
              workerRestarted: true,
              repeat: 'not_claimable',
              tieSixth: ranked[5],
              preview: false,
            };
            await writeFile(
              resolve(output, `${driver}-shipment-persisted.json`),
              JSON.stringify(receipt, null, 2),
            );
            if (
              process.env.H2_PROSPECTIVE_HTTP === '1' ||
              process.env.H2_PROSPECTIVE_BROWSER === '1'
            ) {
              browser = await prospectiveSettingsBrowser({
                driver,
                agentId,
                ownerEmail,
                installationId: fs?.installationId ?? 'h2-shipment',
                databaseUrl: target?.databaseUrl,
                space,
                output,
                family: 'shipment',
                browserMode: process.env.H2_PROSPECTIVE_BROWSER === '1',
              });
              await browser.read(report);
              await browser.withdraw?.();
              if (browser.enroll) {
                await browser.enroll();
                expect(await reportStore.listReports(agentId, null, 'shipment')).toEqual([]);
              }
              await writeFile(
                resolve(output, `${driver}-shipment-report.json`),
                JSON.stringify(
                  {
                    ...receipt,
                    ordinarySettingsJourney: Boolean(browser.withdraw),
                    withdrawn: Boolean(browser.withdraw),
                    freshEnrollmentIsolated: Boolean(browser.enroll),
                  },
                  null,
                  2,
                ),
              );
            }
          }
        } finally {
          vi.useRealTimers();
          await browser?.close();
          if (fs) await disposeStore(fs);
          if (target) await db.$client.end();
        }
      },
    );
  }
});
