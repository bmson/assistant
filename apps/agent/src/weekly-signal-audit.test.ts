import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { type ExecutorDeps, executeTask } from '@assistant/core';
import {
  agents,
  createDb,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresWeeklySignalAudit,
  type Db,
  improvementProposals,
  schedules,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreWeeklySignalAudit,
  FirestoreScheduleRepository,
  FirestoreWorkspaceImprovementRepository,
} from '@assistant/firestore';
import {
  calendarOccurrenceKey,
  notificationLeg,
  type PulseRepository,
  WEEKLY_SIGNAL_AUDIT,
  type WeeklyAuditReceiptLink,
  type WeeklyAuditReport,
  weeklyAuditHash,
  weeklyAuditReport,
  weeklyAuditScopeKey,
} from '@assistant/persistence';
import { and, eq } from 'drizzle-orm';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { postgresPulseRepository, runPulse } from '../../../packages/core/src/proactive/pulse.js';
import {
  type WeeklyAuditEvidenceReader,
  type WeeklyAuditObservation,
  weeklyAuditEventRevision,
  weeklyAuditWindow,
} from '../../../packages/core/src/proactive/weekly-signal-audit.js';
import { applyProposal, listOpenProposals } from '../../../packages/core/src/workflow/improve.js';
import { runScheduleBatch } from '../../../packages/core/src/workflow/schedule-runner.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { listEventsInWindow } from '../../../packages/tools/src/google/calendar.js';
import type { GoogleClient } from '../../../packages/tools/src/google/client.js';
import { createBasic5AuthCookie } from '../../../scripts/basic5-browser-acceptance-support.js';
import { assertAllocatedTestTargetMarker } from '../../../scripts/test-target.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const zone = 'America/Los_Angeles';
const due = new Date('2026-11-02T17:00:00Z');
const hour = 3_600_000;
const calendarId = 'h2-synthetic-calendar';
const accountId = 'h2-synthetic-provider';
const ownerEmail = 'weekly-audit-owner@example.test';
const space = { provider: 'synthetic', model: 'audit-fixture', dimensions: 1536, revision: '1' };
const root = fileURLToPath(new URL('../../../', import.meta.url));

function tripwire<T>(name: string): T {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(`Unexpected ${name}`);
      },
    },
  ) as T;
}

function fixtureEvent(id: string, time: string, salience = false) {
  const start = new Date(time);
  return {
    id,
    status: 'confirmed',
    summary: `Synthetic appointment ${id}`,
    location: 'Fixture venue',
    start: { dateTime: start.toISOString() },
    end: { dateTime: new Date(start.getTime() + hour).toISOString() },
    attendees: [{ email: ownerEmail, responseStatus: 'accepted' }],
    ...(salience ? { organizer: { email: 'organizer@synthetic-org.test' } } : {}),
  };
}

function fixtureCalendar(events: readonly ReturnType<typeof fixtureEvent>[]) {
  return {
    api: async (path: string) => {
      if (path.includes('/calendarList?')) {
        return { items: [{ id: calendarId, summary: 'Synthetic commitments', timeZone: zone }] };
      }
      const url = new URL(path);
      if (url.pathname !== `/calendar/v3/calendars/${calendarId}/events`)
        throw new Error('Unenrolled source requested');
      const min = Date.parse(url.searchParams.get('timeMin') ?? '');
      const max = Date.parse(url.searchParams.get('timeMax') ?? '');
      if (!Number.isFinite(min) || !Number.isFinite(max))
        throw new Error('Unbounded source request');
      return {
        items: events.filter(
          (event) =>
            Date.parse(event.start.dateTime) >= min && Date.parse(event.start.dateTime) < max,
        ),
      };
    },
  } as unknown as GoogleClient;
}

async function unusedPort() {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  await new Promise<void>((done) => server.close(() => done()));
  if (!address || typeof address === 'string') throw new Error('No loopback port available');
  return address.port;
}

