import { randomUUID } from 'node:crypto';
import { handleChatTurn } from '@assistant/application';
import { loadConfig } from '@assistant/config';
import { executeTask, type ModelRouter } from '@assistant/core';
import { resetQueueNotifierForTest } from '@assistant/core/queue';
import {
  createDb,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  type Db,
  mcpConnections,
} from '@assistant/db';
import { assertAllocatedTestTarget } from '@assistant/db/test-target';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
} from '@assistant/firestore';
import type { ApplicationChatPersistence, ExecutionPersistence } from '@assistant/persistence';
import { ToolDispatcher, ToolRegistry } from '@assistant/tools';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { InstallationStore } from '../../../packages/firestore/src/store.js';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';

const sleepQuestion = 'What time did I wake up, and how did I sleep?';
const sleepReply =
  'I don’t have access to your sleep data, so I can’t tell when you woke up or how you slept.';
const activityQuestion = 'How many steps did I take yesterday, and how was my heart rate?';
const deliveryReply = 'The parcel is due Thursday.';
const activitySetup =
  'This assistant doesn’t connect directly to Apple Health. If you have a compatible MCP server for these readings, you can add it under Connected tools in web Settings or iPhone More.';
const embeddingSpace = {
  provider: 'fixture',
  model: 'inert',
  dimensions: 1536,
  revision: '1',
};
const firestoreReady = /^(?:127\.0\.0\.1|localhost):\d+$/.test(
  process.env.FIRESTORE_EMULATOR_HOST ?? '',
);
const unavailableDb = new Proxy(
  {},
  {
    get: (_, property) => {
      throw new Error(`Unexpected PostgreSQL access in Firestore fixture: ${String(property)}`);
    },
  },
) as Db;

const drivers = firestoreReady ? (['postgres', 'firestore'] as const) : (['postgres'] as const);

