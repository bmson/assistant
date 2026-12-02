import { randomUUID } from 'node:crypto';
import { handleChatTurn } from '@assistant/application';
import { getChatUpdates } from '@assistant/application/chat';
import { loadConfig } from '@assistant/config';
import { executeTask, type ModelRouter } from '@assistant/core';
import {
  createDb,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  type Db,
} from '@assistant/db';
import { assertAllocatedTestTarget } from '@assistant/db/test-target';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
} from '@assistant/firestore';
import { noopOwnerNotifier, watchesModule } from '@assistant/modules';
import { ToolDispatcher, ToolRegistry } from '@assistant/tools';
import { LocalWorkspaceStore } from '@assistant/tools/workspace';
import { expect, it } from 'vitest';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';

const fixedClock = () => new Date('2026-11-19T17:00:00.000Z');
const timezone = 'America/Los_Angeles';
const SPACE = { provider: 'synthetic', model: 'f2', dimensions: 1536, revision: '1' };
const MODEL = { ok: true, modelId: 'synthetic/f2', degraded: false };
const postgresUrl = process.env.DATABASE_URL;
assertAllocatedTestTarget({
  databaseUrl: postgresUrl,
  testDatabaseUrl: process.env.TEST_DATABASE_URL,
  token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
  kind: 'standard',
});
if (!postgresUrl) throw new Error('F2 needs the allocator-owned database');

const topic = 'library book sale';
type ToolCall = { name: string; input: Record<string, unknown> };
type Watch = {
  watchId?: string;
  topic?: string;
  name?: string;
  expiresAt?: string;
  status?: string;
  cancelled?: boolean;
  reason?: string;
};

function scriptedRouter(call?: ToolCall) {
  let attempted = false;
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
    object: async (role: string) => ({
      ...MODEL,
      object:
        role === 'plan'
          ? {
              action: 'workflow',
              reasoning: '',
              steps: ['Resolve the owner watch request.'],
              missingInfo: [],
            }
          : { needsAction: true, trivial: false, decision: 'publish', reasons: [] },
    }),
    embeddingSpace: async () => SPACE,
    embed: async (values: string[]) => values.map(() => new Array(SPACE.dimensions).fill(1)),
    async step(
      _role: string,
      context: {
        tools: Record<string, unknown>;
        messages: {
          content:
            | string
            | {
                type: string;
                toolName?: string;
                output?: { value?: Watch & { watches?: Watch[] } };
              }[];
        }[];
      },
    ) {
      if (!call) throw new Error('A missing source should clarify before any tool step');
      if (!attempted) {
        attempted = true;
        expect(context.tools).toHaveProperty([call.name]);
        return {
          ...MODEL,
          text: '',
          finishReason: 'tool-calls',
          toolCalls: [{ toolCallId: 'f2-topic-watch', toolName: call.name, input: call.input }],
        };
      }
      const receipt = context.messages
        .flatMap(({ content }) => (typeof content === 'string' ? [] : content))
        .findLast((part) => part.type === 'tool-result' && part.toolName === call.name)
        ?.output?.value;
      const text = receipt?.watches
        ? receipt.watches
            .map((watch) => `${watch.name} (${watch.watchId}) is ${watch.status}.`)
            .join('\n')
        : receipt?.cancelled
          ? `I cancelled the ${receipt.name} watch. Watch ID ${receipt.watchId}.`
          : receipt?.reason === 'ambiguous'
            ? 'I cancelled the library watch.'
            : receipt?.status === 'active'
              ? `Your inbox watch for “${receipt.topic}” is active until ${receipt.expiresAt}. Watch ID ${receipt.watchId}.`
              : 'The watch change could not be confirmed.';
      return { ...MODEL, text, toolCalls: [], finishReason: 'stop' };
    },
  } as unknown as ModelRouter;
}

