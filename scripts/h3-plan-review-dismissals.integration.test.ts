import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '@assistant/config';
import { type ExecutorDeps, executeTask, runBriefing, runDueSchedules } from '@assistant/core';
import { getAgent, postOwnerNoticeWithDecisionFence } from '@assistant/core/chat';
import {
  admitPostgresCuriosityQuestion,
  agents,
  commitmentDigestMentions,
  commitments,
  conversations,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresModelRoutingRepository,
  createPostgresNotificationOutboxRepository,
  createPostgresPulseAdmissionRepository,
  createPostgresPulseCardRatingRepository,
  emailIngest,
  messages,
  notificationPrefs,
  postgresBriefingCostPublications,
  postgresPlanReviewDismissals,
  postgresPrivacyObservationFence,
  postgresPulseCardRatings,
  postgresPulsePhoneHoldClaims,
  postgresSavedPulseDeliveryClaims,
  proactiveMoments,
  schedules,
  suggestions,
  tasks,
} from '@assistant/db';
import { assertAllocatedTestTarget } from '@assistant/db/test-target';
import {
  createFirestoreExecutionPersistence,
  createInstallationStore,
  FirestoreGraphCuriosityRepository,
  FirestoreModelRoutingRepository,
  FirestoreNotificationOutboxRepository,
  FirestorePulseCardRatingRepository,
  FirestorePulseRepository,
  FirestoreScheduleRepository,
  FirestoreSuggestionDecisionRepository,
  firestoreBriefingCostPublications,
  firestorePlanReviewDismissals,
  firestorePulseCardRatings,
  firestorePulsePhoneHoldClaims,
  firestoreSavedPulseDeliveryClaims,
} from '@assistant/firestore';
import { firestorePulseCostPublications } from '@assistant/firestore/pulse-cost-publications';
import { firestoreReminderCostPublications } from '@assistant/firestore/reminder-cost-publications';
import {
  briefingMessageKey,
  briefingModelNotDispatched,
  curiosityMessageId,
  eveningNoModelDispatchEvidence,
  eveningNoModelDispatchWitness,
  eveningWeatherMomentKey,
  momentReceiptId,
  nextCivilDay,
  notificationLeg,
  notificationOutboxDeliveryKey,
  ownerLocalDay,
  ownerLocalMinutes,
  pulseNoticeMessageId,
  RENEWAL_DIGEST_SCHEDULE,
  renewalDigestMomentKey,
  savedScheduledPublicationClaims,
  shipmentNoticeKeys,
  TOMORROW_CHECK_SCHEDULE,
  WATCHDOG_OUTAGE_TEXT,
  WEATHER_IMPACT_EVENING_SCHEDULE,
  watchdogOutageNudgeChannel,
} from '@assistant/persistence';
import type { ApnsClient } from '@assistant/tools/modules/push';
import { eq } from 'drizzle-orm';
import { chromium } from 'playwright';
import { expect, it, vi } from 'vitest';
import { policyGatedOutOfBand } from '../apps/agent/src/deps.js';
import {
  publishFirestoreSweepRecovery,
  publishPostgresSweepRecovery,
  publishSweepOutage,
} from '../apps/agent/src/sweep-recovery.js';
import {
  recordFirestoreWatchdogEpisode,
  recordPostgresWatchdogEpisode,
} from '../apps/agent/src/watchdog-episode.js';
import {
  pulseCardRatingsView,
  pulsePhoneHoldsView,
} from '../packages/application/src/proactive-health.js';
import { decideSuggestion } from '../packages/application/src/suggestions.js';
import { proactivePublishingCostsView } from '../packages/application/src/tasks/proactive-publishing-costs.js';
import { savedPulseDeliveriesView } from '../packages/application/src/tasks/pulse-deliveries.js';
import { runCodeJob } from '../packages/core/src/memory/jobs.js';
import { runEveningLookAhead } from '../packages/core/src/proactive/evening-look-ahead.js';
import {
  commitmentMoment,
  eventLeadMoments,
  mailMoment,
  type PulseMoment,
  persistNextPulseMoment,
  situationChangeMoment,
} from '../packages/core/src/proactive/pulse.js';
import {
  decodeRecord,
  encodeRecord,
  proactiveMomentDocumentId,
} from '../packages/firestore/src/store.js';
import { type EmailSyncDeps, processMessage } from '../packages/modules/src/google/email-sync.js';
import { notifyOwnerByPush } from '../packages/modules/src/push/channel.js';
import { recordWatchFire } from '../packages/modules/src/watches/fire.js';
import {
  basic5IsolatedWebEnvironment,
  createBasic5AuthCookie,
} from './basic5-browser-acceptance-support.js';

import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const ownerEmail = 'h3-fixture@example.test';
const embeddingSpace = {
  provider: 'synthetic',
  model: 'h3-fixture',
  dimensions: 1536,
  revision: '1',
};
const hour = 3_600_000;
const activityOnly = process.env.H3_ACTIVITY_READBACK_ONLY === '1';
const baselineSavedDeliveryCount = activityOnly ? 17 : 16;
const retainedMeeting = 'Synthetic planning meeting';
const withdrawnBirthday = 'Fixture Cousin’s birthday';
const withdrawnMeetings = ['Synthetic kickoff', 'Synthetic workshop'];
const repo = fileURLToPath(new URL('../', import.meta.url));
const emulator = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const safeEmulator = /^(127\.0\.0\.1|localhost):\d+$/.test(emulator);

function required<T>(value: T): NonNullable<T> {
  assert.ok(value, 'Missing test fixture value');
  return value;
}

