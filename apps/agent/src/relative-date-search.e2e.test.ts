import { randomUUID } from 'node:crypto';
import { handleChatTurn } from '@assistant/application';
import { getChatConversationView } from '@assistant/application/chat';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { executeTask, type ModelRouter } from '@assistant/core';
import { resetQueueNotifierForTest } from '@assistant/core/queue';
import {
  agents,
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
import type { EmbeddingSpace } from '@assistant/persistence';
import { ToolDispatcher, ToolRegistry } from '@assistant/tools';
import {
  type GoogleClient,
  registerCalendarReadTools,
  registerGmailTools,
} from '@assistant/tools/modules/google';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { calendarCivilBoundary } from '../../../packages/core/src/workflow/calendar-read-window.js';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';

const timeZone = 'America/Los_Angeles';
const schoolQuestion = "What's going on at the kids' schools over the next two weeks?";
const holidayQuestion = 'What is on my calendar this Thanksgiving?';
const selectedHolidayQuestion = 'What is on the "Holidays" calendar this Thanksgiving 2026?';
const holidayReceiptQuestion = 'Search my email for holiday mail received this Thanksgiving 2026.';
const holidayEventQuestion =
  'Search my email for notices about the Thanksgiving event this Thanksgiving 2026.';
const schoolSenders = 'teacher@maple.example,office@cedar.example';
const holidayStart = '2026-11-26T08:00:00.000Z';
const holidayEnd = '2026-11-27T08:00:00.000Z';
const space: EmbeddingSpace = {
  provider: 'synthetic',
  model: 'relative-date-search',
  dimensions: 1536,
  revision: '1',
};

function civilDay(offset: number, at: Date): string {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
  const utc = new Date(`${today}T00:00:00Z`);
  utc.setUTCDate(utc.getUTCDate() + offset);
  return utc.toISOString().slice(0, 10);
}

function instant(day: string): string {
  const minimum = calendarCivilBoundary(day, timeZone);
  if (minimum === undefined) throw new Error('Invalid fixture day');
  return new Date(minimum).toISOString();
}

function providers(now: Date, question: string, partialMail: boolean) {
  const day = (offset: number) => civilDay(offset, now);
  const at = (offset: number, hour: number) =>
    new Date(Date.parse(instant(day(offset))) + hour * 3_600_000).toISOString();
  const wholeDay = (id: string, summary: string, start: number, end: number) => ({
    id,
    summary,
    start: { date: day(start) },
    end: { date: day(end) },
  });
  const events = {
    maple: [
      wholeDay('early-dismissal', 'Early dismissal', -2, 3),
      wholeDay('after-window', 'Starts at closing midnight', 14, 15),
    ],
    cedar: [
      wholeDay('fall-break', 'Fall break', 5, 10),
      wholeDay('before-window', 'Ends at opening midnight', -1, 0),
      {
        id: 'conference',
        summary: 'Student-led conference',
        start: { dateTime: at(1, 15) },
        end: { dateTime: at(1, 16) },
      },
    ],
    work: [wholeDay('unrelated', 'Unrelated work review', 1, 3)],
    holidays: [
      {
        id: 'thanksgiving',
        summary: 'Thanksgiving Day',
        start: { date: '2026-11-26' },
        end: { date: '2026-11-27' },
      },
    ],
  };
  const message = (
    id: string,
    from: string,
    subject: string,
    body: string,
    received = at(-7, 12),
  ) => ({
    id,
    threadId: `thread-${id}`,
    internalDate: String(Date.parse(received)),
    labelIds: ['UNREAD'],
    payload: {
      mimeType: 'text/plain',
      headers: [
        { name: 'From', value: from },
        { name: 'Subject', value: subject },
        { name: 'Date', value: new Date(received).toUTCString() },
      ],
      body: { data: Buffer.from(body).toString('base64url') },
    },
  });
  const artDate = new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
  }).format(new Date(`${day(2)}T00:00:00Z`));
  const holidayMail = [
    message(
      'before',
      'events@example.test',
      'Before-window holiday mail',
      'The Thanksgiving event starts on 2026-11-26.',
      '2026-11-26T07:59:59.999Z',
    ),
    message(
      'opening',
      'events@example.test',
      'Opening holiday mail',
      'Holiday notice.',
      holidayStart,
    ),
    message(
      'closing',
      'events@example.test',
      'Closing holiday mail',
      'Outside receipt range.',
      holidayEnd,
    ),
  ];
  const mail =
    question === holidayReceiptQuestion || question === holidayEventQuestion
      ? holidayMail
      : [
          message(
            'art',
            'Teacher <teacher@maple.example>',
            'Art order',
            `Art orders are due ${artDate}. An expired form was due ${day(-5)}.`,
          ),
          message(
            'conference',
            'office@cedar.example',
            'Conference reminder',
            `The conference is scheduled for ${day(1)}.`,
          ),
          message(
            'break',
            'office@cedar.example',
            'Break reminder',
            `Fall break runs ${day(5)} through ${day(9)}.`,
          ),
          message(
            'decoy',
            'stranger@pine.example',
            'Unrelated private sender',
            `Outside school party on ${day(2)}.`,
          ),
        ];
  const providerRequests: string[] = [];
  const calendarReads: string[] = [];
  const mailQueries: string[] = [];
  const api = async (value: string) => {
    const url = new URL(value);
    providerRequests.push(url.pathname);
    if (url.pathname.endsWith('/calendarList')) {
      return {
        items: Object.keys(events).map((id) => ({
          id,
          summary: id,
          accessRole: 'reader',
          timeZone,
        })),
      };
    }
    const calendarId = url.pathname.match(/\/calendars\/([^/]+)\/events$/)?.[1];
    if (calendarId) {
      calendarReads.push(calendarId);
      return { items: events[calendarId as keyof typeof events] ?? [] };
    }
    if (url.pathname.endsWith('/messages')) {
      mailQueries.push(url.searchParams.get('q') ?? '');
      return { messages: mail.map(({ id }) => ({ id })), resultSizeEstimate: mail.length };
    }
    const id = url.pathname.match(/\/messages\/([^/]+)$/)?.[1];
    if (id) {
      if (partialMail && id === 'break') throw new Error('Synthetic metadata unavailable');
      return mail.find((value) => value.id === id);
    }
    const threadId = url.pathname.match(/\/threads\/([^/]+)$/)?.[1];
    if (threadId) {
      return {
        messages: [
          ...mail.filter((value) => value.threadId === threadId),
          ...mail.filter((value) => value.id === 'decoy'),
        ],
      };
    }
    throw new Error(`Unexpected provider request: ${url.pathname}`);
  };
  const client = { api } as unknown as GoogleClient;
  const registry = new ToolRegistry();
  registerCalendarReadTools(registry, {
    client,
    botEmail: 'assistant@example.test',
    ownerEmail: 'owner@example.test',
  });
  registerGmailTools(registry, { client, botEmail: 'assistant@example.test' });
  return {
    registry,
    providerRequests,
    calendarReads,
    mailQueries,
    start: instant(day(0)),
    end: instant(day(14)),
  };
}

