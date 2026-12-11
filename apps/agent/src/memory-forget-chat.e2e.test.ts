import { createHash, randomUUID } from 'node:crypto';
import { handleChatTurn } from '@assistant/application';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import type { ModelRouter } from '@assistant/core';
import {
  createPostgresApplicationChatPersistence,
  createPostgresMemoryForgetChatRepository,
  memories,
  memoryTombstones,
  tasks,
} from '@assistant/db';
import { assertAllocatedTestTarget } from '@assistant/db/test-target';
import {
  FirestoreApplicationChatPersistence,
  FirestoreProfileMemoryManagementRepository,
} from '@assistant/firestore';
import {
  chatAdmissionPayload,
  type EmbeddingSpace,
  embeddingModelId,
  embeddingSpaceIdentityKey,
  isMemoryForgetChatBinding,
} from '@assistant/persistence';
import type { ModelMessage } from 'ai';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { disposeStore, seedBudget } from '../../../packages/firestore/src/test-store.js';
import { composeFirestoreAgent, composePostgresAgent } from './deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { executeAgentTask } from './task-runner.js';

const SPACE: EmbeddingSpace = {
  provider: 'offline-test',
  model: 'f1-memory-forget',
  dimensions: 1536,
  revision: '1',
};
const MODEL = 'synthetic/f1-memory-forget';
const VECTOR = Array.from({ length: SPACE.dimensions }, (_, index) => (index === 0 ? 1 : 0));
const FORGOTTEN = 'Ceramic lantern glaze uses a cobalt stripe.';
const NEAR = 'Ceramic lantern glaze uses a gray border for the sample shelf.';
const INDEPENDENT = 'The workshop sketchbook has a ruled margin.';
const SELECTOR = 'cobalt stripe';
const HISTORY_PHRASE = 'studio receipt appendix';
const REQUEST = 'Forget my saved memory about "cobalt stripe".';
const RECALL =
  'Check only my saved memories for the ceramic lantern glaze and workshop sketchbook.';

function scriptedRouter(tool: string, args: object): ModelRouter {
  const operation = randomUUID();
  const result = { ok: true, modelId: MODEL, degraded: false };
  let invoked = false;
  return {
    async route() {
      return {
        ...result,
        model: {} as never,
        thinking: false,
        decision: { mode: 'primary' },
        params: {},
        promptCostPerMTok: 0,
        completionCostPerMTok: 0,
      };
    },
    async object(role: string, options: { prompt?: string }) {
      if (role === 'extract' && options.prompt) {
        let sources: { key: string; body: string }[] | undefined;
        try {
          ({ sources } = JSON.parse(options.prompt));
        } catch {
          /* Other extractor prompts use prose. */
        }
        if (Array.isArray(sources)) {
          if (tool === 'memory.recall' && sources.some(({ key }) => key.startsWith('memory:')))
            expect(sources.every(({ key }) => key.startsWith('memory:'))).toBe(true);
          return {
            ...result,
            object: {
              selections: sources
                .filter(({ key, body }) =>
                  tool === 'conversations.search'
                    ? key.startsWith('message:') && body.includes(HISTORY_PHRASE)
                    : key.startsWith('memory:') &&
                      /ceramic lantern|workshop sketchbook/i.test(body),
                )
                .map(({ key, body }) => ({ sourceKey: key, quote: body })),
            },
          };
        }
      }
      const object =
        role === 'classify'
          ? { needsAction: tool !== 'memory.forget' }
          : role === 'plan'
            ? {
                action: 'workflow',
                reasoning: 'Use the saved memory requested by the owner.',
                steps: ['Use the appropriate saved memory tool.'],
                missingInfo: [],
              }
            : { decision: 'publish', reasons: [] };
      return { ...result, object };
    },
    async embeddingSpace() {
      return SPACE;
    },
    async embed(values: string[]) {
      return values.map(() => VECTOR);
    },
    async step(
      _role: string,
      opts: { tools?: Record<string, unknown>; messages?: ModelMessage[] },
    ) {
      if (tool === 'conversations.search') {
        const read = opts.messages
          ?.flatMap((message) => (message.role === 'tool' ? message.content : []))
          .findLast((part) => part.type === 'tool-result' && part.toolName === tool);
        if (read?.type === 'tool-result' && read.output.type === 'json')
          return {
            ...result,
            text: 'The original chat still has the studio receipt appendix.',
            toolCalls: [],
            finishReason: 'stop',
          };
      }
      if (tool === 'memory.recall') {
        const read = opts.messages
          ?.flatMap((message) => (message.role === 'tool' ? message.content : []))
          .findLast((part) => part.type === 'tool-result' && part.toolName === 'memory.recall');
        if (read?.type === 'tool-result' && read.output.type === 'json') {
          const notes = (read.output.value as { memories: { content: string }[] }).memories;
          return {
            ...result,
            text: notes.map(({ content }) => content).join(' '),
            toolCalls: [],
            finishReason: 'stop',
          };
        }
      }
      if (!invoked && opts.tools?.[tool]) {
        invoked = true;
        return {
          ...result,
          text: '',
          toolCalls: [{ toolCallId: operation, toolName: tool, input: args }],
          finishReason: 'tool-calls',
        };
      }
      return {
        ...result,
        text: 'The selected memory has been removed.',
        toolCalls: [],
        finishReason: 'stop',
      };
    },
  } as unknown as ModelRouter;
}

