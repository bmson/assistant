import { randomUUID } from 'node:crypto';
import type {
  DispatcherPort,
  ExecutorDeps,
  InboundEvent,
  ModelRouter,
  StepCallOutcome,
} from '@assistant/core';
import { enqueueTask, executeTask, wakeTask } from '@assistant/core';
import type { Db } from '@assistant/db';
import { createFirestoreExecutionPersistence } from '@assistant/firestore';
import type { EmbeddingSpace, Records } from '@assistant/persistence';
import { ToolDispatcher, ToolRegistry } from '@assistant/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { decodeRecord, type InstallationStore } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';

const enabled = /^(?:127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');
const SPACE: EmbeddingSpace = {
  provider: 'offline-test',
  model: 'goal-session-loop',
  dimensions: 1536,
  revision: '1',
};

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

/**
 * A model that answers in prose and never calls a tool — the exact behavior
 * that let the Job Exploration goal report "done" for two days while doing
 * nothing at all.
 */
function proseOnlyRouter(plan: Record<string, unknown>): ModelRouter {
  return {
    async object() {
      return { ok: true, modelId: 'fake/model', degraded: false, object: plan };
    },
    async step(): Promise<StepCallOutcome> {
      return {
        ok: true,
        modelId: 'fake/model',
        degraded: false,
        text: "I'll start searching job boards and report back with the first batch shortly.",
        toolCalls: [],
        finishReason: 'stop',
      };
    },
  } as unknown as ModelRouter;
}

const workflowPlan = {
  action: 'workflow',
  reasoning: 'criteria are settled',
  steps: ['search boards', 'apply'],
  missingInfo: [],
};

async function seedGoal(title: string): Promise<{ goalId: string; conversationId: string }> {
  const goalId = randomUUID();
  const conversationId = randomUUID();
  const now = new Date();
  await store.doc('goals', goalId).set({
    id: goalId,
    agentId,
    title,
    description: 'find a job',
    status: 'active',
    priority: 2,
    progress: 'First task queued.',
    nextAction: null,
    targetDate: null,
    mirrorToPrimary: false,
    taintedOrigin: false,
    autonomy: false,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  });
  await store.doc('conversations', conversationId).set({
    id: conversationId,
    agentId,
    channel: 'chat',
    trust: 'owner',
    title: `Work: ${title}`,
    isPrimary: false,
    metadata: { goalId },
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  });
  return { goalId, conversationId };
}

function event(conversationId: string): InboundEvent {
  return { source: 'schedule', agentId, trust: 'assistant', conversationId, payload: {} };
}

function enqueue(input: Parameters<typeof enqueueTask>[1]) {
  return enqueueTask(persistence.tasks, input);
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

function deps(router: ModelRouter, dispatcher: DispatcherPort): ExecutorDeps {
  return { db: unavailable, router, dispatcher, persistence };
}

async function taskRow(taskId: string) {
  return decodeRecord<Records['tasks']>((await store.doc('tasks', taskId).get()).data());
}

async function goalRow(goalId: string) {
  return decodeRecord<Records['goals']>((await store.doc('goals', goalId).get()).data());
}

async function toolCallsFor(taskId: string, toolName?: string) {
  const snapshot = await store.collection('toolCalls').where('taskId', '==', taskId).get();
  return snapshot.docs
    .map((doc) => decodeRecord<Records['toolCalls']>(doc.data()))
    .filter((row) => !toolName || row.toolName === toolName)
    .sort((a, b) => a.step - b.step);
}

function goalWorkRegistry(options: { failProgressWrites?: number } = {}) {
  const registry = new ToolRegistry();
  let remainingProgressFailures = options.failProgressWrites ?? 0;
  registry.register({
    name: 'goal.test_work',
    description: 'Complete one verified test step.',
    inputSchema: z.object({ phase: z.number().int() }),
    risk: 'autonomous',
    acceptsUntrustedInput: true,
    execute: async (args) => ({
      ok: true,
      phase: (args as { phase: number }).phase,
    }),
  });
  registry.register({
    name: 'goals.update_progress',
    description: 'Persist test goal progress.',
    inputSchema: z.object({
      goalId: z.string().uuid(),
      progress: z.string(),
      nextAction: z.string(),
    }),
    risk: 'autonomous',
    acceptsUntrustedInput: true,
    execute: async (args) => {
      if (remainingProgressFailures > 0) {
        remainingProgressFailures -= 1;
        throw new Error('simulated goal checkpoint write failure');
      }
      const input = args as { goalId: string; progress: string; nextAction: string };
      const goal = store.doc('goals', input.goalId);
      if (!(await goal.get()).exists) throw new Error('goal not found');
      await goal.update({ progress: input.progress, nextAction: input.nextAction });
      return { updated: input.goalId };
    },
  });
  return registry;
}

function progressCall(goalId: string, phase: number) {
  return {
    toolCallId: `progress-${phase}`,
    toolName: 'goals.update_progress',
    input: {
      goalId,
      progress: `Finished phase ${phase}`,
      nextAction: phase === 1 ? 'Complete phase 2' : 'Review the result',
    },
  };
}

beforeAll(async () => {
  if (!enabled) return;
  store = emulatorStore();
  persistence = createFirestoreExecutionPersistence(store, agentId, SPACE);
  await store.doc('agents', agentId).set({ id: agentId, name: 'Synthetic owner', timezone: 'UTC' });
});

afterAll(async () => {
  if (store) await disposeStore(store);
});

describe.skipIf(!enabled)(
  'unattended goal sessions never report silent success (Firestore)',
  () => {
    it('parks a goal session that finished without any verified tool result', async () => {
      const { goalId, conversationId } = await seedGoal('Job Exploration workflow');
      const { task } = await enqueue({
        event: event(conversationId),
        type: 'scheduled',
        goalId,
      });

      const outcome = await executeTask(
        deps(proseOnlyRouter(workflowPlan), dispatcherFor(new ToolRegistry())),
        task.id,
      );

      expect(outcome.outcome).toBe('needs_attention');
      const row = await taskRow(task.id);
      expect(row?.status).toBe('needs_attention');
    });

    it('does not mark planned owner-chat work complete when no action ran', async () => {
      const { goalId, conversationId } = await seedGoal('Job Exploration chat');
      const { task } = await enqueue({
        event: { ...event(conversationId), source: 'chat', trust: 'owner' },
        type: 'chat_turn',
        goalId,
      });

      const outcome = await executeTask(
        deps(proseOnlyRouter(workflowPlan), dispatcherFor(new ToolRegistry())),
        task.id,
      );

      expect(outcome.outcome).toBe('needs_attention');
      const row = await taskRow(task.id);
      expect(row?.status).toBe('needs_attention');
    });

    it('requires a new progress write after later verified work', async () => {
      const { goalId, conversationId } = await seedGoal('Goal progress ordering');
      const { task } = await enqueue({
        event: event(conversationId),
        type: 'scheduled',
        goalId,
        maxSteps: 8,
      });

      const router = {
        async object() {
          return { ok: true, modelId: 'fake/model', degraded: false, object: workflowPlan };
        },
        async step(_role: string, opts: { messages?: unknown[] }): Promise<StepCallOutcome> {
          const transcript = JSON.stringify(opts.messages ?? []);
          if (!transcript.includes('"phase":1')) {
            return {
              ok: true,
              modelId: 'fake/model',
              degraded: false,
              text: '',
              toolCalls: [
                { toolCallId: 'work-1', toolName: 'goal.test_work', input: { phase: 1 } },
              ],
            };
          }
          if (!transcript.includes('"phase":2')) {
            return {
              ok: true,
              modelId: 'fake/model',
              degraded: false,
              text: '',
              toolCalls: [
                { toolCallId: 'work-2', toolName: 'goal.test_work', input: { phase: 2 } },
              ],
            };
          }
          return {
            ok: true,
            modelId: 'fake/model',
            degraded: false,
            text: 'Both phases are complete.',
            toolCalls: [],
            finishReason: 'stop',
          };
        },
      } as unknown as ModelRouter;

      const outcome = await executeTask(deps(router, dispatcherFor(goalWorkRegistry())), task.id);

      expect(outcome.outcome).toBe('done');
      const goal = await goalRow(goalId);
      expect(goal?.progress).toContain('goal.test_work succeeded');
      expect(goal?.nextAction).toContain('do not infer unverified facts');
      const progressRows = await toolCallsFor(task.id);
      expect(progressRows.filter((row) => row.toolName === 'goals.update_progress')).toHaveLength(
        2,
      );
    });

    it('does not call a model for mandatory progress bookkeeping', async () => {
      const { goalId, conversationId } = await seedGoal('Runtime goal progress');
      const { task } = await enqueue({
        event: event(conversationId),
        type: 'scheduled',
        goalId,
        maxSteps: 4,
      });
      let stepCalls = 0;

      const router = {
        async object() {
          return { ok: true, modelId: 'fake/model', degraded: false, object: workflowPlan };
        },
        async step(
          _role: string,
          opts: {
            messages?: unknown[];
            tools?: Record<string, unknown>;
            toolChoice?: { type?: string; toolName?: string } | string;
          },
        ): Promise<StepCallOutcome> {
          stepCalls += 1;
          expect(opts.tools).not.toHaveProperty('goals.update_progress');
          const forcedTool = typeof opts.toolChoice === 'object' ? opts.toolChoice.toolName : null;
          expect(forcedTool).not.toBe('goals.update_progress');
          const transcript = JSON.stringify(opts.messages ?? []);
          if (!transcript.includes('goal.test_work')) {
            return {
              ok: true,
              modelId: 'fake/model',
              degraded: false,
              text: '',
              toolCalls: [
                { toolCallId: 'work-runtime', toolName: 'goal.test_work', input: { phase: 1 } },
                progressCall(goalId, 99),
              ],
            };
          }
          return {
            ok: true,
            modelId: 'fake/model',
            degraded: false,
            text: 'Finished.',
            toolCalls: [],
            finishReason: 'stop',
          };
        },
      } as unknown as ModelRouter;

      const outcome = await executeTask(deps(router, dispatcherFor(goalWorkRegistry())), task.id);

      expect(outcome.outcome).toBe('done');
      // One model call performs work and one writes the final prose. The progress
      // call between them is created and dispatched entirely by the runtime.
      expect(stepCalls).toBe(2);
      const goal = await goalRow(goalId);
      expect(goal?.progress).toContain('goal.test_work succeeded');
      const progressRows = await toolCallsFor(task.id, 'goals.update_progress');
      expect(progressRows).toHaveLength(1);
      expect(progressRows[0]?.decision).toMatchObject({ model: 'runtime/verified-tool-ledger' });
    });

    it('binds a malformed model progress ID to the task goal', async () => {
      const { goalId, conversationId } = await seedGoal('Rejected goal progress');
      const { task } = await enqueue({
        event: { ...event(conversationId), source: 'chat', trust: 'owner' },
        type: 'chat_turn',
        goalId,
        maxSteps: 8,
      });
      let stepCalls = 0;

      const router = {
        async object() {
          return { ok: true, modelId: 'fake/model', degraded: false, object: workflowPlan };
        },
        async step(_role: string, opts: { messages?: unknown[] }): Promise<StepCallOutcome> {
          stepCalls += 1;
          const transcript = JSON.stringify(opts.messages ?? []);
          if (transcript.includes('"updated"')) {
            return {
              ok: true,
              modelId: 'fake/model',
              degraded: false,
              text: 'Finished.',
              toolCalls: [],
              finishReason: 'stop',
            };
          }
          if (transcript.includes('goal.test_work')) {
            return {
              ok: true,
              modelId: 'fake/model',
              degraded: false,
              text: '',
              toolCalls: [progressCall('not-the-bound-goal', 1)],
            };
          }
          return {
            ok: true,
            modelId: 'fake/model',
            degraded: false,
            text: '',
            toolCalls: [
              { toolCallId: 'work-rejected', toolName: 'goal.test_work', input: { phase: 1 } },
            ],
          };
        },
      } as unknown as ModelRouter;

      const outcome = await executeTask(deps(router, dispatcherFor(goalWorkRegistry())), task.id);

      expect(outcome.outcome).toBe('done');
      expect(stepCalls).toBe(3);
      const row = await taskRow(task.id);
      expect(row?.status).toBe('done');
      const goal = await goalRow(goalId);
      expect(goal?.progress).toBe('Finished phase 1');
      const progressRows = await toolCallsFor(task.id, 'goals.update_progress');
      expect(progressRows).toHaveLength(1);
      expect(progressRows[0]?.args).toMatchObject({ goalId });
    });

    /** A task already at its step cap with verified-but-unsaved work — the shape a
     * needs-attention retry resumes into after the budget was spent. */
    async function seedExhaustedSession(maxSteps: number) {
      const { goalId, conversationId } = await seedGoal('Exhausted goal progress');
      const { task } = await enqueue({
        event: event(conversationId),
        type: 'scheduled',
        goalId,
        maxSteps,
      });
      const now = new Date();
      const callId = randomUUID();
      await store.doc('toolCalls', callId).set({
        id: callId,
        taskId: task.id,
        createdAt: now,
        startedAt: now,
        finishedAt: now,
        step: 2,
        toolName: 'goal.test_work',
        args: { phase: 1 },
        risk: 'autonomous',
        status: 'succeeded',
        result: { ok: true, phase: 1 },
        error: null,
        idempotencyKey: null,
        approvalId: null,
        decision: null,
      });
      await store.doc('tasks', task.id).update({
        plan: workflowPlan,
        state: {
          step: maxSteps,
          contextWindow: [
            { role: 'user', content: 'Run one focused automatic work session for the goal.' },
            { role: 'assistant', content: 'Completed the work step; budget spent.' },
          ],
        },
      });
      return { goalId, task };
    }

    it('grants a step-exhausted session one bookkeeping turn to save owed progress', async () => {
      const { goalId, task } = await seedExhaustedSession(4);
      let stepCalls = 0;

      const router = {
        async object() {
          return { ok: true, modelId: 'fake/model', degraded: false, object: workflowPlan };
        },
        async step(): Promise<StepCallOutcome> {
          stepCalls += 1;
          throw new Error('the model must not run for runtime goal bookkeeping');
        },
      } as unknown as ModelRouter;

      const outcome = await executeTask(deps(router, dispatcherFor(goalWorkRegistry())), task.id);

      // The session still ends as exhausted, but the goal keeps its progress —
      // not needs_attention, so the automation gate can supersede it.
      expect(outcome.outcome).toBe('failed');
      expect(stepCalls).toBe(0);
      const row = await taskRow(task.id);
      expect(row?.status).toBe('failed');
      const goal = await goalRow(goalId);
      expect(goal?.progress).toContain('goal.test_work succeeded');
    });

    it('keeps a failed bookkeeping turn retryable — the retry gets a fresh turn', async () => {
      const { goalId, task } = await seedExhaustedSession(4);
      let stepCalls = 0;

      const bookkeepingNeverUsesTheModel = {
        async object() {
          return { ok: true, modelId: 'fake/model', degraded: false, object: workflowPlan };
        },
        async step(): Promise<StepCallOutcome> {
          stepCalls += 1;
          throw new Error('the model must not run for runtime goal bookkeeping');
        },
      } as unknown as ModelRouter;
      const dispatcher = dispatcherFor(goalWorkRegistry({ failProgressWrites: 1 }));

      const first = await executeTask(deps(bookkeepingNeverUsesTheModel, dispatcher), task.id);
      expect(first.outcome).toBe('needs_attention');
      expect(stepCalls).toBe(0);

      expect(await wakeTask(persistence.tasks, task.id)).toBe(true);

      const second = await executeTask(deps(bookkeepingNeverUsesTheModel, dispatcher), task.id);
      expect(second.outcome).toBe('failed');
      expect(stepCalls).toBe(0);
      const goal = await goalRow(goalId);
      expect(goal?.progress).toContain('goal.test_work succeeded');
      const progressRows = await toolCallsFor(task.id, 'goals.update_progress');
      expect(progressRows.map((row) => row.status)).toEqual(['failed', 'succeeded']);
    });
  },
);