async function dismissInChat(input: {
  owner: string;
  conversationId: string;
  suggestionId: string;
  momentId: string;
  messageId: string;
  storeId: string | undefined;
  databaseUrl?: string;
  targetToken?: string;
  readStatus: () => Promise<unknown>;
  saveDismissal: () => Promise<unknown>;
  settleBriefingCost: () => Promise<boolean>;
  dismissMail: () => Promise<void>;
  setMailHidden: (hidden: boolean) => Promise<void>;
  setNewPublicationsHidden: (hidden: boolean) => Promise<void>;
  pulseCosts: {
    taskId: string;
    messageIds: string[];
    renewalTaskId: string;
    renewalMessageId: string;
  } | null;
  reminderCosts: {
    metered: { taskId: string; messageId: string };
    unknown: { taskId: string; messageId: string };
  } | null;
  setEveningWitness:
    | ((mode: 'missing' | 'conflicting' | 'observed-call' | 'saved') => Promise<void>)
    | undefined;
  commitment: { momentId: string; messageId: string; cardId: string };
  extraDeliveries: {
    standaloneWeather?: { taskId: string; messageId: string; momentKey: string };
    curiosity: { messageId: string; holdId: string };
    mail: { messageId: string; suggestionId: string };
    evening: {
      messageId: string;
      conversationId: string;
      publicationKey: string;
      taskId: string;
      occurrenceId: string;
    };
    renewal: { messageId: string; momentId: string; key: string };
    closure: { messageId: string; receiptId: string; key: string };
    shipment: { messageId: string; conversationId: string; keys: string[]; savedAt: Date };
    briefing: { taskId: string; messageId: string; lateReservationId: string };
    recovery: { messageId: string; momentId: string; key: string };
    outage: { messageId: string; key: string; held: string };
    removedOutage: { messageId: string; key: string; providerCalls: number };
  };
}) {
  const savedDeliveryCount =
    baselineSavedDeliveryCount +
    (input.storeId ? 1 : 0) +
    (input.reminderCosts ? 2 : 0) +
    (input.extraDeliveries.standaloneWeather ? 2 : 0);
  const port = await new Promise<number>((resolvePort, reject) => {
    const server = createServer().once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address !== 'string') resolvePort(address.port);
        else reject(new Error('Could not reserve a local port'));
      });
    });
  });
  const home = await mkdtemp(join(tmpdir(), 'h3-plan-review-'));
  const origin = `http://127.0.0.1:${port}`;
  const secret = randomBytes(32).toString('hex');
  const web = spawn(
    process.execPath,
    [
      join(repo, 'apps/web/node_modules/next/dist/bin/next'),
      'dev',
      '--webpack',
      '--hostname',
      '127.0.0.1',
      '--port',
      String(port),
    ],
    {
      cwd: join(repo, 'apps/web'),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...basic5IsolatedWebEnvironment({
          source: process.env,
          databaseUrl: input.databaseUrl ?? process.env.DATABASE_URL ?? '',
          targetToken: input.targetToken ?? process.env.ASSISTANT_TEST_TARGET_TOKEN ?? '',
          ownerEmail,
          ownerName: 'Synthetic owner',
          authSecret: secret,
          emptyHome: home,
          authUrl: origin,
          embeddingBaseUrl: origin,
          denyEgressPreloader: join(repo, 'scripts/deny-test-egress.mjs'),
        }),
        NODE_ENV: 'development',
        METADATA_SERVER_DETECTION: 'none',
        QUEUE_DRIVER: 'inert',
        ...(input.storeId
          ? {
              PERSISTENCE_DRIVER: 'firestore',
              FIRESTORE_EMULATOR_HOST: emulator,
              GCP_PROJECT: 'demo-assistant-test',
              ASSISTANT_WORKSPACE_ID: input.storeId,
              FIRESTORE_AGENT_ID: input.owner,
              FIRESTORE_DATABASE_ID: '(default)',
              FIRESTORE_EMBEDDING_SPACE: JSON.stringify({
                provider: 'synthetic',
                model: 'h3-test',
                dimensions: 1536,
                revision: '1',
              }),
            }
          : {}),
      },
    },
  );
  const closed = new Promise<void>((done) => web.once('close', () => done()));
  let logs = '';
  for (const stream of [web.stdout, web.stderr])
    stream?.on('data', (chunk) => {
      logs += chunk;
    });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await expect
      .poll(
        async () => {
          return fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(5000) }).then(
            (response) => response.status,
            () => 0,
          );
        },
        { timeout: 120_000 },
      )
      .toBe(200);
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const context = await browser.newContext();
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const page = await context.newPage();
    page.on('pageerror', (error) => {
      logs += `\nBrowser error ${error.message}\n`;
    });
    const anonymous = await fetch(`${origin}/tasks`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(120_000),
    });
    const anonymousBody = await anonymous.text();
    expect(anonymousBody).not.toContain('Plan needs review suggestions');
    expect(anonymousBody).not.toContain('Proactive Chat deliveries');
    expect(anonymousBody).not.toContain('Watch activity');
    if (input.storeId) {
      const anonymousCosts = await fetch(`${origin}/costs`, { redirect: 'manual' });
      expect(await anonymousCosts.text()).not.toContain('Proactive publishing model cost');
    }
    const cookie = await createBasic5AuthCookie({
      email: ownerEmail,
      subject: input.owner,
      secret,
      formSessionScope: randomUUID(),
    });
    await context.addCookies([{ ...cookie, url: origin, httpOnly: true }]);
    const activity = page.getByRole('region', { name: 'Plan needs review suggestions' });
    await page.goto(`${origin}/tasks`, { timeout: 120_000 });
    await activity.getByText(/0 of 2 dismissed/).waitFor();
    if (input.storeId) {
      const watchActivity = page.getByRole('region', { name: 'Watch activity' });
      const cells = (kind: string) =>
        watchActivity
          .getByRole('rowheader', { name: kind, exact: true })
          .locator('..')
          .getByRole('cell')
          .allTextContents();
      const evidence = process.env.H3_PLAN_REVIEW_EVIDENCE;
      await expect
        .poll(() => cells('Email'))
        .toEqual(['1', '1', '0', 'Quiet hours · 1', '1 unknown']);
      await expect
        .poll(() => cells('Website'))
        .toEqual(['2', '1', '1', 'None recorded', '2 unknown']);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect
        .poll(() => cells('Email'))
        .toEqual(['1', '1', '0', 'Quiet hours · 1', '1 unknown']);
      await expect
        .poll(() => cells('Website'))
        .toEqual(['2', '1', '1', 'None recorded', '2 unknown']);
      if (evidence) {
        await watchActivity.screenshot({ path: resolve(evidence, 'firestore-watch-activity.png') });
        await writeFile(
          resolve(evidence, 'firestore-watch-activity.txt'),
          (await watchActivity.textContent()) ?? '',
        );
      }
    }
    const deliveries = page.getByRole('region', { name: 'Proactive in-app deliveries' });
    expect(await deliveries.textContent()).toContain(`${savedDeliveryCount} saved Chat deliveries`);
    await deliveries
      .getByText(`Commitments due · ${input.storeId ? 2 : 1} delivered`, { exact: true })
      .waitFor();
    await deliveries.getByText(/Plan needs review · 3 delivered/).waitFor();
    await deliveries.getByText(/Other proactive kinds · 0 delivered · 1 record-only/).waitFor();
    await deliveries.getByText('Delivery expected today · 2 delivered').waitFor();
    await deliveries.getByText('Morning Briefing · 1 delivered').waitFor();
    await deliveries.getByText('Morning calendar cards · 1 delivered').waitFor();
    await deliveries.getByText('School closures · 1 delivered').waitFor();
    await deliveries.getByText('Evening look-ahead · 1 delivered').waitFor();
    if (input.extraDeliveries.standaloneWeather) {
      await deliveries
        .getByText('Evening weather briefing · 1 delivered', { exact: true })
        .waitFor();
      await deliveries.getByText('Weather impact · 1 delivered', { exact: true }).waitFor();
      const cells = (name: string) =>
        page
          .getByRole('region', { name: 'Proactive publishing model cost' })
          .getByRole('rowheader', { name, exact: true })
          .locator('..')
          .getByRole('cell')
          .allTextContents();
      await expect.poll(() => cells('Evening weather briefing')).toEqual(['1', '0', '0', '1', '—']);
      await expect.poll(() => cells('Weather impact')).toEqual(['1', '0', '1', '0', '—']);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await deliveries.getByText('Weather impact · 1 delivered', { exact: true }).waitFor();
      await expect.poll(() => cells('Weather impact')).toEqual(['1', '0', '1', '0', '—']);
      const evidence = process.env.H3_PLAN_REVIEW_EVIDENCE;
      if (evidence)
        await writeFile(
          resolve(evidence, 'firestore-signed-in-standalone-weather.json'),
          JSON.stringify(
            {
              publication: input.extraDeliveries.standaloneWeather,
              deliveries: await deliveries.textContent(),
              parent: await cells('Evening weather briefing'),
              child: await cells('Weather impact'),
            },
            null,
            2,
          ),
        );
    }
    if (input.reminderCosts)
      await deliveries.getByText('Scheduled reminders · 2 delivered', { exact: true }).waitFor();
    const publicationLabels = ['Monthly renewals', 'Tracked email work closed'];
    await deliveries.getByText('Curiosity questions · 1 delivered', { exact: true }).waitFor();
    await activity.getByText('Mail actions · 0 of 1 dismissed', { exact: true }).waitFor();
    for (const label of publicationLabels)
      await deliveries.getByText(`${label} · 1 delivered`, { exact: true }).waitFor();
    await input.setNewPublicationsHidden(true);
    try {
      await page.reload({ waitUntil: 'domcontentloaded' });
      for (const label of publicationLabels)
        await deliveries
          .getByText(`${label} · 0 delivered · 1 record-only`, { exact: true })
          .waitFor();
    } finally {
      await input.setNewPublicationsHidden(false);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    for (const label of publicationLabels)
      await deliveries.getByText(`${label} · 1 delivered`, { exact: true }).waitFor();
    const holds = page.getByRole('region', { name: 'Phone alerts held' });
    await holds.getByRole('heading', { name: 'Watchdog outage' }).waitFor();
    await holds.getByText('Sleep window', { exact: true }).waitFor();
    await holds.getByRole('heading', { name: 'Curiosity questions' }).waitFor();
    await holds.getByText('Quiet hours', { exact: true }).waitFor();
    const usefulness = page.getByRole('region', { name: 'Proactive card usefulness' });
    // A saved ranked Calendar card has no Pulse rating of its own.
    await expect
      .poll(() =>
        usefulness
          .getByRole('row', { name: /Upcoming events/ })
          .getByRole('cell')
          .allTextContents(),
      )
      .toEqual(activityOnly ? ['1', '1', '1', '0', '100%', '0'] : ['0', '0', '0', '0', '—', '0']);
    await expect
      .poll(() =>
        usefulness
          .getByRole('row', { name: /Commitments due/ })
          .getByRole('cell')
          .allTextContents(),
      )
      .toEqual(
        input.storeId
          ? activityOnly
            ? ['2', '1', '1', '0', '50%', '0']
            : ['2', '0', '0', '0', '0%', '0']
          : activityOnly
            ? ['1', '1', '1', '0', '100%', '0']
            : ['1', '0', '0', '0', '0%', '0'],
      );
    const mailCells = () =>
      usefulness.getByRole('row', { name: 'Mail actions' }).getByRole('cell').allTextContents();
    await expect.poll(mailCells).toEqual(['1', '1', '0', '1', '0%', '0']);
    await input.setMailHidden(true);
    try {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await usefulness.getByRole('row', { name: 'Mail actions' }).waitFor({ state: 'hidden' });
    } finally {
      await input.setMailHidden(false);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect.poll(mailCells).toEqual(['1', '1', '0', '1', '0%', '0']);

    await deliveries.getByText('Scheduled checks resumed · 1 delivered · 1 record-only').waitFor();
    await deliveries.getByText('Watchdog outage · 1 delivered · 1 record-only').waitFor();
    const priorDeliveries = await deliveries.textContent();
    const cost = page.getByRole('region', { name: 'Proactive publishing model cost' });
    const briefingCost = cost.getByRole('row', { name: /Morning Briefing/ });
    const shipmentCost = cost.getByRole('row', { name: /Delivery expected today/ });
    const eveningCost = cost.getByRole('row', { name: /Evening look-ahead/ });
    const unknownEvening = ['1', '0', '0', '1', '—'];
    const witnessedEvening = ['1', '1', '0', '0', '$0.000000'];
    await expect
      .poll(() => eveningCost.getByRole('cell').allTextContents())
      .toEqual(input.setEveningWitness ? witnessedEvening : unknownEvening);
    await expect
      .poll(() => briefingCost.getByRole('cell').allTextContents())
      .toEqual(['1', '0', '0', '1', '—']);
    await expect
      .poll(() => shipmentCost.getByRole('cell').allTextContents())
      .toEqual(['2', '0', '2', '0', '—']);
    await cost.getByText('Partial Briefing totals · $0.012000 provider-reported').waitFor();
    for (const label of [
      'Monthly renewals',
      'Completed email follow-ups',
      'Curiosity questions',
      'Mail actions',
    ]) {
      const header = cost.getByRole('rowheader', { name: label, exact: true });
      await header.waitFor();
      const expected =
        input.pulseCosts && label === 'Monthly renewals'
          ? ['1', '1', '0', '0', '$0.000000']
          : input.pulseCosts && label === 'Mail actions'
            ? ['1', '0', '1', '0', '—']
            : ['1', '0', '0', '1', '—'];
      expect(await header.locator('..').getByRole('cell').allTextContents()).toEqual(expected);
    }
    if (input.reminderCosts) {
      await expect
        .poll(() =>
          cost
            .getByRole('row', { name: 'Scheduled reminders' })
            .getByRole('cell')
            .allTextContents(),
        )
        .toEqual(['2', '1', '0', '1', '$0.004000']);
    }
    const priorCost = await cost.textContent();
    const dispatchEvidenceDisagrees = await input.settleBriefingCost();
    await page.goto(`${origin}/tasks`, { waitUntil: 'domcontentloaded' });
    await expect
      .poll(() => briefingCost.getByRole('cell').allTextContents())
      .toEqual(
        dispatchEvidenceDisagrees ? ['1', '0', '0', '1', '—'] : ['1', '1', '0', '0', '$0.017000'],
      );
    if (dispatchEvidenceDisagrees)
      await cost.getByText('Partial Briefing totals · $0.014000 provider-reported').waitFor();

    let saved: unknown;
    let postStatus: number | null = null;
    let replayStatus: number | null = null;
    if (activityOnly) {
      expect(await input.saveDismissal()).toMatchObject({ ok: true });
      saved = await input.readStatus();
      expect(saved).toMatchObject({ status: 'dismissed' });
      expect(await input.saveDismissal()).toMatchObject({ ok: true });
      expect(await input.readStatus()).toEqual(saved);
    } else {
      const chatUrl = `${origin}/chat/${input.conversationId}`;
      // Chat starts polling after the interactive client has hydrated.
      const clientStarted = page.waitForRequest(
        (request) => {
          const url = new URL(request.url());
          return (
            url.pathname === '/api/chat/status' &&
            url.searchParams.get('conversationId') === input.conversationId
          );
        },
        { timeout: 120_000 },
      );
      await page.goto(chatUrl, { timeout: 120_000, waitUntil: 'domcontentloaded' });
      await clientStarted;
      await page.getByText('Synthetic due commitment', { exact: true }).first().waitFor();
      const savedBriefing = page.locator(
        `[id="message-${input.extraDeliveries.briefing.messageId}"]`,
      );
      await savedBriefing.getByText(/^\d+ more results?$/).click();
      for (const title of [
        retainedMeeting,
        'Delivery SYN-DELIVERY-01 expected today',
        'Delivery SYN-DELIVERY-02 expected today',
      ]) {
        await savedBriefing.getByText(title, { exact: true }).first().waitFor();
      }
      for (const title of [...withdrawnMeetings, withdrawnBirthday]) {
        expect(await savedBriefing.getByText(title, { exact: true }).count()).toBe(0);
      }
      const recoveryNotice = page.locator(
        `[id="message-${input.extraDeliveries.recovery.messageId}"]`,
      );
      await recoveryNotice.getByText('Catch-up', { exact: true }).waitFor();
      await recoveryNotice.getByText(/Scheduled checks resumed after a gap/).waitFor();
      await page.getByText(WATCHDOG_OUTAGE_TEXT.sweep, { exact: true }).first().waitFor();

      const dismiss = page
        .getByRole('listitem')
        .filter({ hasText: 'Synthetic travel plan' })
        .getByRole('button', { name: 'No thanks', exact: true });
      const [response] = await Promise.all([
        page.waitForResponse((response) => {
          const request = response.request();
          return (
            request.method() === 'POST' &&
            Boolean(request.headers()['next-action']) &&
            Boolean(request.postData()?.includes(input.suggestionId)) &&
            Boolean(request.postData()?.includes('"dismissed"'))
          );
        }),
        dismiss.click(),
      ]);
      expect(response.ok()).toBe(true);
      expect(await response.text()).toContain('"ok":true');
      saved = await input.readStatus();
      expect(saved).toMatchObject({ status: 'dismissed' });
      const request = response.request();
      const retry = await context.request.post(chatUrl, {
        headers: {
          origin,
          'next-action': required(request.headers()['next-action']),
          'content-type': request.headers()['content-type'] ?? 'text/plain',
        },
        data: required(request.postData()),
      });
      expect(retry.ok()).toBe(true);
      expect(await retry.text()).toContain('"ok":true');
      expect(await input.readStatus()).toEqual(saved);
      await page.goto(chatUrl, { waitUntil: 'domcontentloaded' });
      await page
        .locator('summary[aria-label*="Synthetic travel plan"][aria-label$=" — Dismissed"]')
        .waitFor();
      postStatus = response.status();
      replayStatus = retry.status();
    }
    await input.dismissMail();
    await input.dismissMail();
    await page.goto(`${origin}/tasks`, { waitUntil: 'domcontentloaded' });
    await activity.getByText('Mail actions · 1 of 1 dismissed', { exact: true }).waitFor();
    await activity.getByText(/1 of 2 dismissed/).waitFor();
    await deliveries.getByText(`${savedDeliveryCount} saved Chat deliveries`).waitFor();
    expect(await deliveries.textContent()).toBe(priorDeliveries);

    if (!activityOnly) {
      await page.goto(`${origin}/chat/${input.extraDeliveries.evening.conversationId}`, {
        waitUntil: 'domcontentloaded',
      });
      await page.getByText('School closure on a selected calendar', { exact: true }).waitFor();
      await page.goto(`${origin}/tasks`, { waitUntil: 'domcontentloaded' });
      await deliveries.getByText('Evening look-ahead · 1 delivered').waitFor();
    }

    const evidence = process.env.H3_PLAN_REVIEW_EVIDENCE;
    if (input.setEveningWitness) {
      await page.goto(`${origin}/costs`, { waitUntil: 'domcontentloaded' });
      await expect
        .poll(() => eveningCost.getByRole('cell').allTextContents())
        .toEqual(witnessedEvening);
      await cost.getByText(/Known Evening look-ahead totals.*1 with no model dispatch/).waitFor();
      await expect
        .poll(() =>
          cost.getByRole('row', { name: 'School closures' }).getByRole('cell').allTextContents(),
        )
        .toEqual(['1', '1', '0', '0', '$0.000000']);
      await cost.getByText('School closures · 1 of 1 saved', { exact: true }).waitFor();
      if (input.pulseCosts) {
        await expect
          .poll(() =>
            cost
              .getByRole('row', { name: 'Pulse review executions' })
              .getByRole('cell')
              .allTextContents(),
          )
          .toEqual(['1', '1', '0', '0', '$0.006000']);
        await expect
          .poll(() =>
            cost
              .getByRole('rowheader', { name: 'Monthly renewals', exact: true })
              .locator('..')
              .getByRole('cell')
              .allTextContents(),
          )
          .toEqual(['1', '1', '0', '0', '$0.000000']);
        // The combined Costs page includes one Morning commitment and one Pulse commitment.
        await expect
          .poll(() =>
            cost
              .getByRole('rowheader', { name: 'Commitments due', exact: true })
              .locator('..')
              .getByRole('cell')
              .allTextContents(),
          )
          .toEqual(['2', '0', '2', '0', '—']);
        await expect
          .poll(() =>
            cost
              .getByRole('rowheader', { name: 'Mail actions', exact: true })
              .locator('..')
              .getByRole('cell')
              .allTextContents(),
          )
          .toEqual(['1', '0', '1', '0', '—']);
        if (evidence)
          await writeFile(
            resolve(evidence, 'firestore-pulse-renewal-costs.json'),
            JSON.stringify(
              {
                publications: input.pulseCosts,
                costs: await cost.textContent(),
              },
              null,
              2,
            ),
          );
      }
      if (input.reminderCosts) {
        const row = cost.getByRole('row', { name: 'Scheduled reminders' });
        await expect
          .poll(() => row.getByRole('cell').allTextContents())
          .toEqual(['2', '1', '0', '1', '$0.004000']);
        await cost.getByText(/Known scheduled reminder totals.*\$0.004000 estimated/).waitFor();
        if (evidence)
          await writeFile(
            resolve(evidence, 'firestore-reminder-costs.json'),
            JSON.stringify(
              {
                publications: input.reminderCosts,
                costs: await cost.textContent(),
              },
              null,
              2,
            ),
          );
      }
      if (evidence) {
        await cost.screenshot({ path: resolve(evidence, 'firestore-evening-costs.png') });
        await writeFile(
          resolve(evidence, 'firestore-evening-costs.json'),
          JSON.stringify(
            {
              publication: input.extraDeliveries.evening,
              costs: await cost.textContent(),
            },
            null,
            2,
          ),
        );
      }
      try {
        for (const mode of ['missing', 'conflicting', 'observed-call'] as const) {
          await input.setEveningWitness(mode);
          await page.reload({ waitUntil: 'domcontentloaded' });
          await expect
            .poll(() => eveningCost.getByRole('cell').allTextContents())
            .toEqual(unknownEvening);
        }
      } finally {
        await input.setEveningWitness('saved');
      }
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect
        .poll(() => eveningCost.getByRole('cell').allTextContents())
        .toEqual(witnessedEvening);
      await page.goto(`${origin}/tasks`, { waitUntil: 'domcontentloaded' });
      await deliveries.getByText(`${savedDeliveryCount} saved Chat deliveries`).waitFor();
    }
    if (evidence) {
      const driver = input.storeId ? 'firestore' : 'postgres';
      await deliveries.screenshot({ path: resolve(evidence, `${driver}-deliveries.png`) });
      await cost.screenshot({ path: resolve(evidence, `${driver}-cost.png`) });
      await activity.screenshot({ path: resolve(evidence, `${driver}-activity.png`) });
      await writeFile(
        resolve(evidence, `${driver}-signed-in.json`),
        JSON.stringify(
          {
            owner: input.owner,
            conversationId: input.conversationId,
            suggestionId: input.suggestionId,
            momentId: input.momentId,
            messageId: input.messageId,
            mode: activityOnly ? 'signed-in-activity-readback' : 'signed-in-chat-and-activity',
            postStatus,
            replayStatus,
            saved,
            activity: await activity.textContent(),
            deliveries: priorDeliveries,
            priorCost,
            cost: await cost.textContent(),
            usefulness: await usefulness.textContent(),
            commitment: input.commitment,
            extraDeliveries: input.extraDeliveries,
          },
          null,
          2,
        ),
      );
    }
  } catch (error) {
    throw new Error(logs.slice(-5000), { cause: error });
  } finally {
    await browser?.close();
    if (web.pid && web.exitCode === null) process.kill(-web.pid, 'SIGTERM');
    await Promise.race([closed, delay(5000)]);
    if (web.pid && web.exitCode === null && web.signalCode === null)
      process.kill(-web.pid, 'SIGKILL');
    await closed;
    await rm(home, { recursive: true, force: true });
  }
}

