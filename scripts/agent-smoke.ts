/**
 * Boots the bundled agent (`apps/agent/dist/index.mjs`) the way production runs
 * it, on Firestore, against a disposable installation on the local emulator,
 * and requires `/ready` to report a ready Firestore installation. PostgreSQL
 * stays unreachable, so a startup path that still reaches SQL fails the smoke.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createInstallationStore } from '@assistant/firestore';
import {
  OFFLINE_DATABASE_URL,
  requireLoopbackEmulator,
  reservePort,
  SMOKE_EMBEDDING_SPACE,
  SMOKE_PROJECT,
  seedSmokeOwner,
  stopMobileSmokeServer,
} from './mobile-smoke-server.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const entry = path.join(root, 'apps/agent/dist/index.mjs');
await access(entry).catch(() => {
  throw new Error('Build the agent before running the agent smoke (pnpm build).');
});
const emulatorHost = requireLoopbackEmulator(process.env.FIRESTORE_EMULATOR_HOST);
const installationId = `agent-smoke-${randomUUID()}`;
const agentId = randomUUID();
const store = createInstallationStore({
  projectId: SMOKE_PROJECT,
  installationId,
  databaseId: '(default)',
});
const port = await reservePort();
const origin = `http://127.0.0.1:${port}`;
const scratch = await mkdtemp(path.join(tmpdir(), 'assistant-agent-smoke-'));
let child: ChildProcess | undefined;
let exited: Promise<void> | undefined;
try {
  await seedSmokeOwner(store, agentId, installationId);
  child = spawn(
    process.execPath,
    [`--import=${new URL('./deny-test-egress.mjs', import.meta.url).href}`, entry],
    {
      cwd: scratch,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        PATH: process.env.PATH,
        ASSISTANT_REPO_ROOT: scratch,
        ASSISTANT_TEST_NO_EXTERNAL_CREDENTIALS: '1',
        ASSISTANT_MODULES: 'minimal',
        OPENROUTER_API_KEY: 'ci-smoke-only',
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
        PORT: String(port),
      },
    },
  );
  let launchError: Error | undefined;
  exited = new Promise<void>((resolve) => {
    child?.once('error', (error) => {
      launchError = error;
      resolve();
    });
    child?.once('exit', () => resolve());
  });
  const running = () => !launchError && child?.exitCode === null && child.signalCode === null;
  const deadline = Date.now() + 60_000;
  let last = 'no response';
  let ready = false;
  while (Date.now() < deadline) {
    if (!running()) throw new Error(`The bundled agent exited before it was ready (${last}).`);
    const response = await fetch(`${origin}/ready`, {
      redirect: 'error',
      signal: AbortSignal.timeout(2_000),
    }).catch(() => null);
    if (response) {
      const body = (await response.json().catch(() => null)) as {
        ready?: unknown;
        database?: unknown;
      } | null;
      last = `${response.status} ${JSON.stringify(body)}`;
      if (response.ok && body?.ready === true && body.database === 'firestore') {
        ready = true;
        break;
      }
    }
    await setTimeout(500);
  }
  if (!ready) throw new Error(`The bundled agent did not become ready on Firestore (${last}).`);
  console.log('The bundled agent is ready on Firestore.');
} finally {
  if (child && exited) await stopMobileSmokeServer(child, exited);
  try {
    await store.db.recursiveDelete(store.root);
  } finally {
    await store.db.terminate();
    await rm(scratch, { recursive: true, force: true });
  }
}