it('creates, delivers, lists and cancels the owner inbox topic watch', async () => {
  const firestore = process.env.FIRESTORE_EMULATOR_HOST ? emulatorStore() : undefined;
  const pg = firestore ? undefined : createDb(postgresUrl);
  const db =
    pg ??
    (new Proxy(
      {},
      {
        get: (_target, property) => {
          throw new Error(`Unexpected PostgreSQL access: ${String(property)}`);
        },
      },
    ) as Db);
  try {
    const agentId = firestore
      ? randomUUID()
      : (await createPostgresApplicationChatPersistence(db).resolveAgent()).id;
    if (firestore) {
      await firestore.doc('agents', agentId).set({
        id: agentId,
        name: 'Synthetic F2 owner',
        email: 'owner@example.test',
        timezone,
        createdAt: fixedClock(),
        updatedAt: fixedClock(),
      });
      await seedBudget(firestore);
    }
    const chat = firestore
      ? new FirestoreApplicationChatPersistence(firestore, agentId)
      : createPostgresApplicationChatPersistence(db);
    const persistence = firestore
      ? createFirestoreExecutionPersistence(firestore, agentId, SPACE)
      : createPostgresExecutionPersistence(db);
    const config = loadConfig({
      NODE_ENV: 'test',
      PERSISTENCE_DRIVER: persistence.driver,
      ...(firestore
        ? {
            FIRESTORE_AGENT_ID: agentId,
            ASSISTANT_WORKSPACE_ID: firestore.installationId,
            FIRESTORE_EMBEDDING_SPACE: JSON.stringify(SPACE),
          }
        : {}),
      OPENROUTER_API_KEY: 'synthetic-not-a-real-key',
      QUEUE_DRIVER: 'local',
      CHAT_RECALL_ENABLED: 'false',
      GRAPH_RAG_ENABLED: 'false',
    });

    const registry = new ToolRegistry();
    const workspace = new LocalWorkspaceStore('/tmp');
    const router = scriptedRouter();
    const hooks = watchesModule.create({
      registry,
      persistence,
      config,
      db,
      workspace,
      router,
      repoRoot: '.',
      workspacePrefix: 'synthetic-watch',
      workspaceRoot: '/tmp',
    }).hooks;
    const dispatcher = new ToolDispatcher(
      db,
      registry,
      persistence.toolExecution,
      persistence.costs,
      persistence.approvals,
      persistence.approvalPolicies,
    );

    const observe = hooks?.emailObservers?.[0];
    if (!observe) throw new Error('The watches module did not register its email observer');
    const services = {
      config,
      db,
      router,
      registry,
      dispatcher,
      workspace,
      persistence,
      ownerNotifier: noopOwnerNotifier,
      emailObservers: [],
      durableEmailObservers: [],
    };
    const turn = async (requestText: string, call?: ToolCall, replay = false, replyTo?: string) => {
      const router = scriptedRouter(call);
      const conversationId = replyTo ?? (await chat.createConversation(agentId)).id;
      const clientOperationId = randomUUID();
      const body = JSON.stringify({
        conversationId,
        clientOperationId,
        messages: [
          { id: randomUUID(), role: 'user', parts: [{ type: 'text', text: requestText }] },
        ],
      });
      const admit = () =>
        handleChatTurn(
          new Request('http://assistant.local/api/chat', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
          }),
          { config, chat, persistence, router },
        );
      const response = await admit();
      const taskId = response.headers.get('x-async-task');
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('data-task-accepted');
      if (!taskId) throw new Error('Owner chat did not admit a task');
      let retryTaskId: string | null = null;
      if (replay) {
        const retry = await admit();
        retryTaskId = retry.headers.get('x-async-task');
        expect(retryTaskId).toBe(taskId);
        await retry.text();
      }
      const outcome = await executeTask({ db, persistence, router, dispatcher }, taskId);
      const ledger = await persistence.executionEvidence.taskEvidence({ agentId, taskId });
      let completedRetryTaskId: string | null = null;
      if (replay) {
        const retry = await admit();
        completedRetryTaskId = retry.headers.get('x-async-task');
        expect(completedRetryTaskId).toBe(taskId);
        await retry.text();
        expect(await persistence.executionEvidence.taskEvidence({ agentId, taskId })).toEqual(
          ledger,
        );
      }
      const update = await getChatUpdates(chat, { conversationId, taskId });
      const history = await chat.listMessages(agentId, conversationId, { limit: 50 });
      const replyIds = new Set(
        history?.messages
          .filter((message) => message.role === 'assistant' && message.taskId === taskId)
          .map((message) => message.id),
      );
      const replies = update?.messages.filter((message) => replyIds.has(message.id)) ?? [];
      const published = replies
        .flatMap((message) =>
          message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
        )
        .join('\n');
      return {
        requestText,
        taskId,
        retryTaskId,
        completedRetryTaskId,
        conversationId,
        outcome,
        ledger,
        published,
        replyCount: replies.length,
      };
    };

    const create = (phrase: string) => ({
      name: 'watch.create',
      input: { mode: 'topic', topic: phrase, name: phrase },
    });
    const list = { name: 'watch.list', input: {} };
    const cancel = (name: string) => ({ name: 'watch.cancel', input: { query: name } });
    const read = () => persistence.watches.list(agentId);
    const missing = await turn('Watch for the library book sale.');
    expect(missing.published).toContain('Where should I watch');
    expect(missing.ledger).toEqual([]);
    expect(await read()).toEqual([]);

    const rejected = await turn(
      'Let me know when an email about the library book sale arrives.',
      create('garden show'),
    );
    expect(rejected.ledger[0]?.status).toBe('failed');
    expect(await read()).toEqual([]);
    const opened = await turn(
      'Let me know when an email about the library book sale arrives.',
      create(topic),
      true,
    );
    const [saved] = await read();
    if (!saved) throw new Error(`Expected one stored topic watch: ${JSON.stringify(opened)}`);
    expect(await read()).toHaveLength(1);
    expect(saved).toMatchObject({
      agentId,
      conversationId: opened.conversationId,
      kind: 'email',
      match: { mode: 'topic', topic },
      status: 'active',
      tier: 'notify',
    });
    expect(opened.outcome.outcome).toBe('done');
    expect(opened.replyCount).toBe(1);
    expect(opened.published).toContain(saved.id);
    expect(opened.published).toContain(saved.expiresAt.toISOString());
    expect(opened.ledger).toHaveLength(1);
    expect(opened.ledger[0]?.result).toMatchObject({
      watchId: saved.id,
      conversationId: opened.conversationId,
      mode: 'topic',
    });
    const active = await turn('What watches are active?', list);
    expect(active.conversationId).not.toBe(opened.conversationId);
    expect(active.ledger[0]?.result).toMatchObject({
      watches: [
        { watchId: saved.id, topic, status: 'active', conversationId: opened.conversationId },
      ],
    });
    expect(active.published).toContain(saved.id);

    const from = 'library@example.test';
    const messageId = randomUUID();
    const noticeId = `watch-fire:${saved.id}:${messageId}`;
    const notices = async () =>
      (await chat.listMessages(agentId, opened.conversationId, { limit: 50 }))?.messages.filter(
        (message) => message.channelMessageId?.startsWith(`watch-fire:${saved.id}:`),
      ) ?? [];
    const inbound = (id: string, subject: string, body: string, authenticated = true) =>
      observe(services, { agentId, messageId: id, from, subject, body, authenticated });
    await inbound(randomUUID(), 'New opening hours', 'The front desk opens at ten.');
    await inbound(randomUUID(), 'Library book sale', 'This source failed authentication.', false);
    expect(await notices()).toEqual([]);
    expect((await read()).find((row) => row.id === saved.id)?.fireCount).toBe(0);
    await inbound(messageId, 'Community update', 'Our LIBRARY BOOK SALE takes place Saturday.');
    const firstNotice = await notices();
    expect(firstNotice).toHaveLength(1);
    expect(firstNotice[0]).toMatchObject({ channelMessageId: noticeId });
    await inbound(messageId, 'Community update', 'Our LIBRARY BOOK SALE takes place Saturday.');
    expect(await notices()).toEqual(firstNotice);
    expect((await read()).find((row) => row.id === saved.id)?.fireCount).toBe(1);
    expect(
      (await chat.listMessages(agentId, active.conversationId, { limit: 50 }))?.messages.some(
        (message) => message.channelMessageId === noticeId,
      ),
    ).toBe(false);

    const otherTopic = 'library craft fair';
    await turn('Watch my inbox for library craft fair.', create(otherTopic));
    const beforeAmbiguous = await read();
    expect(beforeAmbiguous).toHaveLength(2);
    const ambiguous = await turn('Cancel the library watch.', cancel('library'));
    expect(ambiguous.ledger[0]?.result).toMatchObject({ cancelled: false, reason: 'ambiguous' });
    expect(ambiguous.published).toContain('Which watch should I cancel?');
    expect(await read()).toEqual(beforeAmbiguous);

    const stopped = await turn('Cancel the library book sale watch.', cancel(topic), true);
    expect(stopped.ledger[0]?.result).toMatchObject({
      watchId: saved.id,
      cancelled: true,
      status: 'cancelled',
    });
    expect(stopped.published).toContain(saved.id);
    const cancelledRow = (await read()).find((row) => row.id === saved.id);
    expect(cancelledRow).toMatchObject({ id: saved.id, status: 'cancelled', fireCount: 1 });
    const fresh = await turn('Which watches do I have?', list);
    expect(fresh.ledger[0]?.result).toMatchObject({
      watches: expect.arrayContaining([
        expect.objectContaining({ watchId: saved.id, status: 'cancelled', topic }),
        expect.objectContaining({ topic: otherTopic, status: 'active' }),
      ]),
    });
    expect(fresh.published).toContain('cancelled');
    await inbound(randomUUID(), 'Library book sale', 'Another authenticated matching message.');
    const finalNotices = await notices();
    expect(finalNotices).toEqual(firstNotice);
    expect((await read()).find((row) => row.id === saved.id)).toEqual(cancelledRow);

    console.log(
      'F2_TOPIC_WATCH_EVIDENCE',
      JSON.stringify({
        revision: process.env.F2_REVISION,
        store: persistence.driver,
        missing,
        rejected,
        opened,
        saved,
        active,
        firstNotice,
        ambiguous,
        stopped,
        cancelledRow,
        fresh,
        finalNotices,
      }),
    );
  } finally {
    if (firestore) await disposeStore(firestore);
    if (pg) await pg.$client.end();
  }
}, 45_000);
