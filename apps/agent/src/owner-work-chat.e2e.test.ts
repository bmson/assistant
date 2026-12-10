import { randomUUID } from 'node:crypto';
import { handleChatTurn } from '@assistant/application';
import { loadConfig } from '@assistant/config';
import { executeTask, type ModelRouter } from '@assistant/core';
import {
  createDb,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  goals,
} from '@assistant/db';
import { assertAllocatedTestTarget } from '@assistant/db/test-target';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import { ToolDispatcher, ToolRegistry } from '@assistant/tools';
import { registerOwnerWorkTools } from '@assistant/tools/builtin';
import { expect, it } from 'vitest';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';
import { firestoreOwnerWork, postgresOwnerWork } from './owner-work.js';

const postgresUrl = process.env.DATABASE_URL;
const SPACE = { provider: 'synthetic', model: 'f2-work', dimensions: 1536, revision: '1' };
const MODEL = { ok: true, modelId: 'synthetic/f2-work', degraded: false };

function router() {
  return {
    route: async () => ({
      ...MODEL,
      model: {},
      thinking: false,
      decision: { mode: 'primary' },
      params: {},
      promptCostPerMTok: 0,
      completionCostPerMTok: 0,
    }),
    object: async () => ({
      ...MODEL,
      object: { action: 'reply', reasoning: '', steps: [], missingInfo: [] },
    }),
    embeddingSpace: async () => SPACE,
    embed: async (values: string[]) => values.map(() => Array(SPACE.dimensions).fill(1)),
    step: async (_role: string, options: { toolChoice?: { toolName?: string } | string }) => {
      const name = typeof options.toolChoice === 'object' ? options.toolChoice.toolName : undefined;
      return name
        ? {
            ...MODEL,
            text: '',
            toolCalls: [{ toolName: name, toolCallId: 'owner-work', input: {} }],
          }
        : {
            ...MODEL,
            text: 'I cancelled the requested item.',
            toolCalls: [],
            finishReason: 'stop',
          };
    },
  } as unknown as ModelRouter;
}

