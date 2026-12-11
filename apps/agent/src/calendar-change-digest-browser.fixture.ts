import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright';
import { expect } from 'vitest';
import {
  basic5IsolatedWebEnvironment,
  createBasic5AuthCookie,
} from '../../../scripts/basic5-browser-acceptance-support.js';

export async function withDigestBrowser(
  input: {
    driver: 'postgres' | 'firestore';
    databaseUrl?: string;
    token?: string;
    installationId?: string;
    ownerId: string;
    ownerEmail: string;
    assistantEmail: string;
    conversationId: string;
    enabled: boolean;
  },
  check: (reopen: () => Promise<Page>) => Promise<void>,
) {
  const executablePath = process.env.D2_LOCAL_CHROMIUM;
  if (!executablePath) throw new Error('Missing local Chromium executable');
  const web = fileURLToPath(new URL('../../web/.next/standalone/apps/web/', import.meta.url));
  const entry = join(web, 'server.js');
  await access(entry);
  const preloader = fileURLToPath(
    new URL('../../../scripts/deny-test-egress.mjs', import.meta.url),
  );
  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer()
      .once('error', reject)
      .listen(0, '127.0.0.1', () => {
        const address = server.address();
        server.close(() => {
          if (!address || typeof address === 'string')
            reject(new Error('Failed to reserve web port'));
          else resolve(address.port);
        });
      });
  });
  const url = `http://127.0.0.1:${port}`;
  const temporary = await mkdtemp(join(tmpdir(), 'assistant-d2-web-'));
  const authSecret = randomBytes(32).toString('base64url');
  const env = basic5IsolatedWebEnvironment({
    source: process.env,
    databaseUrl: input.databaseUrl ?? '',
    targetToken: input.token ?? '',
    ownerEmail: input.ownerEmail,
    ownerName: 'Fixture Owner',
    authSecret,
    emptyHome: temporary,
    authUrl: url,
    embeddingBaseUrl: url,
    denyEgressPreloader: preloader,
  });
  const server = spawn(process.execPath, [entry], {
    cwd: web,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...env,
      HOSTNAME: '127.0.0.1',
      PORT: String(port),
      ASSISTANT_EMAIL: input.assistantEmail,
      PERSISTENCE_DRIVER: input.driver,
      CALENDAR_CHANGE_DIGEST_PREVIEW_ENABLED: String(input.enabled),
      ...(input.driver === 'firestore'
        ? {
            FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST,
            FIRESTORE_AGENT_ID: input.ownerId,
            ASSISTANT_WORKSPACE_ID: input.installationId,
            GCP_PROJECT: 'demo-assistant-test',
            FIRESTORE_DATABASE_ID: '(default)',
            FIRESTORE_EMBEDDING_SPACE: JSON.stringify({
              provider: 'synthetic',
              model: 'digest',
              dimensions: 1536,
              revision: '1',
            }),
          }
        : {}),
    },
  });
  let log = '';
  server.stdout?.on('data', (chunk) => {
    log = (log + chunk.toString()).slice(-6000);
  });
  server.stderr?.on('data', (chunk) => {
    log = (log + chunk.toString()).slice(-6000);
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    for (let attempt = 0; ; attempt++) {
      if (log.includes('Ready in')) break;
      if (server.exitCode !== null || attempt >= 80)
        throw new Error('Local Notifications server did not start');
      await delay(250);
    }
    browser = await chromium.launch({ executablePath, headless: true });
    const context = await browser.newContext();
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === url ? route.continue() : route.abort(),
    );
    const cookie = await createBasic5AuthCookie({
      email: input.ownerEmail,
      subject: 'd2-fixture-owner',
      formSessionScope: randomUUID(),
      secret: authSecret,
    });
    await context.addCookies([{ ...cookie, url }]);
    const page = await context.newPage();
    const reopen = async () => {
      const response = await page.goto(`${url}/chat/${input.conversationId}`, {
        timeout: 180_000,
        waitUntil: 'domcontentloaded',
      });
      expect(response?.status()).toBe(200);
      await page.getByRole('heading', { name: 'Notifications', exact: true }).waitFor();
      return page;
    };
    await check(reopen);
  } catch (error) {
    throw new Error(`Installed Notifications readback failed\n${log}`, { cause: error });
  } finally {
    await browser?.close();
    if (server.exitCode === null) {
      server.kill();
      await new Promise<void>((resolve) => {
        server.once('exit', () => resolve());
      });
    }
    await rm(temporary, { recursive: true, force: true });
  }
}