const router = {
  async route() {
    return {
      ok: true,
      model: {},
      modelId: 'synthetic/relative-date-search',
      degraded: false,
      thinking: false,
      decision: { mode: 'primary' },
      params: {},
      promptCostPerMTok: 0,
      completionCostPerMTok: 0,
    };
  },
  async object(role: string) {
    if (role === 'plan')
      return {
        ok: true,
        modelId: 'synthetic/relative-date-search',
        degraded: false,
        object: {
          action: 'workflow',
          reasoning: 'Read the requested dates.',
          steps: ['Read the requested sources.'],
          missingInfo: [],
        },
      };
    throw new Error(`Unexpected model object request: ${role}`);
  },
  async embeddingSpace() {
    return space;
  },
  async embed(values: string[]) {
    return values.map(() => new Array(space.dimensions).fill(0));
  },
  async step() {
    return {
      ok: true,
      modelId: 'synthetic/relative-date-search',
      degraded: false,
      text: 'Thanksgiving Day appears on your Holidays calendar.',
      toolCalls: [],
      finishReason: 'stop',
    };
  },
} as unknown as ModelRouter;

const unavailableDb = new Proxy(
  {},
  {
    get: (_object, key) => {
      throw new Error(`Unexpected PostgreSQL access: ${String(key)}`);
    },
  },
) as Db;

