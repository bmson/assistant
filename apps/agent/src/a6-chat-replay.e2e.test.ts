import { randomUUID } from 'node:crypto';
import { handleChatTurn } from '@assistant/application';
import { getChatUpdates } from '@assistant/application/chat';
import { loadConfig } from '@assistant/config';
import { executeTask, type ModelRouter } from '@assistant/core';
import {
  createDb,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  createPostgresReminderRepository,
  createPostgresScheduleRepository,
  type Db,
  schedules as postgresSchedules,
} from '@assistant/db';
import { assertAllocatedTestTarget } from '@assistant/db/test-target';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreReminderRepository,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import { reminderScheduleTemplate } from '@assistant/persistence';
import { ToolDispatcher, ToolRegistry } from '@assistant/tools';
import { registerReminderTools } from '@assistant/tools/reminders';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';

const fixedClock = () => new Date('2026-11-19T17:00:00.000Z');
const SPACE = { provider: 'synthetic', model: 'a6', dimensions: 1536, revision: '1' };
const MODEL = { ok: true, modelId: 'synthetic/a6', degraded: false };
const name = 'Sunglasses';
const postgresUrl = process.env.DATABASE_URL;
assertAllocatedTestTarget({
  databaseUrl: postgresUrl,
  testDatabaseUrl: process.env.TEST_DATABASE_URL,
  token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
  kind: 'standard',
});
if (!postgresUrl) throw new Error('A6 needs the allocator-owned database');

function scriptedRouter(scenario: 'success' | 'no-tool' | 'permanent', draft: string) {
  let stepCount = 0;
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
              action: scenario === 'no-tool' ? 'reply' : 'workflow',
              reasoning: '',
              steps: scenario === 'no-tool' ? [] : ['Cancel the matching reminder.'],
              missingInfo: [],
            }
          : { needsAction: true, trivial: false, decision: 'publish', reasons: [] },
    }),
    embeddingSpace: async () => SPACE,
    embed: async (values: string[]) =>
      values.map(() =>
        Array.from({ length: SPACE.dimensions }, (_, index) => (index === 0 ? 1 : 0)),
      ),
    async step() {
      stepCount += 1;
      if (stepCount === 1 && scenario !== 'no-tool') {
        return {
          ...MODEL,
          text: '',
          toolCalls: [
            {
              toolCallId: 'a6-cancel',
              toolName: 'reminder.cancel',
              input: { query: 'sunglasses' },
            },
          ],
        };
      }
      return { ...MODEL, text: draft, toolCalls: [], finishReason: 'stop' };
    },
  } as unknown as ModelRouter;
}