for (const driver of ['postgres', 'firestore'] as const) {
  const test = driver === 'firestore' && !safeEmulator ? it.skip : it;
  test(`reads the delivered Plan needs review dismissal cohort on ${driver}`, async () => {
    const isFirestore = driver === 'firestore';
    const storeId = isFirestore ? `h3-plan-review-${randomUUID()}` : undefined;
    if (!isFirestore)
      assertAllocatedTestTarget({
        databaseUrl: process.env.DATABASE_URL,
        testDatabaseUrl: process.env.TEST_DATABASE_URL,
        token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
      });
    const isolated = isFirestore ? undefined : await createIsolatedTestDatabase();
    const db = isolated?.db;
    const store = storeId
      ? createInstallationStore({ projectId: 'demo-assistant-test', installationId: storeId })
      : undefined;
    const sqlOwner = db ? await getAgent(db) : null;
    const owner = sqlOwner?.id ?? randomUUID();
    const foreign = randomUUID();
    const commitmentId = randomUUID();
    const pulse = db
      ? createPostgresPulseAdmissionRepository(db)
      : new FirestorePulseRepository(required(store));
    const read = db
      ? postgresPlanReviewDismissals(db)
      : firestorePlanReviewDismissals(required(store));
    const readDeliveries = db
      ? postgresSavedPulseDeliveryClaims(db)
      : firestoreSavedPulseDeliveryClaims(required(store));
    const deliveryView = (asOf: Date) => savedPulseDeliveriesView(readDeliveries, owner, asOf);
    const issued = {
      moments: [] as string[],
      messages: [] as string[],
      suggestions: [] as string[],
    };
    const base = Date.now();
    const asOf = new Date(base);
    const firstAt = new Date(base - 6 * hour);
    const initial = { dismissed: 0, eligible: 0 };
    const trace = (phase: string) => {
      if (process.env.H3_PLAN_REVIEW_BROWSER === '1') console.info(driver, phase);
    };
    const savedRow = async (id: string) =>
      store
        ? (await store.doc('suggestions', id).get()).data()
        : (await required(db).select().from(suggestions).where(eq(suggestions.id, id)))[0];

    async function deliver(title: string, now: Date, existingId?: string) {
      const candidate = situationChangeMoment({
        id: existingId ?? randomUUID(),
        title,
        version: 1,
        archived: false,
        updatedAt: now.toISOString(),
        data: { items: [], decisions: [] },
        affectedIds: ['item'],
        changes: [
          {
            itemId: 'item',
            before: null,
            after: {
              revision: '2',
              state: 'open',
              title: 'Synthetic change',
              details: '',
            },
          },
        ],
      });
      return publish(required(candidate), now);
    }

    async function publish(candidate: PulseMoment, now: Date, taskId?: string) {
      const outcome = await persistNextPulseMoment(pulse, {
        agentId: owner,
        timeZone: 'UTC',
        now,
        candidates: [candidate],
        ...(taskId ? { taskId } : {}),
        rankingDedupeV2: false,
        observationFence: store
          ? await new FirestorePulseRepository(store).observationFence(owner)
          : await postgresPrivacyObservationFence(required(db), owner),
        dailyCap: 6,
      });
      if (outcome.notice) {
        issued.messages.push(outcome.notice.messageId);
        issued.moments.push(outcome.notice.momentId);
      }
      return outcome;
    }

    async function suggestionId(messageId: string) {
      const parts = store
        ? (await store.doc('messages', messageId).get()).get('parts')
        : (
            await required(db)
              .select({ parts: messages.parts })
              .from(messages)
              .where(eq(messages.id, messageId))
          )[0]?.parts;
      const id = (parts as { type: string; suggestionId?: string }[]).find(
        (part) => part.type === 'suggestion',
      )?.suggestionId;
      if (!id) throw new Error('Delivered card lacked its inline suggestion');
      issued.suggestions.push(id);
      return id;
    }

    async function extendedPublishers() {
      if (db) await db.update(agents).set({ timezone: 'UTC' }).where(eq(agents.id, owner));
      const persistence = store
        ? createFirestoreExecutionPersistence(store, owner, embeddingSpace)
        : {
            ...createPostgresExecutionPersistence(required(db)),
            emailSync: createPostgresEmailSyncRepository(required(db), owner),
          };
      const now = new Date();
      const scheduleName = TOMORROW_CHECK_SCHEDULE.name;
      const schedule = {
        id: randomUUID(),
        agentId: owner,
        name: scheduleName,
        cron: TOMORROW_CHECK_SCHEDULE.cron,
        taskTemplate: TOMORROW_CHECK_SCHEDULE.taskTemplate,
        enabled: true,
        nextRunAt: now,
        lastRunAt: null,
        seedTemplateKey: null,
        seedTemplateRevision: null,
        seedDefinition: null,
        seedReviewRequired: false,
        updatedAt: now,
        createdAt: now,
      };
      let savedSchedule: import('@assistant/persistence').Records['schedules'] = schedule;
      if (store) await store.doc('schedules', schedule.id).set(encodeRecord(schedule));
      else {
        const [row] = await required(db)
          .insert(schedules)
          .values(schedule)
          .onConflictDoUpdate({
            target: [schedules.agentId, schedules.name],
            set: { cron: schedule.cron, taskTemplate: schedule.taskTemplate, enabled: true },
          })
          .returning();
        savedSchedule = required(row);
      }
      const eveningOccurrenceId = `schedule:${savedSchedule.id}:${now.toISOString()}`;
      const { task: eveningTask } = await persistence.tasks.createTask({
        agentId: owner,
        type: 'scheduled',
        trust: 'assistant',
        title: 'Synthetic evening look-ahead',
        externalEventId: eveningOccurrenceId,
        trigger: {
          source: 'schedule',
          externalEventId: eveningOccurrenceId,
          payload: {
            schedule: scheduleName,
            scheduleId: savedSchedule.id,
            occurrenceId: eveningOccurrenceId,
            eveningCron: schedule.cron,
            eveningCommitmentCheck: true,
          },
        },
      });
      const tomorrow = nextCivilDay(ownerLocalDay('UTC', now));
      let verifiedSchoolWeek = false;
      const school = async () => ({
        complete: true,
        events: [
          {
            calendarId: 'synthetic-school-calendar',
            eventId: 'synthetic-school-closure',
            summary: 'School closed',
            calendar: 'Synthetic selected school calendar',
            start: tomorrow,
            end: nextCivilDay(tomorrow),
            status: 'confirmed',
            allDay: true,
          },
        ],
      });
      const notices = persistence.ownerNotices;
      const readSchoolWeek: NonNullable<ExecutorDeps['eveningSchoolWeekReader']> = async ({
        now,
      }) =>
        verifiedSchoolWeek
          ? {
              plan: {
                revision: 'synthetic-school-week',
                expiresAt: new Date(+now + hour),
                children: [
                  {
                    id: 'synthetic-child',
                    school: 'google:synthetic-school-calendar',
                    schoolRevision: 'synthetic-school-rhythm',
                    days: {
                      [tomorrow]: { start: `${tomorrow}T08:00:00Z`, end: `${tomorrow}T15:00:00Z` },
                    },
                  },
                ],
              },
              grants: {
                revision: 'synthetic-school-grants',
                sources: { 'google:synthetic-school-calendar': 'school' },
              },
            }
          : { plan: null, grants: null };
      const evening = () =>
        runEveningLookAhead(
          {
            executionContext: persistence.executionContext,
            ownerContext: persistence.ownerContext,
            schoolCalendarReader: school,
            schoolWeekReader: readSchoolWeek,
            composed: {
              readSchedule: async () => savedSchedule,
              prepareWeather: async () => null,
            },
            observationFence: (agentId) =>
              store
                ? required(required(notices).observationFence)(agentId)
                : postgresPrivacyObservationFence(required(db), agentId),
            publish: (input) =>
              postOwnerNoticeWithDecisionFence(store ? required(notices) : required(db), input),
          },
          eveningTask,
        );
      expect(await evening()).toBe('evening: no verified findings');
      verifiedSchoolWeek = true;
      if (store) {
        const noProvider = (component: string) =>
          new Proxy(
            {},
            {
              get(_object, method) {
                throw new Error(`Unexpected ${component} operation: ${String(method)}`);
              },
            },
          );
        const deps = {
          db: noProvider('PostgreSQL') as ExecutorDeps['db'],
          router: noProvider('model router') as ExecutorDeps['router'],
          dispatcher: noProvider('tool dispatcher') as ExecutorDeps['dispatcher'],
          persistence,
          builtInEveningLookAhead: true,
          eveningSchoolCalendarReader: school,
          eveningSchoolWeekReader: readSchoolWeek,
        };
        expect(await executeTask(deps, eveningTask.id)).toEqual({
          outcome: 'done',
          detail: 'evening: saved',
        });
        expect(await executeTask(deps, eveningTask.id)).toEqual({ outcome: 'not_claimable' });
      } else {
        const eveningLease = required(await persistence.tasks.claim(eveningTask.id));
        expect(await evening()).toBe('evening: saved');
        expect(await persistence.tasks.completeTask(eveningLease, { status: 'done' })).toBe(true);
      }
      expect(await evening()).toBe('evening: already saved');
      const publicationKey = `evening-look-ahead:combined:${owner}:${tomorrow}`;
      const savedEvening = store
        ? decodeRecord<typeof messages.$inferSelect>(
            (await store.doc('messages', publicationKey).get()).data(),
          )
        : required(
            (
              await required(db)
                .select()
                .from(messages)
                .where(eq(messages.channelMessageId, publicationKey))
            )[0],
          );
      expect(savedEvening).toMatchObject({ taskId: eveningTask.id });
      expect(
        eveningNoModelDispatchEvidence(savedEvening.parts, eveningTask.id, eveningOccurrenceId),
      ).toBe(store ? 'verified' : 'missing');
      let observedCallId: string | undefined;
      const setEveningWitness = store
        ? async (mode: 'missing' | 'conflicting' | 'observed-call' | 'saved') => {
            const parts = required(Array.isArray(savedEvening.parts) ? savedEvening.parts : null);
            const withoutWitness = parts.filter(
              (part) => part?.type !== 'data-evening-no-model-dispatch',
            );
            if (observedCallId) {
              await store.doc('modelCalls', observedCallId).delete();
              observedCallId = undefined;
            }
            if (mode === 'observed-call') {
              observedCallId = await new FirestoreModelRoutingRepository(store, owner).recordCall({
                taskId: eveningTask.id,
                model: 'synthetic-dispatch-evidence',
                role: 'draft',
                inputTokens: 0,
                outputTokens: 0,
                costUsd: '0.000000',
              });
            }
            const replacement =
              mode === 'saved' || mode === 'observed-call'
                ? parts
                : mode === 'conflicting'
                  ? [
                      ...parts,
                      eveningNoModelDispatchWitness(eveningTask.id, 'different-occurrence'),
                    ]
                  : withoutWitness;
            await store
              .doc('messages', savedEvening.id)
              .update(encodeRecord({ parts: replacement }));
          }
        : undefined;
      issued.messages.push(savedEvening.id);
      const eveningReceipt = {
        messageId: savedEvening.id,
        conversationId: savedEvening.conversationId,
        publicationKey,
        taskId: eveningTask.id,
        occurrenceId: eveningOccurrenceId,
      };
      const morning = new Date();
      morning.setUTCHours(8, 5, 0, 0);
      if (morning.getTime() >= Date.now()) morning.setUTCDate(morning.getUTCDate() - 1);
      const day = morning.toISOString().slice(0, 10);
      const receivedAt = new Date(morning.getTime() - hour);
      const sender = 'dispatch@example.test';
      const provider = vi.fn(async (path: string) => {
        const id = providerIds.find((candidate) => path.includes(`/messages/${candidate}`));
        if (!id) throw new Error('Unexpected synthetic provider request');
        const shipment = providerIds.indexOf(id) + 1;
        return {
          id,
          threadId: `synthetic-shipment-${shipment}`,
          internalDate: String(receivedAt.getTime()),
          labelIds: ['INBOX'],
          payload: {
            headers: [
              { name: 'From', value: `Fixture Sender <${sender}>` },
              { name: 'Subject', value: `Synthetic shipment ${shipment}` },
              {
                name: 'Authentication-Results',
                value: 'mx.google.com; dmarc=pass header.from=example.test',
              },
            ],
            mimeType: 'text/plain',
            body: {
              data: Buffer.from(
                `Store delivery SYN-DELIVERY-0${shipment} is scheduled for ${day}.`,
              ).toString('base64url'),
            },
          },
        };
      });
      const providerIds = [randomUUID(), randomUUID()];
      const noPhone = vi.fn(async () => {
        throw new Error('Unexpected briefing phone send');
      });
      const mailDeps = {
        persistence,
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
              reason: 'Synthetic delivery',
            },
          }),
        },
        notifyOwner: noPhone,
        operationalReady: async () => true,
      } as unknown as EmailSyncDeps;
      const keys = providerIds.map((id) => `delivery-today:gmail:${id}`);
      for (const id of providerIds) {
        expect(
          await processMessage(mailDeps, owner, ownerEmail, new Map([[sender, 'known']]), id),
        ).toBe('triaged');
        const pointer = required(await persistence.emailSync?.ingestRecord(`gmail:${id}`));
        if (store) await store.doc('emailIngest', pointer.id).update({ createdAt: receivedAt });
        else
          await required(db)
            .update(emailIngest)
            .set({ createdAt: receivedAt })
            .where(eq(emailIngest.id, pointer.id));
      }

      const scheduleId = randomUUID();
      const occurrenceId = `schedule:${scheduleId}:${morning.toISOString()}`;
      const trigger = {
        source: 'schedule',
        externalEventId: occurrenceId,
        payload: { job: 'briefing.compose', schedule: 'daily-briefing', scheduleId, occurrenceId },
      };
      const { task: briefingTask } = await persistence.tasks.createTask({
        agentId: owner,
        type: 'scheduled',
        trust: 'assistant',
        title: 'Synthetic morning briefing',
        trigger,
      });
      if (store) {
        await store.doc('coordination', 'budget-policy').set({
          dailyLimitMicros: 1_000_000,
          monthlyLimitMicros: 10_000_000,
          softPct: 80,
        });
      }
      const { commitmentDueMomentKey } = await import('@assistant/persistence');
      const rankedPromiseId = randomUUID();
      const rankedPromiseDueAt = new Date(+morning - 30 * 60_000);
      const rankedPromiseKey = commitmentDueMomentKey(rankedPromiseId, rankedPromiseDueAt);
      const rankedPromiseCardId = `morning-commitment:${rankedPromiseId}:${+rankedPromiseDueAt}`;
      if (store) {
        const sourceChat = randomUUID();
        const sourceMessage = randomUUID();
        await store.doc('conversations', sourceChat).create(
          encodeRecord({
            id: sourceChat,
            agentId: owner,
            channel: 'chat',
            trust: 'owner',
            metadata: {},
            createdAt: receivedAt,
            updatedAt: receivedAt,
          }),
        );
        await store.doc('messages', sourceMessage).create(
          encodeRecord({
            id: sourceMessage,
            conversationId: sourceChat,
            role: 'user',
            origin: 'owner',
            text: 'I will send the synthetic status update.',
            parts: [],
            createdAt: receivedAt,
          }),
        );
        await store.doc('commitments', rankedPromiseId).create(
          encodeRecord({
            id: rankedPromiseId,
            agentId: owner,
            conversationId: sourceChat,
            sourceMessageId: sourceMessage,
            sourceOccurrenceKey: `v1:${owner}:${sourceChat}:promise:${sourceMessage}`,
            kind: 'promise',
            title: 'Send the synthetic status update',
            nextAction: 'Write the update',
            status: 'open',
            confidence: '1.0',
            dueAt: rankedPromiseDueAt,
            createdAt: receivedAt,
            updatedAt: receivedAt,
          }),
        );
      }
      const meetings = [...withdrawnMeetings, retainedMeeting].map((summary, index) => ({
        eventId: `synthetic-meeting-${index}`,
        calendarId: `synthetic-calendar-${index}`,
        calendarPurpose: 'commitments' as const,
        status: 'confirmed',
        blocksTime: true,
        summary,
        start: new Date(morning.getTime() + (index + 1) * hour).toISOString(),
        end: new Date(morning.getTime() + (index + 1.5) * hour).toISOString(),
        calendar: 'Fixture calendar',
        allDay: false,
        location: 'Synthetic conference room',
        organizer: 'conference@example.test',
        attendees: [`${ownerEmail} (needsAction)`],
      }));
      const birthday = {
        eventId: 'same-day-birthday',
        calendarId: 'synthetic-birthdays',
        summary: withdrawnBirthday,
        status: 'confirmed',
        calendar: 'Birthdays',
        allDay: true,
        start: day,
        end: new Date(morning.getTime() + 24 * hour).toISOString().slice(0, 10),
      };
      let readableBirthday = true;
      let readableMeetings = [...meetings];
      const pendingWithdrawals = meetings.slice(0, 2).map(({ calendarId }) => calendarId);
      const calendarReads: string[][] = [];
      const ledger = persistence.costs;
      const draft = vi.fn(async (role: string, { prompt }: { prompt: string }) => {
        expect(role).toBe('draft');
        const events = [
          { usd: 0.012, basis: 'provider_reported' as const, key: 'reported' },
          { usd: 0.003, basis: 'token_rate' as const, key: 'retry' },
        ];
        for (const event of events) {
          const receipt = {
            source: 'model' as const,
            taskId: briefingTask.id,
            usd: event.usd,
            idempotencyKey: `h3-test:${briefingTask.id}:${event.key}`,
            evidence: { basis: event.basis },
          };
          await ledger.record(receipt);
          await ledger.record(receipt);
        }
        const options = JSON.parse(prompt) as string[];
        const lead = required(
          options.find((option) => option.includes(required(withdrawnMeetings[0]))),
        );
        return { ok: true, object: { lead } };
      });
      const briefing = () =>
        runBriefing(
          {
            db: db as NonNullable<typeof db>,
            persistence,
            router: { object: draft } as unknown as Parameters<typeof runBriefing>[0]['router'],
            calendarReader: async ({ calendarIds }) => {
              if (calendarIds) {
                expect(calendarIds).toEqual([birthday.calendarId]);
                const events = readableBirthday ? [birthday] : [];
                // On the second attempt this source disappears just after the birthday-only read.
                if (!pendingWithdrawals.length) readableBirthday = false;
                calendarReads.push(events.map(({ calendarId }) => calendarId));
                return { complete: true, events };
              }
              const events = [...readableMeetings, ...(readableBirthday ? [birthday] : [])];
              calendarReads.push(events.map(({ calendarId }) => calendarId));
              return { complete: true, events };
            },
            heartbeat: async () => {
              // Each composition loses a different source after reading the owner's calendars.
              const withdrawnId = pendingWithdrawals.shift();
              if (withdrawnId) {
                readableMeetings = readableMeetings.filter(
                  ({ calendarId }) => calendarId !== withdrawnId,
                );
              }
            },
          },
          { agentId: owner, now: morning, taskId: briefingTask.id, trigger },
        );
      const result = await briefing();
      expect(result.outcome).toMatchObject({ kind: 'delivered' });
      expect(result.morningStackCount).toBe(store ? 4 : 3);
      expect(result.composedFallback).toBe(true);
      const sourceIds = meetings.map(({ calendarId }) => calendarId);
      expect(calendarReads).toEqual([
        [...sourceIds, birthday.calendarId],
        [birthday.calendarId],
        [...sourceIds.slice(1), birthday.calendarId],
        [...sourceIds.slice(1), birthday.calendarId],
        [birthday.calendarId],
        sourceIds.slice(2),
      ]);
      expect(pendingWithdrawals).toEqual([]);
      expect((await briefing()).outcome).toEqual(result.outcome);
      expect(draft).toHaveBeenCalledTimes(1);
      expect(draft.mock.calls[0]?.[1].prompt).toContain(required(withdrawnMeetings[0]));

      const attempt = await ledger.reserve({
        source: 'model',
        estimatedUsd: 0.01,
        taskId: briefingTask.id,
      });
      if (!attempt.ok) throw new Error('Could not reserve the synthetic late attempt');
      expect(
        await ledger.beginAttempt(attempt.reservationId, {
          provider: 'synthetic',
          model: 'h3-fixture',
          role: 'draft',
          requestDigest: 'a'.repeat(64),
          inputTokenEstimate: 10,
          outputTokenLimit: 10,
          reasoning: 'disabled',
        }),
      ).toBe(true);
      await ledger.markAttemptUnknown(attempt.reservationId, 'synthetic delayed receipt');
      if (store) await store.doc('tasks', briefingTask.id).update({ status: 'done' });
      else
        await required(db)
          .update(tasks)
          .set({ status: 'done' })
          .where(eq(tasks.id, briefingTask.id));
      const settleBriefingCost = async () => {
        const actual = { usd: 0.002, evidence: { basis: 'provider_reported' as const } };
        await ledger.reconcile(attempt.reservationId, actual);
        await ledger.reconcile(attempt.reservationId, actual);
        const readCosts = store
          ? firestoreBriefingCostPublications(store)
          : postgresBriefingCostPublications(required(db));
        const publication = required(
          (await readCosts(owner, new Date(Date.now() + 1))).find(
            ({ taskId }) => taskId === briefingTask.id,
          ),
        );
        expect(publication.attempts).toContainEqual(
          expect.objectContaining({ id: attempt.reservationId, status: 'reconciled' }),
        );
        expect(
          publication.events.filter(({ reservationId }) => reservationId === attempt.reservationId),
        ).toHaveLength(1);
        const totals = proactivePublishingCostsView([], [publication]).briefing;
        if (publication.noModelDispatch) {
          // The final deterministic fallback can follow an earlier model attempt.
          expect(totals).toMatchObject({
            known: 0,
            unknown: 1,
            partialReportedMicros: 14_000,
            partialEstimatedMicros: 3_000,
          });
        } else {
          expect(totals).toMatchObject({
            known: 1,
            unknown: 0,
            reportedMicros: 14_000,
            estimatedMicros: 3_000,
          });
        }
        return publication.noModelDispatch;
      };

      const savedMessages = store
        ? (await store.collection('messages').get()).docs.map((doc) =>
            decodeRecord<typeof messages.$inferSelect>(doc.data()),
          )
        : await required(db).select().from(messages);
      const shipment = savedMessages.filter((row) => shipmentNoticeKeys(row.parts).length);
      expect(shipment).toHaveLength(1);
      const shipmentMessage = required(shipment[0]);
      expect(result.outcome).toMatchObject({ kind: 'delivered', messageId: shipmentMessage.id });
      expect(shipmentNoticeKeys(shipmentMessage.parts).sort()).toEqual(keys.toSorted());
      expect(shipmentMessage.parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'data-card',
            data: expect.objectContaining({
              kind: 'proactive-alert',
              category: 'calendar',
              title: retainedMeeting,
            }),
          }),
        ]),
      );
      for (const title of [...withdrawnMeetings, withdrawnBirthday])
        expect(JSON.stringify(shipmentMessage)).not.toContain(title);
      const lastInside = new Date(shipmentMessage.createdAt.getTime() + 24 * hour - 1);
      const justOutside = new Date(shipmentMessage.createdAt.getTime() + 24 * hour + 1);
      expect((await deliveryView(lastInside)).byKind).toContainEqual({
        label: 'Delivery expected today',
        delivered: 2,
        recordOnly: 0,
      });
      expect((await deliveryView(justOutside)).byKind).not.toContainEqual(
        expect.objectContaining({
          label: 'Delivery expected today',
        }),
      );
      const publishedParts = shipmentMessage.parts as Array<{
        type: string;
        data?: { kind?: string; id?: string; timeZone?: string; morningStackCount?: number };
      }>;
      const envelopeOffset = publishedParts[0]?.type === 'text' ? 1 : 0;
      const envelopePart = required(publishedParts[envelopeOffset]);
      const count = required(envelopePart.data?.morningStackCount);
      const rankedParts = publishedParts.slice(envelopeOffset + 1, envelopeOffset + 1 + count);
      expect(envelopePart).toMatchObject({
        type: 'data-card',
        data: { kind: 'briefing', id: `briefing-${briefingTask.id}`, timeZone: 'UTC' },
      });
      expect(count).toBe(result.morningStackCount);
      expect(rankedParts).toHaveLength(count);
      for (const part of rankedParts)
        expect(part).toMatchObject({ type: 'data-card', data: { kind: 'proactive-alert' } });

      if (store) {
        const receiptRef = store.doc(
          'proactiveMoments',
          proactiveMomentDocumentId(owner, rankedPromiseKey),
        );
        const receipt = required((await receiptRef.get()).data());
        expect(decodeRecord(receipt)).toMatchObject({
          agentId: owner,
          momentKey: rankedPromiseKey,
          kind: 'commitment-due',
          deliveredAt: shipmentMessage.createdAt,
        });
        expect(shipmentMessage.parts).toContainEqual(
          expect.objectContaining({
            type: 'data-card',
            data: expect.objectContaining({ id: rankedPromiseCardId }),
          }),
        );
        const now = () => new Date(Date.now() + 1);
        const ratedClaim = async (asOf: Date) =>
          (await readDeliveries(owner, asOf)).filter(
            ({ momentKey }) => momentKey === rankedPromiseKey,
          );
        const expected = {
          kind: 'commitment-due',
          momentKey: rankedPromiseKey,
          hasSavedNotice: true,
        };
        expect(await ratedClaim(now())).toContainEqual(expected);
        expect(await ratedClaim(justOutside)).toEqual([]);
        const messageRef = store.doc('messages', shipmentMessage.id);
        const trailingBillKey = `bill-due:${'b'.repeat(64)}`;
        const trailingBill = store.doc(
          'proactiveMoments',
          proactiveMomentDocumentId(owner, trailingBillKey),
        );
        const independentAlert = {
          type: 'data-card',
          data: { kind: 'proactive-alert', category: 'email', id: trailingBillKey },
        };
        const trailingBillOnly = {
          kind: 'bill-due',
          momentKey: trailingBillKey,
          hasSavedNotice: false,
        };
        const assertTrailingBillIsUnverified = async () => {
          const claims = await readDeliveries(owner, now());
          expect(claims.filter(({ momentKey }) => momentKey === trailingBillKey)).toEqual([
            trailingBillOnly,
          ]);
        };
        const saveParts = async (parts: unknown[]) => messageRef.update(encodeRecord({ parts }));
        await trailingBill.create(
          encodeRecord({
            id: proactiveMomentDocumentId(owner, trailingBillKey),
            agentId: owner,
            kind: 'bill-due',
            momentKey: trailingBillKey,
            deliveredAt: shipmentMessage.createdAt,
            pinged: false,
            summary: 'Fictional independent alert outside the ranked slice',
          }),
        );
        const malformedParts = (change: Record<string, unknown>) =>
          publishedParts.map((part, index) =>
            index === envelopeOffset ? { ...part, data: { ...part.data, ...change } } : part,
          );
        const otherEnvelope = {
          ...envelopePart,
          data: { ...envelopePart.data, id: 'briefing-foreign' },
        };
        try {
          await saveParts([...publishedParts, independentAlert]);
          await assertTrailingBillIsUnverified();
          expect(await ratedClaim(now())).toContainEqual(expected);

          const missingCount = malformedParts({ morningStackCount: null });
          for (const parts of [
            [
              ...missingCount.slice(0, envelopeOffset),
              otherEnvelope,
              ...missingCount.slice(envelopeOffset),
              independentAlert,
            ],
            [
              ...publishedParts,
              { ...envelopePart, data: { ...envelopePart.data, morningStackCount: 0 } },
              independentAlert,
            ],
            [...malformedParts({ morningStackCount: 8 }), independentAlert],
            [...malformedParts({ morningStackCount: 0 }), independentAlert],
          ]) {
            await saveParts(parts);
            await assertTrailingBillIsUnverified();
            expect(await ratedClaim(now())).toEqual([{ ...expected, hasSavedNotice: false }]);
          }
        } finally {
          await saveParts(publishedParts);
          await trailingBill.delete();
        }
        await messageRef.update(encodeRecord({ hiddenAt: new Date() }));
        try {
          expect(await ratedClaim(now())).toEqual([{ ...expected, hasSavedNotice: false }]);
        } finally {
          await messageRef.update({ hiddenAt: null });
        }
        await receiptRef.update({ agentId: foreign });
        try {
          expect(await ratedClaim(now())).toEqual([{ ...expected, hasSavedNotice: false }]);
        } finally {
          await receiptRef.set(receipt);
        }
        expect(await ratedClaim(now())).toContainEqual(expected);
        const evidence = process.env.H3_PLAN_REVIEW_EVIDENCE;
        if (evidence)
          await writeFile(
            resolve(evidence, 'ranked-morning-commitment.json'),
            JSON.stringify(
              {
                messageId: shipmentMessage.id,
                taskId: briefingTask.id,
                rankedPromiseCardId,
                envelopeOffset,
                savedRankedCount: count,
                rankedCardIds: rankedParts.map(({ data }) => data?.id),
                controls: [
                  'trailing independent bill with its own receipt',
                  'count on foreign envelope',
                  'duplicate exact envelope',
                  'count over seven',
                  'zero count',
                  'hidden card',
                  'foreign receipt',
                ],
                receipt: decodeRecord(receipt),
                claim: expected,
              },
              null,
              2,
            ),
          );
      }
      issued.messages.push(shipmentMessage.id);

      const noticeAt = new Date();
      const gap = { fromMs: base - 2 * hour, toMs: base - hour };
      const recover = () =>
        store
          ? publishFirestoreSweepRecovery(store, owner, gap, noticeAt)
          : publishPostgresSweepRecovery(required(db), gap, noticeAt);
      const recoveries = await Promise.all([recover(), recover()]);
      expect(recoveries.map(({ status }) => status).sort()).toEqual(['already-said', 'persisted']);
      const recovered = required(recoveries.find((outcome) => outcome.status === 'persisted'));
      if (recovered.status !== 'persisted') throw new Error('Missing saved recovery');
      const recoveryKey = `sweep-recovery:${gap.fromMs}`;
      expect(recovered.messageId).toBe(pulseNoticeMessageId(owner, recoveryKey));
      issued.moments.push(recovered.momentId);
      issued.messages.push(recovered.messageId);

      const stale = {
        kind: 'stale',
        reason: 'sweep',
        sweepCompletedAt: new Date(base - 4 * hour).toISOString(),
      } as const;
      const episode = required(
        store
          ? await recordFirestoreWatchdogEpisode(store, owner, stale, noticeAt)
          : await recordPostgresWatchdogEpisode(required(db), owner, stale, noticeAt),
      );
      expect(
        (await deliveryView(new Date())).byKind.some(({ label }) => label === 'Watchdog outage'),
      ).toBe(false);
      const outbox = store
        ? new FirestoreNotificationOutboxRepository(store, owner)
        : createPostgresNotificationOutboxRepository(required(db));
      const providerAck = vi.fn(async () => ({ ok: true as const, apnsId: 'synthetic-apns' }));
      const policy = required(persistence.nudgePolicy);
      const send = vi.fn((input: Parameters<Parameters<typeof publishSweepOutage>[3]>[0]) =>
        notifyOwnerByPush(
          {
            apns: { configured: () => true, send: providerAck } as unknown as ApnsClient,
            devices: {
              listActive: async () => [{ token: 'synthetic-device', environment: 'sandbox' }],
              invalidate: async () => {},
            },
            notificationOutbox: outbox,
            owner: async () => ({ id: owner, name: 'Synthetic owner' }),
            isWatchdogEpisodeActive: (id, key) => policy.isWatchdogEpisodeActive(id, key),
            admitWatchdog: (deliveryKey, now) =>
              policy.evaluate(
                { id: owner, timezone: 'UTC' },
                {
                  urgency: 'ambient',
                  channel: watchdogOutageNudgeChannel(deliveryKey, 'UTC', now),
                  watchdogDeliveryKey: deliveryKey,
                  now,
                },
              ),
          },
          input,
        ),
      );
      const setSleepWindow = async (sleepStartMin: number | null, sleepEndMin: number | null) => {
        const prefs = {
          quietStartMin: null,
          quietEndMin: null,
          sleepStartMin,
          sleepEndMin,
          ambientDailyCap: null,
        };
        if (store) await store.doc('notificationPrefs', owner).set({ agentId: owner, ...prefs });
        else
          await required(db)
            .insert(notificationPrefs)
            .values({ agentId: owner, ...prefs })
            .onConflictDoUpdate({ target: notificationPrefs.agentId, set: prefs });
      };
      const minute = ownerLocalMinutes('UTC', new Date());
      await setSleepWindow(minute >= 720 ? minute - 5 : 1435, minute >= 720 ? 5 : minute + 5);
      const outage = () => publishSweepOutage(pulse, owner, episode, send, noticeAt);
      expect(await outage()).toBe('persisted');
      expect(await outage()).toBe('already-said');
      expect(send).toHaveBeenCalledTimes(2);
      const held = (await send.mock.results[0]?.value)?.legs;
      expect(held).toEqual([{ channel: 'push', status: 'skipped', reason: 'sleep-window' }]);
      expect(providerAck).not.toHaveBeenCalled();

      await setSleepWindow(null, null);
      const nextOutage = { ...stale, sweepCompletedAt: new Date(base - 5 * hour).toISOString() };
      if (store) {
        await recordFirestoreWatchdogEpisode(store, owner, { kind: 'recovered' }, noticeAt);
        await recordFirestoreWatchdogEpisode(store, owner, nextOutage, noticeAt);
      } else {
        await recordPostgresWatchdogEpisode(required(db), owner, { kind: 'recovered' }, noticeAt);
        await recordPostgresWatchdogEpisode(required(db), owner, nextOutage, noticeAt);
      }
      const ackKey = `watchdog-outage:${base - 5 * hour}`;
      expect(
        await publishSweepOutage(pulse, owner, { key: ackKey, reason: 'sweep' }, send, noticeAt),
      ).toBe('persisted');
      expect(
        await publishSweepOutage(pulse, owner, { key: ackKey, reason: 'sweep' }, send, noticeAt),
      ).toBe('already-said');
      expect(providerAck).toHaveBeenCalledTimes(1);
      const accepted = (await send.mock.results[2]?.value)?.legs;
      expect(accepted).toEqual([{ channel: 'push', status: 'delivered' }]);
      const ackId = pulseNoticeMessageId(owner, ackKey);
      const outageId = pulseNoticeMessageId(owner, episode.key);
      const savedOutage = store
        ? (await store.doc('messages', outageId).get()).data()
        : (await required(db).select().from(messages).where(eq(messages.id, outageId)))[0];
      expect(savedOutage).toMatchObject({
        id: outageId,
        role: 'assistant',
        origin: 'assistant',
        text: WATCHDOG_OUTAGE_TEXT.sweep,
      });
      if (store) {
        const watchdogResults = async () => {
          const { phoneOutcomes } = await firestorePulseCostPublications(
            store,
            owner,
            new Date(Date.now() + 1),
            true,
          );
          return phoneOutcomes?.find(({ kind }) => kind === 'watchdog-outage');
        };
        const expected = {
          kind: 'watchdog-outage',
          saved: 2,
          acknowledged: 1,
          skipped: 1,
          failed: 0,
          unknown: 0,
        };
        expect(await watchdogResults()).toEqual(expected);
        const legs = await store
          .collection('notificationOutbox')
          .where('deliveryKey', '==', notificationOutboxDeliveryKey(owner, ackKey))
          .get();
        const leg = required(legs.docs.find((row) => row.get('adapter') === 'push'));
        for (const change of [
          { 'payload.data.agentId': foreign },
          { 'payload.data.messageId': ackId },
          { 'payload.data.route': 'activity' },
          { 'payload.data.conversationId': recovered.conversationId },
          { 'payload.purpose': 'answer-ready' },
          { 'payload.category': 'ASSISTANT_PULSE_REVIEW' },
          { 'payload.body': 'Unrelated notice' },
          { 'payload.urgency': 'ambient' },
          { retryable: true },
          { providerMessageId: null },
          { deliveryKey: notificationOutboxDeliveryKey(foreign, ackKey) },
        ]) {
          await leg.ref.update(change);
          expect(await watchdogResults()).toEqual({ ...expected, acknowledged: 0, unknown: 1 });
          await leg.ref.set(leg.data());
        }
        expect(await watchdogResults()).toEqual(expected);
        await store.doc('messages', ackId).delete();
        expect(await watchdogResults()).toEqual({ ...expected, saved: 1, acknowledged: 0 });
      } else await required(db).delete(messages).where(eq(messages.id, ackId));
      issued.messages.push(outageId);

      // A legacy recovery row with a near-identical message in another owner's
      // chat cannot be resolved by text, time or even the expected ID.
      const olderKey = `sweep-recovery:${base - 8 * hour}`;
      const older = {
        id: randomUUID(),
        agentId: owner,
        kind: 'sweep-recovery',
        momentKey: olderKey,
        deliveredAt: noticeAt,
        summary: 'Scheduled checks resumed',
        pinged: false,
      };
      const foreignChat = {
        id: randomUUID(),
        agentId: foreign,
        channel: 'chat',
        trust: 'owner',
        title: 'Foreign fixture',
        updatedAt: noticeAt,
      };
      const foreignNotice = {
        id: pulseNoticeMessageId(owner, olderKey),
        conversationId: foreignChat.id,
        role: 'assistant',
        origin: 'assistant',
        text: 'Scheduled checks resumed',
        parts: [],
        createdAt: noticeAt,
      };
      issued.moments.push(older.id);
      issued.messages.push(foreignNotice.id);
      if (store) {
        await store.doc('conversations', foreignChat.id).set(foreignChat);
        await store.doc('messages', foreignNotice.id).set(foreignNotice);
        await store.doc('proactiveMoments', older.id).set(older);
      } else {
        await required(db)
          .insert(agents)
          .values({
            id: foreign,
            name: 'Foreign fixture',
            email: 'foreign@example.test',
            workspacePrefix: `test/${foreign}`,
          });
        await required(db).insert(conversations).values(foreignChat);
        await required(db).insert(messages).values(foreignNotice);
        const legacy = {
          ...foreignNotice,
          id: randomUUID(),
          conversationId: recovered.conversationId,
        };
        await required(db).insert(messages).values(legacy);
        issued.messages.push(legacy.id);
        await required(db).insert(proactiveMoments).values(older);
      }

      const asOfAfter = new Date(Date.now() + 1);
      expect((await deliveryView(asOfAfter)).byKind).toEqual(
        expect.arrayContaining([
          { label: 'Delivery expected today', delivered: 2, recordOnly: 0 },
          { label: 'Scheduled checks resumed', delivered: 1, recordOnly: 1 },
          { label: 'Watchdog outage', delivered: 1, recordOnly: 1 },
        ]),
      );
      expect(await readDeliveries(foreign, asOfAfter)).toEqual([]);
      if (db) {
        // The ordinary SQL Activity read requires one installation owner.
        await db.delete(messages).where(eq(messages.id, foreignNotice.id));
        await db.delete(conversations).where(eq(conversations.id, foreignChat.id));
        await db.delete(agents).where(eq(agents.id, foreign));
      }
      expect(await read(owner, asOfAfter)).toEqual({ dismissed: 0, eligible: 2 });
      return {
        settleBriefingCost,
        evening: eveningReceipt,
        briefing: {
          taskId: briefingTask.id,
          messageId: shipmentMessage.id,
          lateReservationId: attempt.reservationId,
          calendarReads,
          retainedMeeting,
          withdrawnMeetings,
          withdrawnBirthday,
        },
        shipment: {
          messageId: shipmentMessage.id,
          conversationId: shipmentMessage.conversationId,
          keys,
          savedAt: shipmentMessage.createdAt,
        },
        recovery: {
          messageId: recovered.messageId,
          momentId: recovered.momentId,
          key: recoveryKey,
        },
        setEveningWitness,
        outage: { messageId: outageId, key: episode.key, held: 'sleep-window' },
        removedOutage: {
          messageId: ackId,
          key: ackKey,
          providerCalls: providerAck.mock.calls.length,
        },
      };
    }

    try {
      if (store)
        await store.doc('agents', owner).set({
          id: owner,
          name: 'Synthetic owner',
          email: ownerEmail,
          timezone: 'UTC',
          locale: 'en-US',
          signature: '',
          createdAt: asOf,
          updatedAt: asOf,
        });
      trace('owner ready');
      expect(await read(owner, asOf)).toEqual(initial);
      expect(await deliveryView(asOf)).toEqual({ delivered: 0, recordOnly: 0, byKind: [] });
      trace('empty cohort verified');
      const planId = randomUUID();
      const { notice } = await deliver('Synthetic travel plan', firstAt, planId);
      if (!notice) throw new Error('Pulse did not persist a Plan needs review card');
      const selected = await suggestionId(notice.messageId);
      trace('published card read from the store');
      expect(await deliveryView(firstAt)).toMatchObject({ delivered: 0 });
      expect(await deliveryView(new Date(firstAt.getTime() + 1))).toMatchObject({ delivered: 1 });
      expect(await deliveryView(new Date(firstAt.getTime() + 24 * hour))).toMatchObject({
        delivered: 1,
      });
      expect(await deliveryView(new Date(firstAt.getTime() + 24 * hour + 1))).toMatchObject({
        delivered: 0,
      });

      expect(await read(owner, firstAt)).toEqual(initial);
      expect(await read(owner, new Date(firstAt.getTime() + 1))).toEqual({
        dismissed: 0,
        eligible: 1,
      });
      expect(await read(owner, new Date(firstAt.getTime() + 24 * hour))).toEqual({
        dismissed: 0,
        eligible: 1,
      });
      expect(await read(owner, new Date(firstAt.getTime() + 24 * hour + 1))).toEqual(initial);
      expect(
        (await deliver('Synthetic travel plan', new Date(base - 5 * hour), planId)).notice,
      ).toBeNull();

      trace('window edges and repeated admission verified');
      const accepted = required(
        (await deliver('Synthetic accepted plan', new Date(base - 4 * hour))).notice,
      );
      const acceptedId = await suggestionId(accepted.messageId);
      if (store) await store.doc('suggestions', acceptedId).update({ status: 'accepted' });
      else
        await required(db)
          .update(suggestions)
          .set({ status: 'accepted' })
          .where(eq(suggestions.id, acceptedId));

      const unmatched = required(
        (await deliver('Synthetic missing suggestion', new Date(base - 2 * hour))).notice,
      );
      const unmatchedId = await suggestionId(unmatched.messageId);
      if (store)
        await store
          .doc('suggestions', unmatchedId)
          .update({ agentId: foreign, status: 'dismissed' });
      else {
        await required(db)
          .insert(agents)
          .values({
            id: foreign,
            name: 'Foreign fixture',
            email: 'foreign@example.test',
            workspacePrefix: `test/${foreign}`,
          });
        await required(db)
          .update(suggestions)
          .set({ agentId: foreign, status: 'dismissed' })
          .where(eq(suggestions.id, unmatchedId));
      }
      expect(await read(owner, asOf)).toEqual({ dismissed: 0, eligible: 2 });
      expect(await read(foreign, asOf)).toEqual(initial);
      if (store) await store.doc('suggestions', unmatchedId).delete();
      else {
        await required(db).delete(suggestions).where(eq(suggestions.id, unmatchedId));
        await required(db).delete(agents).where(eq(agents.id, foreign));
      }
      expect(await read(owner, asOf)).toEqual({ dismissed: 0, eligible: 2 });

      trace('wrong-owner and missing attachments excluded');
      const secondAt = new Date(base - 30 * 60_000);
      const source = {
        id: commitmentId,
        agentId: owner,
        conversationId: notice.conversationId,
        title: 'Synthetic due commitment',
        nextAction: 'Review the invitation',
        kind: 'promise',
        status: 'open',
        dueAt: new Date(base + hour),
        createdAt: secondAt,
        updatedAt: secondAt,
        contentHash: randomUUID(),
      };
      const commitment = commitmentMoment(source, 'UTC', secondAt);
      expect((await publish(commitment, secondAt)).notice).toBeNull();
      if (store) await store.doc('commitments', commitmentId).set(encodeRecord(source));
      else await required(db).insert(commitments).values(source);
      const costPersistence =
        store &&
        createFirestoreExecutionPersistence(store, owner, {
          provider: 'synthetic',
          model: 'h3-test',
          dimensions: 1536,
          revision: '1',
        });
      const costSchedules = store && new FirestoreScheduleRepository(store);
      const createCostExecution = async (name: string, job: string, at: Date) => {
        const schedule = await required(costSchedules || null).ensure({
          agentId: owner,
          name,
          cron: '* * * * *',
          nextRunAt: at,
          taskTemplate: { type: 'scheduled', job },
        });
        const occurrenceId = `schedule:${schedule.id}:${at.toISOString()}`;
        const tasks = required(costPersistence || null).tasks;
        const { task } = await tasks.createTask({
          agentId: owner,
          type: 'scheduled',
          trust: 'assistant',
          title: name,
          externalEventId: occurrenceId,
          trigger: {
            source: 'schedule',
            externalEventId: occurrenceId,
            payload: { job, scheduleId: schedule.id, occurrenceId, schedule: name },
          },
        });
        return { task: required(await tasks.claim(task.id)), occurrenceId };
      };
      const pulseCostExecution = costPersistence
        ? await createCostExecution('Synthetic Pulse job', 'pulse.check', new Date())
        : null;
      const published = required(
        (await publish(commitment, secondAt, pulseCostExecution?.task.id)).notice,
      );
      const replay = await publish(commitment, secondAt);
      expect(replay.notice).toBeNull();
      expect(replay.alreadySaidKeys).toEqual([commitment.key]);

      const legacy = {
        id: randomUUID(),
        agentId: owner,
        kind: 'legacy-demo-kind',
        momentKey: `legacy:${randomUUID()}`,
        deliveredAt: new Date(base - 20 * 60_000),
        summary: 'Retained claim without a Chat message',
        pinged: false,
      };
      issued.moments.push(legacy.id);
      if (store) await store.doc('proactiveMoments', legacy.id).set(legacy);
      else await required(db).insert(proactiveMoments).values(legacy);
      expect(await deliveryView(asOf)).toEqual({
        delivered: 4,
        recordOnly: 1,
        byKind: [
          { label: 'Commitments due', delivered: 1, recordOnly: 0 },
          { label: 'Plan needs review', delivered: 3, recordOnly: 0 },
          { label: 'Other proactive kinds', delivered: 0, recordOnly: 1 },
        ],
      });

      const { settleBriefingCost, setEveningWitness, ...extraDeliveries } =
        await extendedPublishers();
      const publicationAt = new Date();
      const renewalKey = renewalDigestMomentKey('UTC', publicationAt);
      const recheck = async () => ({ status: 'checked' as const, current: [true, true] });
      const renewalExecution = store
        ? await createCostExecution(RENEWAL_DIGEST_SCHEDULE.name, 'renewal.digest', publicationAt)
        : null;
      const renewalWriter = store
        ? new FirestorePulseRepository(
            store,
            recheck,
            renewalExecution
              ? {
                  taskId: renewalExecution.task.id,
                  occurrenceId: renewalExecution.occurrenceId,
                  leaseToken: required(renewalExecution.task.leaseToken),
                }
              : undefined,
          )
        : createPostgresPulseAdmissionRepository(required(db), recheck);
      const renewalInput = {
        agentId: owner,
        ...(renewalExecution ? { taskId: renewalExecution.task.id } : {}),
        observationFence: await renewalWriter.observationFence(owner),
        now: publicationAt,
        pacing: { gapSince: publicationAt, windowSince: publicationAt, dailyCap: 6 },
        moment: { kind: 'renewal', key: renewalKey, summary: 'Monthly renewals' },
        notice: { text: 'Monthly renewals', extraParts: [] },
        renewalDigest: ['a', 'b'].map((marker) => ({
          text: 'Synthetic subscription reminder',
          fence: {
            issuer: 'subscriptions@example.test',
            subscriptionReference: marker,
            signalId: randomUUID(),
            sourceId: randomUUID(),
            providerMessageId: randomUUID(),
            revision: marker.repeat(64),
            renewalDate: '2027-01-21',
          },
        })),
      };
      // The provider read is covered by the scheduler fixture. This uses the actual atomic writer.
      const renewal = await renewalWriter.admitNotice(renewalInput);
      if (renewal.status !== 'persisted')
        throw new Error(`Renewal fixture did not publish: ${renewal.status}`);
      expect(renewal.messageId).toBe(pulseNoticeMessageId(owner, renewalKey));
      expect((await renewalWriter.admitNotice(renewalInput)).status).toBe('already-said');
      issued.messages.push(renewal.messageId);
      issued.moments.push(renewal.momentId);
      if (renewalExecution && costPersistence)
        expect(
          await costPersistence.tasks.completeTask(renewalExecution.task, { status: 'done' }),
        ).toBe(true);

      // The C3 intake fixture drives the actual producer and verifies this group/child shape.
      const closureKey = `commitment-closed:${'c'.repeat(64)}`;
      const closureId = pulseNoticeMessageId(owner, closureKey);
      const closure = {
        id: closureId,
        conversationId: notice.conversationId,
        role: 'assistant',
        origin: 'assistant',
        text: 'Reply sent',
        parts: [
          {
            type: 'data-card',
            data: { kind: 'proactive-alert', id: closureKey, category: 'commitment' },
          },
        ],
        createdAt: publicationAt,
      };
      const closureReceipts = [closureKey, `${closureKey}:${commitmentId}`].map((momentKey) => ({
        id: momentReceiptId(owner, momentKey),
        agentId: owner,
        momentKey,
        messageId: closureId,
        deliveredAt: publicationAt,
      }));
      if (store) {
        await store.doc('messages', closureId).set(encodeRecord(closure));
        for (const receipt of closureReceipts)
          await store.doc('commitmentDigestMentions', receipt.id).set(encodeRecord(receipt));
      } else {
        await required(db).insert(messages).values(closure);
        await required(db).insert(commitmentDigestMentions).values(closureReceipts);
      }
      issued.messages.push(closureId);
      const setNewPublicationsHidden = async (hidden: boolean) => {
        const change = { hiddenAt: hidden ? new Date() : null };
        for (const id of [renewal.messageId, closureId]) {
          if (store) await store.doc('messages', id).update(encodeRecord(change));
          else await required(db).update(messages).set(change).where(eq(messages.id, id));
        }
      };
      const verifyPublicationClaims = async (asOf: Date, expected: boolean) => {
        const claims = await readDeliveries(owner, asOf);
        expect(
          claims.filter(({ kind }) => kind === 'renewal' || kind === 'commitment-closed'),
        ).toEqual(
          expect.arrayContaining([
            { kind: 'renewal', momentKey: renewalKey, hasSavedNotice: expected },
            { kind: 'commitment-closed', momentKey: closureKey, hasSavedNotice: expected },
          ]),
        );
        expect(
          claims.filter(({ kind }) => kind === 'renewal' || kind === 'commitment-closed'),
        ).toHaveLength(2);
      };
      const publicationWindowEnd = new Date(+publicationAt + 24 * hour);
      await verifyPublicationClaims(publicationWindowEnd, true);
      await setNewPublicationsHidden(true);
      await verifyPublicationClaims(publicationWindowEnd, false);
      await setNewPublicationsHidden(false);
      const expired = await readDeliveries(owner, new Date(+publicationAt + 24 * hour + 1));
      expect(
        expired.filter(({ kind }) => kind === 'renewal' || kind === 'commitment-closed'),
      ).toEqual([]);

      const reportAt = () => new Date(Date.now() + 1);
      const readBriefings = store
        ? firestoreBriefingCostPublications(store)
        : postgresBriefingCostPublications(required(db));
      const checkDispatchEvidence = async () => {
        const persistence = store
          ? createFirestoreExecutionPersistence(store, owner, embeddingSpace)
          : createPostgresExecutionPersistence(required(db));
        const scheduleId = randomUUID();
        const now = new Date();
        const occurrenceId = `schedule:${scheduleId}:${now.toISOString()}`;
        if (store)
          await store.doc('schedules', scheduleId).set(
            encodeRecord({
              id: scheduleId,
              agentId: owner,
              name: 'daily-briefing',
              cron: '0 8 * * *',
              taskTemplate: { job: 'briefing.compose' },
              enabled: true,
              nextRunAt: new Date(+now + 24 * hour),
              lastRunAt: null,
              createdAt: now,
              updatedAt: now,
            }),
          );
        const { task } = await persistence.tasks.createTask({
          agentId: owner,
          type: 'scheduled',
          trust: 'assistant',
          title: 'Synthetic retry with a deterministic morning briefing',
          externalEventId: occurrenceId,
          trigger: {
            source: 'schedule',
            externalEventId: occurrenceId,
            payload: {
              job: 'briefing.compose',
              schedule: 'daily-briefing',
              scheduleId,
              occurrenceId,
            },
          },
        });
        const lease = required(await persistence.tasks.claim(task.id));
        const posted = await postOwnerNoticeWithDecisionFence(
          store ? required(persistence.ownerNotices) : required(db),
          {
            agentId: owner,
            text: 'Synthetic deterministic briefing',
            taskId: task.id,
            deduplicateBriefing: true,
            extraParts: [
              {
                type: 'data-card',
                data: {
                  id: `briefing-${task.id}`,
                  kind: 'briefing',
                  modelDispatch: briefingModelNotDispatched,
                },
              },
            ],
            now,
            observationFence: await pulse.observationFence(owner),
            suggestionSourceRefs: [],
            requiredSuggestionSourceRefs: [],
            securityIncidents: [],
          },
        );
        if (posted.status !== 'posted') throw new Error('Missing synthetic briefing');
        const messageId = required(posted.messageId);
        try {
          expect(await persistence.tasks.completeTask(lease, { status: 'done' })).toBe(true);
          const read = async () =>
            required(
              (await readBriefings(owner, reportAt())).find((row) => row.messageId === messageId),
            );
          expect(proactivePublishingCostsView([], [await read()]).briefing).toMatchObject({
            saved: 1,
            known: 1,
            provenZero: 1,
          });
          const routing = store
            ? new FirestoreModelRoutingRepository(store, owner)
            : createPostgresModelRoutingRepository(required(db));
          await routing.recordCall({
            taskId: task.id,
            model: 'synthetic-prior-attempt',
            role: 'draft',
            inputTokens: 1,
            outputTokens: 0,
            costUsd: '0.000000',
          });
          const publication = await read();
          expect(publication).toMatchObject({ modelCallObserved: true, events: [], attempts: [] });
          expect(proactivePublishingCostsView([], [publication]).briefing).toMatchObject({
            saved: 1,
            known: 0,
            unknown: 1,
            provenZero: 0,
          });
        } finally {
          if (store) {
            await store.doc('messages', messageId).delete();
            await store.doc('schedules', scheduleId).delete();
          } else await required(db).delete(messages).where(eq(messages.id, messageId));
        }
      };
      await checkDispatchEvidence();
      const briefings = await readBriefings(owner, reportAt());
      expect(briefings.map(({ messageId }) => messageId).sort()).toEqual(
        [extraDeliveries.briefing.messageId, extraDeliveries.evening.messageId].sort(),
      );
      expect(await readBriefings(foreign, reportAt())).toEqual([]);
      const whole = await savedPulseDeliveriesView(
        async () => savedScheduledPublicationClaims(briefings),
        owner,
        reportAt(),
      );
      expect(whole.byKind).toEqual(
        expect.arrayContaining([
          { label: 'Morning Briefing', delivered: 1, recordOnly: 0 },
          { label: 'Evening look-ahead', delivered: 1, recordOnly: 0 },
        ]),
      );
      expect(proactivePublishingCostsView([], briefings)).toMatchObject({
        briefing: { saved: 1, known: 0, partialReportedMicros: 12_000 },
        evening: store ? { saved: 1, known: 1, provenZero: 1 } : { saved: 1, unknown: 1 },
      });

      // The production curiosity admission commits both an owned Chat message and a
      // policy receipt. The asked-gap marker starts dismissed and isn't owner feedback.
      const minute = ownerLocalMinutes('UTC', new Date());
      const quiet = { quietStartMin: (minute + 1_430) % 1_440, quietEndMin: (minute + 10) % 1_440 };
      if (store) await store.doc('notificationPrefs', owner).update(quiet);
      else
        await required(db)
          .update(notificationPrefs)
          .set(quiet)
          .where(eq(notificationPrefs.agentId, owner));
      const graph = store && new FirestoreGraphCuriosityRepository(store, owner);
      const question = {
        agentId: owner,
        key: `synthetic-gap:${randomUUID()}`,
        question: 'Is the fixture familiar?',
        now: new Date(),
        observationFence: graph
          ? await graph.observationFence(owner)
          : await postgresPrivacyObservationFence(required(db), owner),
      };
      const admit = () =>
        graph
          ? graph.admitQuestion(question)
          : admitPostgresCuriosityQuestion(required(db), question);
      const curiosity = await admit();
      if (curiosity.status !== 'posted') throw new Error('Missing curiosity publication');
      issued.messages.push(curiosity.messageId);
      expect(curiosity.messageId).toBe(curiosityMessageId(owner, question.key));
      expect(curiosity.pushAdmission).toEqual({ status: 'held', reason: 'quiet-hours' });
      expect(await admit()).toEqual({
        status: 'already-posted',
        conversationId: curiosity.conversationId,
        messageId: curiosity.messageId,
      });
      const readHolds = store
        ? firestorePulsePhoneHoldClaims(store)
        : postgresPulsePhoneHoldClaims(required(db));
      const curiosityHolds = async () =>
        (
          await readHolds({
            agentId: owner,
            since: new Date(+question.now - hour),
            until: reportAt(),
            limit: 501,
          })
        ).filter(({ reason }) => reason === 'quiet-hours');
      const [hold] = await curiosityHolds();
      expect(await curiosityHolds()).toEqual([
        expect.objectContaining({
          id: required(hold).id,
          reason: 'quiet-hours',
          moment: { kind: 'curiosity', momentKey: `curiosity:${curiosity.messageId}` },
        }),
      ]);
      const setHidden = async (id: string, hidden: boolean) => {
        const change = { hiddenAt: hidden ? new Date() : null };
        if (store) await store.doc('messages', id).update(encodeRecord(change));
        else await required(db).update(messages).set(change).where(eq(messages.id, id));
      };
      const verifyCuriosity = async (saved: boolean) => {
        const claims = await readDeliveries(owner, reportAt());
        expect(claims.filter(({ kind }) => kind === 'curiosity')).toHaveLength(saved ? 1 : 0);
        expect(
          (await readDeliveries(foreign, reportAt())).filter(({ kind }) => kind === 'curiosity'),
        ).toEqual([]);
        const holds = await pulsePhoneHoldsView(readHolds, owner, reportAt());
        expect(holds?.byKind.some(({ label }) => label === 'Curiosity questions')).toBe(saved);
      };
      await verifyCuriosity(true);
      await setHidden(curiosity.messageId, true);
      await verifyCuriosity(false);
      expect(await curiosityHolds()).toEqual([expect.objectContaining({ moment: null })]);
      await setHidden(curiosity.messageId, false);
      await verifyCuriosity(true);

      if (store) {
        const { firestoreWatchActivity } = await import('@assistant/firestore/watch-activity');
        const { watches, messages, nudgePolicy } = createFirestoreExecutionPersistence(
          store,
          owner,
          embeddingSpace,
        );
        const now = new Date();
        const empty = await firestoreWatchActivity(store, owner, reportAt());
        expect(empty.map(({ produced, delivered }) => [produced, delivered])).toEqual([
          [0, 0],
          [0, 0],
        ]);
        const createWatch = (kind: 'email' | 'web') =>
          watches.create({
            agentId: owner,
            conversationId: notice.conversationId,
            kind,
            tier: 'notify',
            name: `Synthetic ${kind} watch`,
            match: {},
            maxFires: null,
            expiresAt: new Date(+now + hour),
          });
        // Use the production gate for the quiet-hours receipt. The website control
        // instead exercises a failed synthetic transport after saving Chat.
        const inner = vi.fn(async () => notificationLeg('push', 'failed', 'provider-unavailable'));
        const gated = policyGatedOutOfBand(
          required(nudgePolicy),
          async () => ({ id: owner, timezone: 'UTC' }),
          {
            notifyOwner: inner,
            notifyApprovals: async () => undefined,
          },
        );
        const publish = (watch: Awaited<ReturnType<typeof createWatch>>, triggerRef: string) =>
          recordWatchFire(
            {
              watches,
              messages,
              notifyOwner: watch.kind === 'email' ? gated.notifyOwner : inner,
            },
            watch,
            { triggerRef, text: watch.name, channelMessageId: triggerRef },
            now,
          );
        const email = await createWatch('email');
        const website = await createWatch('web');
        const mailTrigger = 'gmail:synthetic-activity-email';
        const webTrigger = 'web:synthetic-activity-website';
        const mail = await publish(email, mailTrigger);
        const web = await publish(website, webTrigger);
        expect(mail.recorded).toBe(true);
        expect(web.recorded).toBe(true);
        expect(inner).toHaveBeenCalledTimes(1);
        expect(await publish(email, mailTrigger)).toMatchObject({
          recorded: false,
          fireId: mail.fireId,
        });
        expect(await publish(website, webTrigger)).toMatchObject({
          recorded: false,
          fireId: web.fireId,
        });
        // An admitted occurrence can exist before outbox delivery.
        const pending = await watches.recordFire({
          agentId: owner,
          watchId: website.id,
          triggerRef: 'web:synthetic-unpublished',
          summary: 'Undrained watch match',
          excerpt: '',
          now,
        });
        expect(pending.recorded).toBe(true);
        const mailEffects = await watches.fireEffectsForFire(owner, required(mail.fireId));
        const webEffects = await watches.fireEffectsForFire(owner, required(web.fireId));
        const dashboard = required(mailEffects.find(({ kind }) => kind === 'dashboard_notice'));
        const { messageId } = dashboard.result as { messageId: string };
        expect(messageId).toBeTruthy();
        expect(mailEffects).toContainEqual(
          expect.objectContaining({
            kind: 'owner_notification',
            result: notificationLeg('out-of-band', 'held', 'quiet-hours'),
          }),
        );
        expect(webEffects).toContainEqual(
          expect.objectContaining({
            kind: 'owner_notification',
            result: notificationLeg('push', 'failed', 'provider-unavailable'),
          }),
        );
        const totals = await firestoreWatchActivity(store, owner, reportAt());
        expect(totals).toEqual([
          {
            kind: 'email',
            produced: 1,
            delivered: 1,
            holds: { 'quiet-hours': 1, 'sleep-window': 0, 'daily-cap': 0 },
            push: { acknowledged: 0, skipped: 0, failed: 0, unknown: 1 },
          },
          {
            kind: 'web',
            produced: 2,
            delivered: 1,
            holds: { 'quiet-hours': 0, 'sleep-window': 0, 'daily-cap': 0 },
            push: { acknowledged: 0, skipped: 0, failed: 0, unknown: 2 },
          },
        ]);
        expect(await firestoreWatchActivity(store, foreign, reportAt())).toEqual(empty);
        expect(await firestoreWatchActivity(store, owner, new Date(+now + 24 * hour))).toEqual(
          totals,
        );
        expect(await firestoreWatchActivity(store, owner, new Date(+now + 24 * hour + 1))).toEqual(
          empty,
        );
        const conversation = store.doc('conversations', notice.conversationId);
        await conversation.update({ agentId: foreign });
        try {
          const [foreignClaim] = await firestoreWatchActivity(store, owner, reportAt());
          expect(foreignClaim).toMatchObject({
            produced: 1,
            delivered: 0,
            holds: { 'quiet-hours': 0 },
          });
        } finally {
          await conversation.update({ agentId: owner });
        }
        await setHidden(messageId, true);
        const [hidden] = await firestoreWatchActivity(store, owner, reportAt());
        expect(hidden).toMatchObject({ produced: 1, delivered: 0, holds: { 'quiet-hours': 0 } });
        await setHidden(messageId, false);
        expect(await firestoreWatchActivity(store, owner, reportAt())).toEqual(totals);
        const evidence = process.env.H3_PLAN_REVIEW_EVIDENCE;
        if (evidence)
          await writeFile(
            resolve(evidence, 'firestore-watch-receipts.json'),
            JSON.stringify(
              {
                window: { startInclusive: now, expiresAfter: new Date(+now + 24 * hour) },
                mailFireId: mail.fireId,
                websiteFireId: web.fireId,
                pendingFireId: pending.fireId,
                mailEffects,
                webEffects,
                totals,
              },
              null,
              2,
            ),
          );
      }

      const mailAt = new Date();
      const mail = mailMoment(
        {
          channelMessageId: `gmail:${randomUUID()}`,
          fromEmail: 'sender@example.test',
          fromName: null,
          subject: 'Synthetic mail requiring review',
          obligationStatus: 'open',
          category: 'personal',
          importance: 4,
        },
        'UTC',
        mailAt,
      );
      const mailNotice = await pulse.admitNotice({
        agentId: owner,
        ...(pulseCostExecution ? { taskId: pulseCostExecution.task.id } : {}),
        observationFence: question.observationFence,
        moment: { key: mail.key, kind: mail.kind, summary: mail.text },
        now: mailAt,
        pacing: { gapSince: mailAt, windowSince: mailAt, dailyCap: 6 },
        notice: { text: mail.text, extraParts: [{ type: 'data-card', data: mail.card }] },
        suggestion: {
          ...required(mail.suggestion),
          origin: 'pulse',
          expiresAt: new Date(+mailAt + hour),
        },
      });
      if (mailNotice.status !== 'persisted')
        throw new Error(`Missing saved mail action: ${mailNotice.status}`);
      issued.messages.push(mailNotice.messageId);
      issued.moments.push(mailNotice.momentId);
      const mailSuggestion = await suggestionId(mailNotice.messageId);
      const setMailHidden = (hidden: boolean) => setHidden(mailNotice.messageId, hidden);
      const dismissMail = async () => {
        const result = store
          ? await new FirestoreSuggestionDecisionRepository(store, owner).decide(
              mailSuggestion,
              'dismissed',
            )
          : await decideSuggestion(required(db), mailSuggestion, 'dismissed');
        expect(result).toMatchObject({ ok: true });
        expect(await savedRow(mailSuggestion)).toMatchObject({ status: 'dismissed' });
      };
      const rating = store
        ? new FirestorePulseCardRatingRepository(store)
        : createPostgresPulseCardRatingRepository(required(db));
      expect(
        await rating.rating(
          {
            agentId: owner,
            conversationId: mailNotice.conversationId,
            messageId: mailNotice.messageId,
            cardId: mail.key,
          },
          { verdict: 'not_useful', operationId: randomUUID(), expectedRevision: 0 },
        ),
      ).toMatchObject({
        conflict: false,
        receipt: { verdict: 'not_useful', revision: 1 },
      });
      const readRatings = store
        ? firestorePulseCardRatings(store)
        : postgresPulseCardRatings(required(db));
      const mailRating = async () =>
        (await pulseCardRatingsView(readRatings, owner, reportAt()))?.find(
          ({ label }) => label === 'Mail actions',
        );
      expect(await mailRating()).toMatchObject({ eligible: 1, rated: 1, useful: 0 });
      expect(await read(owner, reportAt(), 'mail-action')).toEqual({ eligible: 1, dismissed: 0 });
      await setMailHidden(true);
      expect(await mailRating()).toBeUndefined();
      expect(await read(owner, reportAt(), 'mail-action')).toEqual({ eligible: 0, dismissed: 0 });
      await setMailHidden(false);
      let pulseCosts: Parameters<typeof dismissInChat>[0]['pulseCosts'] = null;
      if (store && pulseCostExecution && costPersistence && renewalExecution) {
        const taskId = pulseCostExecution.task.id;
        const event = {
          source: 'model' as const,
          taskId,
          usd: 0.006,
          evidence: { basis: 'token_rate' as const },
          idempotencyKey: `test-pulse:${taskId}`,
        };
        await costPersistence.costs.record(event);
        await costPersistence.costs.record(event);
        expect(
          await costPersistence.tasks.completeTask(pulseCostExecution.task, { status: 'done' }),
        ).toBe(true);
        const readCosts = () => firestorePulseCostPublications(store, owner, reportAt());
        const { claims, publications } = await readCosts();
        expect(proactivePublishingCostsView(claims, publications)).toMatchObject({
          pulseExecutions: { saved: 1, known: 1, estimatedMicros: 6_000 },
          renewals: { saved: 1, known: 1, provenZero: 1 },
          byKind: expect.arrayContaining([
            { label: 'Commitments due', saved: 1, shared: 1, unknown: 0 },
            { label: 'Mail actions', saved: 1, shared: 1, unknown: 0 },
          ]),
        });
        expect(await firestorePulseCostPublications(store, foreign, reportAt())).toEqual({
          claims: [],
          publications: [],
          phoneOutcomes: null,
        });
        expect(await firestorePulseCostPublications(store, foreign, reportAt(), true)).toEqual({
          claims: [],
          publications: [],
          phoneOutcomes: [],
        });
        await setMailHidden(true);
        try {
          const hidden = await readCosts();
          expect(hidden.claims.some(({ momentKey }) => momentKey === mail.key)).toBe(false);
          expect(
            proactivePublishingCostsView(hidden.claims, hidden.publications).pulseExecutions,
          ).toMatchObject({
            saved: 1,
            known: 1,
            estimatedMicros: 6000,
          });
        } finally {
          await setMailHidden(false);
        }
        pulseCosts = {
          taskId,
          messageIds: [published.messageId, mailNotice.messageId],
          renewalTaskId: renewalExecution.task.id,
          renewalMessageId: renewal.messageId,
        };
      }
      let reminderCosts: Parameters<typeof dismissInChat>[0]['reminderCosts'] = null;
      if (store) {
        const persistence = createFirestoreExecutionPersistence(store, owner, {
          provider: 'synthetic',
          model: 'h3-test',
          dimensions: 1536,
          revision: '1',
        });
        const schedules = new FirestoreScheduleRepository(store);
        const scheduleRows = await Promise.all(
          ['Metered reminder', 'Unmetered reminder'].map((title) =>
            schedules.ensure({
              agentId: owner,
              name: `reminder:${randomUUID()}`,
              cron: '* * * * *',
              nextRunAt: new Date(Date.now() - 60_000),
              taskTemplate: {
                type: 'scheduled',
                job: 'reminder.notify',
                reminderKind: 'once',
                reminderText: title,
                conversationId: mailNotice.conversationId,
              },
            }),
          ),
        );
        const meteredScheduleId = required(scheduleRows[0]).id;
        const targetIds = new Set(scheduleRows.map(({ id }) => id));
        const fired = await runDueSchedules(schedules, 'UTC', { now: new Date() });
        for (const item of fired) {
          const task = await persistence.executionContext.getTask(owner, item.taskId);
          const trigger = task?.trigger as { payload?: { scheduleId?: string } } | null;
          const scheduleId = trigger?.payload?.scheduleId;
          if (!scheduleId || !targetIds.has(scheduleId)) continue;
          const lease = required(await persistence.tasks.claim(item.taskId));
          const run = () =>
            runCodeJob(
              {
                db: db as NonNullable<typeof db>,
                router: {} as Parameters<typeof runCodeJob>[0]['router'],
                persistence,
              },
              'reminder.notify',
              lease,
            );
          expect((await run()).summary).toBe('reminder: delivered');
          expect((await run()).summary).toContain('not delivered');
          if (scheduleId === meteredScheduleId) {
            const event = {
              source: 'model' as const,
              taskId: item.taskId,
              usd: 0.004,
              evidence: { basis: 'token_rate' as const },
              idempotencyKey: `test-reminder:${item.taskId}`,
            };
            await persistence.costs.record(event);
            await persistence.costs.record(event);
          }
          expect(await persistence.tasks.completeTask(lease, { status: 'done' })).toBe(true);
        }
        const read = () => firestoreReminderCostPublications(store, owner, reportAt());
        const rows = await read();
        expect(rows).toHaveLength(2);
        expect(await firestoreReminderCostPublications(store, foreign, reportAt())).toEqual([]);
        const metered = required(rows.find(({ events }) => events.length === 1));
        const unknown = required(rows.find(({ events }) => events.length === 0));
        expect(proactivePublishingCostsView([], rows).reminders).toMatchObject({
          saved: 2,
          known: 1,
          unknown: 1,
          estimatedMicros: 4000,
          provenZero: 0,
        });
        await setHidden(metered.messageId, true);
        try {
          expect((await read()).map(({ messageId }) => messageId)).toEqual([unknown.messageId]);
        } finally {
          await setHidden(metered.messageId, false);
        }
        reminderCosts = {
          metered: { taskId: metered.taskId, messageId: metered.messageId },
          unknown: { taskId: unknown.taskId, messageId: unknown.messageId },
        };
      }
      trace('saved shipment, recovery, outage and transport controls verified');
      // The signed-in Activity and Costs pages require Firestore. PostgreSQL
      // still exercises the repository, dismissal, retry and claim checks below.
      if (isFirestore && process.env.H3_PLAN_REVIEW_BROWSER === '1') {
        if (activityOnly) {
          const now = new Date();
          const candidate = required(
            eventLeadMoments(
              [
                {
                  event: {
                    eventId: 'activity-rated-fixture',
                    summary: 'Synthetic rated event',
                    start: new Date(+now + 5 * 60_000).toISOString(),
                    end: new Date(+now + hour).toISOString(),
                    calendar: 'Synthetic calendar',
                    allDay: false,
                  },
                  score: 3,
                  reasons: ['you have not replied'],
                },
              ],
              now,
            )[0],
          );
          const ratingNotice = await pulse.admitNotice({
            agentId: owner,
            observationFence: await pulse.observationFence(owner),
            moment: { key: candidate.key, kind: candidate.kind, summary: candidate.text },
            now,
            pacing: { gapSince: now, windowSince: now, dailyCap: 6 },
            notice: {
              text: candidate.text,
              extraParts: [{ type: 'data-card', data: candidate.card }],
            },
          });
          if (ratingNotice.status !== 'persisted') throw new Error('Missing published rating card');
          issued.messages.push(ratingNotice.messageId);
          issued.moments.push(ratingNotice.momentId);
          const ratings = store
            ? new FirestorePulseCardRatingRepository(store)
            : createPostgresPulseCardRatingRepository(required(db));
          const target = {
            agentId: owner,
            conversationId: published.conversationId,
            messageId: published.messageId,
            cardId: commitment.key,
          };
          const first = {
            verdict: 'not_useful' as const,
            expectedRevision: 0,
            operationId: randomUUID(),
          };
          const change = {
            verdict: 'useful' as const,
            expectedRevision: 1,
            operationId: randomUUID(),
          };
          expect(await ratings.rating(target, first)).toEqual({
            conflict: false,
            receipt: { revision: 1, verdict: 'not_useful' },
          });
          expect(await ratings.rating(target, change)).toEqual({
            conflict: false,
            receipt: { revision: 2, verdict: 'useful' },
          });
          expect(await ratings.rating(target, first)).toEqual({
            conflict: true,
            receipt: { revision: 2, verdict: 'useful' },
          });
          expect(await ratings.rating({ ...target, agentId: foreign })).toBeNull();

          expect(
            await ratings.rating(
              {
                agentId: owner,
                conversationId: ratingNotice.conversationId,
                messageId: ratingNotice.messageId,
                cardId: candidate.key,
              },
              { verdict: 'useful', expectedRevision: 0, operationId: randomUUID() },
            ),
          ).toEqual({
            conflict: false,
            receipt: { verdict: 'useful', revision: 1 },
          });
        }
        let standaloneWeather: Parameters<
          typeof dismissInChat
        >[0]['extraDeliveries']['standaloneWeather'];
        if (store) {
          const at = new Date();
          const scheduleId = randomUUID();
          const taskId = randomUUID();
          const messageId = briefingMessageKey(taskId);
          const occurrenceId = `schedule:${scheduleId}:${at.toISOString()}`;
          const occurrence = 'd'.repeat(64);
          const momentKey = eveningWeatherMomentKey(
            nextCivilDay(ownerLocalDay('UTC', at)),
            occurrence,
          );
          const id = proactiveMomentDocumentId(owner, momentKey);
          const { name, taskTemplate } = WEATHER_IMPACT_EVENING_SCHEDULE;
          await store.doc('tasks', taskId).create(
            encodeRecord({
              id: taskId,
              agentId: owner,
              type: 'scheduled',
              trust: 'assistant',
              status: 'done',
              createdAt: at,
              externalEventId: occurrenceId,
              trigger: {
                source: 'schedule',
                externalEventId: occurrenceId,
                payload: { schedule: name, job: taskTemplate.job, scheduleId, occurrenceId },
              },
            }),
          );
          await store.doc('messages', messageId).create(
            encodeRecord({
              id: messageId,
              taskId,
              conversationId: notice.conversationId,
              role: 'assistant',
              origin: 'assistant',
              hiddenAt: null,
              createdAt: at,
              text: 'Synthetic weather briefing',
              parts: [
                { type: 'text', text: 'Synthetic weather briefing' },
                {
                  type: 'data-card',
                  data: {
                    kind: 'briefing',
                    id: `briefing-${taskId}`,
                    timeZone: 'UTC',
                    sections: [
                      {
                        type: 'attention',
                        title: 'Weather impact tomorrow',
                        items: [
                          {
                            title: 'Synthetic outdoor practice',
                            weatherImpact: { phase: 'evening', occurrence },
                          },
                        ],
                      },
                    ],
                  },
                },
              ],
            }),
          );
          await store.doc('proactiveMoments', id).create(
            encodeRecord({
              id,
              agentId: owner,
              kind: 'weather-impact',
              momentKey,
              summary: 'Synthetic practice',
              deliveredAt: at,
              pinged: false,
            }),
          );
          standaloneWeather = { taskId, messageId, momentKey };
        }
        await dismissInChat({
          owner,
          storeId,
          databaseUrl: isolated?.databaseUrl,
          targetToken: isolated?.token,
          conversationId: notice.conversationId,
          suggestionId: selected,
          momentId: notice.momentId,
          messageId: notice.messageId,
          readStatus: () => savedRow(selected),
          saveDismissal: () =>
            store
              ? new FirestoreSuggestionDecisionRepository(store, owner).decide(
                  selected,
                  'dismissed',
                )
              : decideSuggestion(required(db), selected, 'dismissed'),
          extraDeliveries: {
            ...extraDeliveries,
            standaloneWeather,
            curiosity: { messageId: curiosity.messageId, holdId: required(hold).id },
            mail: { messageId: mailNotice.messageId, suggestionId: mailSuggestion },
            renewal: { messageId: renewal.messageId, momentId: renewal.momentId, key: renewalKey },
            closure: {
              messageId: closureId,
              receiptId: momentReceiptId(owner, closureKey),
              key: closureKey,
            },
          },
          settleBriefingCost,
          dismissMail,
          setMailHidden,
          setNewPublicationsHidden,
          setEveningWitness,
          reminderCosts,
          pulseCosts,
          commitment: {
            momentId: published.momentId,
            messageId: published.messageId,
            cardId: commitment.key,
          },
        });
      } else {
        await dismissMail();
        await dismissMail();
        const dismiss = store
          ? () =>
              new FirestoreSuggestionDecisionRepository(store, owner).decide(selected, 'dismissed')
          : () => decideSuggestion(required(db), selected, 'dismissed');
        expect(await dismiss()).toMatchObject({ ok: true });
        const saved = await savedRow(selected);
        expect(saved).toMatchObject({ status: 'dismissed' });
        expect(await dismiss()).toMatchObject({ ok: true });
        expect(await savedRow(selected)).toEqual(saved);
      }
      expect(await read(owner, new Date())).toEqual({ dismissed: 1, eligible: 2 });
      expect(await read(owner, reportAt(), 'mail-action')).toEqual({ eligible: 1, dismissed: 1 });
      expect(await savedRow(acceptedId)).toMatchObject({ status: 'accepted' });
      trace('saved dismissal and accepted suggestion read back');
    } catch (error) {
      if (process.env.H3_PLAN_REVIEW_BROWSER === '1') console.error(driver, error);
      throw error;
    } finally {
      if (store) {
        await store.db.recursiveDelete(store.root);
        await store.db.terminate();
      }
      if (db) {
        await db.delete(commitments).where(eq(commitments.id, commitmentId));
        for (const id of issued.suggestions)
          await db.delete(suggestions).where(eq(suggestions.id, id));
        for (const id of issued.messages) await db.delete(messages).where(eq(messages.id, id));
        for (const id of issued.moments)
          await db.delete(proactiveMoments).where(eq(proactiveMoments.id, id));
        await db.delete(conversations).where(eq(conversations.agentId, foreign));
        if (sqlOwner)
          await db.update(agents).set({ timezone: sqlOwner.timezone }).where(eq(agents.id, owner));
        await db.delete(agents).where(eq(agents.id, foreign));
        await isolated?.close();
      }
    }
  }, 240_000);
}