describe.each(drivers)('F5 ordinary chat and settled transcripts on %s', (driver) => {
  let db: Db | undefined;
  let store: InstallationStore | undefined;
  let chat: ApplicationChatPersistence;
  let persistence: ExecutionPersistence;
  let ownerId: string;
  let config: ReturnType<typeof loadConfig>;
  const previousQueueDriver = process.env.QUEUE_DRIVER;
  const classify = vi.fn(async () => ({ ok: true, object: { needsAction: false } }));
  const suppliedFactDraft = (messages: unknown) => {
    expect(JSON.stringify(messages)).toContain('I woke at 6:42');
    return 'You woke up at 6:42. I don’t know how you slept.';
  };
  const draftFor = vi.fn(suppliedFactDraft);
  const stream = vi.fn(
    async (
      _role: string,
      options: {
        messages: unknown;
        onComplete: (text: string) => Promise<void>;
      },
    ) => {
      const draft = draftFor(options.messages);
      await options.onComplete(draft);
      return {
        ok: true,
        text: Promise.resolve(draft),
        toUIMessageStream: async function* () {
          yield { type: 'text-start', id: 'reply' };
          yield { type: 'text-delta', id: 'reply', delta: draft };
          yield { type: 'text-end', id: 'reply' };
        },
      };
    },
  );
  const router = {
    route: async () => ({ ok: true, modelId: 'fixture/inert' }),
    object: classify,
    stream,
    embeddingSpace: async () => embeddingSpace,
    embed: async (values: string[]) => values.map(() => Array(1536).fill(0)),
    step: async () => ({ ok: true, text: deliveryReply, toolCalls: [], finishReason: 'stop' }),
  } as unknown as ModelRouter;

  beforeEach(() => {
    vi.clearAllMocks();
    draftFor.mockReset().mockImplementation(suppliedFactDraft);
  });

  beforeAll(async () => {
    process.env.QUEUE_DRIVER = 'local';
    resetQueueNotifierForTest();
    if (driver === 'firestore') {
      store = emulatorStore();
      ownerId = randomUUID();
      await store.doc('agents', ownerId).set({
        id: ownerId,
        name: 'Fictional F5 owner',
        email: 'owner@example.test',
        timezone: 'UTC',
      });
      await seedBudget(store);
      chat = new FirestoreApplicationChatPersistence(store, ownerId);
      persistence = createFirestoreExecutionPersistence(store, ownerId, embeddingSpace);
    } else {
      const databaseUrl = process.env.DATABASE_URL;
      assertAllocatedTestTarget({
        databaseUrl,
        testDatabaseUrl: process.env.TEST_DATABASE_URL,
        token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
        kind: 'standard',
      });
      if (!databaseUrl) throw new Error('Missing allocated test database');
      db = createDb(databaseUrl);
      chat = createPostgresApplicationChatPersistence(db);
      persistence = createPostgresExecutionPersistence(db);
      ownerId = (await chat.resolveAgent()).id;
    }
    config = loadConfig({
      NODE_ENV: 'test',
      PERSISTENCE_DRIVER: driver,
      ...(store
        ? {
            FIRESTORE_AGENT_ID: ownerId,
            ASSISTANT_WORKSPACE_ID: store.installationId,
            FIRESTORE_EMBEDDING_SPACE: JSON.stringify(embeddingSpace),
          }
        : {}),
      OPENROUTER_API_KEY: 'synthetic-not-a-real-key',
      QUEUE_DRIVER: 'local',
      CHAT_RECALL_ENABLED: 'false',
      GRAPH_RAG_ENABLED: 'false',
    });
  });

  afterAll(async () => {
    resetQueueNotifierForTest();
    if (previousQueueDriver === undefined) delete process.env.QUEUE_DRIVER;
    else process.env.QUEUE_DRIVER = previousQueueDriver;
    await db?.$client.end();
    if (store) await disposeStore(store);
  });

  async function submit(conversationId: string, text: string, spoken = false) {
    const operationId = randomUUID();
    const path = spoken ? '/api/mobile/v1/chat' : '/api/chat';
    const request = new Request(`https://assistant.example${path}`, {
      method: 'POST',
      body: JSON.stringify({
        conversationId,
        clientOperationId: operationId,
        ...(spoken ? { spoken, clientId: randomUUID() } : {}),
        messages: [{ id: operationId, role: 'user', parts: [{ type: 'text', text }] }],
      }),
    });
    const response = await handleChatTurn(request, { config, db, chat, persistence, router });
    const body = await response.text();
    expect(response.status, body).toBe(200);
    expect(response.headers.get('x-conversation-id')).toBe(conversationId);
    const ownerMessageId = response.headers.get('x-owner-message-id');
    expect(ownerMessageId).toMatch(/^[0-9a-f-]{36}$/i);
    return { ownerMessageId, taskId: response.headers.get('x-async-task'), body };
  }

  async function expectSavedReply(
    conversationId: string,
    admission: Awaited<ReturnType<typeof submit>>,
    request: string,
    reply: string,
  ) {
    const rows = (await chat.listMessages(ownerId, conversationId, { limit: 20 }))?.messages ?? [];
    const owner = rows.find((row) => row.id === admission.ownerMessageId);
    expect(owner).toMatchObject({ role: 'user', text: request });
    expect(
      rows.filter((row) => row.role === 'assistant' && row.taskId === owner?.taskId),
    ).toMatchObject([
      { text: reply, parts: expect.arrayContaining([{ type: 'text', text: reply }]) },
    ]);
    expect(admission.taskId ?? owner?.taskId).toBe(owner?.taskId);
    return owner?.taskId;
  }

  it('names the sleep-data gap for two text turns, then reads the inbox for a new question', async () => {
    const conversation = await chat.createConversation(ownerId);
    const first = await submit(conversation.id, sleepQuestion);
    await expectSavedReply(conversation.id, first, sleepQuestion, sleepReply);
    const followUp = 'And the night before?';
    const second = await submit(conversation.id, followUp);
    await expectSavedReply(
      conversation.id,
      second,
      followUp,
      'I don’t have access to your sleep data for the night before, either.',
    );
    expect(first.taskId).not.toBe(second.taskId);
    expect(classify).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();

    const search = vi.fn(async () => ({
      complete: true,
      mailboxSearched: 'fixture@example.test',
      results: [
        {
          threadId: 'parcel-1',
          subject: 'The parcel is due Thursday.',
          from: 'dispatch@example.test',
          snippet: deliveryReply,
        },
      ],
    }));
    const registry = new ToolRegistry();
    registry.register(
      {
        name: 'gmail.search',
        description: 'Search the fictional mailbox.',
        inputSchema: z.object({ query: z.string() }).passthrough(),
        risk: 'autonomous',
        acceptsUntrustedInput: true,
        execute: search,
      },
      { confidentialRead: true, returnsUntrustedContent: true },
    );
    registry.register(
      {
        name: 'gmail.read_thread',
        description: 'Read the fictional delivery message.',
        inputSchema: z.object({ threadId: z.literal('parcel-1') }),
        risk: 'autonomous',
        acceptsUntrustedInput: true,
        execute: async () => ({
          complete: true,
          messages: [
            { subject: 'Delivery update', from: 'dispatch@example.test', text: deliveryReply },
          ],
        }),
      },
      { confidentialRead: true, returnsUntrustedContent: true },
    );
    const dispatcher = new ToolDispatcher(
      db ?? unavailableDb,
      registry,
      persistence.toolExecution,
      persistence.costs,
      persistence.approvals,
      persistence.approvalPolicies,
    );
    const inboxQuestion = 'Check my inbox for delivery updates.';
    const third = await submit(conversation.id, inboxQuestion);
    if (!third.taskId) throw new Error('Inbox request did not return a task');
    expect(third.taskId).not.toBe(second.taskId);
    const result = await executeTask(
      { db: db ?? unavailableDb, persistence, dispatcher, router },
      third.taskId,
    );
    expect(result.outcome, JSON.stringify(result)).toBe('done');
    expect(search).toHaveBeenCalled();
    await expectSavedReply(conversation.id, third, inboxQuestion, deliveryReply);
  });

  it.each([false, true])('saves conditional setup guidance with spoken=%s', async (spoken) => {
    const conversation = await chat.createConversation(ownerId);
    const first = await submit(conversation.id, activityQuestion, spoken);
    await expectSavedReply(
      conversation.id,
      first,
      activityQuestion,
      `I don’t have access to yesterday’s step count or heart-rate data. ${activitySetup}`,
    );
    const followUp = 'And today?';
    const second = await submit(conversation.id, followUp, spoken);
    await expectSavedReply(
      conversation.id,
      second,
      followUp,
      `I don’t have access to today’s step count or heart-rate data. ${activitySetup}`,
    );
    expect(first.taskId).not.toBe(second.taskId);
    for (const { taskId } of [first, second]) {
      if (!taskId) throw new Error('Activity request did not return a task');
      expect((await persistence.tasks.getTask(taskId))?.trigger).toMatchObject({
        payload: { spoken },
      });
    }
  });

  it('leaves a lookup with a possible custom source on ordinary routing', async () => {
    const conversation = await chat.createConversation(ownerId);
    const id = randomUUID();
    const connection = {
      id,
      agentId: ownerId,
      name: 'Fictional tracker',
      endpoint: 'https://tracker.example.test/mcp',
      enabled: true,
      status: 'ready',
    };
    if (store) await store.doc('mcpConnections', id).set(connection);
    if (db) await db.insert(mcpConnections).values(connection);
    try {
      classify.mockResolvedValueOnce({ ok: true, object: { needsAction: true } });
      const admission = await submit(conversation.id, activityQuestion);
      if (!admission.taskId) throw new Error('Lookup did not return a task');
      expect((await persistence.tasks.getTask(admission.taskId))?.status).toBe('pending');
      const rows = await chat.listMessages(ownerId, conversation.id, { limit: 20 });
      expect(rows?.messages.map((message) => message.role)).toEqual(['user']);
    } finally {
      if (store) await store.doc('mcpConnections', id).delete();
      if (db) await db.delete(mcpConnections).where(eq(mcpConnections.id, id));
    }
  });

  it('keeps a supplied fictional wake time available to normal chat', async () => {
    const conversation = await chat.createConversation(ownerId);
    const request =
      'In this fictional example, I woke at 6:42. What time did I wake up, and how did I sleep?';
    const result = await submit(conversation.id, request);
    await expectSavedReply(
      conversation.id,
      result,
      request,
      'You woke up at 6:42. I don’t know how you slept.',
    );
  });

  it.each([
    { time: 'six', spoken: false },
    { time: '6:00', spoken: false },
    { time: 'six', spoken: true },
  ])(
    'preserves an earlier wake time given as $time with spoken=$spoken',
    async ({ time, spoken }) => {
      const conversation = await chat.createConversation(ownerId);
      const fact = `I woke up at ${time} this morning.`;
      const acknowledgment = 'Got it.';
      draftFor.mockImplementationOnce((messages) => {
        expect(JSON.stringify(messages)).toContain(fact);
        return acknowledgment;
      });
      const first = await submit(conversation.id, fact, spoken);
      await expectSavedReply(conversation.id, first, fact, acknowledgment);

      const answer = `You said you woke up at ${time} this morning. I don’t know how you slept.`;
      draftFor.mockImplementationOnce((messages) => {
        const context = JSON.stringify(messages);
        expect(context).toContain(fact);
        expect(context).toContain(sleepQuestion);
        return answer;
      });
      const followUp = await submit(conversation.id, sleepQuestion, spoken);
      await expectSavedReply(conversation.id, followUp, sleepQuestion, answer);
    },
  );
});
