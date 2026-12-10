import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { getAgent } from '@assistant/core/chat';
import {
  agents,
  conversations,
  createDb,
  createPostgresPulseAdmissionRepository,
  messages,
  postgresPlanReviewDismissals,
  postgresPrivacyObservationFence,
  postgresSavedPulseDeliveryClaims,
  proactiveMoments,
  suggestions,
} from '@assistant/db';
import { assertAllocatedTestTarget } from '@assistant/db/test-target';
import {
  createInstallationStore,
  FirestorePulseRepository,
  FirestoreSuggestionDecisionRepository,
  firestorePlanReviewDismissals,
  firestoreSavedPulseDeliveryClaims,
} from '@assistant/firestore';
import { eq } from 'drizzle-orm';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { decideSuggestion } from '../packages/application/src/suggestions.js';
import { savedPulseDeliveriesView } from '../packages/application/src/tasks/pulse-deliveries.js';
import {
  commitmentMoment,
  type PulseMoment,
  persistNextPulseMoment,
  situationChangeMoment,
} from '../packages/core/src/proactive/pulse.js';
import {
  basic5IsolatedWebEnvironment,
  createBasic5AuthCookie,
} from './basic5-browser-acceptance-support.js';

const ownerEmail = 'h3-fixture@example.test';
const hour = 3_600_000;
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
  readStatus: () => Promise<unknown>;
  commitment: { momentId: string; messageId: string; cardId: string };
}) {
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
          databaseUrl: process.env.DATABASE_URL ?? '',
          targetToken: process.env.ASSISTANT_TEST_TARGET_TOKEN ?? '',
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
    expect(anonymousBody).not.toContain('Pulse in-app deliveries');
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
    const deliveries = page.getByRole('region', { name: 'Pulse in-app deliveries' });
    await deliveries.getByText(/4 cards with a saved Chat notice/).waitFor();
    await deliveries.getByText(/Commitments due · 1 delivered/).waitFor();
    await deliveries.getByText(/Plan needs review · 3 delivered/).waitFor();
    await deliveries.getByText(/Other Pulse kinds · 0 delivered · 1 record-only/).waitFor();
    const priorDeliveries = await deliveries.textContent();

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
    const saved = await input.readStatus();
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
    await page.goto(`${origin}/tasks`, { waitUntil: 'domcontentloaded' });
    await activity.getByText(/1 of 2 dismissed/).waitFor();
    await deliveries.getByText(/4 cards with a saved Chat notice/).waitFor();
    expect(await deliveries.textContent()).toBe(priorDeliveries);

    const evidence = process.env.H3_PLAN_REVIEW_EVIDENCE;
    if (evidence) {
      const driver = input.storeId ? 'firestore' : 'postgres';
      await deliveries.screenshot({ path: resolve(evidence, `${driver}-deliveries.png`) });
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
            postStatus: response.status(),
            replayStatus: retry.status(),
            saved,
            activity: await activity.textContent(),
            deliveries: priorDeliveries,
            commitment: input.commitment,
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
    const db = isFirestore ? undefined : createDb(required(process.env.DATABASE_URL));
    const store = storeId
      ? createInstallationStore({ projectId: 'demo-assistant-test', installationId: storeId })
      : undefined;
    const owner = db ? (await getAgent(db)).id : randomUUID();
    const foreign = randomUUID();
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

    async function publish(candidate: PulseMoment, now: Date) {
      const outcome = await persistNextPulseMoment(pulse, {
        agentId: owner,
        timeZone: 'UTC',
        now,
        candidates: [candidate],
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

    try {
      if (store)
        await store.doc('agents', owner).set({
          id: owner,
          name: 'Synthetic owner',
          email: ownerEmail,
          timezone: 'UTC',
          createdAt: asOf,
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
      const commitment = commitmentMoment(
        {
          id: randomUUID(),
          title: 'Synthetic due commitment',
          nextAction: 'Review the invitation',
          dueAt: new Date(base + hour),
        },
        'UTC',
        secondAt,
      );
      const published = required((await publish(commitment, secondAt)).notice);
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
          { label: 'Other Pulse kinds', delivered: 0, recordOnly: 1 },
        ],
      });

      if (process.env.H3_PLAN_REVIEW_BROWSER === '1') {
        await dismissInChat({
          owner,
          storeId,
          conversationId: notice.conversationId,
          suggestionId: selected,
          momentId: notice.momentId,
          messageId: notice.messageId,
          readStatus: () => savedRow(selected),
          commitment: {
            momentId: published.momentId,
            messageId: published.messageId,
            cardId: commitment.key,
          },
        });
      } else {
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
        for (const id of issued.suggestions)
          await db.delete(suggestions).where(eq(suggestions.id, id));
        for (const id of issued.messages) await db.delete(messages).where(eq(messages.id, id));
        for (const id of issued.moments)
          await db.delete(proactiveMoments).where(eq(proactiveMoments.id, id));
        await db.delete(conversations).where(eq(conversations.agentId, foreign));
        await db.delete(agents).where(eq(agents.id, foreign));
        await db.$client.end();
      }
    }
  }, 240_000);
}
