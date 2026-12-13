import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { WeeklyAuditReport } from '@assistant/persistence';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { createBasic5AuthCookie } from '../../../scripts/basic5-browser-acceptance-support.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));

export async function prospectiveSettingsBrowser({
  driver,
  agentId,
  ownerEmail,
  installationId,
  databaseUrl,
  space,
  output,
  browserMode = true,
  family = 'calendar',
}: {
  driver: 'postgres' | 'firestore';
  agentId: string;
  ownerEmail: string;
  installationId: string;
  databaseUrl?: string;
  space: unknown;
  output: string;
  browserMode?: boolean;
  family?: 'calendar' | 'commitment' | 'shipment' | 'school' | 'renewal';
}) {
  const timeLimit = process.env.H2_PROSPECTIVE_SHARED_COMPILER === '1' ? 720_000 : 240_000;
  const socket = createServer();
  await new Promise<void>((ok) => socket.listen(0, '127.0.0.1', ok));
  const address = socket.address();
  await new Promise<void>((ok) => socket.close(() => ok()));
  if (!address || typeof address === 'string') throw new Error('Fixture port unavailable');
  const origin = `http://127.0.0.1:${address.port}`;
  const secret = `synthetic-prospective-h2-${randomUUID()}`;
  const mobileToken = randomUUID();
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
      String(address.port),
    ],
    {
      cwd: resolve(root, 'apps/web'),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_ENV: 'development',
        NEXT_TELEMETRY_DISABLED: '1',
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${resolve(root, 'apps/agent/src/h2-settings-google-fixture.mjs')}`,
        H2_SETTINGS_GOOGLE_FIXTURE: 'synthetic',
        BOT_GOOGLE_REFRESH_TOKEN: 'test-token',
        GOOGLE_OAUTH_CLIENT_ID: 'test-client',
        GOOGLE_OAUTH_CLIENT_SECRET: 'test-client-secret',
        PERSISTENCE_DRIVER: driver,
        DATABASE_URL: databaseUrl ?? 'postgres://offline@127.0.0.1:1/offline',
        GCP_PROJECT: 'demo-assistant-test',
        ASSISTANT_WORKSPACE_ID: installationId,
        FIRESTORE_AGENT_ID: agentId,
        FIRESTORE_EMBEDDING_SPACE: JSON.stringify(space),
        ASSISTANT_MODULES: family === 'renewal' ? 'google' : 'calendar',
        EMAIL_INGEST_MODE: 'direct',
        QUEUE_DRIVER: 'local',
        ASSISTANT_EMAIL: 'pulse@example.test',
        OWNER_EMAIL: ownerEmail,
        AUTH_SECRET: secret,
        MOBILE_API_TOKEN: mobileToken,
        AUTH_URL: origin,
        AUTH_TRUST_HOST: 'true',
        AUTH_GOOGLE_ID: 'synthetic-auth',
        AUTH_GOOGLE_SECRET: 'synthetic-auth-secret',
        AUTH_DEV_BYPASS: 'false',
        AUTH_LOCALHOST_BYPASS: 'false',
        OWNER_AUTH_MODE: 'google',
        WEB_APP_PREVIEW_ENABLED: 'false',
      },
    },
  );
  child.stdout?.on('data', (data) => logs.push(String(data)));
  child.stderr?.on('data', (data) => logs.push(String(data)));
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const close = async () => {
    await browser?.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((ok) => child.once('exit', () => ok()));
      process.kill(-child.pid, 'SIGTERM');
      await Promise.race([exited, delay(5_000)]);
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL');
      await exited;
    }
    await writeFile(resolve(output, `${driver}-browser.log`), logs.join(''));
  };
  try {
    await mkdir(output, { recursive: true });
    for (let i = 0; ; i++) {
      if (i * 500 > timeLimit || child.exitCode !== null)
        throw new Error('Web fixture failed to start');
      const ready = await new Promise<boolean>((ok) => {
        const client = createConnection(address.port, '127.0.0.1');
        client.once('connect', () => {
          client.destroy();
          ok(true);
        });
        client.once('error', () => ok(false));
      });
      if (ready) break;
      await delay(500);
    }
    const url = `${origin}/improvements/weekly`;
    const cookieFor = (email: string) =>
      createBasic5AuthCookie({
        email,
        subject: email === ownerEmail ? agentId : randomUUID(),
        formSessionScope: randomUUID(),
        secret,
      });
    const request = (url: string, init: RequestInit = {}) =>
      fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeLimit + 120_000) });
    const kind = family === 'commitment' ? 'commitment-due' : 'event-lead';
    const otherKind = family === 'commitment' ? 'event-lead' : 'commitment-due';
    const enableButton =
      family === 'renewal'
        ? 'Enable renewal audit'
        : family === 'school'
          ? 'Enable school-form audit'
          : family === 'shipment'
            ? 'Enable shipment audit'
            : family === 'commitment'
              ? 'Enable commitment audit'
              : 'Enable weekly audit';
    const withdrawButton =
      family === 'renewal'
        ? 'Withdraw renewal audit access'
        : family === 'school'
          ? 'Withdraw school-form audit'
          : family === 'shipment'
            ? 'Withdraw shipment audit'
            : family === 'commitment'
              ? 'Withdraw commitment audit'
              : 'Withdraw weekly audit';
    const formName =
      family === 'school'
        ? 'Weekly school-form audit'
        : family === 'shipment'
          ? 'Weekly shipment audit'
          : family === 'commitment'
            ? 'Weekly commitment audit'
            : 'Weekly calendar audit';
    const pulseKinds = `${origin}/api/mobile/v1/settings/pulse-kinds`;
    const pulseHeaders = { Authorization: `Bearer ${mobileToken}` };
    const expectedKinds = (enabled: boolean) => ({
      kinds: expect.arrayContaining([
        expect.objectContaining({ id: kind, enabled }),
        expect.objectContaining({ id: otherKind, enabled: true }),
      ]),
    });
    const readUpcomingEvents = async (enabled: boolean) => {
      const readback = await request(pulseKinds, { headers: pulseHeaders });
      expect(readback.status).toBe(200);
      expect(await readback.json()).toMatchObject(expectedKinds(enabled));
      return { enabled, readbackStatus: readback.status };
    };
    const saveUpcomingEvents = async (enabled: boolean) => {
      const saved = await request(pulseKinds, {
        method: 'PATCH',
        headers: { ...pulseHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ changes: { [kind]: enabled } }),
      });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject(expectedKinds(enabled));
      return { ...(await readUpcomingEvents(enabled)), savedStatus: saved.status };
    };
    const countsOf = (report: WeeklyAuditReport) => [
      `${report.eligible} verified`,
      `${report.delivered} on time`,
      `${report.quiet} intentionally quiet`,
      `${report.misses} confirmed misses`,
      `${report.unresolved} unresolved`,
      ...report.top.map(({ sourceRef }) => sourceRef),
    ];
    if (!browserMode) {
      return {
        close,
        saveUpcomingEvents,
        readUpcomingEvents,
        async read(report: WeeklyAuditReport) {
          const cookie = await cookieFor(ownerEmail);
          const reply = await request(url, {
            headers: { Cookie: `${cookie.name}=${cookie.value}` },
          });
          expect(reply.status).toBe(200);
          const html = await reply.text();
          const article = html.match(/<article[\s\S]*?<\/article>/)?.[0];
          if (!article) throw new Error('No weekly audit article in the signed-in response');
          expect(
            Array.from(article.matchAll(/data-occurrence-key="([^"]+)"/g), ([, key]) => key),
          ).toEqual(report.top.map(({ key }) => key));
          const body = article
            .replaceAll(/<!--[\s\S]*?-->/g, '')
            .replaceAll(/<[^>]+>/g, ' ')
            .replaceAll(/\s+/g, ' ');
          expect(body).toContain(`Week of ${report.startDate}`);
          for (const value of countsOf(report)) expect(body).toContain(value);
          expect(article).not.toMatch(/<button[\s>]/);
          await writeFile(resolve(output, `${driver}-signed-in-report.html`), article);
        },
      };
    }
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const context = await browser.newContext({ viewport: { width: 1050, height: 900 } });
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const signIn = async (email: string) => {
      await context.clearCookies();
      const cookie = await cookieFor(email);
      await context.addCookies([{ ...cookie, url: origin, httpOnly: true, sameSite: 'Lax' }]);
    };
    const page = await context.newPage();
    const settings = async () => {
      await signIn(ownerEmail);
      const reply = await page.goto(`${origin}/settings`, { timeout: timeLimit });
      expect(reply?.status()).toBe(200);
    };
    const openImprovements = async () => {
      await page
        .getByRole('link', { name: 'Open weekly Improvements' })
        .click({ timeout: timeLimit });
      await page.waitForURL(url, { timeout: timeLimit });
    };
    return {
      close,
      saveUpcomingEvents,
      readUpcomingEvents,
      async read(report: WeeklyAuditReport) {
        const checkDenied = async () => {
          const reply = await context.request.get(url, { maxRedirects: 0, timeout: timeLimit });
          const body = await reply.text();
          expect(reply.headers().location ?? body).toContain('/api/auth/signin');
          for (const row of report.top) {
            expect(body).not.toContain(row.key);
            expect(body).not.toContain(row.sourceRef);
          }
        };
        await context.clearCookies();
        await checkDenied();
        await signIn('other@example.test');
        await checkDenied();
        await settings();
        await openImprovements();
        const article = page
          .locator('article')
          .filter({ hasText: `Week of ${report.startDate}` })
          .filter({
            hasText:
              family === 'renewal'
                ? 'Verified renewal reminders'
                : family === 'school'
                  ? 'Owner-authored school-form reminders'
                  : family === 'shipment'
                    ? 'Verified shipment notices'
                    : family === 'commitment'
                      ? 'Commitment alerts'
                      : 'In-person event leads',
          });
        await article.waitFor({ timeout: timeLimit });
        expect(
          await article
            .locator('[data-occurrence-key]')
            .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-occurrence-key'))),
        ).toEqual(report.top.map(({ key }) => key));
        const body = await article.innerText();
        for (const text of countsOf(report)) expect(body).toContain(text);
        if (family === 'renewal' || family === 'shipment' || family === 'school') {
          const rows = await article.locator('[data-occurrence-key]').evaluateAll((nodes) =>
            nodes.map((node) => ({
              key: node.getAttribute('data-occurrence-key'),
              deadline: node.querySelector('time')?.getAttribute('datetime'),
              reason: node.textContent?.split(' · ')[0],
            })),
          );
          expect(rows).toEqual(
            report.top.map(({ key, deadline }) => ({
              key,
              deadline,
              reason:
                family === 'renewal'
                  ? 'Renewal reminder could not be saved'
                  : family === 'school'
                    ? 'School-form reminder could not be saved'
                    : 'Shipment notice could not be saved',
            })),
          );
          await writeFile(
            resolve(output, `${driver}-rendered-miss-reasons.json`),
            JSON.stringify(rows, null, 2),
          );
        }
        expect(await article.getByRole('button').count()).toBe(0);
        await article.screenshot({
          path: resolve(output, `${driver}-prospective-improvements.png`),
        });
      },
      async withdraw() {
        await settings();
        if (family === 'renewal') await openImprovements();
        await page.getByRole('button', { name: withdrawButton }).click({ timeout: timeLimit });
        await page.getByRole('button', { name: enableButton }).waitFor({ timeout: timeLimit });
        await page.goto(url, { timeout: timeLimit });
        await page.getByText('No weekly reports are available.').waitFor({ timeout: timeLimit });
      },
      async enroll() {
        await settings();
        if (family === 'renewal') {
          await openImprovements();
          await page.getByRole('button', { name: enableButton }).click({ timeout: timeLimit });
          await page.getByRole('button', { name: withdrawButton }).waitFor({ timeout: timeLimit });
          return;
        }
        await page
          .getByRole('heading', { name: 'Settings', exact: true })
          .waitFor({ timeout: 30_000 });
        const form = page.getByRole('form', { name: formName });
        if (!(await form.count())) {
          await writeFile(
            resolve(output, `${driver}-settings-diagnostic.txt`),
            await page.locator('body').innerText(),
          );
          throw new Error('Weekly audit form missing from signed-in Settings');
        }
        if (family === 'calendar')
          await form.locator('select[name="calendarId"]').selectOption('pulse@example.test');
        await form.getByRole('checkbox', { name: /I authorize/ }).check();
        await page.getByRole('button', { name: enableButton }).click({ timeout: timeLimit });
        await page.getByRole('button', { name: withdrawButton }).waitFor({ timeout: timeLimit });
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
