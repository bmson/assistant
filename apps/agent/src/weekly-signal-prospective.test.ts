import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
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
  messages,
  proactiveMoments,
  weeklySignalEvidence,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreWeeklySignalAudit,
  createFirestoreWeeklySignalCollection,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import {
  notificationLeg,
  supportedWeeklyAuditPulse,
  WEEKLY_SIGNAL_AUDIT,
  WEEKLY_SIGNAL_COLLECTOR,
  WEEKLY_SIGNAL_RETENTION_MS,
  type WeeklyAuditGrant,
  type WeeklySignalEvidence,
  weeklyPulseAccountKey,
} from '@assistant/persistence';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { runScheduleBatch } from '../../../packages/core/src/workflow/schedule-runner.js';
import { nextRun } from '../../../packages/core/src/workflow/schedule-time.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  listEventsInWindow,
  readWeeklyAuditCalendar,
  weeklyAuditCalendarOptions,
} from '../../../packages/tools/src/google/calendar.js';
import type { GoogleClient } from '../../../packages/tools/src/google/client.js';
import { assertAllocatedTestTargetMarker } from '../../../scripts/test-target.js';
import { prospectiveSettingsBrowser } from './weekly-signal-prospective-browser.fixture.js';

const account = 'pulse@example.test';
const ownerEmail = 'weekly-owner@example.test';
const zone = 'America/Los_Angeles';
const accountKey = weeklyPulseAccountKey(account, 'test-client', 'test-token') as string;
const minute = 60_000;
const interval = 20 * minute;
const weekStart = Date.parse('2026-10-26T07:00:00Z');
const weekEnd = Date.parse('2026-11-02T08:00:00Z');
const reportDue = Date.parse('2026-11-02T17:00:00Z');
const space = { provider: 'synthetic', model: 'prospective', dimensions: 1536, revision: '1' };
const starts = [
  ['miss1', '2026-10-26T20:00:00Z'],
  ['miss2', '2026-10-27T20:00:00Z'],
  ['miss3', '2026-10-28T20:00:00Z'],
  ['miss4', '2026-10-29T20:00:00Z'],
  ['tie-a', '2026-11-01T20:00:00Z'],
  ['tie-b', '2026-11-01T20:00:00Z'],
  ['delivery', '2026-10-30T19:10:00Z'],
  ['quiet', '2026-10-30T20:00:00Z'],
  ['unknown', '2026-10-31T20:00:00Z'],
  ['private', '2026-10-31T23:00:00Z'],
] as const;
const eventStarts = starts.map(([, at]) => Date.parse(at));
const scenario = process.env.H2_PROSPECTIVE_PREFERENCE ?? 'on';
if (!['on', 'off', 'mixed'].includes(scenario))
  throw new Error('Unsupported H2 fixture preference');
const off = scenario === 'off';
const mixed = scenario === 'mixed';
const changeDuringLead = Date.parse('2026-10-26T19:40:00Z');
const reverseAfterLead = Date.parse('2026-10-26T20:00:00Z');
const otherKindSlot = Date.parse('2026-10-28T15:00:00Z');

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

