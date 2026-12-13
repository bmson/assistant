import { randomUUID } from 'node:crypto';
import type { Config } from '@assistant/config';
import type { BrowserPlan, InboundEvent, ModelRouter, StepCallOutcome } from '@assistant/core';
import {
  completeTask,
  enqueueTask,
  executeTask,
  hashCallbackToken,
  recordBrowserJobResult,
  resolveApproval,
} from '@assistant/core';
import type { Db } from '@assistant/db';
import { createFirestoreExecutionPersistence } from '@assistant/firestore';
import {
  browserModule,
  type ModulePlatformContext,
  type ModuleServices,
  noopOwnerNotifier,
} from '@assistant/modules';
import type { Records } from '@assistant/persistence';
import {
  AmbiguousBrowserJobLaunchError,
  type BrowserJobLaunchInput,
  registerBrowserTools,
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

const readOnlyPlan: BrowserPlan = {
  goal: 'read the HN front page',
  rung: 'headless',
  rationale: 'JS-rendered list',
  steps: [
    { action: 'goto', url: 'https://news.ycombinator.com' },
    { action: 'extract', what: 'top story titles' },
  ],
  // Anonymous read-only browsing is the autonomous tier. A signed-in profile
  // intentionally requires exact-plan approval, even when it only reads.
  useProfile: false,
  maxDurationSeconds: 120,
};

const interactivePlan: BrowserPlan = {
  ...readOnlyPlan,
  goal: 'search flights KEF-SFO',
  steps: [
    { action: 'goto', url: 'https://flights.test' },
    { action: 'type', selector: '#from', text: 'KEF' },
    { action: 'extract', what: 'results' },
  ],
};

/**
 * Scripted model, transcript-keyed like the main executor e2e: proposes
 * browser.execute once, then answers from its (settled) result.
 */
function makeFakeRouter(plan: BrowserPlan) {
  const fake = {
    async object() {
      return {
        ok: true,
        modelId: 'fake/model',
        degraded: false,
        object: { action: 'workflow', reasoning: '', steps: ['browse'], missingInfo: [] },
      };
    },
    async step(_role: string, callOpts: { messages?: ModelMessage[] }): Promise<StepCallOutcome> {
      const resultIds = (callOpts.messages ?? []).flatMap((message) =>
        message.role === 'tool' && Array.isArray(message.content)
          ? message.content
              .filter((part) => part.type === 'tool-result')
              .map((part) => part.toolCallId)
          : [],
      );
      expect(new Set(resultIds).size).toBe(resultIds.length);
      const transcript = JSON.stringify(callOpts.messages ?? []);
      const proposed = transcript.includes('"toolName":"browser.execute"');
      const settled =
        transcript.includes('"outputs"') || // real job result stitched in
        transcript.includes('timed out') ||
        transcript.includes('denied');
      if (!proposed) {
        return {
          ok: true,
          modelId: 'fake/model',
          degraded: false,
          text: '',
          toolCalls: [{ toolCallId: 'call_browse', toolName: 'browser.execute', input: { plan } }],
        };
      }
      if (!settled) {
        // The executor parks before asking the model to interpret an unfinished
        // approval or background job.
        return { ok: true, modelId: 'fake/model', degraded: false, text: '', toolCalls: [] };
      }
      return {
        ok: true,
        modelId: 'fake/model',
        degraded: false,
        text: 'Browse finished: here is what I found.',
        toolCalls: [],
      };
    },
  };
  return fake as unknown as ModelRouter;
}

function makeDispatcher(launches: BrowserJobLaunchInput[]) {
  const registry = registerBrowserTools(new ToolRegistry(), {
    plan: async () => readOnlyPlan,
    launcher: {
      launch: async (input) => {
        launches.push(input);
        return { executionName: 'exec-test' };
      },
    },
    callbackUrl: 'http://localhost:8787/webhooks/browser/callback',
  });
  return dispatcherFor(registry);
}

/** The real dispatcher over the Firestore tool, cost, approval and policy adapters. */
function dispatcherFor(registry: ToolRegistry) {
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

function enqueue(input: Parameters<typeof enqueueTask>[1]) {
  return enqueueTask(persistence.tasks, input);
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

async function due(taskId: string, fields: Record<string, unknown> = {}) {
  await store.doc('tasks', taskId).update({ runAfter: new Date(Date.now() - 1000), ...fields });
}

async function invokeBrowserModuleCallback(
  taskId: string,
  token: string,
  result: Record<string, unknown>,
) {
  const config = {
    PERSISTENCE_DRIVER: 'firestore',
    FIRESTORE_AGENT_ID: agentId,
    BROWSER_DRIVER: 'local',
    PUBLIC_URL: 'http://localhost:8787',
    PROFILE_ENC_KEY: 'synthetic-only',
    GCP_PROJECT: 'synthetic-project',
    GCP_LOCATION: 'us-central1',
    BROWSER_JOB_NAME: 'synthetic-browser',
    WORKSPACE_BUCKET: 'synthetic-bucket',
    TRACES_BUCKET: '',
    ASSISTANT_WORKSPACE_ID: 'synthetic',
  } as unknown as Config;
  const registry = new ToolRegistry();
  const runtime = browserModule.create({
    config,
    registry,
    router: {} as ModelRouter,
    repoRoot: process.cwd(),
    workspacePrefix: 'fs13-test',
    workspaceRoot: process.cwd(),
    persistence,
  } as unknown as ModulePlatformContext);
  const route = runtime.hooks?.webhooks?.find((hook) => hook.path === '/browser/callback');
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
    model: 'browser-e2e',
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

describe.skipIf(!enabled)('browser job end-to-end (Firestore integration, scripted model)', () => {
  it('read-only plan: launches, sleeps, wakes on callback, answers from the result', async () => {
    const launches: BrowserJobLaunchInput[] = [];
    const dispatcher = makeDispatcher(launches);
    const router = makeFakeRouter(readOnlyPlan);

    const { task } = await enqueue({ event: event(), type: 'adhoc' });

    // Run 1: autonomous launch → task sleeps awaiting the callback
    const run1 = await executeTask(deps(router, dispatcher), task.id);
    expect(run1.outcome).toBe('sleeping');
    expect(launches).toHaveLength(1);

    let row = await taskRow(task.id);
    expect(row?.status).toBe('sleeping');
    const pendingJob = (row?.state as { pendingJob?: { callbackTokenHash: string } } | undefined)
      ?.pendingJob;
    expect(pendingJob?.callbackTokenHash).toBe(hashCallbackToken(launches[0]?.callbackToken ?? ''));

    // Wrong token → 403, task untouched
    const bad = await recordBrowserJobResult(persistence.executionJobs, {
      taskId: task.id,
      token: 'wrong-token',
      result: { ok: true },
    });
    expect(bad).toMatchObject({ ok: false, status: 403 });

    // Job calls back with the launch token → task wakes
    const jobResult = {
      ok: true,
      goal: readOnlyPlan.goal,
      outputs: [{ index: 1, action: 'extract', ok: true, text: 'Top story: pgvector 1.0' }],
      screenshots: [],
      tracePath: 'traces/test.zip',
    };
    const token = launches[0]?.callbackToken ?? '';
    const [cb, concurrentRetry] = await Promise.all([
      invokeBrowserModuleCallback(task.id, token, jobResult),
      invokeBrowserModuleCallback(task.id, token, jobResult),
    ]);
    expect(cb).toEqual({ status: 200, json: { ok: true } });
    expect(concurrentRetry).toEqual(cb);
    const acceptedTask = await taskRow(task.id);
    expect(acceptedTask?.queueGeneration).toBe((row?.queueGeneration ?? 0) + 1);
    const receipts = await receiptsFor(task.id);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.tokenHash).toBe(hashCallbackToken(token));
    expect(receipts[0]?.idempotencyKey).not.toContain(token);
    const acceptedFiles = await filesFor(task.id);
    const duplicate = await invokeBrowserModuleCallback(task.id, token, jobResult);
    expect(duplicate).toEqual(cb);
    const afterDuplicate = await taskRow(task.id);
    expect(afterDuplicate?.queueGeneration).toBe(acceptedTask?.queueGeneration);
    expect(await filesFor(task.id)).toHaveLength(acceptedFiles.length);

    row = await taskRow(task.id);
    expect(row?.status).toBe('pending');

    // The trace artifact was inventoried in files
    const inventoried = await filesFor(task.id);
    expect(inventoried.map((f) => f.workspacePath)).toContain('traces/test.zip');

    // A second callback with the same token must not overwrite the accepted result
    const replay = await invokeBrowserModuleCallback(task.id, token, {
      ok: false,
      error: 'changed payload',
    });
    expect(replay).toMatchObject({ status: 409 });
    expect(await receiptsFor(task.id)).toHaveLength(1);

    // Run 2: settles the job result from tool_calls and finishes
    const run2 = await executeTask(deps(router, dispatcher), task.id);
    expect(run2.outcome).toBe('done');
    expect(launches).toHaveLength(1); // no relaunch

    const calls = await toolCallsFor(task.id);
    const browse = calls.find((c) => c.toolName === 'browser.execute');
    expect(browse?.status).toBe('succeeded');
    expect(browse?.result).toMatchObject(jobResult);

    // An identical delivery can recover the original HTTP outcome even after
    // executor settlement; different content remains rejected by the receipt.
    expect(await invokeBrowserModuleCallback(task.id, token, jobResult)).toEqual(cb);
    expect(
      await invokeBrowserModuleCallback(task.id, token, { ok: true, outputs: [] }),
    ).toMatchObject({ status: 409 });
  });

  it('rejects a browser callback after terminal cancellation', async () => {
    const launches: BrowserJobLaunchInput[] = [];
    const dispatcher = makeDispatcher(launches);
    const router = makeFakeRouter(readOnlyPlan);

    const { task } = await enqueue({ event: event(), type: 'adhoc' });
    await executeTask(deps(router, dispatcher), task.id);
    await completeTask(persistence.tasks, task.id, { status: 'cancelled' });

    const callback = await recordBrowserJobResult(persistence.executionJobs, {
      taskId: task.id,
      token: launches[0]?.callbackToken ?? '',
      result: { ok: true, outputs: [] },
    });
    expect(callback).toMatchObject({ ok: false, status: 409 });
    const after = await taskRow(task.id);
    expect(after?.status).toBe('cancelled');
  });

  it('interactive plan: parks for approval of the exact plan before any launch', async () => {
    const launches: BrowserJobLaunchInput[] = [];
    const dispatcher = makeDispatcher(launches);
    const router = makeFakeRouter(interactivePlan);

    const { task } = await enqueue({ event: event(), type: 'adhoc' });

    // Run 1: parks — nothing launched
    const run1 = await executeTask(deps(router, dispatcher), task.id);
    expect(run1.outcome).toBe('parked');
    expect(launches).toHaveLength(0);

    const [approval] = await approvalsFor(task.id);
    expect(approval?.status).toBe('pending');
    expect(approval?.summary).toContain('search flights KEF-SFO');
    expect((approval?.payload as { plan?: BrowserPlan } | undefined)?.plan?.steps).toHaveLength(3);

    // Approve → run 2 launches the job and sleeps for the callback
    await resolveApproval(persistence.approvals, {
      approvalId: approval?.id ?? '',
      decision: 'approved',
      via: 'web',
    });
    const run2 = await executeTask(deps(router, dispatcher), task.id);
    expect(run2.outcome).toBe('sleeping');
    expect(launches).toHaveLength(1);
    // What executes is exactly what was approved
    expect(launches[0]?.plan).toEqual(interactivePlan);

    // Callback → run 3 completes
    await recordBrowserJobResult(persistence.executionJobs, {
      taskId: task.id,
      token: launches[0]?.callbackToken ?? '',
      result: { ok: true, outputs: [{ action: 'extract', ok: true, text: 'fares' }] },
    });
    const run3 = await executeTask(deps(router, dispatcher), task.id);
    expect(run3.outcome).toBe('done');
  });

  it('approves a queued read-only browser job after taint and returns both results before the next model request', async () => {
    const launches: BrowserJobLaunchInput[] = [];
    const dispatcher = makeDispatcher(launches);
    // A model that spams two browser.execute calls in a single step
    const modelResultIds: string[][] = [];
    const router = {
      async object() {
        return {
          ok: true,
          modelId: 'fake/model',
          degraded: false,
          object: { action: 'workflow', reasoning: '', steps: ['browse'], missingInfo: [] },
        };
      },
      async step(_role: string, callOpts: { messages?: ModelMessage[] }) {
        modelResultIds.push(
          (callOpts.messages ?? []).flatMap((message) =>
            message.role === 'tool' && Array.isArray(message.content)
              ? message.content.flatMap((part) =>
                  part.type === 'tool-result' && typeof part.toolCallId === 'string'
                    ? [part.toolCallId]
                    : [],
                )
              : [],
          ),
        );
        const transcript = JSON.stringify(callOpts.messages ?? []);
        if (!transcript.includes('"toolName":"browser.execute"')) {
          return {
            ok: true,
            modelId: 'fake/model',
            degraded: false,
            text: '',
            toolCalls: [
              { toolCallId: 'call_a', toolName: 'browser.execute', input: { plan: readOnlyPlan } },
              { toolCallId: 'call_b', toolName: 'browser.execute', input: { plan: readOnlyPlan } },
            ],
          };
        }
        return { ok: true, modelId: 'fake/model', degraded: false, text: 'done', toolCalls: [] };
      },
      async embed(texts: string[]) {
        return texts.map(() => new Array(1536).fill(0.01));
      },
    } as unknown as ModelRouter;

    const { task } = await enqueue({
      event: { ...event(), payload: { text: 'Please browse the HN front page twice.' } },
      type: 'adhoc',
    });

    const run1 = await executeTask(deps(router, dispatcher), task.id);
    expect(run1.outcome).toBe('sleeping');
    expect(launches).toHaveLength(1); // the second call stays queued until the first callback

    const row = await taskRow(task.id);
    const state = row?.state as {
      pendingJob?: { callbackTokenHash: string; toolCallId: string };
      contextWindow: unknown[];
      pendingToolBatch?: { calls: Array<{ toolCallId: string; status: string }> };
    };
    expect(state.pendingJob?.callbackTokenHash).toBe(
      hashCallbackToken(launches[0]?.callbackToken ?? ''),
    );
    expect(state.pendingJob?.toolCallId).toBe('call_a');
    expect(state.pendingToolBatch?.calls).toMatchObject([
      { toolCallId: 'call_a', status: 'job' },
      { toolCallId: 'call_b', status: 'queued' },
    ]);
    expect(JSON.stringify(state.contextWindow)).not.toContain('already running');

    const firstToken = launches[0]?.callbackToken ?? '';
    const firstResult = { ok: true, outputs: [{ action: 'extract', text: 'first result' }] };
    const firstCallback = await invokeBrowserModuleCallback(task.id, firstToken, firstResult);
    expect(firstCallback).toEqual({ status: 200, json: { ok: true } });
    const run2 = await executeTask(deps(router, dispatcher), task.id);
    expect(run2.outcome).toBe('parked');
    expect(launches).toHaveLength(1);
    const [approval] = await approvalsFor(task.id);
    expect(approval?.status).toBe('pending');
    expect(approval?.summary).toContain('read the HN front page');
    expect((approval?.payload as { plan?: BrowserPlan } | undefined)?.plan).toEqual(readOnlyPlan);

    await resolveApproval(persistence.approvals, {
      approvalId: approval?.id ?? '',
      decision: 'approved',
      via: 'web',
    });
    const run3 = await executeTask(deps(router, dispatcher), task.id);
    expect(run3.outcome).toBe('sleeping');
    expect(launches).toHaveLength(2);
    expect(launches[1]?.plan).toEqual(readOnlyPlan);

    const secondToken = launches[1]?.callbackToken ?? '';
    const secondResult = { ok: true, outputs: [{ action: 'extract', text: 'second result' }] };
    const secondCallback = await invokeBrowserModuleCallback(task.id, secondToken, secondResult);
    expect(secondCallback).toEqual({ status: 200, json: { ok: true } });
    expect(secondToken).not.toBe(firstToken);
    const launchReceipts = await receiptsFor(task.id);
    expect(launchReceipts).toHaveLength(2);
    expect(new Set(launchReceipts.map((receipt) => receipt.idempotencyKey)).size).toBe(2);
    expect(new Set(launchReceipts.map((receipt) => receipt.tokenHash))).toEqual(
      new Set([hashCallbackToken(firstToken), hashCallbackToken(secondToken)]),
    );
    const run4 = await executeTask(deps(router, dispatcher), task.id);
    expect(run4.outcome).toBe('done');
    const serialStateRow = await taskRow(task.id);
    const serialState = serialStateRow?.state as {
      pendingJob?: { toolCallId: string } | null;
      pendingToolBatch?: { calls: Array<{ toolCallId: string; status: string }> } | null;
      contextWindow: unknown[];
    };
    const serializedCalls = (await toolCallsFor(task.id)).map(({ status, toolName, decision }) => ({
      status,
      toolName,
      decision,
    }));
    expect(launches).toHaveLength(2);
    expect(serialState.pendingJob ?? null).toBeNull();
    expect(serialState.pendingToolBatch ?? null).toBeNull();
    expect(serializedCalls).toHaveLength(2);
    expect(serializedCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'succeeded',
          toolName: 'browser.execute',
          decision: expect.objectContaining({ modelToolCallId: 'call_a' }),
        }),
        expect.objectContaining({
          status: 'succeeded',
          toolName: 'browser.execute',
          decision: expect.objectContaining({ modelToolCallId: 'call_b' }),
        }),
      ]),
    );
    const transcript = JSON.stringify(serialState.contextWindow);
    expect(transcript).toContain('call_a');
    expect(transcript).toContain('call_b');
    expect(transcript).toContain('first result');
    expect(transcript).toContain('second result');
    expect(modelResultIds).toHaveLength(2);
    expect(modelResultIds[1]?.sort()).toEqual(['call_a', 'call_b']);
  });

  it('accepts a fast callback while launch still owns the task lease', async () => {
    const launches: BrowserJobLaunchInput[] = [];
    let callbackAccepted = false;
    const registry = registerBrowserTools(new ToolRegistry(), {
      plan: async () => readOnlyPlan,
      launcher: {
        launch: async (input) => {
          launches.push(input);
          const callback = await recordBrowserJobResult(persistence.executionJobs, {
            taskId: input.taskId,
            token: input.callbackToken,
            result: { ok: true, outputs: [{ action: 'extract', text: 'fast result' }] },
          });
          callbackAccepted = callback.ok;
          return { executionName: 'exec-fast' };
        },
      },
      callbackUrl: 'http://localhost:8787/webhooks/browser/callback',
    });
    const dispatcher = dispatcherFor(registry);
    const router = makeFakeRouter(readOnlyPlan);
    const { task } = await enqueue({ event: event(), type: 'adhoc' });

    const launchingRun = await executeTask(deps(router, dispatcher), task.id);
    expect(callbackAccepted).toBe(true);
    expect(launches).toHaveLength(1);
    // The callback atomically moved running → pending, fencing the launcher.
    expect(launchingRun.outcome).toBe('not_claimable');

    const settledRun = await executeTask(deps(router, dispatcher), task.id);
    expect(settledRun.outcome).toBe('done');
    expect(launches).toHaveLength(1);
  });

  it('never relaunches after an ambiguous Cloud Run launch response', async () => {
    const launches: BrowserJobLaunchInput[] = [];
    const registry = registerBrowserTools(new ToolRegistry(), {
      plan: async () => readOnlyPlan,
      launcher: {
        launch: async (input) => {
          launches.push(input);
          throw new AmbiguousBrowserJobLaunchError('connection closed after request upload');
        },
      },
      callbackUrl: 'http://localhost:8787/webhooks/browser/callback',
    });
    const dispatcher = dispatcherFor(registry);
    const router = makeFakeRouter(readOnlyPlan);
    const { task } = await enqueue({ event: event(), type: 'adhoc' });

    const first = await executeTask(deps(router, dispatcher), task.id);
    expect(first.outcome).toBe('sleeping');
    expect(launches).toHaveLength(1);

    const sleeping = await taskRow(task.id);
    const pending = (sleeping?.state as { pendingJob?: { callbackTokenHash?: string } } | undefined)
      ?.pendingJob;
    const expectedHash = hashCallbackToken(launches[0]?.callbackToken ?? '');
    expect(pending?.callbackTokenHash).toBe(expectedHash);
    const [call] = await toolCallsFor(task.id);
    // The stored sentinel carries only the hashed token, never the raw one.
    expect(call?.result).toMatchObject({
      pending: 'browser_job_pending',
      callbackToken: expectedHash,
    });

    // Simulate an early retry poke. The durable pending state is re-slept; the
    // launcher is never invoked a second time even though launch is uncertain.
    await due(task.id);
    const retry = await executeTask(deps(router, dispatcher), task.id);
    expect(retry.outcome).toBe('sleeping');
    expect(launches).toHaveLength(1);
  });

  it('a job that never calls back settles as failed after the timeout', async () => {
    const launches: BrowserJobLaunchInput[] = [];
    const dispatcher = makeDispatcher(launches);
    const router = makeFakeRouter(readOnlyPlan);

    const { task } = await enqueue({ event: event(), type: 'adhoc' });

    await executeTask(deps(router, dispatcher), task.id);

    // Force the timeout into the past (as the sweeper would find it)
    const row = await taskRow(task.id);
    const state = row?.state as { pendingJob?: { timeoutAt: string } };
    expect(state.pendingJob).toBeTruthy();
    if (state.pendingJob) state.pendingJob.timeoutAt = new Date(Date.now() - 1000).toISOString();
    await due(task.id, { state });

    const run2 = await executeTask(deps(router, dispatcher), task.id);
    expect(run2.outcome).toBe('done');

    const calls = await toolCallsFor(task.id);
    const browse = calls.find((c) => c.toolName === 'browser.execute');
    expect(browse?.result).toMatchObject({ ok: false });
    expect(JSON.stringify(browse?.result)).toContain('timed out');
  });
});