it('identifies, disambiguates and cancels named goals and missions in owner chat', async () => {
  assertAllocatedTestTarget({
    databaseUrl: postgresUrl,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
    kind: 'standard',
  });
  if (!postgresUrl) throw new Error('Use a disposable test database');
  const store = process.env.FIRESTORE_EMULATOR_HOST ? emulatorStore() : undefined;
  const pg = store ? undefined : createDb(postgresUrl);
  const db =
    pg ??
    (new Proxy(
      {},
      {
        get: () => {
          throw new Error('Unexpected PostgreSQL access');
        },
      },
    ) as Db);
  try {
    const agentId = store
      ? randomUUID()
      : (await createPostgresApplicationChatPersistence(db).resolveAgent()).id;
    if (store) {
      await store.doc('agents', agentId).set({
        id: agentId,
        name: 'Synthetic owner',
        email: 'owner@example.test',
        timezone: 'UTC',
      });
      await seedBudget(store);
    }
    const chat = store
      ? new FirestoreApplicationChatPersistence(store, agentId)
      : createPostgresApplicationChatPersistence(db);
    const persistence = store
      ? createFirestoreExecutionPersistence(store, agentId, SPACE)
      : createPostgresExecutionPersistence(db);
    const schedules = store
      ? new FirestoreScheduleRepository(store)
      : createPostgresScheduleRepository(db);
    const config = loadConfig({
      NODE_ENV: 'test',
      PERSISTENCE_DRIVER: persistence.driver,
      FIRESTORE_AGENT_ID: agentId,
      ASSISTANT_WORKSPACE_ID: store?.installationId,
      FIRESTORE_EMBEDDING_SPACE: JSON.stringify(SPACE),
      OPENROUTER_API_KEY: 'synthetic',
      QUEUE_DRIVER: 'local',
      CHAT_RECALL_ENABLED: 'false',
      GRAPH_RAG_ENABLED: 'false',
    });
    const registry = new ToolRegistry();
    registerOwnerWorkTools(
      registry,
      store ? firestoreOwnerWork(store, agentId) : postgresOwnerWork(db),
    );
    const dispatcher = new ToolDispatcher(
      db,
      registry,
      persistence.toolExecution,
      persistence.costs,
      persistence.approvals,
      persistence.approvalPolicies,
    );
    const createGoal = async (title: string) => {
      const row = { id: randomUUID(), agentId, title, status: 'active' as const, archivedAt: null };
      if (store) await store.doc('goals', row.id).set(row);
      else await db.insert(goals).values(row);
      await schedules.ensure({
        agentId,
        name: `goal:${row.id}`,
        cron: '0 9 * * *',
        enabled: true,
        nextRunAt: new Date(Date.now() + 86_400_000),
        taskTemplate: { goalId: row.id },
      });
      return row.id;
    };
    const createMission = async (instruction: string, goalId?: string) =>
      (
        await persistence.tasks.createTask({
          agentId,
          type: 'mission',
          trust: 'owner',
          goalId,
          trigger: { source: 'internal', agentId, trust: 'owner', payload: { instruction } },
          runAfter: new Date(Date.now() + 86_400_000),
        })
      ).task.id;

    const goalId = await createGoal('Garden inventory');
    const otherGoalId = await createGoal('Garden seedlings');
    const goalWork = await createMission('Garden inventory work', goalId);
    const otherGoalWork = await createMission('Garden seedlings work', otherGoalId);
    const missionId = await createMission('Library catalogue');
    const otherMissionId = await createMission('Library references');

    async function turn(text: string) {
      const conversation = await chat.createConversation(agentId);
      const model = router();
      const response = await handleChatTurn(
        new Request('http://assistant.local/api/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            conversationId: conversation.id,
            clientOperationId: randomUUID(),
            messages: [{ id: randomUUID(), role: 'user', parts: [{ type: 'text', text }] }],
          }),
        }),
        { config, chat, db, persistence, router: model },
      );
      const wire = await response.text();
      const taskId = response.headers.get('x-async-task');
      if (!taskId)
        throw new Error(
          `Owner chat did not admit “${text}” (HTTP ${response.status}): ${wire.slice(0, 300)}`,
        );
      await executeTask({ db, persistence, router: model, dispatcher }, taskId);
      const saved = await chat.listMessages(agentId, conversation.id, { limit: 10 });
      const replies = saved?.messages.filter(
        (entry) => entry.role === 'assistant' && entry.taskId === taskId,
      );
      expect(replies).toHaveLength(1);
      return {
        text,
        reply: replies?.[0]?.text,
        conversationId: conversation.id,
        taskId,
        ledger: await persistence.executionEvidence.taskEvidence({ agentId, taskId }),
      };
    }
    const readbacks = [];
    for (const [kind, partial, name, id, otherId] of [
      ['goal', 'Garden', 'Garden inventory', goalId, otherGoalId],
      ['mission', 'Library', 'Library catalogue', missionId, otherMissionId],
    ] as const) {
      const ambiguous = await turn(`Cancel the ${partial} ${kind}.`);
      expect(ambiguous.reply).toContain(`Which ${kind}`);
      expect(ambiguous.ledger[0]?.result).toMatchObject({
        outcome: 'choose',
        matches: expect.arrayContaining([
          expect.objectContaining({ id }),
          expect.objectContaining({ id: otherId }),
        ]),
      });
      const before = await turn(`What is the status of the ${name} ${kind}?`);
      expect(before.ledger[0]?.result).toMatchObject({
        outcome: 'status',
        target: { id, status: kind === 'goal' ? 'active' : 'sleeping' },
      });
      const cancelled = await turn(`Cancel the ${name} ${kind}.`);
      expect(cancelled.reply).toBe(`I cancelled the “${name}” ${kind}.`);
      expect(cancelled.ledger[0]?.result).toMatchObject({ outcome: 'cancelled', target: { id } });
      const after = await turn(`What is the status of the ${kind} ${id}?`);
      expect(after.reply).toBe(`The “${name}” ${kind} is cancelled.`);
      expect(after.ledger[0]?.result).toMatchObject({
        outcome: 'status',
        target: { id, status: kind === 'goal' ? 'abandoned' : 'cancelled' },
      });
      const repeated = await turn(`Cancel the ${name} ${kind}.`);
      expect(repeated.reply).toContain('already cancelled');
      expect(repeated.ledger[0]?.result).toMatchObject({
        outcome: 'already_cancelled',
        target: { id },
      });
      readbacks.push({ kind, ambiguous, before, cancelled, after, repeated });
    }
    expect(await persistence.tasks.getTask(goalWork)).toMatchObject({ status: 'cancelled' });
    expect(await persistence.tasks.getTask(otherGoalWork)).toMatchObject({ status: 'sleeping' });
    expect(await persistence.tasks.getTask(otherMissionId)).toMatchObject({ status: 'sleeping' });
    expect(await persistence.goals.get(agentId, otherGoalId)).toMatchObject({ status: 'active' });
    expect(await schedules.getByName(agentId, `goal:${goalId}`)).toMatchObject({ enabled: false });
    expect(await schedules.getByName(agentId, `goal:${otherGoalId}`)).toMatchObject({
      enabled: true,
    });
    console.log(
      'F2_OWNER_WORK',
      JSON.stringify({ revision: process.env.F2_REVISION, store: persistence.driver, readbacks }),
    );
  } finally {
    if (store) await disposeStore(store);
    if (pg) await pg.$client.end();
  }
}, 45_000);