async function stopWeb(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const finished = new Promise<void>((done) => child.once('exit', () => done()));
  process.kill(-child.pid, 'SIGTERM');
  await Promise.race([finished, delay(4_000)]);
  if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL');
  await finished;
}

async function openImprovements(input: {
  driver: 'postgres' | 'firestore';
  databaseUrl?: string;
  installationId: string;
  agentId: string;
  report: WeeklyAuditReport;
  proposalId: string;
  actionProbe: () => Promise<void>;
  withdraw: () => Promise<void>;
  proofDir: string;
  ordinary: boolean;
  archived?: boolean;
}) {
  const path = input.ordinary ? '/improvements/weekly' : '/improvements';
  const port = await unusedPort();
  const origin = `http://127.0.0.1:${port}`;
  const secret = `synthetic-weekly-audit-${randomUUID()}`;
  const logs: string[] = [];
  const child = spawn(
    process.execPath,
    [
      resolve(root, 'apps/web/node_modules/next/dist/bin/next'),
      'dev',
      '--webpack',
      '--hostname',
      '127.0.0.1',
      '--port',
      String(port),
    ],
    {
      cwd: resolve(root, 'apps/web'),
      detached: true,
      env: {
        ...process.env,
        NODE_ENV: 'development',
        PERSISTENCE_DRIVER: input.driver,
        DATABASE_URL: input.databaseUrl ?? 'postgres://no-sql:no-sql@127.0.0.1:1/no-sql',
        GCP_PROJECT: 'demo-assistant-test',
        ASSISTANT_WORKSPACE_ID: input.installationId,
        FIRESTORE_AGENT_ID: input.agentId,
        FIRESTORE_EMBEDDING_SPACE: JSON.stringify(space),
        OWNER_EMAIL: ownerEmail,
        AUTH_SECRET: secret,
        AUTH_URL: origin,
        AUTH_TRUST_HOST: 'true',
        AUTH_GOOGLE_ID: 'synthetic-client',
        AUTH_GOOGLE_SECRET: 'synthetic-secret',
        AUTH_DEV_BYPASS: 'false',
        AUTH_LOCALHOST_BYPASS: 'false',
        OWNER_AUTH_MODE: 'google',
        WEB_APP_PREVIEW_ENABLED: input.ordinary ? 'false' : 'true',
        NEXT_TELEMETRY_DISABLED: '1',
        QUEUE_DRIVER: 'local',
        SELF_REPAIR_ENABLED: 'true',
        SELF_REPAIR_PROVIDER: 'openai_hosted',
        GITHUB_REPO: 'synthetic/fixture',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stdout?.on('data', (data) => logs.push(String(data)));
  child.stderr?.on('data', (data) => logs.push(String(data)));
  try {
    for (let attempts = 0; ; attempts++) {
      if (child.exitCode !== null || attempts > 600) throw new Error('Web fixture failed to start');
      const listening = await new Promise<boolean>((done) => {
        const connection = createConnection(port, '127.0.0.1');
        connection.once('connect', () => {
          connection.destroy();
          done(true);
        });
        connection.once('error', () => done(false));
      });
      if (listening) break;
      await delay(500);
    }
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1050, height: 920 } });
      await context.route('**/*', (route) => {
        if (new URL(route.request().url()).origin === origin) return route.continue();
        return route.abort();
      });
      const url = origin + path;
      const confirmProtected = async () => {
        const denied = await context.request.get(url, { maxRedirects: 0, timeout: 300_000 });
        // The page guard can stream the auth redirect once the outer layout has sent HTTP 200.
        const body = await denied.text();
        expect([200, 302, 303, 307, 308]).toContain(denied.status());
        expect(denied.headers().location ?? body).toContain('/api/auth/signin');
        expect(body).not.toContain(input.report.startDate);
        for (const miss of input.report.top) {
          expect(body).not.toContain(miss.key);
          expect(body).not.toContain(miss.sourceRef);
        }
        return denied.status();
      };
      const anonymousStatus = await confirmProtected();
      let otherOwnerStatus: number | undefined;
      if (input.ordinary) {
        const other = await createBasic5AuthCookie({
          email: 'other-owner@example.test',
          subject: randomUUID(),
          formSessionScope: randomUUID(),
          secret,
        });
        await context.addCookies([{ ...other, url: origin, httpOnly: true, sameSite: 'Lax' }]);
        otherOwnerStatus = await confirmProtected();
        await context.clearCookies();
      }
      const cookie = await createBasic5AuthCookie({
        email: ownerEmail,
        subject: input.agentId,
        formSessionScope: randomUUID(),
        secret,
      });
      await context.addCookies([{ ...cookie, url: origin, httpOnly: true, sameSite: 'Lax' }]);
      const page = await context.newPage();
      await mkdir(input.proofDir, { recursive: true });
      if (input.ordinary) {
        expect((await page.goto(`${origin}/settings`, { timeout: 300_000 }))?.status()).toBe(200);
        const link = page.getByRole('link', { name: 'Open weekly Improvements' });
        expect(await link.getAttribute('href')).toBe(path);
        await page
          .locator('section')
          .filter({ has: link })
          .screenshot({
            path: resolve(input.proofDir, `${input.driver}-settings-entry.png`),
            timeout: 300_000,
          });
        const [navigation] = await Promise.all([
          page.waitForResponse((response) => response.url().startsWith(url), { timeout: 300_000 }),
          link.click(),
        ]);
        expect(navigation.status()).toBe(200);
        await page.waitForURL(url, { timeout: 300_000 });
        const retired = await context.request.get(`${origin}/improvements`, { maxRedirects: 0 });
        expect(new URL(retired.headers().location ?? '', origin).pathname).toBe('/settings');
        expect(
          (await context.request.post(url, { data: { action: 'request_fix' } })).status(),
        ).toBe(405);
      } else {
        expect((await page.goto(url, { timeout: 300_000 }))?.status()).toBe(200);
      }
      expect(page.url()).toBe(url);
      await page.getByRole('heading', { name: 'Week of 2026-10-26' }).waitFor();
      const section = page.locator('section[aria-labelledby="weekly-missed-signals"]');
      const report = section.locator('article').filter({ hasText: 'Week of 2026-10-26' });
      const reportText = await report.innerText();
      for (const count of [
        `${input.report.eligible} verified opportunities`,
        `${input.report.delivered} on time`,
        `${input.report.quiet} intentionally quiet`,
        `${input.report.misses} confirmed misses`,
        `${input.report.unresolved} unresolved`,
        `Showing ${input.report.top.length} of ${input.report.misses}`,
      ])
        expect(reportText).toContain(count);
      for (const miss of input.report.top) expect(reportText).toContain(miss.sourceRef);
      expect(
        await report
          .locator('time')
          .evaluateAll((items) => items.map((item) => item.getAttribute('datetime'))),
      ).toEqual(input.report.top.map(({ deadline }) => deadline));
      if (!input.archived) {
        expect(await section.innerText()).toContain('0 verified opportunities');
        expect(await section.innerText()).toContain('The full opportunity count is unknown.');
      }
      expect(await report.getByRole('button').count()).toBe(0);
      expect(
        await report
          .locator('[data-occurrence-key]')
          .evaluateAll((items) => items.map((item) => item.getAttribute('data-occurrence-key'))),
      ).toEqual(input.report.top.map(({ key }) => key));
      expect(await report.innerText()).not.toContain('Fixture venue');

      await section.screenshot({
        path: resolve(input.proofDir, `${input.driver}-improvements.png`),
      });
      const readback = await section.innerText();
      const actionStatuses: Record<string, number> = {};
      for (const action of ['apply', 'request_fix']) {
        const response = await context.request.post(
          `${origin}/api/mobile/v1/improvements/${input.proposalId}`,
          { headers: { Origin: origin }, data: { action }, timeout: 300_000 },
        );
        actionStatuses[action] = response.status();
        expect(response.status(), await response.text()).toBe(409);
      }
      await input.actionProbe();
      await input.withdraw();
      expect((await page.reload({ timeout: 300_000 }))?.status()).toBe(200);
      expect(await section.count()).toBe(0);
      if (input.ordinary)
        expect(await page.getByText('No weekly reports are available.').isVisible()).toBe(true);
      await writeFile(
        resolve(input.proofDir, `${input.driver}-readback.json`),
        JSON.stringify(
          {
            entry: input.ordinary ? '/settings → /improvements/weekly' : path,
            previewEnabled: !input.ordinary,
            archived: Boolean(input.archived),
            anonymousStatus,
            otherOwnerStatus,
            signedInStatus: 200,
            actionStatuses,
            hiddenAfterWithdrawal: true,
            proposalId: input.proposalId,
            report: input.report,
            readback,
          },
          null,
          2,
        ),
      );
    } finally {
      await browser.close();
    }
  } catch (error) {
    await mkdir(input.proofDir, { recursive: true });
    await writeFile(resolve(input.proofDir, `${input.driver}-web.log`), logs.join(''));
    throw error;
  } finally {
    await stopWeb(child);
  }
}