function provider(now: () => Date, requests: string[], collector: boolean, shift: number) {
  return {
    configured: () => true,
    async api(path: string) {
      const url = new URL(path);
      const lookup = `/calendar/v3/users/me/calendarList/${encodeURIComponent(account)}`;
      if (url.pathname === '/calendar/v3/users/me/calendarList')
        return {
          items: [
            { id: account, primary: true, accessRole: 'owner', dataOwner: account },
            { id: 'decoy', accessRole: 'owner', dataOwner: account },
            { id: 'restricted-work', accessRole: 'reader', dataOwner: 'other@example.test' },
          ].slice(0, collector ? 3 : 1),
        };
      if (url.pathname === lookup)
        return { id: account, primary: true, accessRole: 'owner', dataOwner: account };
      if (url.pathname !== `/calendar/v3/calendars/${encodeURIComponent(account)}/events`)
        throw new Error(`Decoy calendar requested: ${url.pathname}`);
      requests.push(url.pathname);
      const from = Date.parse(url.searchParams.get('timeMin') ?? '');
      const until = Date.parse(url.searchParams.get('timeMax') ?? '');
      const stamp = new Date(now().getTime() - shift).toISOString();
      const items = starts.flatMap(([id, at]) => {
        const start = Date.parse(at) + shift;
        if (start < from || start >= until || (id === 'delivery' && from < start - 120 * minute))
          return [];
        return [
          {
            id,
            summary: 'Synthetic location visit',
            location: 'Synthetic venue',
            start: { dateTime: new Date(start).toISOString() },
            end: { dateTime: new Date(start + 45 * minute).toISOString() },
            status: 'confirmed',
            ...(id === 'private' ? { visibility: 'private' } : {}),
            organizer: { email: id === 'delivery' ? 'organizer@external.test' : ownerEmail },
            attendees: [{ email: ownerEmail, responseStatus: 'accepted' }],
            updated: stamp,
          },
        ];
      });
      const truncated = collector && stamp >= '2026-10-28T02:' && stamp < '2026-10-28T05:';
      return truncated ? { items, nextPageToken: 'coverage-incomplete' } : { items };
    },
  } as unknown as GoogleClient;
}

