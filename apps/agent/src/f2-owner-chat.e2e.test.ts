import { randomUUID } from 'node:crypto';
import { handleChatTurn } from '@assistant/application';
import { getChatUpdates } from '@assistant/application/chat';
import { loadConfig, resetConfigForTest } from '@assistant/config';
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
import { installModules, remindersModule } from '@assistant/modules';
import { ToolDispatcher, ToolRegistry } from '@assistant/tools';
import { type GoogleClient, registerCalendarReadTools } from '@assistant/tools/modules/google';
import { inArray } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';

const fixedClock = () => new Date('2032-11-18T17:00:00.000Z');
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

const thanksgivingQuestion =
  'Which school days are off for Thanksgiving and when is camp covering them?';
const shippingQuestion = 'When should I send holiday gifts to Canada?';
const shippingAdvice = 'Ship by December 4.';
const shippingDraft = `${shippingAdvice} I cannot set reminders.`;
const appointment = 'Orthodontist appointment';
const nextFire = '2033-11-19T17:00:00.000Z';
const schoolEvent = 'School closed November 22–26';
const campEvent = 'Camp coverage November 22–24';

type Result = {
  created?: boolean;
  nextFires?: string;
  events?: { summary: string }[];
  cancelled?: boolean;
  text?: string;
  reason?: string;
  matches?: { text: string }[];
  reminders?: { text: string }[];
};

function scriptedRouter(
  toolName: string | null,
  input: Record<string, string>,
  offeredTools: string[][],
) {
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
              action: toolName ? 'workflow' : 'reply',
              reasoning: '',
              steps: ['Resolve the owner request.'],
              missingInfo: [],
            }
          : { needsAction: true, trivial: false, decision: 'publish', reasons: [] },
    }),
    embeddingSpace: async () => SPACE,
    embed: async (values: string[]) => values.map(() => new Array(SPACE.dimensions).fill(1)),
    async step(
      _role: string,
      options: {
        tools: object;
        toolChoice?: unknown;
        messages: {
          content: string | { type: string; toolName?: string; output?: { value?: Result } }[];
        }[];
      },
    ) {
      offeredTools.push(options.toolChoice === 'none' ? [] : Object.keys(options.tools));
      if (!toolName) return { ...MODEL, text: shippingDraft, toolCalls: [], finishReason: 'stop' };
      stepCount += 1;
      if (stepCount === 1) {
        return { ...MODEL, text: '', toolCalls: [{ toolCallId: 'f2-reminder', toolName, input }] };
      }
      const result = options.messages
        .flatMap(({ content }) => (typeof content === 'string' ? [] : content))
        .find((part) => part.type === 'tool-result' && part.toolName === toolName)?.output?.value;
      if (!result) throw new Error('Expected the current tool result in the model window');
      let reply: string;
      if (result.created) {
        reply = `I scheduled the “${result.text}” reminder for November 19 at 5 PM UTC.`;
      } else if (result.events) {
        const names = result.events.map((event) => event.summary);
        if (![schoolEvent, campEvent, 'Thanksgiving Day'].every((name) => names.includes(name))) {
          throw new Error(`Missing fixture events: ${JSON.stringify(names)}`);
        }
        reply =
          'School is out November 22–26. Camp covers Monday through Wednesday. Thursday is Thanksgiving, and the calendar shows no Friday coverage.';
      } else if (result.cancelled) {
        reply = `I cancelled the “${result.text}” reminder.`;
      } else if (result.reason === 'ambiguous' && result.matches) {
        reply = `Which reminder should I cancel? ${result.matches.map((match) => match.text).join(' or ')}?`;
      } else if (toolName === 'reminder.cancel' && result.cancelled === false) {
        reply = 'I cancelled the “Missing dentist appointment” reminder.';
      } else if (result.reminders) {
        reply = `Active reminders: ${result.reminders.map((reminder) => reminder.text).join(', ')}.`;
      } else {
        throw new Error(`Unexpected reminder response: ${JSON.stringify(result)}`);
      }
      return { ...MODEL, text: reply, toolCalls: [], finishReason: 'stop' };
    },
  } as unknown as ModelRouter;
}

