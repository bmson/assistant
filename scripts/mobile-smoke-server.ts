import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, cp, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createInstallationStore, type InstallationStore } from '@assistant/firestore';
import type { APIRequestContext } from 'playwright';

/** The disposable Firestore installation one smoke run owns on the local emulator. */
export interface MobileSmokeInstallation {
  store: InstallationStore;
  agentId: string;
}

export const SMOKE_PROJECT = 'demo-assistant-test';
// PostgreSQL stays unreachable, so any page that still reaches SQL fails the smoke.
export const OFFLINE_DATABASE_URL = 'postgres://offline:offline@127.0.0.1:1/offline_smoke';
export const SMOKE_EMBEDDING_SPACE = JSON.stringify({
  provider: 'vertex',
  model: 'mobile-smoke-fixture',
  dimensions: 768,
  revision: '1',
});

export function requireLoopbackEmulator(value: string | undefined): string {
  if (!value || !/^(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}$/.test(value))
    throw new Error(
      'Mobile smoke requires FIRESTORE_EMULATOR_HOST to be a literal loopback emulator address with a port, such as 127.0.0.1:8789. It never uses a cloud database.',
    );
  return value;
}

/** The same agent record shape a fresh consumer installation seeds. */
export async function seedSmokeOwner(
  store: InstallationStore,
  agentId: string,
  installationId: string,
) {
  const seededAt = new Date();
  await store.doc('agents', agentId).set({
    id: agentId,
    name: 'Assistant',
    email: 'assistant@example.test',
    calendarId: null,
    phoneE164: null,
    avatarUrl: null,
    signature: '',
    timezone: 'UTC',
    locale: 'en-US',
    workspacePrefix: `workspace/${installationId}`,
    browserProfilePath: null,
    credentialRefs: {},
    createdAt: seededAt,
    updatedAt: seededAt,
  });
}

export function mobileSmokeRequest(
  context: APIRequestContext,
  origin: string,
  serverRunning = () => true,
) {
  return (location: string, options?: Parameters<APIRequestContext['fetch']>[1]) => {
    const url = new URL(location, origin);
    if (url.origin !== origin) throw new Error('Mobile smoke request left its private origin.');
    if (!serverRunning()) throw new Error('The owned mobile smoke server has stopped.');
    return context.fetch(url.href, { ...options, maxRedirects: 0 });
  };
}

export async function reservePort(): Promise<number> {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string')
    throw new Error('Could not reserve mobile smoke port.');
  listener.close();
  await once(listener, 'close');
  return address.port;
}

export async function stopMobileSmokeServer(child: ChildProcess, exited: Promise<void>) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const waitForExit = () =>
    Promise.race([exited.then(() => true), setTimeout(5_000, false, { ref: false })]);
  child.kill('SIGTERM');
  if (await waitForExit()) return;
  child.kill('SIGKILL');
  if (await waitForExit()) return;
  child.stdout?.destroy();
  child.unref();
  throw new Error('The owned mobile smoke server did not stop.');
}

export async function withMobileSmokeServer(
  run: (
    origin: string,
    serverRunning: () => boolean,
    installation: MobileSmokeInstallation,
  ) => Promise<void>,
) {
  if (process.env.SMOKE_BASE_URL !== undefined)
    throw new Error(
      'SMOKE_BASE_URL is unsupported. Mobile smoke launches its own disposable server.',
    );
  const root = fileURLToPath(new URL('../', import.meta.url));
  const web = path.join(root, 'apps/web');
  const app = path.join(web, '.next/standalone/apps/web');
  const entry = path.join(app, 'server.js');
  await access(entry).catch(() => {
    throw new Error('Build the standalone web app before running mobile smoke (pnpm build).');
  });
  const emulatorHost = requireLoopbackEmulator(process.env.FIRESTORE_EMULATOR_HOST);
  const installationId = `mobile-smoke-${randomUUID()}`;
  const agentId = randomUUID();
  const store = createInstallationStore({
    projectId: SMOKE_PROJECT,
    installationId,
    databaseId: '(default)',
  });
  const port = await reservePort();
  const origin = `http://127.0.0.1:${port}`;
  const scratch = await mkdtemp(path.join(tmpdir(), 'assistant-mobile-smoke-'));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    ASSISTANT_REPO_ROOT: scratch,
    ASSISTANT_TEST_NO_EXTERNAL_CREDENTIALS: '1',
    DATABASE_URL: OFFLINE_DATABASE_URL,
    PERSISTENCE_DRIVER: 'firestore',
    FIRESTORE_EMULATOR_HOST: emulatorHost,
    GCLOUD_PROJECT: SMOKE_PROJECT,
    GCP_PROJECT: SMOKE_PROJECT,
    ASSISTANT_WORKSPACE_ID: installationId,
    FIRESTORE_DATABASE_ID: '(default)',
    FIRESTORE_AGENT_ID: agentId,
    FIRESTORE_EMBEDDING_SPACE: SMOKE_EMBEDDING_SPACE,
    QUEUE_DRIVER: 'local',
    AUTH_LOCALHOST_BYPASS: 'true',
    AUTH_URL: origin,
    HOSTNAME: '127.0.0.1',
    PORT: String(port),
    NEXT_TELEMETRY_DISABLED: '1',
  };
  let child: ChildProcess | undefined;
  let exited: Promise<void> | undefined;
  try {
    await cp(path.join(web, '.next/static'), path.join(app, '.next/static'), { recursive: true });
    await cp(path.join(web, 'public'), path.join(app, 'public'), { recursive: true });
    await seedSmokeOwner(store, agentId, installationId);
    child = spawn(
      process.execPath,
      [`--import=${new URL('./deny-test-egress.mjs', import.meta.url).href}`, entry],
      { env, cwd: scratch, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let output = '';
    let launchError: Error | undefined;
    child.stdout?.on('data', (chunk: Buffer) => {
      process.stdout.write(chunk);
      output = (output + chunk.toString()).slice(-4096);
    });
    exited = new Promise<void>((resolve) => {
      child?.once('error', (error) => {
        launchError = error;
        resolve();
      });
      child?.once('exit', () => resolve());
    });
    const serverRunning = () =>
      !launchError && child?.exitCode === null && child.signalCode === null;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (!serverRunning())
        throw new Error('The owned standalone mobile smoke server could not start.');
      // Next prints this address only after its own HTTP listener has bound.
      if (output.includes(`Local:         ${origin}`)) {
        const health = await fetch(`${origin}/api/health`, {
          redirect: 'error',
          signal: AbortSignal.timeout(1_000),
        }).catch(() => null);
        if (health?.ok) {
          await run(origin, serverRunning, { store, agentId });
          return;
        }
      }
      await setTimeout(200);
    }
    throw new Error('The owned standalone mobile smoke server did not become healthy.');
  } finally {
    if (child && exited) await stopMobileSmokeServer(child, exited);
    try {
      await store.db.recursiveDelete(store.root);
    } finally {
      await store.db.terminate();
      await rm(scratch, { recursive: true, force: true });
    }
  }
}
