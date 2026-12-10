import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { type ExecutorDeps, executeTask } from '@assistant/core';
import {
  agents,
  commitments,
  conversations,
  createDb,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresWeeklySignalAudit,
  createPostgresWeeklySignalCollection,
  improvementProposals,
  schedules,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreWeeklySignalAudit,
  createFirestoreWeeklySignalCollection,
  FirestoreScheduleRepository,
  FirestoreWorkspaceImprovementRepository,
} from '@assistant/firestore';
import {
  commitmentDueMomentKey,
  notificationLeg,
  PULSE_COMMITMENT_HORIZON_HOURS,
  supportedWeeklyAuditPulse,
  WEEKLY_COMMITMENT_AUDIT,
  WEEKLY_COMMITMENT_SOURCE,
  weeklyAuditHash,
  weeklyCollectorDefinition,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { postgresPulseRepository } from '../../../packages/core/src/proactive/pulse.js';
import { applyProposal, listOpenProposals } from '../../../packages/core/src/workflow/improve.js';
import { runScheduleBatch } from '../../../packages/core/src/workflow/schedule-runner.js';
import { nextRun } from '../../../packages/core/src/workflow/schedule-time.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { assertAllocatedTestTargetMarker } from '../../../scripts/test-target.js';
import { prospectiveSettingsBrowser } from './weekly-signal-prospective-browser.fixture.js';

const ownerEmail = 'commitment-owner@example.test';
const zone = 'America/Los_Angeles';
const minute = 60_000;
const hour = 60 * minute;
const interval = 20 * minute;
const day = 24 * hour;
const collector = weeklyCollectorDefinition('commitment');
const space = { provider: 'synthetic', model: 'prospective', dimensions: 1536, revision: '1' };

function forbidden<T>(label: string): T {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(`Unexpected ${label}`);
      },
    },
  ) as T;
}

