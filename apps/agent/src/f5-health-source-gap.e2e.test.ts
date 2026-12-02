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
import { ToolDispatcher, ToolRegistry } from '@assistant/tools';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const sleepQuestion = 'What time did I wake up, and how did I sleep?';
const sleepReply =
  'I don’t have access to your sleep data, so I can’t tell when you woke up or how you slept.';
const activityQuestion = 'How many steps did I take yesterday, and how was my heart rate?';
const deliveryReply = 'The parcel is due Thursday.';

describe('F5 ordinary chat and settled transcripts', () => {
  let db: Db;
  let chat: ReturnType<typeof createPostgresApplicationChatPersistence>;
  let persistence: ReturnType<typeof createPostgresExecutionPersistence>;
  let ownerId: string;
  let config: ReturnType<typeof loadConfig>;
  const previousQueueDriver = process.env.QUEUE_DRIVER;
  const classify = vi.fn(async () => ({ ok: true, object: { needsAction: false } }));
  const stream = vi.fn(
    async (
      _role: string,
      options: {
        messages: unknown;
        onComplete: (text: string) => Promise<void>;
      },
    ) => {
      expect(JSON.stringify(options.messages)).toContain('I woke at 6:42');
      const draft = 'You woke up at 6:42. I don’t know how you slept.';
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
    embeddingSpace: async () => ({
      provider: 'fixture',
      model: 'inert',
      dimensions: 1536,
      revision: '1',
    }),
    embed: async (values: string[]) => values.map(() => Array(1536).fill(0)),
    step: async () => ({ ok: true, text: deliveryReply, toolCalls: [], finishReason: 'stop' }),
  } as unknown as ModelRouter;

  beforeAll(async () => {
    const databaseUrl = process.env.DATABASE_URL;
    assertAllocatedTestTarget({
      databaseUrl,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
      kind: 'standard',
    });
    if (!databaseUrl) throw new Error('Missing allocated test database');
    process.env.QUEUE_DRIVER = 'local';
    resetQueueNotifierForTest();
    db = createDb(databaseUrl);
    chat = createPostgresApplicationChatPersistence(db);
    persistence = createPostgresExecutionPersistence(db);
    ownerId = (await chat.resolveAgent()).id;
    config = loadConfig({
      NODE_ENV: 'test',
      PERSISTENCE_DRIVER: 'postgres',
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
      db,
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
    const result = await executeTask({ db, persistence, dispatcher, router }, third.taskId);
    expect(result.outcome, JSON.stringify(result)).toBe('done');
    expect(search).toHaveBeenCalled();
    await expectSavedReply(conversation.id, third, inboxQuestion, deliveryReply);
  });

  it('saves separate plain replies to two Talk transcripts on the mobile route', async () => {
    const conversation = await chat.createConversation(ownerId);
    const first = await submit(conversation.id, activityQuestion, true);
    await expectSavedReply(
      conversation.id,
      first,
      activityQuestion,
      'I don’t have access to yesterday’s step count or heart-rate data.',
    );
    const followUp = 'And today?';
    const second = await submit(conversation.id, followUp, true);
    await expectSavedReply(
      conversation.id,
      second,
      followUp,
      'I don’t have access to today’s step count or heart-rate data.',
    );
    expect(first.taskId).not.toBe(second.taskId);
    for (const { taskId } of [first, second]) {
      if (!taskId) throw new Error('Talk request did not return a task');
      expect((await persistence.tasks.getTask(taskId))?.trigger).toMatchObject({
        payload: { spoken: true },
      });
    }
  });

  it('leaves a lookup with a possible custom source on ordinary routing', async () => {
    const conversation = await chat.createConversation(ownerId);
    const [connection] = await db
      .insert(mcpConnections)
      .values({
        agentId: ownerId,
        name: 'Fictional tracker',
        endpoint: 'https://tracker.example.test/mcp',
        enabled: true,
        status: 'ready',
      })
      .returning({ id: mcpConnections.id });
    if (!connection) throw new Error('Unable to seed the inert tracker connection');
    try {
      classify.mockResolvedValueOnce({ ok: true, object: { needsAction: true } });
      const admission = await submit(conversation.id, sleepQuestion);
      if (!admission.taskId) throw new Error('Lookup did not return a task');
      expect((await persistence.tasks.getTask(admission.taskId))?.status).toBe('pending');
      const rows = await chat.listMessages(ownerId, conversation.id, { limit: 20 });
      expect(rows?.messages.map((message) => message.role)).toEqual(['user']);
    } finally {
      await db.delete(mcpConnections).where(eq(mcpConnections.id, connection.id));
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
});