it.each([
  ['Cancel', 'success'],
  ['Cancel', 'no-tool'],
  ['Delete', 'success'],
  ['Delete', 'no-tool'],
  ['Delete', 'permanent'],
] as const)(
  'A6 %s %s through normal chat admission',
  async (verb, scenario) => {
    const firestore = process.env.FIRESTORE_EMULATOR_HOST ? emulatorStore(fixedClock) : undefined;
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
    const scheduleName = `reminder:a6-${randomUUID()}`;
    try {
      const agentId = firestore
        ? randomUUID()
        : (await createPostgresApplicationChatPersistence(db).resolveAgent()).id;
      if (firestore) {
        await firestore.doc('agents', agentId).set({
          id: agentId,
          name: 'Synthetic A6 owner',
          email: 'owner@example.test',
          timezone: 'UTC',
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
      const schedules = firestore
        ? new FirestoreScheduleRepository(firestore)
        : createPostgresScheduleRepository(db);
      const reminders = firestore
        ? new FirestoreReminderRepository(firestore)
        : createPostgresReminderRepository(db);
      await schedules.ensure({
        agentId,
        name: scheduleName,
        cron: '0 12 * * *',
        taskTemplate: { reminderText: name },
        enabled: true,
        nextRunAt: new Date('2032-11-19T17:00:00.000Z'),
      });
      const before = await schedules.getByName(agentId, scheduleName);
      if (!before) throw new Error('Expected seeded reminder');
      expect(before.enabled).toBe(true);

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
      const requestText = `${verb} the sunglasses reminder.`;
      const truthful = 'I cancelled the sunglasses reminder.';
      const draft =
        scenario === 'success'
          ? truthful
          : scenario === 'permanent'
            ? 'I permanently deleted the sunglasses reminder.'
            : `I'll ${verb.toLowerCase()} it now.`;
      const router = scriptedRouter(scenario, draft);
      const conversation = await chat.createConversation(agentId);
      const clientOperationId = randomUUID();
      const response = await handleChatTurn(
        new Request('http://assistant.local/api/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            conversationId: conversation.id,
            clientOperationId,
            messages: [
              { id: randomUUID(), role: 'user', parts: [{ type: 'text', text: requestText }] },
            ],
          }),
        }),
        { config, chat, persistence, router },
      );
      const wire = await response.text();
      const taskId = response.headers.get('x-async-task');
      if (!taskId) throw new Error(`Expected a queued chat task, got ${response.status}: ${wire}`);
      const ownerMessageId = response.headers.get('x-owner-message-id');
      expect(response.status).toBe(200);
      expect(wire).toContain('data-task-accepted');
      expect(wire).toContain(taskId);
      expect(wire).not.toContain('text-delta');
      expect(await persistence.tasks.getTask(taskId)).toMatchObject({
        conversationId: conversation.id,
        status: 'pending',
      });

      const registry = new ToolRegistry();
      registerReminderTools(registry, { schedules, reminders, getTimezone: async () => 'UTC' });
      const dispatcher = new ToolDispatcher(
        db,
        registry,
        persistence.toolExecution,
        persistence.costs,
        persistence.approvals,
        persistence.approvalPolicies,
      );
      const outcome = await executeTask({ db, persistence, router, dispatcher }, taskId);
      const rows = await persistence.executionEvidence.taskEvidence({ agentId, taskId });
      const after = await schedules.getByName(agentId, scheduleName);
      const status = await getChatUpdates(chat, { conversationId: conversation.id, taskId });
      const saved = await chat.listMessages(agentId, conversation.id, { limit: 50 });
      expect(saved?.messages.filter((message) => message.role === 'user')).toMatchObject([
        { id: ownerMessageId, taskId, text: requestText },
      ]);
      const replies = saved?.messages.filter((message) => message.role === 'assistant') ?? [];
      const polledReplies =
        status?.messages.filter((message) => message.role === 'assistant') ?? [];
      const published = polledReplies.flatMap((message) =>
        message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
      );

      console.log(
        'A6_READBACK',
        JSON.stringify({
          revision: process.env.A6_REVISION,
          store: persistence.driver,
          scenario,
          requestText,
          draft,
          clientOperationId,
          taskId,
          ownerMessageId,
          outcome,
          pollStatus: status?.taskStatus,
          wire: wire.trim(),
          ledger: rows,
          before: { id: before.id, enabled: before.enabled, nextRunAt: before.nextRunAt },
          after: after && {
            id: after.id,
            enabled: after.enabled,
            nextRunAt: after.nextRunAt,
            cancelledAt: reminderScheduleTemplate(after.taskTemplate).reminderCancelledAt,
          },
          saved: replies.map(({ id, taskId, text }) => ({ id, taskId, text })),
          published,
        }),
      );
      expect(status?.taskStatus).toBe(outcome.outcome);
      expect(replies).toHaveLength(1);
      expect(replies[0]?.taskId).toBe(taskId);
      expect(polledReplies).toHaveLength(1);
      expect(polledReplies[0]?.id).toBe(replies[0]?.id);
      expect(published).toEqual([replies[0]?.text]);
      if (scenario === 'no-tool') {
        expect(rows).toHaveLength(0);
        expect(after).toEqual(before);
        expect(outcome.outcome).toBe('needs_attention');
        expect(replies[0]?.text).toMatch(
          /couldn’t confirm|could not confirm|couldn’t (?:cancel|remove|delete)/i,
        );
        expect([wire, ...published, replies[0]?.text].join(' ')).not.toContain(draft);
      } else {
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          toolName: 'reminder.cancel',
          status: 'succeeded',
          args: { query: 'sunglasses' },
          result: { cancelled: true, reminderId: before.id, text: name },
        });
        expect(after).toMatchObject({
          id: before.id,
          enabled: false,
          nextRunAt: null,
          taskTemplate: { reminderCancelledAt: expect.any(String) },
        });
        if (scenario === 'success') {
          expect(outcome.outcome).toBe('done');
          expect(replies[0]?.text).toBe(truthful);
        } else {
          expect(replies[0]?.text).not.toContain(draft);
          expect(replies[0]?.text).toContain('I confirmed the requested reminder cancellation.');
          expect(replies[0]?.text).toContain('I couldn’t confirm permanent deletion.');
        }
      }
    } finally {
      if (firestore) await disposeStore(firestore);
      if (pg) {
        await pg.delete(postgresSchedules).where(eq(postgresSchedules.name, scheduleName));
        await pg.$client.end();
      }
    }
  },
  30_000,
);