const firestoreEnabled = /^(127\.0\.0\.1|localhost):\d+$/.test(
  process.env.FIRESTORE_EMULATOR_HOST ?? '',
);

describe.each(['postgres', 'firestore'] as const)('F7 ordinary chat using %s', (driver) => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetConfigForTest();
    resetQueueNotifierForTest();
  });

  it.skipIf(driver === 'firestore' && !firestoreEnabled).each([
    {
      label: 'complete school answer',
      question: schoolQuestion,
      schoolIds: 'maple,cedar',
      senders: schoolSenders,
    },
    {
      label: 'school answer with missing mail scope',
      question: schoolQuestion,
      schoolIds: 'maple,cedar',
      senders: '',
    },
    {
      label: 'school answer with partial provider mail',
      question: schoolQuestion,
      schoolIds: 'maple,cedar',
      senders: schoolSenders,
      partialMail: true,
    },
    {
      label: 'explicit regional Thanksgiving calendar answer',
      question: selectedHolidayQuestion,
      schoolIds: '',
      senders: '',
      locale: 'en-US',
    },
    {
      label: 'regional Thanksgiving Gmail receipt answer',
      question: holidayReceiptQuestion,
      schoolIds: '',
      senders: '',
      locale: 'en-US',
    },
    {
      label: 'regional Thanksgiving Gmail event answer from earlier mail',
      question: holidayEventQuestion,
      schoolIds: '',
      senders: '',
      locale: 'en-US',
    },
    {
      label: 'ambiguous holiday clarification',
      question: holidayQuestion,
      schoolIds: '',
      senders: '',
    },
    {
      label: 'selected-calendar Thanksgiving answer',
      question: selectedHolidayQuestion,
      schoolIds: '',
      senders: '',
    },
  ])(
    'persists the $label with the admitted question',
    async (test) => {
      vi.stubEnv('QUEUE_DRIVER', 'local');
      resetQueueNotifierForTest();
      const now = new Date();
      const store = driver === 'firestore' ? emulatorStore(() => new Date(now)) : undefined;
      let db = unavailableDb;
      if (driver === 'postgres') {
        const databaseUrl = process.env.DATABASE_URL;
        assertAllocatedTestTarget({
          databaseUrl,
          testDatabaseUrl: process.env.TEST_DATABASE_URL,
          token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
          kind: 'standard',
        });
        if (!databaseUrl) throw new Error('Missing disposable test database');
        db = createDb(databaseUrl);
      }
      let restoreOwner: (() => Promise<unknown>) | undefined;
      try {
        const agentId = store
          ? randomUUID()
          : (await createPostgresApplicationChatPersistence(db).resolveAgent()).id;
        if (store) {
          await store.doc('agents', agentId).set({
            id: agentId,
            name: 'Synthetic F7 owner',
            email: 'owner@example.test',
            timezone: timeZone,
            locale: test.locale ?? 'en',
          });
          await seedBudget(store);
        } else {
          const [prior] = await db.select().from(agents).where(eq(agents.id, agentId));
          if (!prior) throw new Error('Missing disposable owner');
          await db
            .update(agents)
            .set({ timezone: timeZone, locale: test.locale ?? 'en' })
            .where(eq(agents.id, agentId));
          restoreOwner = () =>
            db
              .update(agents)
              .set({ timezone: prior.timezone, locale: prior.locale })
              .where(eq(agents.id, agentId));
        }
        const chat = store
          ? new FirestoreApplicationChatPersistence(store, agentId)
          : createPostgresApplicationChatPersistence(db);
        const persistence = store
          ? createFirestoreExecutionPersistence(store, agentId, space)
          : createPostgresExecutionPersistence(db);
        const config = loadConfig({
          NODE_ENV: 'test',
          PERSISTENCE_DRIVER: driver,
          FIRESTORE_AGENT_ID: agentId,
          ASSISTANT_WORKSPACE_ID: store?.installationId ?? 'synthetic-f7',
          FIRESTORE_EMBEDDING_SPACE: JSON.stringify(space),
          OPENROUTER_API_KEY: 'synthetic',
          QUEUE_DRIVER: 'local',
          CHAT_RECALL_ENABLED: 'false',
          GRAPH_RAG_ENABLED: 'false',
          ASSISTANT_HOLIDAY_CALENDAR_ID:
            test.question === selectedHolidayQuestion && !test.locale ? 'holidays' : '',
          ASSISTANT_SCHOOL_CALENDAR_IDS: test.schoolIds,
          ASSISTANT_SCHOOL_SENDERS: test.senders,
        });
        const conversation = await chat.createConversation(agentId);
        const operation = randomUUID();
        const response = await handleChatTurn(
          new Request('http://assistant.local/api/chat', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              conversationId: conversation.id,
              clientOperationId: operation,
              messages: [
                { id: randomUUID(), role: 'user', parts: [{ type: 'text', text: test.question }] },
              ],
            }),
          }),
          { config, db, chat, persistence, router },
        );
        await response.text();
        const taskId = response.headers.get('x-async-task');
        const messageId = response.headers.get('x-owner-message-id');
        expect(response.status).toBe(200);
        if (!taskId || !messageId) throw new Error('Missing queued owner admission');
        const admitted = await persistence.tasks.getTask(taskId);
        if (!admitted) throw new Error('Missing durable admitted task');
        const fixture = providers(admitted.createdAt, test.question, test.partialMail ?? false);
        const dispatcher = new ToolDispatcher(
          db,
          fixture.registry,
          persistence.toolExecution,
          persistence.costs,
          persistence.approvals,
          persistence.approvalPolicies,
        );
        const result = await executeTask(
          {
            db,
            persistence,
            router,
            dispatcher,
            personalReadSources: {
              holidayCalendarId: config.ASSISTANT_HOLIDAY_CALENDAR_ID,
              schoolCalendarIds: config.ASSISTANT_SCHOOL_CALENDAR_IDS,
              schoolSenders: config.ASSISTANT_SCHOOL_SENDERS,
            },
          },
          taskId,
        );
        const rows = await chat.listMessages(agentId, conversation.id, { limit: 20 });
        expect(rows?.messages.find((row) => row.id === messageId)).toMatchObject({
          role: 'user',
          taskId,
          text: test.question,
        });
        const final = rows?.messages.filter(
          (row) => row.role === 'assistant' && row.taskId === taskId,
        );
        expect(final).toHaveLength(1);
        const reply = final?.[0];
        const view = await getChatConversationView(chat, conversation.id, {});
        expect(view?.messages.find((row) => row.id === reply?.id)?.metadata).toMatchObject({
          clientOperationId: operation,
          taskId,
          triggerMessageId: messageId,
        });
        const reopened = view?.messages.find((row) => row.id === reply?.id);
        expect(reopened?.parts).toContainEqual(
          expect.objectContaining({
            type: 'text',
            text: reply?.text,
          }),
        );
        const ledger = await persistence.executionEvidence.taskEvidence({ agentId, taskId });
        expect(
          ledger.every((row) =>
            [
              'calendar.list_events',
              'calendar.search_events',
              'gmail.search',
              'gmail.read_thread',
            ].includes(row.toolName),
          ),
        ).toBe(true);
        if (test.question === holidayQuestion) {
          expect(reply?.text).toMatch(/which region or date.*Thanksgiving/i);
          expect(ledger).toHaveLength(0);
          expect(fixture.providerRequests).toEqual([]);
          return;
        }
        if (test.question === selectedHolidayQuestion) {
          expect(fixture.calendarReads).toEqual(
            test.locale ? ['holidays'] : ['holidays', 'holidays'],
          );
          expect(reply?.text).toMatch(/Thanksgiving Day/i);
          expect(ledger).toHaveLength(test.locale ? 1 : 2);
          if (!test.locale)
            expect(
              ledger.find((row) => row.toolName === 'calendar.search_events')?.args,
            ).toMatchObject({
              calendarIds: ['holidays'],
              calendarIdsOnly: true,
              query: 'Thanksgiving',
            });
          expect(ledger.find((row) => row.toolName === 'calendar.list_events')?.args).toMatchObject(
            { timeMin: '2026-11-26T08:00:00.000Z', timeMax: '2026-11-27T08:00:00.000Z' },
          );
          expect(fixture.mailQueries).toEqual([]);
          return;
        }
        if (test.question === holidayReceiptQuestion || test.question === holidayEventQuestion) {
          expect(fixture.calendarReads).toEqual([]);
          const receipt = ledger.find((row) => row.toolName === 'gmail.search');
          if (test.question === holidayReceiptQuestion) {
            expect(receipt?.args).toMatchObject({
              received: { start: holidayStart, endExclusive: holidayEnd },
            });
            expect(receipt?.result).toMatchObject({
              results: [expect.objectContaining({ messageId: 'opening' })],
            });
            expect(reply?.text).toMatch(/Opening holiday mail/i);
            expect(reply?.text).not.toMatch(/Before-window|Closing holiday mail/i);
          } else {
            expect(receipt?.args).not.toHaveProperty('received');
            expect(reply?.text).toMatch(/The Thanksgiving event starts on 2026-11-26/);
          }
          return;
        }
        expect(fixture.calendarReads.sort()).toEqual(['cedar', 'maple']);
        expect(ledger.find((row) => row.toolName === 'calendar.list_events')?.args).toMatchObject({
          calendarIds: ['maple', 'cedar'],
          timeMin: fixture.start,
          timeMax: fixture.end,
        });
        expect(reply?.text).toMatch(/Early dismissal/);
        expect(reply?.text).toMatch(/Student-led conference/);
        expect(reply?.text).toMatch(/Fall break/);
        expect(reply?.text).not.toMatch(/closing midnight|opening midnight|Unrelated/);
        if (test.senders) {
          expect(result.outcome).toBe(test.partialMail ? 'needs_attention' : 'done');
          expect(fixture.mailQueries).toEqual([
            '{from:teacher@maple.example from:office@cedar.example}',
          ]);
          expect(reply?.text).toMatch(/Art orders are due/);
          if (test.partialMail) {
            expect(reply?.text).toMatch(/At least 2 unread messages/);
            expect(reply?.text).not.toMatch(/3 unread messages/);
          } else
            expect(reply?.text).toMatch(/3 unread messages from the authorized school senders/);
          expect(reply?.text).not.toMatch(/expired form|Outside school party/);
        } else {
          expect(fixture.mailQueries).toEqual([]);
          expect(reply?.text).toMatch(/No authorized school senders/);
          expect(await persistence.tasks.getTask(taskId)).toMatchObject({
            status: 'needs_attention',
          });
          expect(result.outcome).toBe('needs_attention');
        }
      } finally {
        if (store) await disposeStore(store);
        else {
          await restoreOwner?.();
          await db.$client.end();
        }
      }
    },
    40_000,
  );
});