describe('prospective H2 commitment collection', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `files prospectively observed commitment outcomes on ${driver}`,
      { timeout: 1_200_000 },
      async () => {
        if (process.env.NODE_ENV === 'production') throw new Error('Synthetic stores only');
        const fs = driver === 'firestore' ? emulatorStore() : undefined;
        const target = fs
          ? null
          : assertAllocatedTestTargetMarker({
              databaseUrl: process.env.DATABASE_URL,
              testDatabaseUrl: process.env.TEST_DATABASE_URL,
              token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
            });
        const db = target
          ? createDb(target.databaseUrl)
          : forbidden<ReturnType<typeof createDb>>('SQL on Firestore');
        let browser: Awaited<ReturnType<typeof prospectiveSettingsBrowser>> | undefined;
        const output =
          process.env.H2_COMMITMENT_BROWSER === '1'
            ? process.env.H2_PROSPECTIVE_PROOF_DIR
            : undefined;
        try {
          const seed = fs ? undefined : (await db.select().from(agents).limit(1))[0];
          const agentId = seed?.id ?? randomUUID();
          const start = output
            ? nextRun('0 0 * * 1', zone, new Date(Date.now() + 9 * hour))
            : new Date('2026-10-26T07:00:00Z');
          const end = nextRun('0 0 * * 1', zone, start);
          const monday = nextRun(WEEKLY_COMMITMENT_AUDIT.cron, zone, new Date(end.getTime() - 1));
          const firstSlot = start.getTime() - 40 * hour;
          const owner = {
            id: agentId,
            email: ownerEmail,
            timezone: zone,
            name: 'Synthetic commitment owner',
            locale: 'en-US',
            signature: 'Synthetic',
            createdAt: start,
            updatedAt: start,
          };
          if (fs) await fs.doc('agents', agentId).set(owner);
          else
            await db
              .update(agents)
              .set({ email: ownerEmail, timezone: zone })
              .where(eq(agents.id, agentId));
          const conversationId = randomUUID();
          if (fs)
            await fs.doc('conversations', conversationId).set({
              id: conversationId,
              agentId,
              channel: 'chat',
              createdAt: start,
              updatedAt: start,
            });
          else
            await db.insert(conversations).values({ id: conversationId, agentId, channel: 'chat' });
          const scheduleStore = fs
            ? new FirestoreScheduleRepository(fs)
            : createPostgresScheduleRepository(db);
          const collection = fs
            ? createFirestoreWeeklySignalCollection(fs, 'commitment')
            : createPostgresWeeklySignalCollection(db, 'commitment');
          const reports = fs
            ? createFirestoreWeeklySignalAudit(fs)
            : createPostgresWeeklySignalAudit(db);
          const oldPulse = await scheduleStore.getByName(agentId, 'pulse');
          if (oldPulse && !fs) {
            await db
              .update(schedules)
              .set({ enabled: false })
              .where(eq(schedules.agentId, agentId));
            await db
              .update(schedules)
              .set({ enabled: true, cron: '*/20 * * * *', nextRunAt: new Date(firstSlot) })
              .where(eq(schedules.id, oldPulse.id));
          }
          const pulse = await scheduleStore.ensure({
            agentId,
            name: 'pulse',
            cron: '*/20 * * * *',
            nextRunAt: new Date(firstSlot),
            taskTemplate: { type: 'scheduled', job: 'pulse.check' },
          });
          const binding = supportedWeeklyAuditPulse(pulse);
          if (!binding) throw new Error('Fixture needs Pulse');
          let clock = new Date(firstSlot);
          let sourceReads = 0;
          let heldPhone = 0;
          let afterRead: (() => Promise<void>) | undefined;
          const at = (days: number, hours: number) =>
            start.getTime() + days * day + hours * hour + 9 * minute;
          const failure = at(6, 19);
          const delivered = at(0, 15);
          const snoozed = at(1, 15);
          const missing = at(2, 15);
          const turnedOff = at(4, 15);
          const mixed = at(5, 15);
          const late = at(3, 15);
          const deadlines = [delivered, failure, snoozed, missing];
          const lead = PULSE_COMMITMENT_HORIZON_HOURS * hour;
          expect(lead).toBe(36 * hour);
          const retrySlot = Math.ceil((delivered - lead) / interval) * interval;
          let recoveredAttempt = false;
          const scheduledReadFailure = (slot: number) =>
            (slot >= failure - lead && slot < failure) ||
            (Boolean(output) && slot >= mixed - lead && slot < mixed - 3 * hour - interval);

          const createWorker = (): ExecutorDeps => {
            const persistence = fs
              ? createFirestoreExecutionPersistence(fs, agentId, space)
              : createPostgresExecutionPersistence(db);
            const pulseStore = persistence.pulse ?? (fs ? undefined : postgresPulseRepository(db));
            if (!pulseStore) throw new Error('Fixture needs the normal Pulse store');
            return {
              db,
              persistence: {
                ...persistence,
                pulse: new Proxy(pulseStore, {
                  get(store, key) {
                    if (key === 'dueCommitments')
                      return async (...args: Parameters<typeof pulseStore.dueCommitments>) => {
                        if (
                          (!recoveredAttempt && clock.getTime() === retrySlot) ||
                          scheduledReadFailure(clock.getTime())
                        )
                          throw new Error('Synthetic commitment read outage');
                        return store.dueCommitments(...args);
                      };
                    const value = Reflect.get(store, key);
                    return typeof value === 'function' ? value.bind(store) : value;
                  },
                }),
              },
              router: forbidden('model'),
              dispatcher: { toolDefs: () => [] } as unknown as ExecutorDeps['dispatcher'],
              notifyOwner: async () => {
                heldPhone++;
                return notificationLeg('push', 'held', 'quiet-hours');
              },
              weeklyCommitmentRuntime: {
                family: 'commitment',
                accountKey: WEEKLY_COMMITMENT_SOURCE,
                now: () => clock,
                pulseSchedule: (id) => scheduleStore.getByName(id, 'pulse'),
                collection: {
                  ...collection,
                  async readCommitments(...args) {
                    sourceReads++;
                    const result = await collection.readCommitments(...args);
                    await afterRead?.();
                    return result;
                  },
                },
              },
            };
          };
          let worker = createWorker();
          const execute = (taskId: string) => executeTask(worker, taskId);
          const sweep = () => runScheduleBatch(scheduleStore, zone, { now: clock });
          await scheduleStore.ensure({
            agentId,
            ...collector,
            nextRunAt: clock,
            taskTemplate: { type: 'scheduled', job: collector.job },
          });
          for (const task of await sweep())
            if (task.schedule === collector.name) await execute(task.taskId);
          expect(sourceReads).toBe(0);
          if (output) {
            browser = await prospectiveSettingsBrowser({
              driver,
              agentId,
              ownerEmail,
              installationId: fs?.installationId ?? 'h2-commitment',
              databaseUrl: target?.databaseUrl,
              space,
              output,
              family: 'commitment',
            });
            if (!browser.enroll) throw new Error('Settings browser required');
            await browser.enroll();
          } else {
            expect(
              await collection.change(
                agentId,
                null,
                {
                  ...binding,
                  family: 'commitment',
                  revision: randomUUID(),
                  accountId: WEEKLY_COMMITMENT_SOURCE,
                  calendarId: WEEKLY_COMMITMENT_SOURCE,
                  timeZone: zone,
                  enrolledAt: clock.toISOString(),
                },
                clock,
              ),
            ).toBe(true);
          }
          const authority = await collection.current(agentId);
          if (!authority) throw new Error('No opted-in grant');
          const seedCommitment = async (deadline: number, sleep = false) => {
            const id = randomUUID();
            const dueAt = new Date(deadline);
            const row = {
              id,
              agentId,
              conversationId,
              title: 'Synthetic private commitment',
              kind: 'promise',
              status: sleep ? 'snoozed' : 'open',
              details: 'Synthetic private details',
              nextAction: 'Synthetic private action',
              dueAt,
              resolvedAt: null,
              snoozedUntil: sleep ? new Date(deadline + hour) : null,
              contentHash: id,
              createdAt: clock,
              updatedAt: clock,
            };
            if (fs) await fs.doc('commitments', id).set(row);
            else await db.insert(commitments).values(row);
            return weeklyAuditHash(
              'commitment-audit-occurrence',
              agentId,
              weeklyAuditHash(commitmentDueMomentKey(id, dueAt)),
            );
          };
          const expectedMisses: string[] = [];
          const prefs = [];
          let missedSlot = false;
          let filed: string | undefined;
          let restarted = false;
          for (let slot = firstSlot; slot <= monday.getTime(); slot += interval) {
            clock = new Date(slot);
            if (slot === firstSlot + 3 * day) {
              worker = createWorker();
              restarted = true;
            }
            for (const deadline of deadlines.filter(
              (due) => due - 38 * hour >= slot && due - 38 * hour < slot + interval,
            )) {
              const count = deadline === failure ? 6 : 1;
              for (let n = 0; n < count; n++) {
                const key = await seedCommitment(
                  deadline,
                  deadline === snoozed || deadline === missing,
                );
                if (deadline === failure) expectedMisses.push(key);
              }
            }
            if (slot <= late - 10 * minute && late - 10 * minute < slot + interval)
              await seedCommitment(late);
            if (browser) {
              for (const [change, enabled] of [
                [turnedOff - lead - interval, false],
                [turnedOff + interval, true],
                [mixed - 3 * hour, false],
                [mixed + interval, true],
              ] as const) {
                if (change >= slot && change < slot + interval)
                  prefs.push(await browser.saveUpcomingEvents(enabled));
              }
            }
            // Baseline and owner-setting routes are independently exercised. The
            // unknown fixture omits one expected Pulse task during its lead.
            for (const task of await sweep()) {
              if (task.schedule === collector.name && slot < end.getTime() + interval) {
                expect((await execute(task.taskId)).outcome).toBe('done');
              }
              if (
                task.schedule === 'pulse' &&
                deadlines.some((due) => slot >= due - lead && slot < due)
              ) {
                if (!missedSlot && slot >= missing - lead && slot >= snoozed && slot < missing) {
                  missedSlot = true;
                  continue;
                }
                if (slot === retrySlot) {
                  expect((await execute(task.taskId)).outcome).toBe('failed');
                  recoveredAttempt = true;
                  const taskStore = worker.persistence?.tasks;
                  if (!taskStore) throw new Error('Missing task lifecycle repository');
                  expect(await taskStore.wakeTask(task.taskId)).toMatchObject({ id: task.taskId });
                }
                const result = await execute(task.taskId);
                if (!scheduledReadFailure(slot)) expect(result.outcome, result.detail).toBe('done');
              }
              if (task.schedule === WEEKLY_COMMITMENT_AUDIT.name) {
                expect((await execute(task.taskId)).outcome).toBe('done');
                filed = task.taskId;
              }
            }
          }
          expect(restarted && missedSlot && recoveredAttempt).toBe(true);
          expect(filed).toBeDefined();
          const [report] = await reports.listReports(agentId, null, 'commitment');
          expect(report).toMatchObject({
            family: 'commitment',
            eligible: 10,
            delivered: 1,
            quiet: 1,
            misses: 6,
            unresolved: 2,
            coverage: 'complete',
          });
          expect(report?.top.map(({ key }) => key)).toEqual(expectedMisses.sort().slice(0, 5));
          expect(report?.top.every(({ stage }) => stage === 'source-read')).toBe(true);
          expect(heldPhone).toBeGreaterThan(0);
          expect(await reports.listReports(agentId)).toEqual([]);
          const otherOwnerRead = reports.listReports(randomUUID(), null, 'commitment');
          if (fs) expect(await otherOwnerRead).toEqual([]);
          else await expect(otherOwnerRead).rejects.toThrow('Privacy owner row is unavailable');
          if (!report || !filed) throw new Error('Monday report absent');
          const reportTitle = WEEKLY_COMMITMENT_AUDIT.titlePrefix + report.startDate;
          if (fs) {
            const rows = await fs
              .collection('improvementProposals')
              .where('title', '==', reportTitle)
              .get();
            expect(rows.size).toBe(1);
            const reportId = rows.docs[0]?.get('id');
            const generic = new FirestoreWorkspaceImprovementRepository(fs);
            expect(
              (await generic.listOpenPage(agentId, { limit: 50 })).items.map(({ id }) => id),
            ).not.toContain(reportId);
            await expect(generic.applyAction(agentId, reportId, 'apply')).rejects.toThrow(
              'read-only',
            );
          } else {
            const rows = await db
              .select({ id: improvementProposals.id })
              .from(improvementProposals)
              .where(eq(improvementProposals.title, reportTitle));
            expect(rows).toHaveLength(1);
            const [canonical] = rows;
            if (!canonical) throw new Error('Weekly proposal missing');
            expect((await listOpenProposals(db, agentId)).map(({ id }) => id)).not.toContain(
              canonical.id,
            );
            await expect(applyProposal(db, canonical.id, agentId)).rejects.toThrow('not found');
          }
          expect(await execute(filed)).toMatchObject({ outcome: 'not_claimable' });
          expect(await reports.listReports(agentId, null, 'commitment')).toEqual([report]);
          await browser?.read(report);
          const evidence = await collection.read(
            agentId,
            authority,
            new Date(firstSlot),
            clock,
            clock,
          );
          expect(JSON.stringify(evidence)).not.toContain('Synthetic private');
          const retryEvidence = evidence.flatMap((row) =>
            row.kind === 'pulse' && row.slot === retrySlot ? [row] : [],
          );
          expect(retryEvidence).toHaveLength(2);
          expect(
            retryEvidence.some(
              (row) => row.commitmentPreference?.state === 'on' && row.coverage === 'failed',
            ),
          ).toBe(true);
          expect(retryEvidence.some((row) => row.delivery)).toBe(true);

          expect(evidence.some((row) => row.kind === 'pulse' && row.coverage === 'failed')).toBe(
            true,
          );
          clock = new Date(monday.getTime() + interval);
          const queued = (await sweep()).find((task) => task.schedule === collector.name);
          if (!queued) throw new Error('Expected a collector retry boundary');
          afterRead = async () => {
            if (browser?.withdraw) await browser.withdraw();
            else
              expect(await collection.change(agentId, authority.grant.revision, null, clock)).toBe(
                true,
              );
          };
          expect((await execute(queued.taskId)).outcome).toBe('done');
          expect(await reports.listReports(agentId, null, 'commitment')).toEqual([]);
          expect(
            await collection.read(agentId, authority, new Date(firstSlot), clock, clock),
          ).toEqual([]);
          if (browser?.enroll) await browser.enroll();
          expect(await reports.listReports(agentId, null, 'commitment')).toEqual([]);
          if (output)
            await writeFile(
              resolve(output, `${driver}-commitment-week.json`),
              JSON.stringify(
                {
                  driver,
                  report,
                  firstSlot: new Date(firstSlot),
                  monday,
                  leadMinutes: lead / minute,
                  heldPhone,
                  sourceReads,
                  preferenceReadbacks: prefs,
                  evidenceCount: evidence.length,
                  tieSixth: expectedMisses[5],
                  genericListAndApplyDenied: true,
                  retryRecoveredSavedDelivery: recoveredAttempt,
                  restart: restarted,
                  repeat: 'not_claimable',
                  withdrawnAndReenrolledHidden: true,
                },
                null,
                2,
              ),
            );
        } finally {
          await browser?.close();
          if (fs) await disposeStore(fs);
        }
      },
    );
  }
});