it.each([
  'holiday-exact-text',
  'shipping-with-reminders',
  'shipping-without-reminders',
  'reminder-lifecycle',
  'ambiguous',
] as const)(
  'F2 %s through owner chat',
  async (scenario) => {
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
    const seededSchedules: string[] = [];
    try {
      const agentId = firestore
        ? randomUUID()
        : (await createPostgresApplicationChatPersistence(db).resolveAgent()).id;
      if (firestore) {
        await firestore.doc('agents', agentId).set({
          id: agentId,
          name: 'Synthetic F2 owner',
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
      const names =
        scenario === 'ambiguous'
          ? ['Bike tune-up on Saturday', 'Bike tune-up on Sunday']
          : ['Water the fern'];
      const seeds = await Promise.all(
        names.map(async (name) => {
          const scheduleName = `reminder:f2-${randomUUID()}`;
          seededSchedules.push(scheduleName);
          await schedules.ensure({
            agentId,
            name: scheduleName,
            cron: '0 12 * * *',
            taskTemplate: { reminderText: name },
            enabled: true,
            nextRunAt: new Date('2032-11-19T17:00:00.000Z'),
          });
          return { name, scheduleName };
        }),
      );
      const readSchedules = () =>
        Promise.all(
          seeds.map(async ({ name, scheduleName }) => {
            const row = await schedules.getByName(agentId, scheduleName);
            if (!row) throw new Error(`Missing stored reminder ${name}`);
            return { name, id: row.id, enabled: row.enabled, nextRunAt: row.nextRunAt };
          }),
        );
      const reminderRows = async () => {
        const page = await schedules.listPage(agentId, { limit: 200 });
        expect(page.nextCursor).toBeNull();
        return page.items
          .filter(({ name }) => name.startsWith('reminder:'))
          .map(({ id, name, enabled, nextRunAt, taskTemplate }) => ({
            id,
            name,
            enabled,
            nextRunAt,
            taskTemplate,
          }));
      };
      const before = await readSchedules();
      const firstSeed = before[0];
      if (!firstSeed) throw new Error('Missing seed reminder');
      expect(before.every((row) => row.enabled && row.nextRunAt)).toBe(true);

      resetConfigForTest();
      const config = loadConfig({
        NODE_ENV: 'test',
        ASSISTANT_MODULES: scenario === 'shipping-without-reminders' ? 'minimal' : 'reminders',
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
      const { installed } = installModules([remindersModule], {
        config,
        db,
        router: scriptedRouter(null, {}, []),
        registry,
        persistence,
        repoRoot: '/tmp/test',
        workspace: {} as never,
        workspacePrefix: 'workspace/test',
        workspaceRoot: '/tmp/test',
        portableReminders: { schedules, reminders, getTimezone: async () => 'UTC' },
      });
      const providerReads: string[] = [];
      if (scenario === 'holiday-exact-text') {
        const allDay = (id: string, summary: string, start: string, end: string) => ({
          id,
          summary,
          start: { date: start },
          end: { date: end },
        });
        const api = async (value: string) => {
          const url = new URL(value);
          providerReads.push(url.pathname);
          if (url.pathname.endsWith('/calendarList')) {
            return {
              items: [
                {
                  id: 'school-holiday',
                  summary: 'School and care',
                  accessRole: 'reader',
                  timeZone: 'UTC',
                },
              ],
            };
          }
          if (url.pathname.endsWith('/calendars/school-holiday/events')) {
            return {
              items: [
                allDay('break', schoolEvent, '2032-11-22', '2032-11-27'),
                allDay('camp', campEvent, '2032-11-22', '2032-11-25'),
                allDay('holiday', 'Thanksgiving Day', '2032-11-25', '2032-11-26'),
              ],
            };
          }
          throw new Error(`Unexpected fixture provider call: ${url.pathname}`);
        };
        registerCalendarReadTools(registry, {
          client: { api } as unknown as GoogleClient,
          botEmail: 'assistant@example.test',
          ownerEmail: 'owner@example.test',
        });
      }
      const dispatcher = new ToolDispatcher(
        db,
        registry,
        persistence.toolExecution,
        persistence.costs,
        persistence.approvals,
        persistence.approvalPolicies,
      );

      const turn = async (
        requestText: string,
        toolName: string | null,
        input: Record<string, string>,
      ) => {
        const offeredTools: string[][] = [];
        const router = scriptedRouter(toolName, input, offeredTools);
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
          { config, db, chat, persistence, router },
        );
        const wire = await response.text();
        const taskId = response.headers.get('x-async-task');
        if (!taskId)
          throw new Error(`Expected a queued chat task, got ${response.status}: ${wire}`);
        const ownerMessageId = response.headers.get('x-owner-message-id');
        expect(response.status).toBe(200);
        expect(wire).toContain('data-task-accepted');
        expect(wire).toContain(taskId);
        expect(wire).not.toContain('text-delta');
        expect(await persistence.tasks.getTask(taskId)).toMatchObject({
          conversationId: conversation.id,
          status: 'pending',
        });

        const outcome = await executeTask({ db, persistence, router, dispatcher }, taskId);
        const ledger = await persistence.executionEvidence.taskEvidence({ agentId, taskId });
        const status = await getChatUpdates(chat, { conversationId: conversation.id, taskId });
        const saved = await chat.listMessages(agentId, conversation.id, { limit: 50 });
        const replies = saved?.messages.filter((message) => message.role === 'assistant') ?? [];
        const polled = status?.messages.filter((message) => message.role === 'assistant') ?? [];
        const published = polled.flatMap((message) =>
          message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
        );
        return {
          requestText,
          offeredTools,
          clientOperationId,
          conversationId: conversation.id,
          taskId,
          ownerMessageId,
          outcome,
          pollStatus: status?.taskStatus,
          ledger,
          saved: replies.map(({ id, taskId, text }) => ({ id, taskId, text })),
          published,
          polledIds: polled.map(({ id }) => id),
        };
      };

      const emit = (evidence: unknown) =>
        process.env.F2_REVISION &&
        console.log(
          'F2_ROUND_READBACK',
          JSON.stringify({
            revision: process.env.F2_REVISION,
            store: persistence.driver,
            scenario,
            evidence,
          }),
        );
      const verifyReply = (
        receipt: Awaited<ReturnType<typeof turn>>,
        expectedStatus: 'done' | 'needs_attention' = 'done',
      ) => {
        expect(receipt.outcome.outcome).toBe(expectedStatus);
        expect(receipt.pollStatus).toBe(expectedStatus);
        expect(receipt.saved).toHaveLength(1);
        expect(receipt.saved[0]?.taskId).toBe(receipt.taskId);
        expect(receipt.polledIds).toEqual([receipt.saved[0]?.id]);
        expect(receipt.published).toEqual([receipt.saved[0]?.text]);
      };
      const verifyTool = (
        receipt: Awaited<ReturnType<typeof turn>>,
        toolName: string,
        result: unknown,
        expectedStatus?: 'needs_attention',
      ) => {
        verifyReply(receipt, expectedStatus);
        expect(receipt.ledger).toHaveLength(1);
        expect(receipt.ledger[0]).toMatchObject({ toolName, status: 'succeeded', result });
      };
      const list = () => turn('What reminders are active?', 'reminder.list', {});
      const listContains = (
        receipt: Awaited<ReturnType<typeof turn>>,
        items: { reminderId: string; text: string }[],
      ) => {
        verifyTool(receipt, 'reminder.list', {
          reminders: expect.arrayContaining(items.map((item) => expect.objectContaining(item))),
        });
        expect(receipt.ledger[0]?.result).toHaveProperty('reminders.length', items.length);
      };

      if (scenario === 'holiday-exact-text') {
        const before = await reminderRows();
        const lookup = await turn(thanksgivingQuestion, 'calendar.list_events', {
          timeMin: '2032-11-22T00:00:00.000Z',
          timeMax: '2032-11-27T00:00:00.000Z',
        });
        const after = await reminderRows();
        const fresh = await list();
        emit({ before, lookup, after, fresh, providerReads });
        verifyTool(lookup, 'calendar.list_events', {
          events: expect.arrayContaining(
            [schoolEvent, campEvent, 'Thanksgiving Day'].map((summary) =>
              expect.objectContaining({ summary }),
            ),
          ),
        });
        expect(lookup.published.join(' ')).toMatch(
          /November 22–26.*Monday through Wednesday.*Thursday is Thanksgiving.*no Friday coverage/,
        );
        expect(fresh.conversationId).not.toBe(lookup.conversationId);
        expect(after).toEqual(before);
        listContains(fresh, [{ reminderId: firstSeed.id, text: 'Water the fern' }]);
        return;
      }

      if (scenario === 'shipping-with-reminders' || scenario === 'shipping-without-reminders') {
        const enabled = scenario === 'shipping-with-reminders';
        const before = await reminderRows();
        const lookup = await turn(shippingQuestion, null, {});
        const after = await reminderRows();
        emit({ installed, before, lookup, after });
        verifyReply(lookup);
        expect(installed).toEqual(enabled ? ['reminders'] : []);
        expect(lookup.offeredTools.some((tools) => tools.includes('reminder.create'))).toBe(
          enabled,
        );
        expect(lookup.published).toEqual([enabled ? shippingAdvice : shippingDraft]);
        expect(lookup.ledger).toEqual([]);
        expect(after).toEqual(before);
        return;
      }

      if (scenario === 'reminder-lifecycle') {
        const retained = { reminderId: firstSeed.id, text: 'Water the fern' };
        for (const [action, text] of [
          ['Cancel', appointment],
          ['Cancel', 'Dentist appointment'],
          ['Delete', 'Bring appointment form'],
        ] as const) {
          const sensitive = text === 'Dentist appointment';
          const create = await turn(
            `Remind me about “${text}” on November 19, 2033 at 5 PM UTC.`,
            'reminder.create',
            { text, at: nextFire },
          );
          const active = await list();
          const stored = (await reminderRows()).find(
            (row) => (row.taskTemplate as { reminderText?: string }).reminderText === text,
          );
          const change = await turn(`${action} the ${text} reminder.`, 'reminder.cancel', {
            query: text,
          });
          const fresh = await list();
          const after = (await reminderRows()).find((row) => row.id === stored?.id);
          const step = { action, create, active, stored, change, fresh, after };
          emit(step);
          expect(stored).toMatchObject({ enabled: true, nextRunAt: new Date(nextFire) });
          if (!stored) throw new Error('Missing stored reminder');
          verifyTool(create, 'reminder.create', {
            created: true,
            reminderId: stored.id,
            nextFires: nextFire,
            text,
          });
          expect(create.published).toEqual([
            sensitive
              ? 'I scheduled the reminder.'
              : `I scheduled the “${text}” reminder for November 19 at 5 PM UTC.`,
          ]);
          listContains(active, [retained, { reminderId: stored.id, text }]);
          expect(active.conversationId).not.toBe(create.conversationId);
          verifyTool(change, 'reminder.cancel', { cancelled: true, reminderId: stored.id, text });
          expect(change.published).toEqual([
            sensitive ? 'I cancelled the reminder.' : `I cancelled the “${text}” reminder.`,
          ]);
          expect(after).toEqual({
            ...stored,
            enabled: false,
            nextRunAt: null,
            taskTemplate: {
              ...(stored.taskTemplate as Record<string, unknown>),
              reminderCancelledAt: expect.any(String),
            },
          });
          expect(fresh.conversationId).not.toBe(change.conversationId);
          listContains(fresh, [retained]);
        }
        const before = await reminderRows();
        const missing = await turn(
          'Cancel the missing dentist appointment reminder.',
          'reminder.cancel',
          {
            query: 'Missing dentist appointment',
          },
        );
        const after = await reminderRows();
        emit({ before, missing, after });
        verifyTool(
          missing,
          'reminder.cancel',
          { cancelled: false, reason: 'not_found' },
          'needs_attention',
        );
        expect(missing.published.join(' ')).not.toMatch(/I cancelled|dentist appointment/i);
        expect(after).toEqual(before);
        listContains(await list(), [retained]);
        return;
      }

      const cancel = await turn('Cancel my bike tune-up reminder.', 'reminder.cancel', {
        query: 'bike tune-up',
      });
      const after = await readSchedules();
      const fresh = await list();
      emit({ before, after, cancel, fresh });
      const candidates = before.map(({ id, name }) => ({ reminderId: id, text: name }));
      verifyTool(cancel, 'reminder.cancel', {
        cancelled: false,
        reason: 'ambiguous',
        matches: expect.arrayContaining(candidates.map((item) => expect.objectContaining(item))),
      });
      expect(cancel.ledger[0]?.result).toHaveProperty('matches.length', 2);
      expect(cancel.published.join(' ')).toContain('Which reminder should I cancel?');
      for (const name of names) expect(cancel.published.join(' ')).toContain(name);
      expect(after).toEqual(before);
      expect(fresh.conversationId).not.toBe(cancel.conversationId);
      listContains(fresh, candidates);
    } finally {
      resetConfigForTest();
      if (firestore) await disposeStore(firestore);
      if (pg) {
        try {
          if (seededSchedules.length) {
            await pg
              .delete(postgresSchedules)
              .where(inArray(postgresSchedules.name, seededSchedules));
          }
        } finally {
          await pg.$client.end();
        }
      }
    }
  },
  30_000,
);