async function household(driver: 'postgres' | 'firestore', databaseUrl = process.env.DATABASE_URL) {
  const installationId = `memory-forget-${randomUUID()}`;
  const firestoreAgentId = randomUUID();
  resetConfigForTest();
  const config = loadConfig({
    NODE_ENV: 'test',
    PERSISTENCE_DRIVER: driver,
    DATABASE_URL: databaseUrl,
    OPENROUTER_API_KEY: 'synthetic-not-a-real-key',
    QUEUE_DRIVER: 'local',
    CHAT_RECALL_ENABLED: 'true',
    GRAPH_RAG_ENABLED: 'false',
    ...(driver === 'firestore'
      ? {
          GCP_PROJECT: 'demo-assistant-test',
          ASSISTANT_WORKSPACE_ID: installationId,
          FIRESTORE_AGENT_ID: firestoreAgentId,
          FIRESTORE_EMBEDDING_SPACE: JSON.stringify(SPACE),
        }
      : {}),
  });
  const deps =
    driver === 'firestore' ? composeFirestoreAgent(config) : composePostgresAgent(config);
  const store = deps.firestoreStore;
  const configuredPersistence = deps.persistence;
  if (!configuredPersistence) throw new Error('Missing persistence');
  const persistence = configuredPersistence;
  const chat = store
    ? new FirestoreApplicationChatPersistence(store, firestoreAgentId)
    : createPostgresApplicationChatPersistence(deps.db);
  if (store) {
    await store
      .doc('agents', firestoreAgentId)
      .set({ id: firestoreAgentId, name: 'Synthetic household', timezone: 'UTC' });
    await seedBudget(store);
    await store
      .doc('modelRoles', 'embed')
      .set({ role: 'embed', primaryModel: embeddingModelId(SPACE), fallbackModel: null });
  }
  const { id: agentId } = await chat.resolveAgent();
  const repository = store
    ? new FirestoreProfileMemoryManagementRepository(store, SPACE)
    : createPostgresMemoryForgetChatRepository(deps.db);

  vi.spyOn(deps.router, 'embeddingSpace').mockResolvedValue(SPACE);
  vi.spyOn(deps.router, 'embed').mockImplementation(async (texts) => texts.map(() => VECTOR));
  async function save(content: string) {
    const contentHash = createHash('sha256').update(content).digest('hex');
    const result = await persistence.memory.save({
      agentId,
      content,
      contentHash,
      embedding: VECTOR,
      embeddingSpaceKey: embeddingSpaceIdentityKey(SPACE),
      confidence: 1,
      importance: 4,
      kind: 'fact',
      category: 'knowledge',
      originTrust: 'owner',
      quarantined: false,
    });
    return { ...result, contentHash };
  }
  async function readMemory(id: string) {
    const row = store
      ? (await store.doc('memories', id).get()).data()
      : (await deps.db.select().from(memories).where(eq(memories.id, id)))[0];
    if (!row) return undefined;
    // Ordinary retrieval updates access recency, which is unrelated to the stored fact.
    return {
      id: row.id,
      agentId: row.agentId,
      content: row.content,
      contentHash: row.contentHash,
      quarantined: row.quarantined,
    };
  }
  async function readTombstone(contentHash: string) {
    return store
      ? (await store.doc('memoryTombstones', contentHash).get()).data()
      : (
          await deps.db
            .select()
            .from(memoryTombstones)
            .where(eq(memoryTombstones.contentHash, contentHash))
        )[0];
  }
  async function sourceChat(text: string) {
    const { id } = await chat.createConversation(agentId);
    const message = await chat.appendOwned(agentId, {
      conversationId: id,
      role: 'user',
      origin: 'owner',
      text,
      parts: [{ type: 'text', text }],
    });
    if (!message) throw new Error('Missing source history message');
    return async () =>
      (await chat.listMessages(agentId, id, { limit: 20 }))?.messages.find(
        (row) => row.id === message.id,
      );
  }

  async function queue(
    text: string,
    tool: string,
    args: object,
    clientOperationId: string = randomUUID(),
  ) {
    const { id: conversationId } = await chat.createConversation(agentId);
    const router = scriptedRouter(tool, args);
    const response = await handleChatTurn(
      new Request('https://assistant.example/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          conversationId,
          clientOperationId,
          messages: [{ id: randomUUID(), role: 'user', parts: [{ type: 'text', text }] }],
        }),
      }),
      { config, router, chat, persistence, ...(!store ? { db: deps.db } : {}) },
    );
    const body = await response.text();
    expect(response.status, body).toBe(200);
    const taskId = response.headers.get('x-async-task');
    const ownerMessageId = response.headers.get('x-owner-message-id');
    if (!taskId || !ownerMessageId) throw new Error(`Owner chat did not queue the turn: ${body}`);
    const task = await persistence.tasks.getTask(taskId);
    if (!task) throw new Error('Missing owner chat task');
    expect(chatAdmissionPayload(task)).toMatchObject({
      clientOperationId,
      triggerMessageId: ownerMessageId,
    });
    async function reply() {
      const history = await chat.listMessages(agentId, conversationId, { limit: 20 });
      return history?.messages.findLast(
        (row) =>
          row.role === 'assistant' &&
          row.taskId === taskId &&
          !(Array.isArray(row.parts) && row.parts.some((part) => part?.type === 'approval')),
      )?.text;
    }
    async function confirmation() {
      const history = await chat.listMessages(agentId, conversationId, { limit: 20 });
      const part = history?.messages
        .flatMap(
          (message) => message.parts as { type: string; approvalId?: string; summary?: string }[],
        )
        .find((part) => part.type === 'approval');
      if (!part?.approvalId) throw new Error('The owner chat did not publish a confirmation');
      return { id: part.approvalId, summary: part.summary };
    }
    return {
      taskId,
      clientOperationId,
      conversationId,
      ownerMessageId,
      confirmation,
      run: () => executeAgentTask({ ...deps, router }, taskId),
      reply,
      async receipts() {
        const rows = (await persistence.executionEvidence.taskEvidence({ agentId, taskId })).filter(
          (row) => row.toolName === tool,
        );
        return rows;
      },
      async makeDue() {
        const runAfter = new Date(0);
        if (store) await store.doc('tasks', taskId).update({ runAfter });
        else await deps.db.update(tasks).set({ runAfter }).where(eq(tasks.id, taskId));
      },
    };
  }

  async function recall(clientOperationId?: string) {
    const turn = await queue(
      RECALL,
      'memory.recall',
      { query: 'ceramic lantern glaze workshop sketchbook', limit: 10 },
      clientOperationId,
    );
    const outcome = await turn.run();
    expect(outcome.outcome, JSON.stringify(outcome)).toBe('done');
    const receipts = await turn.receipts();
    expect(receipts.length).toBeGreaterThan(0);
    return {
      taskId: turn.taskId,
      clientOperationId: turn.clientOperationId,
      conversationId: turn.conversationId,
      reply: await turn.reply(),
      receipts,
    };
  }
  return {
    store,
    deps,
    persistence,
    agentId,
    repository,
    resolve(approvalId: string, decision: 'approved' | 'denied', expectedAgentId = agentId) {
      return persistence.approvals.resolve({
        approvalId,
        decision,
        via: 'web',
        expectedAgentId,
        deferNotification: true,
      });
    },
    async changeRevision(id: string) {
      if (store) await store.doc('memories', id).update({ importance: 5 });
      else await deps.db.update(memories).set({ importance: 5 }).where(eq(memories.id, id));
    },
    save,
    readMemory,
    readTombstone,
    sourceChat,
    queue,
    recall,
    async close() {
      if (store) await disposeStore(store);
      else await deps.db.$client.end();
    },
  };
}

