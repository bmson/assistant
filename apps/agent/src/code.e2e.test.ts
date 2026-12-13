import { randomUUID } from 'node:crypto';
import type { Config } from '@assistant/config';
import type { CodeSpec, InboundEvent, ModelRouter, StepCallOutcome } from '@assistant/core';
import {
  enqueueTask,
  executeTask,
  hashCallbackToken,
  recordCodeJobResult,
  resolveApproval,
} from '@assistant/core';
import type { Db } from '@assistant/db';
import { createFirestoreExecutionPersistence } from '@assistant/firestore';
import {
  codeModule,
  type ModulePlatformContext,
  type ModuleServices,
  noopOwnerNotifier,
} from '@assistant/modules';
import type { Records } from '@assistant/persistence';
import {
  type CodeJobLaunchInput,
  registerCodeTools,
  ToolDispatcher,
  ToolRegistry,
} from '@assistant/tools';
import type { ModelMessage } from 'ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeRecord, type InstallationStore } from '../../../packages/firestore/src/store.js';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';

const enabled = /^(?:127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');
let store: InstallationStore;
let persistence: ReturnType<typeof createFirestoreExecutionPersistence>;
const agentId = randomUUID();

/** Any path still reaching for PostgreSQL fails the test immediately. */
const unavailable = new Proxy(
  {},
  {
    get: (_target, property) => {
      throw new Error(`Unexpected PostgreSQL access: ${String(property)}`);
    },
  },
) as Db;

const computeSpec: CodeSpec = {
  goal: 'add two numbers',
  language: 'javascript',
  source: 'console.log(2 + 2)',
  allowNetwork: false,
  timeoutSeconds: 30,
};
const networkSpec: CodeSpec = {
  ...computeSpec,
  goal: 'fetch a page',
  source: "const r = await fetch('https://example.com'); console.log(await r.text());",
  allowNetwork: true,
};

/** Scripted model: proposes code.execute once, then answers from the settled result. */
function makeFakeRouter(spec: CodeSpec) {
  const fake = {
    async object() {
      return {
        ok: true,
        modelId: 'fake/model',
        degraded: false,
        object: { action: 'workflow', reasoning: '', steps: ['run'], missingInfo: [] },
      };
    },
    async step(_role: string, callOpts: { messages?: ModelMessage[] }): Promise<StepCallOutcome> {
      const transcript = JSON.stringify(callOpts.messages ?? []);
      const proposed = transcript.includes('"toolName":"code.execute"');
      const settled =
        transcript.includes('"exitCode"') ||
        transcript.includes('timed out') ||
        transcript.includes('denied');
      if (!proposed) {
        return {
          ok: true,
          modelId: 'fake/model',
          degraded: false,
          text: '',
          toolCalls: [{ toolCallId: 'call_code', toolName: 'code.execute', input: { spec } }],
        };
      }
      if (!settled)
        return { ok: true, modelId: 'fake/model', degraded: false, text: '', toolCalls: [] };
      return {
        ok: true,
        modelId: 'fake/model',
        degraded: false,
        text: 'The script produced 4.',
        toolCalls: [],
      };
    },
  };
  return fake as unknown as ModelRouter;
}

function makeDispatcher(launches: CodeJobLaunchInput[]) {
  const registry = registerCodeTools(new ToolRegistry(), {
    isolated: true,
    launcher: {
      launch: async (input) => {
        launches.push(input);
        return { executionName: 'exec-test' };
      },
    },
    callbackUrl: 'http://localhost:8787/webhooks/code/callback',
  });
  // The real dispatcher over the Firestore tool, cost, approval and policy adapters.
  return new ToolDispatcher(
    unavailable,
    registry,
    persistence.toolExecution,
    persistence.costs,
    persistence.approvals,
    persistence.approvalPolicies,
  );
}

function deps(router: ModelRouter, dispatcher: ToolDispatcher) {
  return { db: unavailable, persistence, router, dispatcher };
}

async function taskRow(taskId: string) {
  return decodeRecord<Records['tasks']>((await store.doc('tasks', taskId).get()).data());
}

async function rowsFor<T>(collection: string, taskId: string): Promise<T[]> {
  const snapshot = await store.collection(collection).where('taskId', '==', taskId).get();
  return snapshot.docs.map((doc) => decodeRecord<T>(doc.data()));
}

const toolCallsFor = (taskId: string) => rowsFor<Records['toolCalls']>('toolCalls', taskId);
const approvalsFor = (taskId: string) => rowsFor<Records['approvals']>('approvals', taskId);
const filesFor = (taskId: string) => rowsFor<Records['files']>('files', taskId);
const receiptsFor = (taskId: string) =>
  rowsFor<{ tokenHash: string; idempotencyKey?: string }>('executionJobCallbackReceipts', taskId);

async function invokeCodeModuleCallback(
  taskId: string,
  token: string,
  result: Record<string, unknown>,
) {
  const config = {
    PERSISTENCE_DRIVER: 'firestore',
    FIRESTORE_AGENT_ID: agentId,
    CODE_DRIVER: 'local',
    PUBLIC_URL: 'http://localhost:8787',
    PROFILE_ENC_KEY: 'synthetic-only',
    GCP_PROJECT: 'synthetic-project',
    GCP_LOCATION: 'us-central1',
    CODE_JOB_NAME: 'synthetic-code',
    WORKSPACE_BUCKET: 'synthetic-bucket',
    TRACES_BUCKET: '',
    ASSISTANT_WORKSPACE_ID: 'synthetic',
  } as unknown as Config;
  const registry = new ToolRegistry();
  const runtime = codeModule.create({
    config,
    registry,
    router: {} as ModelRouter,
    repoRoot: process.cwd(),
    workspacePrefix: 'fs13-test',
    workspaceRoot: process.cwd(),
    persistence,
  } as unknown as ModulePlatformContext);
  const route = runtime.hooks?.webhooks?.find((hook) => hook.path === '/code/callback');
  if (!route) throw new Error('module callback route is not installed');
  const services = {
    config,
    db: unavailable,
    router: {} as ModelRouter,
    registry,
    dispatcher: {} as never,
    workspace: {} as never,
    ownerNotifier: noopOwnerNotifier,
    emailObservers: [],
    persistence,
  } as unknown as ModuleServices;
  return route.handler(services, {
    json: async <T>() => ({ taskId, token, result }) as T,
    form: async () => ({}),
    header: () => undefined,
  });
}

function event(): InboundEvent {
  return { source: 'internal', agentId, trust: 'owner', payload: {} };
}

beforeAll(async () => {
  if (!enabled) return;
  store = emulatorStore();
  persistence = createFirestoreExecutionPersistence(store, agentId, {
    provider: 'synthetic',
    model: 'code-e2e',
    dimensions: 1536,
    revision: '1',
  });
  const now = new Date();
  await store
    .doc('agents', agentId)
    .set({ id: agentId, name: 'Synthetic owner', timezone: 'UTC', createdAt: now, updatedAt: now });
  await seedBudget(store);
  await store
    .doc('rateTable', 'cloud_run_job_sec')
    .set({ key: 'cloud_run_job_sec', unit: 'second', unitPriceUsd: '0.0001', updatedAt: now });
});

afterAll(async () => {
  if (store) await disposeStore(store);
});

describe.skipIf(!enabled)('code job end-to-end (Firestore integration, scripted model)', () => {
  it('no-network spec: launches autonomously, sleeps, wakes on callback, inventories outputs', async () => {
    const launches: CodeJobLaunchInput[] = [];
    const dispatcher = makeDispatcher(launches);
    const router = makeFakeRouter(computeSpec);

    const { task } = await enqueueTask(persistence.tasks, { event: event(), type: 'adhoc' });

    const run1 = await executeTask(deps(router, dispatcher), task.id);
    expect(run1.outcome).toBe('sleeping');
    expect(launches).toHaveLength(1);
    expect(launches[0]?.spec).toEqual(computeSpec);

    let row = await taskRow(task.id);
    expect(row?.status).toBe('sleeping');
    const pendingJob = (row?.state as { pendingJob?: { callbackTokenHash: string } } | undefined)
      ?.pendingJob;
    const expectedHash = hashCallbackToken(launches[0]?.callbackToken ?? '');
    expect(pendingJob?.callbackTokenHash).toBe(expectedHash);
    const [call] = await toolCallsFor(task.id);
    expect(call?.status).toBe('succeeded');
    expect(call?.result).toMatchObject({
      pending: 'code_job_pending',
      callbackToken: expectedHash,
    });

    // Wrong token → 403, task untouched
    const bad = await recordCodeJobResult(persistence.executionJobs, {
      taskId: task.id,
      token: 'wrong-token',
      result: { ok: true },
    });
    expect(bad).toMatchObject({ ok: false, status: 403 });

    const outputPath = `code/${task.id}/answer.txt`;
    const token = launches[0]?.callbackToken ?? '';
    const result = {
      ok: true,
      goal: computeSpec.goal,
      language: 'javascript',
      exitCode: 0,
      stdout: '4\n',
      stderr: '',
      outputs: [outputPath],
    };
    const [cb, concurrentRetry] = await Promise.all([
      invokeCodeModuleCallback(task.id, token, result),
      invokeCodeModuleCallback(task.id, token, result),
    ]);
    expect(cb).toEqual({ status: 200, json: { ok: true } });
    expect(concurrentRetry).toEqual(cb);
    const acceptedTask = await taskRow(task.id);
    const receipts = await receiptsFor(task.id);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.tokenHash).toBe(expectedHash);
    expect(receipts[0]?.idempotencyKey).not.toContain(token);
    expect(await invokeCodeModuleCallback(task.id, token, result)).toEqual(cb);
    expect(await filesFor(task.id)).toHaveLength(1);
    const afterDuplicate = await taskRow(task.id);
    expect(afterDuplicate?.queueGeneration).toBe(acceptedTask?.queueGeneration);
    expect(await receiptsFor(task.id)).toHaveLength(1);
    expect(
      await invokeCodeModuleCallback(task.id, token, { ok: false, error: 'changed payload' }),
    ).toMatchObject({ status: 409 });

    row = await taskRow(task.id);
    expect(row?.status).toBe('pending');

    const inventoried = await filesFor(task.id);
    expect(inventoried.map((f) => f.workspacePath)).toContain(outputPath);

    const run2 = await executeTask(deps(router, dispatcher), task.id);
    expect(run2.outcome).toBe('done');
    expect(await invokeCodeModuleCallback(task.id, token, result)).toEqual(cb);
    expect(
      await invokeCodeModuleCallback(task.id, token, { ...result, stdout: 'different result' }),
    ).toMatchObject({ status: 409 });
    expect(await filesFor(task.id)).toHaveLength(1);
    expect(await receiptsFor(task.id)).toHaveLength(1);
  });

  it('network spec: parks for approval of the exact script before any launch', async () => {
    const launches: CodeJobLaunchInput[] = [];
    const dispatcher = makeDispatcher(launches);
    const router = makeFakeRouter(networkSpec);

    const { task } = await enqueueTask(persistence.tasks, { event: event(), type: 'adhoc' });

    const run1 = await executeTask(deps(router, dispatcher), task.id);
    expect(run1.outcome).toBe('parked');
    expect(launches).toHaveLength(0);

    const [approval] = await approvalsFor(task.id);
    expect(approval?.status).toBe('pending');
    expect(approval?.summary).toContain('fetch a page');

    await resolveApproval(persistence.approvals, {
      approvalId: approval?.id ?? '',
      decision: 'approved',
      via: 'web',
    });
    const run2 = await executeTask(deps(router, dispatcher), task.id);
    expect(run2.outcome).toBe('sleeping');
    expect(launches).toHaveLength(1);
    // What launches is exactly the approved spec.
    expect(launches[0]?.spec).toEqual(networkSpec);
    const expectedHash = hashCallbackToken(launches[0]?.callbackToken ?? '');
    const [call] = await toolCallsFor(task.id);
    expect(call?.status).toBe('succeeded');
    expect(call?.result).toMatchObject({
      pending: 'code_job_pending',
      callbackToken: expectedHash,
    });
  });
});