describe('prospective H2 calendar collection', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `collects the evolving synthetic week and then files it on ${driver}`,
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
        const output = process.env.H2_PROSPECTIVE_PROOF_DIR;
        const browserMode = process.env.H2_PROSPECTIVE_BROWSER === '1';
        const routeProof =
          browserMode || process.env.H2_PROSPECTIVE_HTTP === '1' ? output : undefined;
        let browser: Awaited<ReturnType<typeof prospectiveSettingsBrowser>> | undefined;
        try {
          const seeded = fs ? undefined : (await db.select().from(agents).limit(1))[0];
          const agentId = seeded?.id ?? randomUUID();
          const owner = {
            id: agentId,
            email: ownerEmail,
            timezone: zone,
            name: 'Synthetic H2 owner',
            locale: 'en-US',
            signature: 'Synthetic',
            createdAt: new Date(weekStart),
            updatedAt: new Date(weekStart),
          };
          if (fs) await fs.doc('agents', agentId).set(owner);
          else
            await db
              .update(agents)
              .set({ email: ownerEmail, timezone: zone })
              .where(eq(agents.id, agentId));
          const existingId = randomUUID();
          const existing = {
            id: existingId,
            agentId,
            kind: 'note',
            status: 'open',
            title: 'Preexisting synthetic proposal',
            change: {},
            rationale: '',
            evidenceIds: [],
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          if (fs) await fs.doc('improvementProposals', existingId).set(existing);
          else await db.insert(improvementProposals).values(existing);
          const scheduleStore = fs
            ? new FirestoreScheduleRepository(fs)
            : createPostgresScheduleRepository(db);
          const collection = fs
            ? createFirestoreWeeklySignalCollection(fs)
            : createPostgresWeeklySignalCollection(db);
          const reports = fs
            ? createFirestoreWeeklySignalAudit(fs)
            : createPostgresWeeklySignalAudit(db);
          const old = await scheduleStore.getByName(agentId, 'pulse');
          const observedWeekStart = routeProof
            ? nextRun('0 0 * * 1', zone, new Date(Date.now() + 3 * 60 * minute))
            : new Date(weekStart);
          const shift = observedWeekStart.getTime() - weekStart;
          const observedWeekEnd = routeProof
            ? nextRun('0 0 * * 1', zone, observedWeekStart).getTime()
            : weekEnd;
          const observedReportDue = routeProof
            ? nextRun(WEEKLY_SIGNAL_AUDIT.cron, zone, new Date(observedWeekEnd - 1)).getTime()
            : reportDue;
          const date = new Intl.DateTimeFormat('en-CA', {
            timeZone: zone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          });
          const clockStart = observedWeekStart.getTime() - 120 * minute;
          if (old && !fs) {
            const { schedules } = await import('@assistant/db');
            await db
              .update(schedules)
              .set({ enabled: false })
              .where(eq(schedules.agentId, agentId));
            await db
              .update(schedules)
              .set({ enabled: true, cron: '*/20 * * * *', nextRunAt: new Date(clockStart) })
              .where(eq(schedules.id, old.id));
          }
          const pulse = await scheduleStore.ensure({
            agentId,
            name: 'pulse',
            cron: '*/20 * * * *',
            nextRunAt: new Date(clockStart),
            taskTemplate: { type: 'scheduled', job: 'pulse.check' },
          });
          const pulseBinding = supportedWeeklyAuditPulse(pulse);
          if (!pulseBinding) throw new Error('Fixture Pulse schedule is disabled');
          let clock = new Date(clockStart);
          const collectorReads: string[] = [],
            ordinaryReads: string[] = [];
          const source = provider(() => clock, collectorReads, true, shift);
          let activeWorker = 1;
          let phoneHolds = 0;
          let inFlight: (() => Promise<void>) | undefined;
          const createWorker = (): ExecutorDeps => ({
            db,
            persistence: fs
              ? createFirestoreExecutionPersistence(fs, agentId, space)
              : createPostgresExecutionPersistence(db),
            router: forbidden('model'),
            dispatcher: forbidden('tools'),
            notifyOwner: async () => {
              phoneHolds++;
              return notificationLeg('push', 'held', 'quiet-hours');
            },
            calendarReader: ({ timeMin, timeMax, agentId: ownerId }) =>
              listEventsInWindow(
                provider(() => clock, ordinaryReads, false, shift),
                { timeMin, timeMax, maxResults: 50 },
                { ownerEmail, agentId: ownerId },
              ),
            weeklySignalRuntime: {
              accountKey,
              collection,
              now: () => clock,
              pulseSchedule: (id) => scheduleStore.getByName(id, 'pulse'),
              readSource: async ({ authority, from, until, active }) => {
                const result = await readWeeklyAuditCalendar(source, {
                  calendarId: authority.grant.calendarId,
                  accountEmail: account,
                  ownerEmail,
                  from,
                  until,
                  active,
                });
                await inFlight?.();
                return result;
              },
            },
          });
          let worker = createWorker();
          const execute = async (taskId: string) => {
            const result = await executeTask(worker, taskId);
            expect(result.outcome, result.detail).toBe('done');
          };
          const sweep = () => runScheduleBatch(scheduleStore, zone, { now: clock });
          await scheduleStore.ensure({
            agentId,
            name: WEEKLY_SIGNAL_COLLECTOR.name,
            cron: WEEKLY_SIGNAL_COLLECTOR.cron,
            nextRunAt: clock,
            taskTemplate: { type: 'scheduled', job: WEEKLY_SIGNAL_COLLECTOR.job },
          });
          for (const task of await sweep())
            if (task.schedule === WEEKLY_SIGNAL_COLLECTOR.name) await execute(task.taskId);
          expect(collectorReads).toEqual([]);
          expect(await weeklyAuditCalendarOptions(source, account, async () => true)).toEqual([
            { id: account, name: account },
          ]);
          expect(
            await readWeeklyAuditCalendar(source, {
              calendarId: 'restricted-work',
              accountEmail: account,
              ownerEmail,
              from: clock,
              until: new Date(clockStart + interval),
              active: async () => true,
            }),
          ).toEqual({ complete: false, events: [] });
          expect(collectorReads).toEqual([]);

          if (routeProof) {
            browser = await prospectiveSettingsBrowser({
              driver,
              agentId,
              ownerEmail,
              installationId: fs?.installationId ?? 'h2-prospective',
              databaseUrl: target?.databaseUrl,
              space,
              output: routeProof,
              browserMode,
            });
          }
          if (browser?.enroll) await browser.enroll();
          else {
            const fixture: WeeklyAuditGrant = {
              ...pulseBinding,
              revision: randomUUID(),
              accountId: accountKey,
              calendarId: account,
              timeZone: zone,
              enrolledAt: new Date(clockStart).toISOString(),
            };
            expect(await collection.change(agentId, null, fixture, clock)).toBe(true);
          }
          const authority = await collection.current(agentId);
          if (!authority) throw new Error('No audit grant');
          const grant = authority.grant;
          expect(grant).toMatchObject({
            ...pulseBinding,
            accountId: accountKey,
            calendarId: account,
          });
          if ((off || mixed) && !browser)
            throw new Error('Preference scenarios require the signed-in route');
          const preferenceReadbacks: Array<{
            enabled: boolean;
            readbackStatus: number;
            savedStatus?: number;
          }> = browser ? [await browser.saveUpcomingEvents(!off)] : [];
          const otherKindId = randomUUID();
          let otherKindTaskId: string | undefined;
          let otherKindReceipt: { momentId: string; messageId: string } | undefined;
          let filed = '';
          for (let slot = clockStart; slot <= observedReportDue; slot += interval) {
            clock = new Date(slot);
            if (slot === clockStart + 3 * 86_400_000) {
              worker = createWorker();
              activeWorker++;
            }
            if (browser && mixed && slot === changeDuringLead + shift)
              preferenceReadbacks.push(await browser.saveUpcomingEvents(false));
            if (browser && mixed && slot === reverseAfterLead + shift)
              preferenceReadbacks.push(await browser.saveUpcomingEvents(true));
            if (off && slot === otherKindSlot + shift) {
              const commitment = {
                id: otherKindId,
                agentId,
                title: 'Review synthetic packet',
                kind: 'promise',
                status: 'open',
                details: '',
                nextAction: 'Read draft',
                dueAt: new Date(slot + 3 * 60 * minute),
                contentHash: 'synthetic-h2-enabled-kind',
                createdAt: clock,
                updatedAt: clock,
              };
              if (fs) {
                await fs
                  .doc('commitments', otherKindId)
                  .set({ ...commitment, conversationId: randomUUID() });
              } else {
                const [conversation] = await db
                  .insert(conversations)
                  .values({ agentId, channel: 'chat' })
                  .returning();
                if (!conversation) throw new Error('Missing synthetic conversation');
                await db
                  .insert(commitments)
                  .values({ ...commitment, conversationId: conversation.id });
              }
            }
            for (const task of await sweep()) {
              if (task.schedule === 'pulse' && off && slot === otherKindSlot + shift) {
                await execute(task.taskId);
                otherKindTaskId = task.taskId;
              }
              if (
                task.schedule === WEEKLY_SIGNAL_COLLECTOR.name &&
                slot < observedWeekEnd + interval
              )
                await execute(task.taskId);
              if (
                task.schedule === 'pulse' &&
                eventStarts.some(
                  (deadline) => deadline + shift > slot && deadline + shift - slot <= 45 * minute,
                ) &&
                !(slot === Date.parse('2026-10-31T19:40:00Z') + shift)
              )
                await execute(task.taskId);
              if (task.schedule === WEEKLY_SIGNAL_AUDIT.name) {
                await execute(task.taskId);
                filed = task.taskId;
              }
            }
          }
          if (off) {
            if (!otherKindTaskId) throw new Error('Enabled kind did not run');
            if (fs) {
              const [moment] = (
                await fs
                  .collection('proactiveMoments')
                  .where('agentId', '==', agentId)
                  .where('kind', '==', 'commitment-due')
                  .get()
              ).docs;
              const [message] = (
                await fs.collection('messages').where('taskId', '==', otherKindTaskId).get()
              ).docs;
              if (!moment || !message) throw new Error('Missing enabled kind readback');
              otherKindReceipt = { momentId: moment.id, messageId: message.id };
            } else {
              const [moment] = await db
                .select()
                .from(proactiveMoments)
                .where(
                  and(
                    eq(proactiveMoments.agentId, agentId),
                    eq(proactiveMoments.kind, 'commitment-due'),
                  ),
                );
              const [message] = await db
                .select()
                .from(messages)
                .where(eq(messages.taskId, otherKindTaskId));
              if (!moment || !message) throw new Error('Missing enabled kind readback');
              otherKindReceipt = { momentId: moment.id, messageId: message.id };
            }
          }
          expect(activeWorker).toBe(2);
          expect(filed).not.toBe('');
          const [report] = await reports.listReports(agentId);
          expect(report).toMatchObject({
            startDate: date.format(observedWeekStart),
            endDate: date.format(new Date(observedWeekEnd)),
            eligible: 9,
            delivered: off ? 0 : 1,
            quiet: off ? 8 : 1,
            misses: off ? 0 : mixed ? 5 : 6,
            unresolved: mixed ? 2 : 1,
            coverage: 'partial',
          });
          expect(report?.top).toHaveLength(off ? 0 : 5);
          expect(
            report?.top.filter(
              ({ deadline }) =>
                deadline === new Date(Date.parse('2026-11-01T20:00:00Z') + shift).toISOString(),
            ),
          ).toHaveLength(off ? 0 : mixed ? 2 : 1);
          expect(phoneHolds).toBeGreaterThan(0);
          const evidence = await collection.read(
            agentId,
            authority,
            new Date(clockStart),
            clock,
            clock,
          );
          const pulseEvidence = evidence.filter((row) => row.kind === 'pulse');
          expect(pulseEvidence.some((row) => !!row.delivery)).toBe(!off);
          const blockedAtAdmission = pulseEvidence.flatMap(
            ({ eventLeadPreference }) => eventLeadPreference?.disabled ?? [],
          );
          if (off) {
            expect(blockedAtAdmission.length).toBeGreaterThan(0);
            const blocked = new Set(
              blockedAtAdmission.map(({ key, revision }) => `${key}:${revision}`),
            );
            expect(
              pulseEvidence.some((row) =>
                row.observed.some(
                  (fact) =>
                    fact.eligible &&
                    fact.startsAt - row.slot <= 45 * minute &&
                    fact.startsAt > row.slot &&
                    !blocked.has(`${fact.key}:${fact.revision}`),
                ),
              ),
            ).toBe(true);
          }
          if (mixed) {
            for (const [slot, expected] of [
              [changeDuringLead - interval, 'on'],
              [changeDuringLead, 'off'],
            ] as const) {
              const tick = pulseEvidence.find(({ slot: at }) => at === slot + shift);
              expect(tick?.eventLeadPreference?.state).toBe(expected);
            }
          }
          expect(JSON.stringify(evidence)).not.toMatch(
            /Synthetic venue|owner@example|restricted-work|Synthetic location/,
          );
          expect(evidence.some((row) => row.kind === 'calendar' && !row.complete)).toBe(true);
          expect(
            evidence.some(
              (row) =>
                row.kind === 'calendar' &&
                row.facts.some((fact) => fact.eligible && fact.startsAt - row.at >= 45 * minute),
            ),
          ).toBe(true);
          expect(await executeTask(worker, filed)).toMatchObject({ outcome: 'not_claimable' });
          expect(await reports.listReports(agentId)).toEqual([report]);

          if (!report) throw new Error('No report filed');
          const repeatedMigration = Boolean(
            target && process.env.H2_PROSPECTIVE_REPEAT_MIGRATION === '1',
          );
          if (repeatedMigration) {
            const migrationLog = execFileSync('pnpm', ['--filter', '@assistant/db', 'migrate'], {
              encoding: 'utf8',
              timeout: 180_000,
            });
            if (output)
              await writeFile(resolve(output, 'postgres-repeat-migration.log'), migrationLog);
            expect(await reports.listReports(agentId)).toEqual([report]);
          }
          await browser?.read(report);
          if (browser) preferenceReadbacks.push(await browser.readUpcomingEvents(!off));
          const firstObservation = Math.min(...evidence.map((row) => row.at));
          const firstExpiry = new Date(firstObservation + WEEKLY_SIGNAL_RETENTION_MS);
          const retained = await collection.read(
            agentId,
            authority,
            new Date(clockStart),
            clock,
            firstExpiry,
          );
          expect(retained).toHaveLength(evidence.filter((row) => row.at > firstObservation).length);
          const prunedWhileEnrolled = await collection.prune(firstExpiry);
          expect(prunedWhileEnrolled).toBe(evidence.length - retained.length);
          expect(prunedWhileEnrolled).toBeGreaterThan(0);
          expect(await reports.listReports(agentId)).toEqual([report]);
          clock = new Date(observedReportDue + interval);
          const queued = (await sweep()).find(
            ({ schedule }) => schedule === WEEKLY_SIGNAL_COLLECTOR.name,
          );
          if (!queued) throw new Error('No in-flight fixture task');
          inFlight = async () => {
            if (browser?.withdraw) await browser.withdraw();
            else expect(await collection.change(agentId, grant.revision, null, clock)).toBe(true);
          };
          await execute(queued.taskId);
          const readsAfterWithdrawal = collectorReads.length;
          expect(await reports.listReports(agentId)).toEqual([]);
          expect(
            await collection.read(agentId, authority, new Date(clockStart), clock, clock),
          ).toEqual([]);
          clock = new Date(observedReportDue + 2 * interval);
          for (const task of await sweep())
            if (task.schedule === WEEKLY_SIGNAL_COLLECTOR.name) await execute(task.taskId);
          expect(collectorReads).toHaveLength(readsAfterWithdrawal);
          expect(await collection.change(agentId, grant.revision, grant, clock)).toBe(false);
          if (browser?.enroll) await browser.enroll();
          else {
            const revision = await collection.revision(agentId);
            expect(
              await collection.change(
                agentId,
                revision,
                { ...grant, revision: randomUUID(), enrolledAt: clock.toISOString() },
                clock,
              ),
            ).toBe(true);
          }
          expect(await reports.listReports(agentId)).toEqual([]);
          const expired = new Date(clock.getTime() + 22 * 86_400_000);
          let pruned = await collection.prune(expired);
          for (let page = 0; page < 4; page++) pruned += await collection.prune(expired);
          if (fs) {
            expect(pruned).toBeGreaterThan(0);
            expect((await fs.collection('weeklySignalEvidence').get()).size).toBe(0);
            expect((await fs.doc('improvementProposals', existingId).get()).get('title')).toBe(
              existing.title,
            );
          } else
            expect(
              (
                await db
                  .select()
                  .from(weeklySignalEvidence)
                  .where(eq(weeklySignalEvidence.agentId, agentId))
              ).length,
            ).toBe(0);

          if (output) {
            await mkdir(output, { recursive: true });
            const counts: Record<
              Extract<WeeklySignalEvidence['kind'], 'calendar' | 'pulse'>,
              number
            > = {
              calendar: 0,
              pulse: 0,
            };
            for (const batch of evidence) {
              if (batch.kind !== 'calendar' && batch.kind !== 'pulse')
                throw new Error('Commitment evidence in calendar grant');
              counts[batch.kind] += 1;
            }
            await writeFile(
              resolve(output, `${driver}-prospective-week.json`),
              JSON.stringify(
                {
                  report,
                  ordinarySettingsEnrollmentAndReadback: Boolean(browser?.enroll),
                  ordinarySignedInReportReadback: Boolean(browser),
                  evidenceBatches: counts,
                  workerGenerations: activeWorker,
                  collectorReads: readsAfterWithdrawal,
                  phoneHolds,
                  scenario,
                  preferenceReadbacks,
                  repeatedMigrationWithSavedReport: repeatedMigration,
                  preferenceTicks: {
                    on: pulseEvidence.filter((row) => row.eventLeadPreference?.state === 'on')
                      .length,
                    off: pulseEvidence.filter((row) => row.eventLeadPreference?.state === 'off')
                      .length,
                    unknown: pulseEvidence.filter(
                      (row) => row.eventLeadPreference?.state === 'unknown',
                    ).length,
                  },
                  blockedAtAdmission: blockedAtAdmission.length,
                  otherKindReceipt,
                  withdrawalFenced: true,
                  staleReenrollmentDenied: true,
                  retentionPrunedWhileEnrolled: prunedWhileEnrolled,
                  retentionPrunedAfterWithdrawal: pruned,
                },
                null,
                2,
              ),
            );
          }
        } finally {
          await browser?.close();
          if (fs) await disposeStore(fs);
          if (target) await db.$client.end();
        }
      },
    );
  }
});