describe.each(['postgres', 'firestore'] as const)(
  'F1 forget saved memory through owner chat (%s)',
  (driver) => {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      'recovers one removal, preserves chat history, and excludes the deleted item from fresh saved-memory recall',
      async () => {
        if (driver === 'postgres') {
          assertAllocatedTestTarget({
            databaseUrl: process.env.DATABASE_URL,
            testDatabaseUrl: process.env.TEST_DATABASE_URL,
            token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
            kind: 'standard',
          });
        } else {
          expect(process.env.FIRESTORE_EMULATOR_HOST).toMatch(/^(?:127\.0\.0\.1|localhost):\d+$/);
        }
        const databaseCleanups: Array<() => Promise<void>> = [];
        const runtimeCleanups: Array<() => Promise<void>> = [];
        async function isolatedHousehold() {
          const database = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
          if (database) databaseCleanups.push(database.close);
          const runtime = await household(driver, database?.databaseUrl);
          runtimeCleanups.push(runtime.close);
          return runtime;
        }
        try {
          const owner = await isolatedHousehold();
          const other = await isolatedHousehold();
          expect(owner.agentId).not.toBe(other.agentId);

          const [victim, near, independent, otherCopy] = await Promise.all([
            owner.save(FORGOTTEN),
            owner.save(NEAR),
            owner.save(INDEPENDENT),
            other.save(FORGOTTEN),
          ]);
          if (!victim?.id || !near?.id || !independent?.id || !otherCopy?.id)
            throw new Error('Fixture memories were not saved');
          const victimId = victim.id;
          const history = await owner.sourceChat(`${FORGOTTEN} See the ${HISTORY_PHRASE}.`);
          const controlsBefore = {
            near: await owner.readMemory(near.id),
            independent: await owner.readMemory(independent.id),
            foreign: await other.readMemory(otherCopy.id),
            history: await history(),
          };
          const beforeRecall = await owner.recall();
          expect(beforeRecall.reply).toContain(FORGOTTEN);
          expect(beforeRecall.reply).toContain(INDEPENDENT);

          const unspecified = await owner.queue('Forget my saved memory.', 'memory.forget', {
            selector: SELECTOR,
          });
          await unspecified.run();
          expect(await unspecified.receipts()).toEqual([]);
          expect(await unspecified.reply()).toMatch(/which saved memory/i);

          const ambiguous = await owner.queue(
            'Forget my saved memory about "ceramic lantern glaze".',
            'memory.forget',
            { selector: 'ceramic lantern glaze' },
          );
          await ambiguous.run();
          const ambiguityReceipt = (await ambiguous.receipts())[0];
          const ambiguityReply = await ambiguous.reply();
          expect(ambiguityReceipt?.result).toMatchObject({
            ok: false,
            outcome: 'ambiguous_memory',
          });
          expect(ambiguityReply).toMatch(/more than one saved memory/i);
          expect(await owner.readMemory(victim.id)).toMatchObject({ content: FORGOTTEN });
          expect(await owner.readMemory(near.id)).toEqual(controlsBefore.near);
          expect(await owner.readTombstone(victim.contentHash)).toBeUndefined();

          const mismatch = await owner.queue(REQUEST, 'memory.forget', { selector: 'gray border' });
          await mismatch.run();
          const mismatchReceipt = (await mismatch.receipts())[0];
          expect(mismatchReceipt).toBeUndefined();
          await expect(mismatch.confirmation()).rejects.toThrow(/confirmation/);
          expect(await owner.readMemory(victim.id)).toMatchObject({ content: FORGOTTEN });
          expect(await owner.readMemory(near.id)).toEqual(controlsBefore.near);

          async function requestConfirmation() {
            const turn = await owner.queue(REQUEST, 'memory.forget', { selector: SELECTOR });
            expect((await turn.run()).outcome).toBe('parked');
            const confirmation = await turn.confirmation();
            expect(confirmation.summary).toContain('cobalt stripe');
            expect(await owner.readMemory(victimId)).toMatchObject({ content: FORGOTTEN });
            expect(await owner.readTombstone(victim.contentHash)).toBeUndefined();
            return { turn, confirmation };
          }

          const declined = await requestConfirmation();
          expect((await owner.resolve(declined.confirmation.id, 'denied')).ok).toBe(true);
          await declined.turn.makeDue();
          expect((await declined.turn.run()).outcome).toBe('done');
          const denialReceipt = (await declined.turn.receipts())[0];
          expect(denialReceipt?.status).toBe('denied');
          expect(await owner.readMemory(victim.id)).toMatchObject({ content: FORGOTTEN });

          const stale = await requestConfirmation();
          await owner.changeRevision(victim.id);
          expect((await owner.resolve(stale.confirmation.id, 'approved')).ok).toBe(true);
          await stale.turn.makeDue();
          expect((await stale.turn.run()).outcome).toBe('done');
          const staleReceipt = (await stale.turn.receipts())[0];
          expect(staleReceipt?.result).toMatchObject({ ok: false, outcome: 'stale_target' });
          expect(await owner.readMemory(victim.id)).toMatchObject({ content: FORGOTTEN });
          expect(await owner.readTombstone(victim.contentHash)).toBeUndefined();

          const { turn: forget, confirmation } = await requestConfirmation();
          expect((await owner.resolve(confirmation.id, 'approved', other.agentId)).ok).toBe(false);
          expect((await other.resolve(confirmation.id, 'approved')).ok).toBe(false);
          expect((await owner.resolve(confirmation.id, 'approved')).ok).toBe(true);
          await forget.makeDue();
          const load = owner.persistence.toolExecution.load.bind(owner.persistence.toolExecution);
          let rejectedReplays = 0;
          const interruption = vi
            .spyOn(owner.persistence.toolExecution, 'load')
            .mockImplementation(async (...args) => {
              const loaded = await load(...args);
              if (loaded?.task.id !== forget.taskId || loaded.toolCall.status !== 'succeeded')
                return loaded;
              if (!loaded.task.leaseToken) throw new Error('Missing current owner lease');
              const operation = {
                taskId: forget.taskId,
                taskLeaseToken: loaded.task.leaseToken,
                dbToolCallId: loaded.toolCall.id,
                modelToolCallId: `${forget.taskId}-memory-forget`,
              };
              const binding = (loaded.toolCall.args as { _approvedNote?: unknown })._approvedNote;
              if (!isMemoryForgetChatBinding(binding))
                throw new Error('Missing approved note binding');
              await expect(
                other.repository.forgetByChat(
                  { agentId: other.agentId, selector: SELECTOR, binding },
                  operation,
                ),
              ).rejects.toThrow(/owner/);
              await expect(
                owner.repository.forgetByChat(
                  { agentId: other.agentId, selector: SELECTOR, binding },
                  operation,
                ),
              ).rejects.toThrow(/owner/);
              rejectedReplays += 2;
              throw new Error('synthetic stop after memory commit');
            });
          try {
            expect(await forget.run()).toMatchObject({
              outcome: 'failed',
              detail: expect.stringContaining('synthetic stop after memory commit'),
            });
          } finally {
            interruption.mockRestore();
          }
          expect(rejectedReplays).toBe(2);
          expect(await forget.reply()).toBeUndefined();
          const committed = (await forget.receipts())[0];
          expect(committed).toMatchObject({
            status: 'succeeded',
            result: {
              ok: true,
              outcome: 'forgotten',
              memoryId: victim.id,
              operationId: `${forget.taskId}-memory-forget`,
            },
            args: {
              _approvedNote: {
                agentId: owner.agentId,
                memoryId: victim.id,
                contentHash: victim.contentHash,
                expectedVersion: expect.any(String),
              },
            },
          });
          expect(await owner.readMemory(victim.id)).toBeUndefined();
          const tombstone = await owner.readTombstone(victim.contentHash);
          expect(tombstone).toMatchObject({
            contentHash: victim.contentHash,
            reason: 'owner_forget',
          });
          const graphDeletion = owner.store
            ? (await owner.store.doc('graphDeletionIntents', victim.id).get()).data()
            : undefined;
          if (owner.store) {
            expect(graphDeletion).toMatchObject({
              agentId: owner.agentId,
              memoryId: victim.id,
              contentHash: victim.contentHash,
              reason: 'owner_forget',
            });
            expect(
              (await owner.store.doc('memoryContentHashes', victim.contentHash).get()).exists,
            ).toBe(false);
          }

          await forget.makeDue();
          expect((await forget.run()).outcome).toBe('done');
          const resumed = await forget.receipts();
          expect(resumed).toEqual([committed]);
          const reply = await forget.reply();
          expect(reply).toBe(
            'I removed that item from saved Memory. Your past chats are still available in history.',
          );
          expect(await owner.readTombstone(victim.contentHash)).toEqual(tombstone);
          const resave = await owner.save(FORGOTTEN);
          expect(resave).toMatchObject({ saved: false, tombstoned: true });

          const afterRecall = await owner.recall();
          expect(afterRecall.conversationId).not.toBe(forget.conversationId);
          expect(afterRecall.reply).not.toContain('cobalt stripe');
          expect(afterRecall.reply).toContain(NEAR);
          expect(afterRecall.reply).toContain(INDEPENDENT);
          const recalledIds = afterRecall.receipts.flatMap(
            (row) =>
              (row.result as { memories?: { id: string }[] } | null)?.memories?.map(
                ({ id }) => id,
              ) ?? [],
          );
          expect(recalledIds).toContain(near.id);
          expect(recalledIds).toContain(independent.id);
          expect(recalledIds).not.toContain(victim.id);

          const foreignRecall = await other.recall(forget.clientOperationId);
          expect(foreignRecall.taskId).not.toBe(forget.taskId);
          expect(foreignRecall.reply).toContain(FORGOTTEN);
          expect(await other.readTombstone(victim.contentHash)).toBeUndefined();
          const historyTurn = await owner.queue(
            `What did I say about the ${HISTORY_PHRASE} in earlier conversations?`,
            'conversations.search',
            { query: HISTORY_PHRASE, limit: 5, mode: 'text' },
          );
          const historyResult = await historyTurn.run();
          expect(historyTurn.conversationId).not.toBe(forget.conversationId);
          const historyReceipts = await historyTurn.receipts();
          expect(historyReceipts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                status: 'succeeded',
                result: expect.objectContaining({
                  matches: expect.arrayContaining([
                    expect.objectContaining({
                      messageId: controlsBefore.history?.id,
                      text: controlsBefore.history?.text,
                    }),
                  ]),
                }),
              }),
            ]),
          );
          expect(historyResult.outcome, JSON.stringify(historyResult)).toBe('done');
          expect(await historyTurn.reply()).toContain(HISTORY_PHRASE);
          const controlsAfter = {
            near: await owner.readMemory(near.id),
            independent: await owner.readMemory(independent.id),
            foreign: await other.readMemory(otherCopy.id),
            history: await history(),
          };
          expect(controlsAfter).toEqual(controlsBefore);
          console.info(
            'F1_MEMORY_FORGET_EVIDENCE',
            JSON.stringify({
              driver,
              owners: { primary: owner.agentId, secondary: other.agentId },
              victim,
              beforeRecall,
              ambiguous: { receipt: ambiguityReceipt, reply: ambiguityReply },
              mismatchReceipt,
              denialReceipt,
              staleReceipt,
              confirmation,
              historicalRead: { receipts: historyReceipts, reply: await historyTurn.reply() },
              removal: {
                taskId: forget.taskId,
                clientOperationId: forget.clientOperationId,
                committed,
                resumed,
                reply,
                rejectedReplays,
                tombstone,
                graphDeletion,
                resave,
              },
              afterRecall,
              foreignRecall,
              controlsBefore,
              controlsAfter,
            }),
          );
        } finally {
          try {
            await Promise.all(runtimeCleanups.map((close) => close()));
          } finally {
            await Promise.all(databaseCleanups.map((close) => close()));
            resetConfigForTest();
          }
        }
      },
      90_000,
    );
  },
);