async function useAllocatedRehearsalDatabase() {
  const target = assertAllocatedTestTargetMarker({
    databaseUrl: process.env.DATABASE_URL,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
  });
  const db = createDb(target.databaseUrl);
  return {
    db,
    databaseUrl: target.databaseUrl,
    close: async () => {
      await db.$client.end();
    },
  };
}

async function readPreservedReport(directory: string, driver: 'postgres' | 'firestore') {
  const manifest = JSON.parse(await readFile(resolve(directory, 'validation.json'), 'utf8')) as {
    artifactsSha256: Record<string, string>;
  };
  const filename = `${driver}-readback.json`;
  const bytes = await readFile(resolve(directory, filename));
  if (createHash('sha256').update(bytes).digest('hex') !== manifest.artifactsSha256[filename])
    throw new Error('Preserved H2 readback digest mismatch');
  const payload = JSON.parse(bytes.toString('utf8')) as { proposalId?: string; report?: unknown };
  const report = weeklyAuditReport({ weeklyMissedSignalAudit: payload.report });
  if (!report || !payload.proposalId || !/^[a-f0-9-]{36}$/i.test(payload.proposalId))
    throw new Error('Preserved H2 report is invalid');
  return { report, proposalId: payload.proposalId };
}

describe('H2 weekly missed-signal audit', () => {
  it('pins a DST-crossing week and rejects a firing at a different local hour', () => {
    const window = weeklyAuditWindow(due, zone);
    expect(window).toMatchObject({
      start: new Date('2026-10-26T07:00:00Z'),
      end: new Date('2026-11-02T08:00:00Z'),
      startDate: '2026-10-26',
      endDate: '2026-11-02',
      cutoff: due,
    });
    expect(weeklyAuditWindow(due, 'UTC')).toBeNull();
    expect(weeklyAuditWindow(new Date('2026-03-09T16:00:00Z'), zone)).toMatchObject({
      start: new Date('2026-03-02T08:00:00Z'),
      end: new Date('2026-03-09T07:00:00Z'),
    });
  });

  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `runs the authorized week through calendar, Pulse, scheduler and Improvements on ${driver}`,
      { timeout: 1_200_000 },
      async () => {
        if (!process.env.ASSISTANT_TEST_TARGET_TOKEN || process.env.NODE_ENV === 'production')
          throw new Error('Use the disposable pnpm test wrapper');
        // Each driver is a complete synthetic installation. Firestore rejects every SQL access.
        const ordinaryProofDir = process.env.H2_ORDINARY_BROWSER_PROOF_DIR;
        const priorProofDir = process.env.H2_PRIOR_PROOF_DIR;
        const archive =
          ordinaryProofDir && priorProofDir ? { ordinaryProofDir, priorProofDir } : null;
        const sql =
          driver === 'postgres'
            ? await (archive ? useAllocatedRehearsalDatabase() : createIsolatedTestDatabase())
            : undefined;
        const fs = driver === 'firestore' ? emulatorStore() : undefined;
        const db = sql?.db ?? tripwire<Db>('SQL on Firestore');
        try {
          const pgOwner = sql ? (await db.select().from(agents).limit(1))[0] : undefined;
          const agentId = pgOwner?.id ?? randomUUID();
          const owner = { id: agentId, email: ownerEmail, name: 'Synthetic owner', timezone: zone };
          if (fs) {
            await fs.doc('agents', agentId).set({
              ...owner,
              calendarId: null,
              phoneE164: null,
              avatarUrl: null,
              locale: 'en-US',
              signature: 'Synthetic owner',
              workspacePrefix: 'h2-synthetic',
              browserProfilePath: null,
              credentialRefs: {},
              createdAt: due,
              updatedAt: due,
            });
          } else {
            await db.update(agents).set(owner).where(eq(agents.id, agentId));
            await db
              .update(schedules)
              .set({ enabled: false })
              .where(eq(schedules.agentId, agentId));
          }
          const persistence = fs
            ? createFirestoreExecutionPersistence(fs, agentId, space)
            : createPostgresExecutionPersistence(db);
          const reports = fs
            ? createFirestoreWeeklySignalAudit(fs)
            : createPostgresWeeklySignalAudit(db);
          const scheduleStore = fs
            ? new FirestoreScheduleRepository(fs)
            : createPostgresScheduleRepository(db);
          const grant = {
            revision: randomUUID(),
            accountId,
            calendarId,
            timeZone: zone,
            enrolledAt: '2026-10-25T00:00:00Z',
            pulseCadence: 20 as const,
          };
          const taskTemplate = {
            type: 'scheduled',
            job: WEEKLY_SIGNAL_AUDIT.job,
            weeklyAuditGrant: grant,
          };
          const scheduled = await scheduleStore.ensure({
            agentId,
            name: WEEKLY_SIGNAL_AUDIT.name,
            cron: WEEKLY_SIGNAL_AUDIT.cron,
            nextRunAt: due,
            enabled: true,
            taskTemplate,
          });
          const updateGrant = async (enabled: boolean) => {
            const patch = enabled
              ? { enabled, taskTemplate }
              : { enabled, taskTemplate: { type: 'scheduled', job: WEEKLY_SIGNAL_AUDIT.job } };
            if (fs) await fs.doc('schedules', scheduled.id).update(patch);
            else await db.update(schedules).set(patch).where(eq(schedules.id, scheduled.id));
          };

          if (archive) {
            const { proposalId, report: saved } = await readPreservedReport(
              archive.priorProofDir,
              driver,
            );
            // Restore the canonical saved week verbatim, with installation-local authorization.
            const report = {
              ...saved,
              scheduleId: scheduled.id,
              grantRevision: grant.revision,
              scopeKey: weeklyAuditScopeKey(agentId, { scheduleId: scheduled.id, grant }),
            };
            const row = {
              id: proposalId,
              agentId,
              title: WEEKLY_SIGNAL_AUDIT.titlePrefix + report.startDate,
              kind: 'note',
              status: 'open',
              rationale: '',
              evidenceIds: [],
              change: { weeklyMissedSignalAudit: report },
              createdAt: due,
              updatedAt: due,
            };
            if (fs) await fs.doc('improvementProposals', proposalId).set(row);
            else await db.insert(improvementProposals).values(row);
            expect(await reports.listReports(agentId)).toEqual([report]);
            await openImprovements({
              driver,
              databaseUrl: sql?.databaseUrl,
              installationId: fs?.installationId ?? 'h2-rehearsal',
              agentId,
              report,
              proposalId,
              withdraw: () => updateGrant(false),
              proofDir: archive.ordinaryProofDir,
              ordinary: true,
              archived: true,
              actionProbe: async () => {
                if (fs)
                  expect(
                    await new FirestoreWorkspaceImprovementRepository(fs).listOpen(agentId),
                  ).toEqual([]);
                else expect(await listOpenProposals(db, agentId)).toEqual([]);
              },
            });
            expect(await reports.listReports(agentId)).toEqual([]);
            return;
          }

          const startOfWeek = '2026-10-26T07:10:00Z';
          const tied = '2026-11-01T20:00:00Z';
          const sent = '2026-10-30T19:10:00Z';
          const held = '2026-10-30T20:00:00Z';
          const second = '2026-11-01T23:00:00Z';
          const rawEvents = [
            fixtureEvent('source-failure', startOfWeek),
            fixtureEvent('selection-1', '2026-10-27T20:00:00Z'),
            fixtureEvent('selection-2', '2026-10-28T20:00:00Z'),
            fixtureEvent('selection-3', '2026-10-29T20:00:00Z'),
            fixtureEvent('tie-a', tied),
            fixtureEvent('tie-b', tied),
            fixtureEvent('delivered', sent, true),
            fixtureEvent('dispatch-held', held, true),
            fixtureEvent('unresolved', '2026-10-31T20:00:00Z', true),
            {
              ...fixtureEvent('moved', second, true),
              recurringEventId: 'series',
              originalStartTime: { dateTime: '2026-11-01T22:00:00Z' },
            },
          ];
          const client = fixtureCalendar(rawEvents);
          const readCalendar = (timeMin: Date, timeMax: Date) =>
            listEventsInWindow(
              client,
              { timeMin, timeMax, maxResults: 40 },
              { ownerEmail, agentId },
            );
          const source = await readCalendar(
            new Date('2026-10-26T07:00:00Z'),
            new Date('2026-11-02T08:00:00Z'),
          );
          expect(source.complete).toBe(true);
          expect(source.calendarsSearchedIds).toEqual([calendarId]);

          let links: WeeklyAuditReceiptLink[] = [];
          const nativePulse = persistence.pulse ?? postgresPulseRepository(db);
          const admitNotice: PulseRepository['admitNotice'] = async (input) => {
            const result = await nativePulse.admitNotice(input);
            if (result.status === 'persisted' && input.moment.kind === 'event-lead')
              links.push({ momentId: result.momentId, messageId: result.messageId });
            return result;
          };
          const pulse = new Proxy(nativePulse, {
            get(target, property, receiver) {
              if (property === 'admitNotice') return admitNotice;
              const value = Reflect.get(target, property, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          const observed = new Map<string, WeeklyAuditObservation>();
          for (const event of source.events)
            observed.set(event.eventId ?? '', {
              event,
              observedAt: new Date(Date.parse(event.start) - 46 * 60_000),
            });
          for (const time of [...new Set(rawEvents.map((row) => row.start.dateTime))].sort()) {
            const candidates = [...observed.values()].filter(({ event }) => event.start === time);
            expect(candidates.length).toBeGreaterThan(0);
            if (candidates.some(({ event }) => event.eventId === 'unresolved')) continue;
            const deadline = Date.parse(time);
            const ticks = [];
            const interval = grant.pulseCadence * 60_000;
            for (
              let at = Math.ceil((deadline - 45 * 60_000) / interval) * interval;
              at < deadline;
              at += interval
            ) {
              const now = new Date(at);
              links = [];
              let failedSource = false;
              const outcome = await runPulse(
                {
                  db,
                  persistence: { ...persistence, pulse },
                  calendarReader: async ({ timeMin, timeMax }) => {
                    if (deadline === Date.parse(startOfWeek)) {
                      failedSource = true;
                      throw new Error('Synthetic calendar read failed');
                    }
                    return readCalendar(timeMin, timeMax);
                  },
                  notifyOwner: async () => notificationLeg('push', 'held', 'quiet-hours'),
                },
                { now, agentId },
              );
              if (outcome.delivered === 'event-lead') {
                expect(outcome.pinged).toBe(false);
                expect(candidates).toHaveLength(1);
                expect(links).toHaveLength(1);
                const candidate = candidates[0];
                if (!candidate) throw new Error('Missing delivered fixture');
                candidate.notices = links.map((link) => ({
                  ...link,
                  revision: weeklyAuditEventRevision(candidate.event),
                }));
              }
              const result = failedSource
                ? 'source-read'
                : outcome.heldBy === 'min-gap'
                  ? 'quiet'
                  : outcome.heldBy === 'no-candidates'
                    ? 'selection'
                    : 'unknown';
              ticks.push({ at: now, result } as const);
            }
            for (const candidate of candidates)
              candidate.trace = {
                revision: weeklyAuditEventRevision(candidate.event),
                complete: true,
                ticks,
              };
          }

          // The rehearsal collector supplies the authorized source capture and positive tick
          // observations. The audit independently reloads persisted notice and moment links.
          const fire = async (at: Date) => {
            const tasks = await runScheduleBatch(scheduleStore, zone, { now: at });
            expect(tasks).toHaveLength(1);
            const task = tasks[0];
            if (!task) throw new Error('Audit schedule did not fire');
            expect(task.schedule).toBe(WEEKLY_SIGNAL_AUDIT.name);
            return task.taskId;
          };
          const evidence: WeeklyAuditEvidenceReader = async ({
            agentId: actual,
            authority,
            window,
          }) => {
            expect(actual).toBe(agentId);
            expect(authority.grant).toEqual(grant);
            const isUnavailable = window.startDate === '2026-11-09';
            if (!isUnavailable && window.startDate !== '2026-10-26') {
              const empty = await readCalendar(window.start, window.end);
              expect(empty.complete).toBe(true);
              expect(empty.calendarsSearchedIds).toEqual([calendarId]);
              expect(empty.events).toEqual([]);
            }
            return {
              scopeKey: weeklyAuditScopeKey(agentId, authority),
              coverage: isUnavailable ? 'unavailable' : 'complete',
              observations: window.startDate === '2026-10-26' ? [...observed.values()] : [],
            };
          };
          let firstCommit = true;
          const deps: ExecutorDeps = {
            db,
            persistence: {
              ...persistence,
              weeklySignalAudit: {
                ...reports,
                file: async (...args) => {
                  const filed = await reports.file(...args);
                  if (filed && firstCommit) {
                    firstCommit = false;
                    throw new Error('Synthetic task interruption after commit');
                  }
                  return filed;
                },
              },
            },
            weeklyAuditEvidence: evidence,
            dispatcher: tripwire('tool dispatch'),
            router: tripwire('model router'),
          };
          const taskId = await fire(due);
          expect(await executeTask(deps, taskId)).toMatchObject({
            outcome: 'failed',
            detail: 'Error: Synthetic task interruption after commit',
          });
          const [report] = await reports.listReports(agentId);
          expect(report).toMatchObject({
            startDate: '2026-10-26',
            coverage: 'complete',
            eligible: 10,
            delivered: 2,
            quiet: 1,
            misses: 6,
            missesByStage: {
              scheduling: 0,
              'source-read': 1,
              selection: 5,
              delivery: 0,
              timing: 0,
            },
            unresolved: 1,
          });
          if (!report) throw new Error('Report vanished');
          expect(report.top).toHaveLength(5);
          expect(report.top[0]?.stage).toBe('source-read');
          const tieKeys = [...observed.values()]
            .filter(({ event }) => Date.parse(event.start) === Date.parse(tied))
            .map(({ event }) => weeklyAuditHash(accountId, calendarOccurrenceKey(event) ?? ''))
            .sort();
          expect(report.top[4]?.key).toBe(tieKeys[0]);
          expect(report.top.some(({ key }) => key === tieKeys[1])).toBe(false);
          if (fs) expect(await reports.listReports(randomUUID())).toEqual([]);
          else await expect(reports.listReports(randomUUID())).rejects.toThrow('owner row');

          await delay(5_500);
          expect((await executeTask(deps, taskId)).outcome).toBe('done');
          expect(await reports.listReports(agentId)).toEqual([report]);

          for (const time of ['2026-11-09T17:00:00Z', '2026-11-16T17:00:00Z']) {
            expect((await executeTask(deps, await fire(new Date(time)))).outcome).toBe('done');
          }
          expect((await reports.listReports(agentId)).slice(0, 2)).toMatchObject([
            { startDate: '2026-11-09', coverage: 'unavailable', eligible: 0 },
            { startDate: '2026-11-02', coverage: 'complete', eligible: 0 },
          ]);

          const proposalTitle = WEEKLY_SIGNAL_AUDIT.titlePrefix + report.startDate;
          const proposalId = fs
            ? (
                await fs
                  .collection('improvementProposals')
                  .where('title', '==', proposalTitle)
                  .get()
              ).docs[0]?.get('id')
            : (
                await db
                  .select()
                  .from(improvementProposals)
                  .where(
                    and(
                      eq(improvementProposals.agentId, agentId),
                      eq(improvementProposals.title, proposalTitle),
                    ),
                  )
              )[0]?.id;
          if (!proposalId) throw new Error('No persisted report ID');
          const actionProbe = async () => {
            if (fs) {
              const reviews = new FirestoreWorkspaceImprovementRepository(fs);
              expect(await reviews.listOpen(agentId)).toEqual([]);
              await expect(reviews.applyAction(agentId, proposalId, 'apply')).rejects.toThrow(
                'read-only',
              );
            } else {
              expect(await listOpenProposals(db, agentId)).toEqual([]);
              await expect(applyProposal(db, proposalId, agentId)).rejects.toThrow('not found');
            }
          };
          const proofDir = ordinaryProofDir ?? process.env.H2_BROWSER_PROOF_DIR;
          if (proofDir) {
            await openImprovements({
              driver,
              databaseUrl: sql?.databaseUrl,
              installationId: fs?.installationId ?? 'h2-rehearsal',
              agentId,
              report,
              proposalId,
              actionProbe,
              withdraw: () => updateGrant(false),
              proofDir,
              ordinary: Boolean(ordinaryProofDir),
            });
          } else {
            await actionProbe();
            await updateGrant(false);
          }
          expect(await reports.listReports(agentId)).toEqual([]);

          // Re-enroll prospectively with a new revision; revoke while its run is in flight.
          const replacement = {
            ...grant,
            revision: randomUUID(),
            enrolledAt: '2026-11-15T00:00:00Z',
          };
          const reenabled = {
            enabled: true,
            taskTemplate: { ...taskTemplate, weeklyAuditGrant: replacement },
          };
          if (fs) await fs.doc('schedules', scheduled.id).update(reenabled);
          else await db.update(schedules).set(reenabled).where(eq(schedules.id, scheduled.id));
          expect(await reports.listReports(agentId)).toEqual([]);
          const withdrawnTask = await fire(new Date('2026-11-23T17:00:00Z'));
          expect(
            (
              await executeTask(
                {
                  ...deps,
                  weeklyAuditEvidence: async ({ authority }) => {
                    expect(authority.grant).toEqual(replacement);
                    await updateGrant(false);
                    return {
                      scopeKey: weeklyAuditScopeKey(agentId, authority),
                      coverage: 'complete',
                      observations: [],
                    };
                  },
                },
                withdrawnTask,
              )
            ).detail,
          ).toBe('Weekly audit skipped');
          await (fs
            ? fs.doc('schedules', scheduled.id).update(reenabled)
            : db.update(schedules).set(reenabled).where(eq(schedules.id, scheduled.id)));
          expect(await reports.listReports(agentId)).toEqual([]);
        } finally {
          if (fs) await disposeStore(fs);
          if (sql) await sql.close();
        }
      },
    );
  }
});
