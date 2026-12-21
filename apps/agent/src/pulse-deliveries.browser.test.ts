import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { serialize } from 'node:v8';
import { resetConfigForTest } from '@assistant/config';
import { buildEmailContentProvenance, type ExecutorDeps, executeTask } from '@assistant/core';
import {
  agents,
  assertPostgresInstallationOwner,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  createPostgresPulseAdmissionRepository,
  createPostgresPulseCardRatingRepository,
  type Db,
  emailIngest,
  messages,
  notificationPrefs,
  postgresSavedPulseDeliveryClaims,
  proactiveMoments,
  proactivePings,
  pulseCardRatings,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestorePulseCardRatingRepository,
  FirestorePulseRepository,
  firestoreBillNotice,
  firestoreSavedPulseDeliveryClaims,
} from '@assistant/firestore';
import {
  extractBillEmailEvidence,
  notificationDeliveryKey,
  notificationLeg,
  type PulseCardRatingResult,
  type Records,
} from '@assistant/persistence';
import { eq, or } from 'drizzle-orm';
import { chromium, type Page, type Request } from 'playwright';
import { expect, it, vi } from 'vitest';
import {
  decodeRecord,
  encodeRecord,
  InstallationStore,
} from '../../../packages/firestore/src/store.js';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';
import { createBasic5AuthCookie } from '../../../scripts/basic5-browser-acceptance-support.js';
import { policyGatedOutOfBand } from './deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const output = process.env.H3_BROWSER_EVIDENCE_DIR;
const feedbackAcceptance = process.env.E4_CARD_FEEDBACK_ACCEPTANCE === '1';
const ownerEmail = 'owner@example.test';
const space = { provider: 'synthetic', model: 'pulse-test', dimensions: 1536, revision: '1' };
const hour = 3_600_000;
const titleMarker = 'Private fixture source marker';
const deliveryRegion = 'Proactive in-app deliveries';
const billSnoozeAcceptance = process.env.E4_BILL_SNOOZE_ACCEPTANCE === '1';

async function expectTotals(
  page: Page,
  url: string,
  delivered: number,
  kinds: Record<string, number>,
  recordOnly: Record<string, number> = {},
) {
  await page.goto(`${url}/tasks`, { timeout: 240_000, waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Activity', exact: true }).waitFor();
  const card = page.getByRole('region', { name: deliveryRegion });
  await card.waitFor();
  const text = await card.textContent();
  expect(text).toContain(
    `${delivered} ${delivered === 1 ? 'saved Chat delivery' : 'saved Chat deliveries'} in the last 24 hours.`,
  );
  const unmatched = Object.values(recordOnly).reduce((total, count) => total + count, 0);
  if (unmatched) {
    expect(text).toContain(
      `${unmatched} additional ${unmatched === 1 ? 'record' : 'records'} without a verified Chat notice.`,
    );
  } else {
    expect(text).not.toContain('without a verified Chat notice');
  }
  expect(text).not.toContain(titleMarker);
  expect(text).not.toContain('H3-INVOICE');
  const labels = [...new Set([...Object.keys(kinds), ...Object.keys(recordOnly)])];
  expect(await card.locator(':scope > ul > li').allTextContents()).toEqual(
    labels.map((label) => {
      const unmatched = recordOnly[label];
      return `${label} · ${kinds[label] ?? 0} delivered${unmatched ? ` · ${unmatched} record-only` : ''}`;
    }),
  );
}

async function expectPhoneHolds(page: Page, expected: Record<string, string>) {
  const panel = page.getByRole('region', { name: 'Phone alerts held' });
  const text = await panel.textContent();
  const total = Object.keys(expected).length;
  expect(text).toContain(
    `${total} recorded ${total === 1 ? 'hold' : 'holds'} in the last 24 hours.`,
  );
  expect(await panel.locator('h4').allTextContents()).toEqual(Object.keys(expected));
  expect(await panel.locator('dt').allTextContents()).toEqual(Object.values(expected));
  expect(await panel.locator('dd').allTextContents()).toEqual(Array(total).fill('1'));
  expect(text).not.toContain(titleMarker);
}

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(!output || (driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST))(
    feedbackAcceptance
      ? `${driver}: signed-in saved Pulse card and phone API reopen the same private reason`
      : `${driver}: signed-in Activity reports committed Pulse cards and phone policy holds from the disposable store`,
    async () => {
      if (!output) throw new Error('Specify an evidence directory to opt into browser acceptance');
      const asOf = Date.now();
      const at = (hours: number) => new Date(asOf + hours * hour);
      const installation = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
      const db = installation?.db ?? ({} as Db);
      const store = driver === 'firestore' ? emulatorStore() : undefined;
      const workspace = resolve(output, driver);
      await mkdir(workspace, { recursive: true });
      const clockPath = resolve(workspace, 'clock.cjs');
      const clockValue = resolve(workspace, 'clock-value.txt');
      await writeFile(clockValue, String(asOf));
      await writeFile(
        clockPath,
        `
const RealDate = Date;
const { readFileSync } = require('node:fs');
const now = () => Number(readFileSync(${JSON.stringify(clockValue)}, 'utf8'));
globalThis.Date = new Proxy(RealDate, {
  construct(target, args, newTarget) {
    return Reflect.construct(target, args.length ? args : [now()], newTarget);
  },
  get(target, key, receiver) {
    return key === 'now' ? now : Reflect.get(target, key, receiver);
  }
});
`,
      );
      const agentId = store ? randomUUID() : await assertPostgresInstallationOwner(db);
      const port = Number(process.env.H3_BROWSER_PORT ?? 13927);
      const url = `http://127.0.0.1:${port}`;
      const authSecret = randomUUID() + randomUUID();
      const mobileToken = randomUUID();
      const log = await open(resolve(workspace, 'next.log'), 'w');
      const web = spawn(
        process.execPath,
        [
          'node_modules/next/dist/bin/next',
          'dev',
          '--webpack',
          '-H',
          '127.0.0.1',
          '-p',
          String(port),
        ],
        {
          cwd: resolve('apps/web'),
          detached: true,
          stdio: ['ignore', log.fd, log.fd],
          env: {
            PATH: process.env.PATH,
            HOME: workspace,
            NODE_ENV: 'development',
            NODE_OPTIONS: `${feedbackAcceptance ? '' : `--require=${clockPath} `}--import=${resolve('scripts/deny-test-egress.mjs')}`,
            ASSISTANT_TEST_NO_EXTERNAL_CREDENTIALS: '1',
            NEXT_TELEMETRY_DISABLED: '1',
            METADATA_SERVER_DETECTION: 'none',
            DATABASE_URL: installation?.databaseUrl ?? process.env.DATABASE_URL,
            PERSISTENCE_DRIVER: driver,
            FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST,
            FIRESTORE_AGENT_ID: agentId,
            ASSISTANT_WORKSPACE_ID: store?.installationId ?? 'synthetic',
            GCP_PROJECT: store ? 'demo-assistant-test' : '',
            FIRESTORE_DATABASE_ID: '(default)',
            FIRESTORE_EMBEDDING_SPACE: JSON.stringify(space),
            AUTH_URL: url,
            MOBILE_API_TOKEN: mobileToken,
            AUTH_SECRET: authSecret,
            OWNER_EMAIL: ownerEmail,
            OWNER_AUTH_MODE: 'google',
            AUTH_GOOGLE_ID: 'synthetic.apps.googleusercontent.test',
            AUTH_GOOGLE_SECRET: 'synthetic-oauth-unused',
            AUTH_TRUST_HOST: 'true',
            AUTH_DEV_BYPASS: 'false',
            AUTH_LOCALHOST_BYPASS: 'false',
            QUEUE_DRIVER: 'inert',
          },
        },
      );
      const webClosed = new Promise((done) => web.once('close', done));
      try {
        vi.stubEnv('OWNER_EMAIL', ownerEmail);
        vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'false');
        resetConfigForTest();
        if (store) {
          await store.doc('agents', agentId).set({
            id: agentId,
            name: 'Synthetic assistant',
            email: 'assistant@example.test',
            timezone: 'UTC',
          });
          await seedBudget(store);
        }
        const persistence = store
          ? createFirestoreExecutionPersistence(store, agentId, space)
          : createPostgresExecutionPersistence(db);
        const policy = persistence.nudgePolicy;
        if (!policy) throw new Error('Expected the real nudge policy repository');
        const policyOwner = { id: agentId, timezone: 'UTC' };
        async function preferences(cap: number | null, quietAt?: Date) {
          const minute = quietAt ? quietAt.getUTCHours() * 60 + quietAt.getUTCMinutes() : 0;
          const row = {
            agentId,
            ambientDailyCap: cap,
            quietStartMin: quietAt ? minute : null,
            quietEndMin: quietAt ? (minute + 1) % 1440 : null,
          };
          if (store) await store.doc('notificationPrefs', agentId).set(row, { merge: true });
          else
            await db.insert(notificationPrefs).values(row).onConflictDoUpdate({
              target: notificationPrefs.agentId,
              set: row,
            });
        }
        const chat = store
          ? new FirestoreApplicationChatPersistence(store, agentId)
          : createPostgresApplicationChatPersistence(db);
        const primary = await chat.getOrCreatePrimaryConversation(agentId);
        const heads = new Map<
          string,
          { threadId: string; latestMessageId: string; latestReceivedAt: Date }
        >();
        async function seedMail(suffix: string, invoice?: string) {
          const id = randomUUID();
          const threadId = `synthetic-thread-${suffix}`;
          const due = at(24).toLocaleDateString('en-US', {
            month: 'long',
            day: 'numeric',
            year: 'numeric',
            timeZone: 'UTC',
          });
          const body = invoice
            ? `Invoice ${invoice}: USD 42.15 is due on ${due}.`
            : 'Please confirm the community market volunteer rota.';
          const provenance = buildEmailContentProvenance({
            subject: titleMarker,
            fullBody: body,
            storedBody: body,
            messagePrefix: '',
            mode: 'direct',
            authenticated: true,
            parts: [{ path: '0', mimeType: 'text/plain', quoteMarkup: false, replyHeaders: false }],
          });
          const issuer = 'market@example.test';
          const billEvidence = extractBillEmailEvidence({ agentId, issuer, body, provenance });
          if (invoice) expect(billEvidence).toMatchObject({ kind: 'invoice', invoiceId: invoice });
          const row = {
            id,
            agentId,
            conversationId: primary.id,
            channelMessageId: `gmail:${id}`,
            providerMessageId: id,
            providerThreadId: threadId,
            providerReceivedAt: at(-16),
            fromEmail: issuer,
            subject: titleMarker,
            category: 'personal',
            importance: 5,
            actionable: true,
            contentTrust: 'known' as const,
            ingestMode: 'direct' as const,
            authenticated: true,
            admittedSourceKind: 'automated_source' as const,
            emailContentProvenance: provenance,
            admittedSourceId: `source-${id}`,
            hasExternalOrUnknown: false,
            billEvidence,
            // The held-push control needs an actual mail reminder. Invoice admission
            // independently requires no owner decision.
            obligationStatus: invoice ? 'unknown' : 'open',
            obligationVersion: invoice ? 0 : 1,
            obligationDecision: invoice ? null : 'confirm_open',
            obligationDecisionAt: invoice ? null : at(-15),
            pipelineStage: 'complete',
            createdAt: at(-16),
            updatedAt: at(-16),
          };
          if (store) await store.doc('emailIngest', id).set(encodeRecord(row));
          else await db.insert(emailIngest).values(row);
          heads.set(threadId, { threadId, latestMessageId: id, latestReceivedAt: at(-16) });
        }
        let includeCalendar = false;
        const readCalendar = vi.fn<NonNullable<ExecutorDeps['calendarReader']>>(async () => ({
          complete: true,
          events: includeCalendar
            ? [
                {
                  summary: titleMarker,
                  start: new Date(at(-2).getTime() + 10 * 60_000).toISOString(),
                  end: at(-1).toISOString(),
                  allDay: false,
                  eventId: 'synthetic-calendar-event',
                  location: 'Community market hall',
                  calendar: 'Fixture calendar',
                  attendees: [`${ownerEmail} (needsAction)`],
                },
              ]
            : [],
        }));
        const transport = vi.fn(async () =>
          notificationLeg('push', 'failed', 'synthetic-transport'),
        );
        const notify = vi.fn(
          policyGatedOutOfBand(policy, async () => policyOwner, {
            notifyOwner: transport,
            notifyApprovals: async () => undefined,
          }).notifyOwner,
        );
        const deps: ExecutorDeps = {
          db,
          persistence,
          router: {} as ExecutorDeps['router'],
          dispatcher: {} as ExecutorDeps['dispatcher'],
          emailThreadReader: async ({ threadId }) => heads.get(threadId) ?? null,
          calendarReader: readCalendar,
          notifyOwner: notify,
        };
        async function run(hours: number, expected: string) {
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(at(hours));
          try {
            const { task } = await persistence.tasks.createTask({
              agentId,
              type: 'scheduled',
              trust: 'assistant',
              title: 'Synthetic Pulse check',
              runAfter: null,
              trigger: { source: 'schedule', payload: { job: 'pulse.check' } },
            });
            const result = await executeTask(deps, task.id);
            expect(result).toMatchObject({
              outcome: 'done',
              detail: expect.stringContaining(expected),
            });
          } finally {
            vi.useRealTimers();
          }
        }
        const readClaims = store
          ? firestoreSavedPulseDeliveryClaims(store)
          : postgresSavedPulseDeliveryClaims(db);
        const claims = () => readClaims(agentId, at(0));
        for (let check = 0; check < 150; check++) {
          try {
            await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
            break;
          } catch {
            if (web.exitCode !== null || check === 149)
              throw new Error('Local Activity server did not start');
            await delay(500);
          }
        }
        // Warm the normal route before launching Chrome to avoid overlapping
        // the cold webpack compile with browser startup.
        if (!feedbackAcceptance)
          await fetch(`${url}/tasks`, { signal: AbortSignal.timeout(240_000) });
        const cookie = await createBasic5AuthCookie({
          email: ownerEmail,
          subject: 'h3-synthetic-owner',
          formSessionScope: 'h3-synthetic-owner-session',
          secret: authSecret,
        });
        if (feedbackAcceptance || process.env.H3_RATINGS_ACCEPTANCE === '1') {
          const warmed = await fetch(`${url}/chat/${primary.id}`, {
            headers: { cookie: `${cookie.name}=${cookie.value}` },
            signal: AbortSignal.timeout(300_000),
          });
          expect(warmed.status).toBe(200);
          await warmed.arrayBuffer();
        }
        const browser = await chromium.launch({ channel: 'chrome', headless: true });
        try {
          const context = await browser.newContext({
            viewport: { width: 900, height: 850 },
            reducedMotion: 'reduce',
          });
          await context.route('**/*', (route) =>
            new URL(route.request().url()).origin === url ? route.continue() : route.abort(),
          );
          const page = await context.newPage();
          page.setDefaultNavigationTimeout(180_000);
          if (feedbackAcceptance) {
            await context.addCookies([{ ...cookie, url, httpOnly: true }]);
            includeCalendar = true;
            await run(-2, 'event-lead delivered');
            const initial = store
              ? (
                  await store.collection('pulseCardRatings').where('agentId', '==', agentId).get()
                ).docs.map((doc) => decodeRecord<Records['pulseCardRatings']>(doc.data()))
              : await db
                  .select()
                  .from(pulseCardRatings)
                  .where(eq(pulseCardRatings.agentId, agentId));
            expect(initial).toHaveLength(1);
            const delivery = initial[0];
            if (!delivery) throw new Error('No admitted rating delivery');
            const phoneURL = `${url}/api/mobile/v1/chat/pulse-rating?${new URLSearchParams({
              conversationId: primary.id,
              messageId: delivery.messageId,
              cardId: delivery.cardId,
            })}`;
            const headers = {
              Authorization: `Bearer ${mobileToken}`,
              'Content-Type': 'application/json',
            };
            const phoneRequest = (target: URL | string, options?: RequestInit) =>
              fetch(target, { signal: AbortSignal.timeout(90_000), ...options });
            const read = async () => {
              const response = await phoneRequest(phoneURL, { headers });
              expect(response.status).toBe(200);
              return (await response.json()) as PulseCardRatingResult;
            };
            expect((await phoneRequest(phoneURL)).status).toBe(401);
            const wrongCard = new URL(phoneURL);
            wrongCard.searchParams.set('cardId', 'event-lead:unrelated');
            expect((await phoneRequest(wrongCard, { headers })).status).toBe(404);
            const before = await read();
            expect(before).toEqual({ receipt: { revision: 0, verdict: null }, conflict: false });
            await page.goto(`${url}/chat/${primary.id}`, { waitUntil: 'domcontentloaded' });
            const card = page.locator(`[id="message-${delivery.messageId}"] [data-response-card]`);
            await card.getByRole('button', { name: 'Not useful', exact: true }).click();
            await card.getByRole('button', { name: 'Cancel', exact: true }).click();
            expect(await read()).toEqual(before);
            await card.getByRole('button', { name: 'Not useful', exact: true }).click();
            await card.getByLabel('Feedback reason').selectOption('wrong_or_outdated');
            await card.getByRole('button', { name: 'Save feedback' }).click();
            const confirmed = card.getByText('Reason saved · Wrong or outdated', { exact: true });
            await confirmed.waitFor();
            const saved = await read();
            expect(saved).toMatchObject({
              receipt: { revision: 1, verdict: 'not_useful' },
              feedback: { reason: 'wrong_or_outdated', operationId: expect.any(String) },
            });
            if (!saved.feedback) throw new Error('Missing canonical feedback receipt');
            const repeated = await phoneRequest(phoneURL, {
              method: 'POST',
              headers,
              body: JSON.stringify({
                verdict: 'not_useful',
                expectedRevision: 0,
                reason: saved.feedback.reason,
                operationId: saved.feedback.operationId,
              }),
            });
            expect(repeated.status).toBe(200);
            expect(await repeated.json()).toEqual(saved);
            await page.reload({ waitUntil: 'domcontentloaded' });
            await confirmed.waitFor();
            await card.screenshot({ path: resolve(workspace, 'reason-reopened.png') });
            if (store) {
              const message = page.locator(`[id="message-${delivery.messageId}"]`);
              await card.getByRole('button', { name: 'Dismiss card', exact: true }).click();
              const reveal = message.getByRole('button', { name: 'Show card', exact: true });
              await reveal.waitFor();
              const dismissed = await read();
              expect(dismissed).toMatchObject({
                ...saved,
                dismissal: { operationId: expect.any(String), dismissedAt: expect.any(String) },
              });
              await page.reload({ waitUntil: 'domcontentloaded' });
              await reveal.waitFor();
              await reveal.click();
              await confirmed.waitFor();
              expect(await read()).toEqual(dismissed);
              await page.goto(`${url}/tasks`, { waitUntil: 'domcontentloaded' });
              const row = page
                .locator('#pulse-card-usefulness')
                .locator('..')
                .getByRole('row')
                .filter({
                  has: page.getByRole('rowheader', { name: 'Upcoming events', exact: true }),
                });
              await row.waitFor();
              const cells = await row.getByRole('cell').allTextContents();
              expect(cells).toEqual(['1', '1', '0', '1', '0%', '1']);
              await writeFile(
                resolve(workspace, 'dismissal-readback.json'),
                JSON.stringify({ dismissed, cells }, null, 2),
              );
            }
            await writeFile(
              resolve(workspace, 'e4-feedback-readback.json'),
              JSON.stringify(
                {
                  driver,
                  cardId: delivery.cardId,
                  messageId: delivery.messageId,
                  before,
                  saved,
                },
                null,
                2,
              ),
            );
            return;
          }
          await page.goto(`${url}/tasks`, { timeout: 240_000, waitUntil: 'domcontentloaded' });
          await page.waitForURL('**/api/auth/signin*');
          expect(await page.getByRole('region', { name: deliveryRegion }).count()).toBe(0);
          await context.addCookies([{ ...cookie, url, httpOnly: true }]);
          if (billSnoozeAcceptance) {
            await preferences(6);
            await seedMail('bill-b', 'H3-INVOICE-B');
            await run(-8, 'bill-due delivered');
            const ratings = store
              ? (
                  await store.collection('pulseCardRatings').where('agentId', '==', agentId).get()
                ).docs.map((doc) => decodeRecord<Records['pulseCardRatings']>(doc.data()))
              : await db
                  .select()
                  .from(pulseCardRatings)
                  .where(eq(pulseCardRatings.agentId, agentId));
            const [invoiceCard] = ratings;
            if (!invoiceCard || ratings.length !== 1)
              throw new Error('Expected one saved invoice card');
            if (store) {
              await page.goto(`${url}/chat/${primary.id}`, { waitUntil: 'domcontentloaded' });
            }
            const billSnoozeCard = page
              .locator(`[id="message-${invoiceCard.messageId}"] [data-response-card]`)
              .filter({ hasText: 'Invoice H3-INVOICE-B' });
            const snoozeButton = billSnoozeCard.getByRole('button', { name: 'Snooze for 1 day' });
            const snoozeTarget = {
              conversationId: primary.id,
              messageId: invoiceCard.messageId,
              cardId: invoiceCard.cardId,
            };
            const mobileURL = `${url}/api/mobile/v1/chat/delivery-notice?${new URLSearchParams(snoozeTarget)}`;
            const mobile = (
              decision?: 'snooze' | 'done',
              operationId?: string,
              expectedVersion = 0,
            ) =>
              fetch(mobileURL, {
                method: decision ? 'POST' : 'GET',
                headers: {
                  authorization: `Bearer ${mobileToken}`,
                  'content-type': 'application/json',
                },
                body: decision
                  ? JSON.stringify({ decision, operationId, expectedVersion })
                  : undefined,
              });
            expect((await fetch(mobileURL)).status).toBe(401);
            if (store) {
              expect(await (await mobile()).json()).toMatchObject({
                status: 'active',
                version: 0,
                canSnooze: true,
              });
              expect((await mobile('done', randomUUID())).status).toBe(400);
              const clock = new InstallationStore(store.db, store.installationId, () => at(0));
              const read = (choice?: Parameters<typeof firestoreBillNotice>[3]) =>
                firestoreBillNotice(clock, agentId, snoozeTarget, choice);
              const messageRef = store.doc('messages', invoiceCard.messageId);
              const beforeParts = (await messageRef.get()).get('parts');
              const savedCard = beforeParts.find(
                (part: { data?: { id?: string } }) => part.data?.id === invoiceCard.cardId,
              );
              const providerId = savedCard.data.billSourceURL.split('/').at(-1);
              const sourceRef = store.doc('emailIngest', providerId);
              const sourceBefore = (await sourceRef.get()).data();
              if (!sourceBefore) throw new Error('Missing exact saved invoice source');
              const refs = [
                ['agents', agentId],
                ['conversations', primary.id],
                ['messages', invoiceCard.messageId],
                ['proactiveMoments', invoiceCard.momentId],
                ['emailIngest', providerId],
              ] as const;
              const records = await Promise.all(
                refs.map(async ([collection, id]) => {
                  const snapshot = await store.doc(collection, id).get();
                  if (!snapshot.exists) throw new Error(`Missing synthetic ${collection} record`);
                  return { collection, id, data: decodeRecord(snapshot.data()) };
                }),
              );
              await writeFile(
                resolve(workspace, 'native-invoice-fixture.bin'),
                serialize({ agentId, snoozeTarget, asOf, records }),
              );
              const approvalsBefore = (await store.collection('approvals').get()).docs.map((doc) =>
                doc.data(),
              );
              expect(await read()).toEqual({
                version: 0,
                status: 'active',
                remainingMs: 0,
                receipt: null,
              });
              const [snoozeRequest] = await Promise.all([
                page.waitForRequest(
                  (request) =>
                    request.method() === 'POST' &&
                    request.postData()?.includes(invoiceCard.cardId) === true &&
                    request.postData()?.includes('"operationId"') === true,
                ),
                snoozeButton.click(),
              ]);
              const actionId = snoozeRequest.headers()['next-action'];
              expect(actionId).toBeTruthy();
              const isNoticeRead = (request: Request) =>
                request.method() === 'POST' &&
                request.headers()['next-action'] === actionId &&
                request.postData()?.includes(invoiceCard.cardId) === true &&
                !request.postData()?.includes('"operationId"');
              await billSnoozeCard.getByText(/Snoozed until/).waitFor();
              expect(await billSnoozeCard.getByText('$42.15 due', { exact: false }).count()).toBe(
                0,
              );
              const saved = await read();
              if (!saved?.receipt) throw new Error('Missing canonical snooze receipt');
              const { operationId, expectedVersion, snoozedUntil } = saved.receipt;
              const choice = { operationId, expectedVersion };
              expect(saved).toMatchObject({
                status: 'snoozed',
                version: 1,
                remainingMs: 24 * hour,
              });
              expect(snoozedUntil).toBe(at(24).toISOString());
              expect(await read(choice)).toEqual(saved);
              const nativeDuplicate = await mobile('snooze', operationId);
              expect(nativeDuplicate.status).toBe(200);
              expect(await nativeDuplicate.json()).toMatchObject({
                ...saved,
                operationId,
                snoozedUntil,
                canSnooze: false,
              });

              expect(await read({ operationId: randomUUID(), expectedVersion: 0 })).toEqual(saved);
              expect(
                await firestoreBillNotice(clock, randomUUID(), snoozeTarget, choice),
              ).toBeNull();
              expect(
                await firestoreBillNotice(
                  clock,
                  agentId,
                  {
                    ...snoozeTarget,
                    messageId: randomUUID(),
                  },
                  choice,
                ),
              ).toBeNull();
              await page.clock.install({ time: at(26) });
              await page.reload({ waitUntil: 'domcontentloaded' });
              await billSnoozeCard.getByText(/Snoozed until/).waitFor();
              await billSnoozeCard.screenshot({
                path: resolve(workspace, 'bill-notice-reopened.png'),
              });

              // Refresh the same synthetic owner's session for the boundary
              // clock. Keep the browser ahead and the reopened page in place.
              vi.useFakeTimers({ toFake: ['Date'] });
              vi.setSystemTime(new Date(+at(24) - 2000));
              const expiryCookie = await createBasic5AuthCookie({
                email: ownerEmail,
                subject: 'h3-synthetic-owner',
                formSessionScope: 'h3-synthetic-owner-session',
                secret: authSecret,
              }).finally(() => vi.useRealTimers());
              await context.addCookies([{ ...expiryCookie, url, httpOnly: true }]);
              await page.evaluate(`(() => {
                document.documentElement.dataset.billExpiryProof = '0';
                window.addEventListener('focus', () => {
                  document.documentElement.dataset.billExpiryProof = 'focus';
                });
              })()`);
              expect(await page.evaluate(() => Date.now())).toBeGreaterThan(+at(24));
              await writeFile(clockValue, String(+at(24) - 2000));
              const earlyRead = page.waitForResponse((response) =>
                isNoticeRead(response.request()),
              );
              await page.clock.fastForward(24 * hour + 1000);
              const earlyBody = await (await earlyRead).text();
              expect(earlyBody).toContain('"remainingMs":2000');
              expect(earlyBody).toContain(operationId);
              expect(await billSnoozeCard.getByText(/Snoozed until/).isVisible()).toBe(true);

              // Interrupt the next timer read, then let its automatic retry reach Firestore.
              let interrupted = false;
              await page.route(`**/chat/${primary.id}`, async (route) => {
                if (interrupted || !isNoticeRead(route.request())) return route.fallback();
                interrupted = true;
                await route.abort('failed');
              });
              await writeFile(clockValue, String(+at(24)));
              const retryMessage = billSnoozeCard.getByText(
                'Could not refresh this notice. Retrying…',
              );
              await expect
                .poll(async () => {
                  await page.clock.fastForward(1000);
                  return retryMessage.isVisible();
                })
                .toBe(true);
              expect(interrupted).toBe(true);
              const retryRead = page.waitForResponse(
                (response) => response.ok() && isNoticeRead(response.request()),
              );
              // The failed read has already scheduled its five-second retry.
              await page.clock.fastForward(5000);
              const retryBody = await (await retryRead).text();
              expect(retryBody).toContain('"remainingMs":0');
              expect(retryBody).toContain(operationId);
              await snoozeButton.waitFor();
              await billSnoozeCard.getByRole('link', { name: 'Open bill email' }).waitFor();
              expect(await billSnoozeCard.getByText(/Snoozed until/).count()).toBe(0);
              expect(await retryMessage.count()).toBe(0);
              expect(await page.locator('html').getAttribute('data-bill-expiry-proof')).toBe('0');
              await billSnoozeCard.screenshot({
                path: resolve(workspace, 'bill-notice-expired.png'),
              });
              const expiry = new InstallationStore(store.db, store.installationId, () => at(24));
              const current = { ...saved, status: 'active', remainingMs: 0 };
              expect(await firestoreBillNotice(expiry, agentId, snoozeTarget)).toEqual(current);
              expect(await firestoreBillNotice(expiry, agentId, snoozeTarget, choice)).toEqual(
                current,
              );
              const newerId = randomUUID();
              const newerRef = store.doc('emailIngest', newerId);
              const newer = {
                ...decodeRecord<Records['emailIngest']>(sourceBefore),
                id: newerId,
                channelMessageId: `gmail:${newerId}`,
                providerMessageId: newerId,
                providerReceivedAt: at(-1),
                billEvidence: null,
              };
              const secondChoice = { operationId: randomUUID(), expectedVersion: 1 };
              await newerRef.set(encodeRecord(newer));
              expect(
                await firestoreBillNotice(expiry, agentId, snoozeTarget, secondChoice),
              ).toBeNull();
              const payment = {
                ...newer,
                providerThreadId: 'independent-invoice-receipt-fixture',
                billEvidence: {
                  ...decodeRecord<Records['emailIngest']>(sourceBefore).billEvidence,
                  kind: 'paid-in-full',
                  evidenceLine:
                    'Payment received in full for invoice H3-INVOICE-B: USD 42.15. Balance due: USD 0.00.',
                },
              };
              await newerRef.set(encodeRecord(payment));
              expect(
                await firestoreBillNotice(expiry, agentId, snoozeTarget, secondChoice),
              ).toBeNull();
              await newerRef.delete();
              expect(await firestoreBillNotice(expiry, agentId, snoozeTarget)).toEqual(current);
              expect((await sourceRef.get()).data()).toEqual(sourceBefore);
              expect(
                (await store.collection('approvals').get()).docs.map((doc) => doc.data()),
              ).toEqual(approvalsBefore);
              const afterParts = (await messageRef.get()).get('parts');
              expect(afterParts).toEqual(
                beforeParts.map((part: { data?: { id?: string } }) =>
                  part.data?.id === invoiceCard.cardId
                    ? { ...part, data: { ...part.data, billNoticeSnooze: saved.receipt } }
                    : part,
                ),
              );
              const nativeWrite = await mobile('snooze', secondChoice.operationId, 1);
              expect(nativeWrite.status).toBe(200);
              const nativeReceipt = await nativeWrite.json();
              expect(nativeReceipt).toMatchObject({
                status: 'snoozed',
                version: 2,
                receipt: secondChoice,
              });
              expect(await (await mobile()).json()).toEqual(nativeReceipt);
              await page.reload({ waitUntil: 'domcontentloaded' });
              await billSnoozeCard.getByText(/Snoozed until/).waitFor();
              expect((await sourceRef.get()).data()).toEqual(sourceBefore);
              expect(
                (await store.collection('approvals').get()).docs.map((doc) => doc.data()),
              ).toEqual(approvalsBefore);
              await writeFile(
                resolve(workspace, 'bill-notice-snooze.json'),
                JSON.stringify(
                  {
                    snoozeTarget,
                    saved,
                    earlyRemainingMs: 2000,
                    transientReadRetried: true,
                    expiredWithoutReloadOrFocus: current,
                    nativeReceipt,
                  },
                  null,
                  2,
                ),
              );
            } else {
              expect((await mobile()).status).toBe(404);
              // The web Chat entry point is Firestore-only. Read the original
              // PostgreSQL message to qualify historical source preservation.
              const [savedNotice] = await db
                .select({ parts: messages.parts })
                .from(messages)
                .where(eq(messages.id, invoiceCard.messageId));
              expect(savedNotice?.parts).toEqual(
                expect.arrayContaining([
                  expect.objectContaining({
                    type: 'data-card',
                    data: expect.objectContaining({
                      id: invoiceCard.cardId,
                      billSourceURL: expect.stringMatching(
                        /^https:\/\/mail\.google\.com\/mail\/u\/0\/#all\/[A-Za-z0-9_-]+$/,
                      ),
                    }),
                  }),
                ]),
              );
            }

            return;
          }
          await expectTotals(page, url, 0, {});
          if (process.env.H3_RATINGS_ACCEPTANCE === '1') {
            const empty = page.getByRole('region', { name: 'Pulse card usefulness' });
            for (const kind of ['Upcoming events', 'Bills due']) {
              expect(
                await empty.getByRole('row', { name: kind }).getByRole('cell').allTextContents(),
              ).toEqual(['0', '0', '0', '—']);
            }
          }
          expect(
            await page
              .getByRole('navigation', { name: 'Main navigation' })
              .getByRole('link', { name: 'Activity', exact: true })
              .getAttribute('aria-current'),
          ).toBe('page');

          await expectPhoneHolds(page, {});
          await preferences(1);
          expect(
            await policy.evaluate(policyOwner, {
              urgency: 'ambient',
              now: at(-10),
              channel: 'synthetic-unrelated',
            }),
          ).toEqual({ deliver: true });
          await seedMail('mail');
          await run(-10, 'mail-action delivered');
          await preferences(null);
          await seedMail('bill-a1', 'H3-INVOICE-A');
          await seedMail('bill-a2', 'H3-INVOICE-A');
          await seedMail('bill-b', 'H3-INVOICE-B');
          await run(-8, 'bill-due delivered');
          await run(-6, 'bill-due delivered');
          expect(await claims()).toHaveLength(3);
          await expectTotals(page, url, 3, { 'Mail actions': 1, 'Bills due': 2 });
          await expectPhoneHolds(page, { 'Mail actions': 'Daily alert limit' });

          includeCalendar = true;
          const calendarCalls = readCalendar.mock.calls.length;
          await run(-5.5, 'min-gap');
          expect(readCalendar).toHaveBeenCalledTimes(calendarCalls);
          includeCalendar = false;
          await run(-4, 'pulse: quiet');
          await expectTotals(page, url, 3, { 'Mail actions': 1, 'Bills due': 2 });
          includeCalendar = true;
          await preferences(null, at(-2));
          await run(-2, 'event-lead delivered');
          expect(notify).toHaveBeenCalledTimes(4);
          expect(transport).toHaveBeenCalledTimes(2);

          const delivered = await claims();
          expect(delivered).toHaveLength(4);
          expect(delivered.every(({ hasSavedNotice }) => hasSavedNotice)).toBe(true);
          const persisted = store
            ? (
                await store.collection('messages').where('conversationId', '==', primary.id).get()
              ).docs.map((doc) => doc.get('parts'))
            : (
                await db
                  .select({ parts: messages.parts })
                  .from(messages)
                  .where(eq(messages.conversationId, primary.id))
              ).map((row) => row.parts);
          const noticeKeys = persisted.flatMap((parts) =>
            Array.isArray(parts)
              ? parts.filter((part) => part.type === 'data-card').map((part) => part.data.id)
              : [],
          );
          expect(noticeKeys.sort()).toEqual(delivered.map((row) => row.momentKey).sort());
          await expectTotals(page, url, 4, {
            'Upcoming events': 1,
            'Mail actions': 1,
            'Bills due': 2,
          });
          const categorized = {
            'Upcoming events': 'Quiet hours',
            'Mail actions': 'Daily alert limit',
          };
          await expectPhoneHolds(page, categorized);
          const calendarNotice = notify.mock.calls[3]?.[0];
          const mailNotice = notify.mock.calls[0]?.[0];
          if (!calendarNotice?.pulseMomentId || !mailNotice?.pulseMomentId)
            throw new Error('Ordinary Pulse did not pass the committed moment identity');
          const readPingRows = async () =>
            store
              ? (
                  await store.collection('proactivePings').where('agentId', '==', agentId).get()
                ).docs.map((doc) => ({
                  id: doc.get('id') as string,
                  pulseMomentId: doc.get('pulseMomentId') as string | undefined,
                  delivered: doc.get('delivered') as boolean,
                  reason: doc.get('reason') as string | null,
                }))
              : db.select().from(proactivePings).where(eq(proactivePings.agentId, agentId));
          const exact = (await readPingRows()).filter((row) => row.pulseMomentId);
          expect(exact).toHaveLength(2);
          expect(exact).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                pulseMomentId: mailNotice.pulseMomentId,
                delivered: false,
                reason: 'daily-cap',
              }),
              expect.objectContaining({
                pulseMomentId: calendarNotice.pulseMomentId,
                delivered: false,
                reason: 'quiet-hours',
              }),
            ]),
          );
          for (const notice of [mailNotice, calendarNotice]) {
            const momentKey = noticeKeys.find(
              (key) => notificationDeliveryKey('pulse-notice', key) === notice.deliveryKey,
            );
            expect(momentKey).toBeDefined();
            const row = store
              ? (await store.doc('proactiveMoments', notice.pulseMomentId as string).get()).data()
              : (
                  await db
                    .select()
                    .from(proactiveMoments)
                    .where(eq(proactiveMoments.id, notice.pulseMomentId as string))
                )[0];
            expect(row).toMatchObject({
              id: notice.pulseMomentId,
              agentId,
              momentKey,
              pinged: false,
            });
          }
          if (process.env.H3_RATINGS_ACCEPTANCE === '1') {
            const repository = store
              ? new FirestorePulseCardRatingRepository(store)
              : createPostgresPulseCardRatingRepository(db);
            const readRatings = async () =>
              store
                ? (
                    await store.collection('pulseCardRatings').where('agentId', '==', agentId).get()
                  ).docs.map((doc) => decodeRecord<Records['pulseCardRatings']>(doc.data()))
                : db.select().from(pulseCardRatings).where(eq(pulseCardRatings.agentId, agentId));
            const initial = await readRatings();
            expect(initial).toHaveLength(4);
            expect(
              initial.every(({ revision, verdict }) => revision === 0 && verdict === null),
            ).toBe(true);
            const eventRating = initial.find(
              ({ momentId }) => momentId === calendarNotice.pulseMomentId,
            );
            const mailRating = initial.find(
              ({ momentId }) => momentId === mailNotice.pulseMomentId,
            );
            if (!mailRating) throw new Error('Missing rating link for held mail alert');
            const billA = initial.find(({ cardId }) => cardId.includes('H3-INVOICE-A'));
            const billB = initial.find(({ cardId }) => cardId.includes('H3-INVOICE-B'));
            // Invoice keys are source-derived. Resolve the stored card title if the key hashes it.
            async function invoiceRating(invoice: string, fallback?: Records['pulseCardRatings']) {
              if (fallback) return fallback;
              for (const row of initial) {
                const notice = store
                  ? (await store.doc('messages', row.messageId).get()).get('parts')
                  : (
                      await db
                        .select({ parts: messages.parts })
                        .from(messages)
                        .where(eq(messages.id, row.messageId))
                    )[0]?.parts;
                if (JSON.stringify(notice)?.includes(invoice)) return row;
              }
              throw new Error('Missing invoice rating delivery');
            }
            const firstBill = await invoiceRating('H3-INVOICE-A', billA);
            const secondBill = await invoiceRating('H3-INVOICE-B', billB);
            if (!eventRating) throw new Error('Missing rating link for held calendar alert');
            const chatUrl = `${url}/chat/${primary.id}`;
            const otherTab = await context.newPage();
            await page.goto(chatUrl, { waitUntil: 'domcontentloaded' });
            await otherTab.goto(chatUrl, { waitUntil: 'domcontentloaded' });
            const groups = page.getByRole('group', { name: 'Was this card useful?' });
            try {
              await expect.poll(() => groups.count(), { timeout: 60_000 }).toBe(4);
            } catch (error) {
              await page.screenshot({ path: resolve(workspace, 'rating-controls-failure.png') });
              throw error;
            }
            // Use exact card shells to keep a nearby card or reply footer out of the action.
            const ratingShell = (tab: Page, title: string) =>
              tab
                .locator(
                  title === titleMarker
                    ? `[id="message-${eventRating.messageId}"] [data-response-card]`
                    : '[data-response-card]',
                )
                .filter({ has: tab.getByText(title, { exact: true }) })
                .getByRole('group', { name: 'Was this card useful?' });
            const verdictButton = (tab: Page, title: string, name: string, pressed: boolean) =>
              ratingShell(tab, title)
                .getByRole('button', { name, exact: true })
                .and(tab.locator(`button[aria-pressed="${pressed}"]`));
            const waitForVerdict = (tab: Page, title: string, name: string, pressed = true) =>
              verdictButton(tab, title, name, pressed).waitFor({ timeout: 45_000 });
            const eventControl = ratingShell(page, titleMarker);
            const eventWrite = page.waitForRequest(
              (request) =>
                request.method() === 'POST' &&
                request.postData()?.includes(eventRating.messageId) === true &&
                request.postData()?.includes('"useful"') === true,
            );
            await eventControl.getByRole('button', { name: 'Useful', exact: true }).click();
            const authorized = await eventWrite;
            await waitForVerdict(page, titleMarker, 'Useful');

            const mailControl = page
              .locator(`[id="message-${mailRating.messageId}"]`)
              .getByRole('group', { name: 'Was this card useful?' });
            await mailControl
              .getByRole('button', { name: 'Useful', exact: true })
              .and(page.locator('button[aria-pressed="false"]'))
              .click();
            await mailControl
              .getByRole('button', { name: 'Useful', exact: true })
              .and(page.locator('button[aria-pressed="true"]'))
              .waitFor();
            expect(
              await repository.rating({
                agentId,
                conversationId: primary.id,
                messageId: mailRating.messageId,
                cardId: mailRating.cardId,
              }),
            ).toEqual({ conflict: false, receipt: { revision: 1, verdict: 'useful' } });

            const billTitle = 'Invoice H3-INVOICE-A';
            await Promise.all([
              waitForVerdict(page, billTitle, 'Useful', false),
              waitForVerdict(otherTab, billTitle, 'Not useful', false),
            ]);
            const choose = async (tab: Page, label: string, verdict: string) => {
              const rating = ratingShell(tab, billTitle);
              const submission = async () => {
                await rating.getByRole('button', { name: label, exact: true }).click();
                if (verdict !== 'not_useful') return;
                const field = rating.locator('..').getByLabel('Feedback reason');
                if (await field.isVisible()) {
                  await field.selectOption('not_relevant');
                  await rating.locator('..').getByRole('button', { name: 'Save feedback' }).click();
                }
              };
              const [response] = await Promise.all([
                tab.waitForResponse((candidate) => {
                  const sent = candidate.request();
                  return (
                    sent.method() === 'POST' &&
                    sent.postData()?.includes(firstBill.messageId) === true &&
                    sent.postData()?.includes(`"${verdict}"`) === true
                  );
                }),
                submission(),
              ]);
              expect(response.ok()).toBe(true);
              await response.body();
            };
            await Promise.all([
              choose(page, 'Useful', 'useful'),
              choose(otherTab, 'Not useful', 'not_useful'),
            ]);
            const winner = (await readRatings()).find(
              ({ messageId }) => messageId === firstBill.messageId,
            );
            expect(winner).toMatchObject({ revision: 1 });
            const winningLabel = winner?.verdict === 'useful' ? 'Useful' : 'Not useful';
            await Promise.all([
              waitForVerdict(page, billTitle, winningLabel),
              waitForVerdict(otherTab, billTitle, winningLabel),
            ]);
            const target = {
              agentId,
              conversationId: primary.id,
              messageId: eventRating.messageId,
              cardId: eventRating.cardId,
            };
            const payload = JSON.parse(authorized.postData() ?? 'null');
            expect(payload[0]).toMatchObject({
              conversationId: primary.id,
              messageId: target.messageId,
              cardId: target.cardId,
            });
            const originalChoice = payload[1];
            expect(await repository.rating(target, originalChoice)).toMatchObject({
              receipt: { verdict: 'useful', revision: 1 },
              conflict: false,
            });

            await otherTab.close();
            await page.reload({ waitUntil: 'domcontentloaded' });
            await waitForVerdict(page, billTitle, winningLabel);
            await choose(page, 'Not useful', 'not_useful');
            await waitForVerdict(page, billTitle, 'Not useful');
            await page.goto(`${url}/tasks`, { waitUntil: 'domcontentloaded' });
            const ratingsPanel = page.getByRole('region', { name: 'Pulse card usefulness' });
            await expect
              .poll(() =>
                ratingsPanel
                  .getByRole('row', { name: /Upcoming events/ })
                  .getByRole('cell')
                  .allTextContents(),
              )
              .toEqual(['1', '1', '1', '100%']);
            await expect
              .poll(() =>
                ratingsPanel
                  .getByRole('row', { name: /Bills due/ })
                  .getByRole('cell')
                  .allTextContents(),
              )
              .toEqual(['2', '1', '0', '0%']);
            await expect
              .poll(() =>
                ratingsPanel
                  .getByRole('row', { name: /Mail actions/ })
                  .getByRole('cell')
                  .allTextContents(),
              )
              .toEqual(['1', '1', '1', '100%']);
            await ratingsPanel.screenshot({
              path: resolve(workspace, 'card-usefulness.png'),
              animations: 'disabled',
            });

            await page.goto(chatUrl, { waitUntil: 'domcontentloaded' });
            const reopened = ratingShell(page, titleMarker);
            await waitForVerdict(page, titleMarker, 'Useful');
            await reopened.getByRole('button', { name: 'Not useful', exact: true }).click();
            await reopened
              .locator('..')
              .getByRole('button', { name: 'Cancel', exact: true })
              .click();
            expect(await repository.rating(target)).toMatchObject({
              receipt: { verdict: 'useful', revision: 1 },
            });
            await reopened.getByRole('button', { name: 'Not useful', exact: true }).click();
            await reopened
              .locator('..')
              .getByLabel('Feedback reason')
              .selectOption('wrong_or_outdated');
            await reopened.locator('..').getByRole('button', { name: 'Save feedback' }).click();
            await waitForVerdict(page, titleMarker, 'Not useful');
            expect(await repository.rating(target, originalChoice)).toMatchObject({
              receipt: { verdict: 'not_useful', revision: 2 },
              conflict: true,
              feedback: { reason: 'wrong_or_outdated', operationId: expect.any(String) },
            });
            await page.reload({ waitUntil: 'domcontentloaded' });
            await reopened.locator('..').getByText('Reason saved · Wrong or outdated').waitFor();
            expect(
              (await readRatings()).find(({ messageId }) => messageId === secondBill.messageId),
            ).toEqual(secondBill);
            await reopened.screenshot({
              path: resolve(workspace, 'reopened-rating.png'),
              animations: 'disabled',
            });

            const otherStore = store ? emulatorStore() : undefined;
            const otherInstallation = store ? undefined : await createIsolatedTestDatabase();
            try {
              const otherOwner = otherInstallation
                ? await assertPostgresInstallationOwner(otherInstallation.db)
                : randomUUID();
              if (otherStore)
                await otherStore.doc('agents', otherOwner).set({
                  id: otherOwner,
                  name: 'Other',
                  email: 'ratings-other@example.test',
                  timezone: 'UTC',
                });
              const otherDb = otherInstallation?.db ?? db;
              const otherPulse = otherStore
                ? new FirestorePulseRepository(otherStore)
                : createPostgresPulseAdmissionRepository(otherDb);
              const foreignRepository = otherStore
                ? new FirestorePulseCardRatingRepository(otherStore)
                : createPostgresPulseCardRatingRepository(otherDb);
              const foreignKey = 'event-lead:synthetic-other-owner';
              const foreignDelivery = await otherPulse.admitNotice({
                agentId: otherOwner,
                now: at(-3),
                observationFence: await otherPulse.observationFence(otherOwner),
                pacing: { gapSince: at(-4), windowSince: at(-24), dailyCap: 6 },
                moment: { kind: 'event-lead', key: foreignKey, summary: 'Foreign fixture event' },
                notice: {
                  text: 'Foreign fixture event',
                  extraParts: [
                    {
                      type: 'data-card',
                      data: {
                        kind: 'proactive-alert',
                        id: foreignKey,
                        category: 'event',
                        title: 'Foreign fixture event',
                      },
                    },
                  ],
                },
              });
              if (foreignDelivery.status !== 'persisted')
                throw new Error('Other owner did not receive a card');
              const foreignTarget = {
                agentId: otherOwner,
                conversationId: foreignDelivery.conversationId,
                messageId: foreignDelivery.messageId,
                cardId: foreignKey,
              };
              const foreignChoice = {
                verdict: 'useful' as const,
                expectedRevision: 0,
                operationId: randomUUID(),
              };
              expect(
                await repository.rating({ ...foreignTarget, agentId }, foreignChoice),
              ).toBeNull();
              expect(await foreignRepository.rating(foreignTarget, foreignChoice)).toMatchObject({
                receipt: { verdict: 'useful', revision: 1 },
              });
              const denied = await context.request.post(authorized.url(), {
                headers: {
                  origin: url,
                  'content-type': authorized.headers()['content-type'] ?? 'text/plain',
                  'next-action': authorized.headers()['next-action'] ?? '',
                },
                data: JSON.stringify([
                  { ...foreignTarget, agentId: otherOwner },
                  { verdict: 'not_useful', expectedRevision: 1, operationId: randomUUID() },
                ]),
              });
              expect(denied.ok()).toBe(true);
              expect(await denied.text()).toMatch(/(?:^|\n)\d+:null(?:\n|$)/);
              expect(await foreignRepository.rating(foreignTarget)).toMatchObject({
                receipt: { verdict: 'useful', revision: 1 },
              });
              await writeFile(
                resolve(workspace, 'rating-readback.json'),
                JSON.stringify(
                  {
                    initial,
                    final: await readRatings(),
                    foreign: await foreignRepository.rating(foreignTarget),
                  },
                  null,
                  2,
                ),
              );
            } finally {
              if (otherStore) await disposeStore(otherStore);
              if (otherInstallation) await otherInstallation.close();
            }
            await page.goto(`${url}/tasks`, { waitUntil: 'domcontentloaded' });
            await expect
              .poll(() =>
                ratingsPanel
                  .getByRole('row', { name: /Upcoming events/ })
                  .getByRole('cell')
                  .allTextContents(),
              )
              .toEqual(['1', '1', '0', '0%']);
          }
          await page.getByRole('region', { name: deliveryRegion }).screenshot({
            animations: 'disabled',
            path: resolve(workspace, 'ordinary-deliveries.png'),
          });

          const foreignId = randomUUID();
          if (!store)
            await db.insert(agents).values({
              id: foreignId,
              name: 'Other fixture',
              email: 'other@example.test',
              workspacePrefix: 'synthetic/other',
            });
          async function historical(
            momentKey: string,
            deliveredAt: Date,
            owner = agentId,
            kind = 'legacy-fixture-kind',
          ) {
            const row: Records['proactiveMoments'] = {
              id: randomUUID(),
              agentId: owner,
              kind,
              momentKey,
              deliveredAt,
              summary: titleMarker,
              pinged: false,
            };
            if (store) await store.doc('proactiveMoments', row.id).set(encodeRecord(row));
            else await db.insert(proactiveMoments).values(row);
            return row;
          }
          await historical('before-window', new Date(at(-24).getTime() - 1));
          await historical('window-start', at(-24));
          await historical('window-end', at(0));
          const foreign = await historical('foreign-owner', at(-1), foreignId);
          const early = await historical('pre-window-card', at(-27), agentId, 'commitment-due');
          const upper = await historical('future-hold-card', at(-26), agentId, 'situation-change');
          async function seedPing(
            createdAt: Date,
            pulseMomentId: string | null,
            reason = 'quiet-hours',
            owner = agentId,
          ) {
            const row: Records['proactivePings'] = {
              id: randomUUID(),
              agentId: owner,
              pulseMomentId,
              createdAt,
              reason,
              channel: 'out-of-band',
              urgency: 'ambient',
              delivered: false,
            };
            if (store) {
              await store.doc('proactivePings', row.id).set(
                encodeRecord({
                  ...row,
                  pulseMomentId: pulseMomentId ?? undefined,
                }),
              );
            } else await db.insert(proactivePings).values(row);
          }
          const heldAt = at(-2);
          for (const [momentId, deliveryKey] of [
            [foreign.id, notificationDeliveryKey('pulse-notice', foreign.momentKey)],
            [randomUUID(), calendarNotice.deliveryKey],
            [
              calendarNotice.pulseMomentId,
              notificationDeliveryKey('pulse-notice', 'wrong-fixture'),
            ],
            [mailNotice.pulseMomentId, mailNotice.deliveryKey],
          ] as const) {
            if (!deliveryKey) throw new Error('Missing test delivery key');
            expect(
              await policy.evaluate(policyOwner, {
                urgency: 'ambient',
                now: heldAt,
                pulseOrigin: { momentId, deliveryKey },
              }),
            ).toEqual({ deliver: false, reason: 'quiet-hours' });
          }
          const allLinked = (await readPingRows()).filter((row) => row.pulseMomentId);
          expect(allLinked).toHaveLength(3);
          expect(
            allLinked.filter((row) => row.pulseMomentId === mailNotice.pulseMomentId),
          ).toHaveLength(2);
          await seedPing(at(-1), null);
          await seedPing(at(-1), randomUUID());
          await seedPing(at(-1), foreign.id);
          await seedPing(at(-1), calendarNotice.pulseMomentId, 'quiet-hours', foreignId);
          await seedPing(at(-1), calendarNotice.pulseMomentId, 'unknown-fixture-reason');
          await seedPing(new Date(at(-24).getTime() - 1), upper.id);
          await seedPing(at(0), upper.id);
          await seedPing(at(-24), early.id);
          if (!store) {
            // PostgreSQL installations fail closed when more than one owner
            // exists. Keep this negative separate from the valid owner's view.
            expect((await claims()).some(({ momentKey }) => momentKey === foreign.momentKey)).toBe(
              false,
            );
            await page.goto(`${url}/tasks`, { timeout: 240_000, waitUntil: 'domcontentloaded' });
            await page.getByText('Pulse delivery counts are unavailable.').waitFor();
            await expectPhoneHolds(page, { ...categorized, 'Commitments due': 'Quiet hours' });
            await db.transaction(async (tx) => {
              await tx
                .delete(proactivePings)
                .where(
                  or(
                    eq(proactivePings.agentId, foreignId),
                    eq(proactivePings.pulseMomentId, foreign.id),
                  ),
                );
              await tx.delete(proactiveMoments).where(eq(proactiveMoments.id, foreign.id));
              await tx.delete(agents).where(eq(agents.id, foreignId));
            });
          }
          await expectTotals(
            page,
            url,
            4,
            { 'Upcoming events': 1, 'Mail actions': 1, 'Bills due': 2 },
            { 'Other proactive kinds': 1 },
          );
          await expectPhoneHolds(page, { ...categorized, 'Commitments due': 'Quiet hours' });
          if (store) await historical('window-start', at(-24));
          expect(await claims()).toContainEqual({
            momentKey: 'window-start',
            kind: 'legacy-fixture-kind',
            hasSavedNotice: false,
          });
          await expectTotals(
            page,
            url,
            4,
            { 'Upcoming events': 1, 'Mail actions': 1, 'Bills due': 2 },
            { 'Other proactive kinds': 1 },
          );
          expect(await page.getByText('legacy-fixture-kind', { exact: true }).count()).toBe(0);
          const task = page
            .getByRole('article')
            .filter({ hasText: 'Synthetic Pulse check' })
            .first();
          const archivePost = page.waitForRequest(
            (request) =>
              request.method() === 'POST' && new URL(request.url()).pathname === '/tasks',
          );
          await task.getByRole('button', { name: 'Archive', exact: true }).click();
          const authorizedArchive = await archivePost;
          await page.getByRole('link', { name: 'Archived (1)' }).click();
          await page.getByRole('heading', { name: 'Archived activity', exact: true }).waitFor();
          expect(await page.getByRole('region', { name: 'Phone alerts held' }).count()).toBe(0);
          await page.getByRole('button', { name: 'Restore', exact: true }).click();
          await page.waitForURL(/\/tasks\/[0-9a-f-]+$/);
          const anonymous = await browser.newContext();
          try {
            const headers = authorizedArchive.headers();
            const denied = await anonymous.request.post(authorizedArchive.url(), {
              data: authorizedArchive.postDataBuffer() ?? undefined,
              headers: {
                origin: url,
                'content-type': headers['content-type'] ?? 'text/plain',
                ...(headers['next-action'] ? { 'next-action': headers['next-action'] } : {}),
              },
              maxRedirects: 0,
            });
            const resultHeaders = denied.headers();
            expect(resultHeaders['x-action-redirect'] ?? resultHeaders.location).toContain(
              '/api/auth/signin',
            );
          } finally {
            await anonymous.close();
          }
          const restored = await page.goto(`${url}/tasks`, { waitUntil: 'domcontentloaded' });
          expect(restored?.status()).toBe(200);
          expect(await page.getByRole('link', { name: 'Archived (1)' }).count()).toBe(0);
          await page.goto(`${url}/tasks?filter=completed`, { waitUntil: 'domcontentloaded' });
          expect(await page.getByRole('region', { name: deliveryRegion }).count()).toBe(0);

          await historical('', at(-1));
          await page.goto(`${url}/tasks`, { waitUntil: 'domcontentloaded' });
          await page.getByRole('heading', { name: 'Activity', exact: true }).waitFor();
          const unavailable = page.getByRole('region', { name: deliveryRegion });
          expect(await unavailable.textContent()).toContain(
            'Pulse delivery counts are unavailable.',
          );
          expect(await unavailable.locator(':scope > ul > li').count()).toBe(0);
        } finally {
          await browser.close();
        }
      } finally {
        resetConfigForTest();
        vi.unstubAllEnvs();
        if (web.pid && web.exitCode === null) process.kill(-web.pid, 'SIGTERM');
        await webClosed;
        await log.close();
        if (store) await disposeStore(store);
        if (installation) await installation.close();
      }
    },
    600_000,
  );
}
