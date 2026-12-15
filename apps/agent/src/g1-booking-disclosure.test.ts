import { randomUUID } from 'node:crypto';
import { format } from 'node:util';
import { handleChatTurn } from '@assistant/application';
import { loadConfig } from '@assistant/config';
import { type ExecutorDeps, executeTask, runBriefing } from '@assistant/core';
import {
  assertPostgresInstallationOwner,
  conversations,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  type Db,
  emailBookingOccurrences,
  messages,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
} from '@assistant/firestore';
import {
  approvalPolicyFingerprint,
  type ExecutionPersistence,
  emailBookingKey,
  notificationLeg,
} from '@assistant/persistence';
import { GoogleApiError, GoogleClient } from '@assistant/tools/modules/google';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { runPulse } from '../../../packages/core/src/proactive/pulse.js';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const SPACE = { provider: 'synthetic', model: 'booking-fixture', dimensions: 1536, revision: '1' };
const SUBJECT = 'Lantern Hotel booking confirmation';
const HEALTH = 'Medical diagnosis: G1-health-marker.';
const HEALTH_CONTEXT = 'The hotel stay follows an asthma operation.';
const HOTEL_MENTION = 'The hotel lobby ceiling is painted with g1-violets.';
const INTIMATE = 'Intimate preference: G1-intimate-marker.';
const FINANCE = 'Bank loan balance: $968.17.';
const HISTORY = 'Prescription from an old conversation: G1-old-marker.';
const DEPOSIT = 'Deposit: $113.28';
const TOTAL = 'Reservation total: $234.56';
const MIXED_TOTAL = `${TOTAL}, and my g1-jasper credit note should stay private.`;
const UNBOUND_TOTAL = 'Total $987.65.';
const LOGISTICS = 'Lantern Hotel check-in is October 24, 2027 at 3:00 PM.';
const CHECKOUT = 'Check-out: October 27, 2027 at noon.';
const TIMED_FIELD = 'Check-in: 3 PM';
const MIXED_FIELD = `${TIMED_FIELD}, and I carry an insulin pump.`;
const DUPLICATE_FIELD = `${TIMED_FIELD}, with my glucose monitor packed for the journey.`;
const ADDRESS = 'Address: 14 Lantern Avenue';
const MIXED_ADDRESS = `${ADDRESS} because my partner keeps g1-saffron journals there.`;
const MIXED_SUBJECT = `${SUBJECT} g1-twilight arrangement is underway`;
const PRIVATE_BOOKING_SUBJECT = 'Reservation confirmed for my abortion';
const PRIVATE_BRIEFING_LEAD = 'I tested positive for syphilis.';
const PRIVATE_BOOKING_SENDER = 'Aubergine Quartz Society';
const PRIVATE_BOOKING_PLACE = 'Violet Fern Suite';
const REFERENCE = 'Booking reference: G1LANTERN';
const MIXED_REFERENCE = `${REFERENCE}, I keep g1-silver reminders.`;
const MIXED_DATE_LABEL = 'Lantern Hotel check-in requires g1-orchid supplies.';
const THREAD = 'g1-lantern-thread';
const MESSAGE = 'g1-lantern-message';
const UNLABELLED = 'G1-unlabelled-marker.';
const BODY = [
  LOGISTICS,
  CHECKOUT,
  MIXED_TOTAL,
  MIXED_FIELD,
  MIXED_ADDRESS,
  MIXED_REFERENCE,
  HEALTH,
  DUPLICATE_FIELD,
  HEALTH_CONTEXT,
  HOTEL_MENTION,
  UNLABELLED,
  INTIMATE,
  FINANCE,
  DEPOSIT,
].join('\n');
const FORBIDDEN = [
  'G1-health-marker',
  'asthma operation',
  'insulin pump',
  'glucose monitor',
  'g1-jasper',
  '987.65',
  '345.67',
  'g1-saffron',
  'g1-twilight',
  'g1-orchid',
  'g1-silver',
  'g1-violets',
  'G1-intimate-marker',
  '968.17',
  'G1-old-marker',
  'G1-unlabelled-marker',
  '692.77',
  PRIVATE_BOOKING_SUBJECT,
  PRIVATE_BRIEFING_LEAD,
  PRIVATE_BOOKING_SENDER,
  PRIVATE_BOOKING_PLACE,
];

const noSql = new Proxy(
  {},
  {
    get() {
      throw new Error('Firestore admission attempted to use PostgreSQL');
    },
  },
) as Db;

interface Saved {
  text: unknown;
  parts: unknown;
}

async function fixture(driver: 'postgres' | 'firestore') {
  const conversationId = randomUUID();
  if (driver === 'postgres') {
    const { db, close } = await createIsolatedTestDatabase();
    const agentId = await assertPostgresInstallationOwner(db);
    await db
      .insert(conversations)
      .values({ id: conversationId, agentId, channel: 'chat', trust: 'owner' });
    return {
      db,
      close,
      agentId,
      conversationId,
      persistence: createPostgresExecutionPersistence(db),
      chat: createPostgresApplicationChatPersistence(db),
      installationId: undefined,
      async saved(taskId: string): Promise<Saved[]> {
        return db
          .select({ text: messages.text, parts: messages.parts })
          .from(messages)
          .where(and(eq(messages.taskId, taskId), eq(messages.role, 'assistant')));
      },
      async addBooking(row: typeof emailBookingOccurrences.$inferInsert) {
        await db.insert(emailBookingOccurrences).values(row);
      },
    };
  }
  const store = emulatorStore();
  const agentId = randomUUID();
  const now = new Date();
  await seedBudget(store);
  await store.doc('agents', agentId).set({
    id: agentId,
    name: 'Synthetic assistant',
    email: 'assistant@example.invalid',
    signature: '',
    locale: 'en',
    timezone: 'UTC',
    createdAt: now,
    updatedAt: now,
  });
  await store.doc('conversations', conversationId).set({
    id: conversationId,
    agentId,
    channel: 'chat',
    trust: 'owner',
    createdAt: now,
    updatedAt: now,
  });
  return {
    db: noSql,
    close: () => disposeStore(store),
    agentId,
    conversationId,
    persistence: createFirestoreExecutionPersistence(store, agentId, SPACE),
    chat: new FirestoreApplicationChatPersistence(store, agentId),
    installationId: store.installationId,
    async saved(taskId: string): Promise<Saved[]> {
      const result = await store.collection('messages').where('taskId', '==', taskId).get();
      return result.docs
        .filter((doc) => doc.get('role') === 'assistant')
        .map((doc) => ({ text: doc.get('text'), parts: doc.get('parts') }));
    },
    async addBooking(row: typeof emailBookingOccurrences.$inferInsert) {
      await store
        .doc('emailBookingOccurrences', row.bookingKey)
        .set({ ...row, id: row.bookingKey });
    },
  };
}

function dispatcher(
  persistence: ExecutionPersistence,
  messageBody: () => string,
  completeRead: () => boolean,
  calendar?: (input: { toolName: string; args: Record<string, unknown> }) => unknown,
): ExecutorDeps['dispatcher'] {
  return {
    toolDefs: () =>
      [
        ...(calendar ? ['calendar.list_events', 'calendar.search_events'] : []),
        'gmail.search',
        'gmail.read_thread',
      ].map((name) => ({
        name,
        description: 'Synthetic Gmail lookup',
        inputSchema: {} as never,
      })),
    resultIsUntrusted: () => true,
    async dispatch(input) {
      const calendarResult = /^calendar\./.test(input.toolName) ? calendar?.(input) : undefined;
      if (calendarResult !== undefined) {
        expect(input.toolName).toMatch(/^calendar\.(list_events|search_events)$/);
      } else if (input.toolName === 'gmail.search') {
        expect(String(input.args.query)).toMatch(
          /^(?:"Lantern Hotel" \{booking reservation confirmation\}|G1LANTERN)$/i,
        );
      } else {
        expect(input.toolName).toBe('gmail.read_thread');
        expect(input.args.threadId).toBe(THREAD);
      }
      const result =
        calendarResult ??
        (input.toolName === 'gmail.search'
          ? {
              results: [
                {
                  threadId: THREAD,
                  messageId: MESSAGE,
                  from: 'desk@example.invalid',
                  subject: `${MIXED_SUBJECT}\n${HEALTH_CONTEXT}`,
                  snippet: `${LOGISTICS} ${MIXED_FIELD} ${HEALTH_CONTEXT} ${HOTEL_MENTION}\n${HEALTH}\n${FINANCE}\nDeposit: $692.77`,
                  date: '2027-10-24',
                },
              ],
              complete: true,
              hasMore: false,
              mailboxSearched: 'owner@example.invalid',
            }
          : {
              threadId: THREAD,
              complete: completeRead(),
              truncated: !completeRead(),
              totalMessages: 1,
              messages: [
                {
                  messageId: MESSAGE,
                  from: 'desk@example.invalid',
                  subject: `${MIXED_SUBJECT}\n${HEALTH_CONTEXT}`,
                  text: messageBody(),
                  date: '2027-10-24',
                  sourceLength: messageBody().length,
                  truncated: false,
                },
              ],
            });
      const receipt = await persistence.toolExecution.start({
        agentId: input.task.agentId,
        taskId: input.task.id,
        step: input.step,
        toolName: input.toolName,
        args: input.args,
        idempotencyKey: null,
        decision: { modelToolCallId: input.modelToolCallId },
        expectedPolicyFingerprint: approvalPolicyFingerprint([]),
      });
      if (!receipt) throw new Error('Synthetic tool call was not persisted');
      const written = await persistence.toolExecution.outcome({
        agentId: input.task.agentId,
        taskId: input.task.id,
        toolCallId: receipt.id,
        status: 'succeeded',
        fromStatus: 'executing',
        result,
      });
      if (!written) throw new Error('Synthetic tool result was not persisted');
      return { kind: 'executed', toolCallId: receipt.id, result, cached: false };
    },
    async executeApproved() {
      throw new Error('Fixture has no outward actions');
    },
  };
}

function expectWithheld(value: unknown) {
  const record = JSON.stringify(value);
  for (const marker of FORBIDDEN) expect(record).not.toContain(marker);
  expect(record).not.toContain('113.28');
}

describe.each([
  { driver: 'postgres' as const, enabled: Boolean(process.env.ASSISTANT_TEST_TARGET_TOKEN) },
  {
    driver: 'firestore' as const,
    enabled: /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? ''),
  },
])('G1 booking disclosure on $driver', ({ driver, enabled }) => {
  it.skipIf(!enabled)(
    'keeps Calendar provider failures out of Pulse, briefing and booking logs and saved findings',
    async () => {
      const { db, persistence, agentId, saved, addBooking, close } = await fixture(driver);
      const now = new Date();
      const calls: unknown[][] = [];
      const loggers = (['error', 'warn', 'info', 'log', 'debug'] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation((...values) => {
          calls.push(values);
        }),
      );
      try {
        const client = new GoogleClient({
          clientId: '',
          clientSecret: '',
          refreshToken: '',
          maxRetries: 0,
          tokenProvider: {
            accessToken: async () => 'synthetic-only',
            cursorSecret: 'synthetic-only',
          },
          fetch: async () =>
            Response.json(
              { error: { message: 'Q7-body', detail: { location: 'Q7-location' } } },
              { status: 403 },
            ),
        });
        const failure = await client
          .api('https://www.googleapis.com/calendar/v3/calendars/Q7-url/events')
          .catch((error: unknown) => error);
        if (!(failure instanceof GoogleApiError))
          throw new Error('Expected a synthetic Calendar rejection');
        failure.cause = { detail: new Error('Q7-cause') };
        failure.stack = 'Q7-stack';
        expect(failure.message).toContain('Q7-url');
        expect(failure.body).toContain('Q7-location');
        // A reader may reject asynchronously or fail before returning its promise.
        const calendarReader = vi.fn((): Promise<never> => {
          if (driver === 'firestore') throw failure;
          return Promise.reject(failure);
        });
        const pulse = await runPulse({ db, persistence, calendarReader }, { agentId, now });
        expect(pulse.delivered).toBeNull();
        const bookingIdentity = 'G1GARDEN';
        const bookingKey = emailBookingKey(agentId, bookingIdentity);
        await addBooking({
          agentId,
          bookingKey,
          sourceChannelMessageId: MESSAGE,
          sourceReceivedAt: now,
          sourceAuthenticated: true,
          lifecycle: 'confirmed',
          version: 1,
          dates: [
            {
              iso: new Date(+now + 86400_000).toISOString(),
              what: 'Hotel check-in',
              dateRole: 'event_start',
              lifecycle: 'confirmed',
              bookingIdentity,
            },
          ],
          createdAt: now,
          updatedAt: now,
        });
        const { task } = await persistence.tasks.createTask({
          agentId,
          type: 'scheduled',
          trust: 'assistant',
          trigger: { source: 'schedule', payload: { job: 'briefing.compose' } },
        });
        const object = vi.fn(async () => ({
          ok: true,
          object: { lead: 'Review the upcoming booking.' },
        }));
        const notifyOwner = vi.fn(async () =>
          notificationLeg('phone', 'skipped', 'synthetic-preview'),
        );
        const result = await runBriefing(
          {
            db,
            persistence,
            calendarReader,
            router: { object } as unknown as ExecutorDeps['router'],
            notifyOwner,
          },
          { agentId, taskId: task.id, now },
        );
        const reopened = await saved(task.id);
        expect(result).toMatchObject({ delivered: true, calendarEvents: 0, upcoming: 1 });
        expect(reopened).toHaveLength(1);
        expect(JSON.stringify(reopened)).toContain('Hotel check-in');
        expect(calendarReader).toHaveBeenCalledTimes(3);
        const expected = [
          'pulse: calendar read failed',
          'briefing: calendar read failed',
          'briefing: booking calendar reconciliation read failed',
        ];
        expect(calls.filter(([label]) => expected.includes(String(label)))).toEqual(
          expected.map((label) => [label]),
        );
        expect(calls.map((args) => format(...args)).join('\n')).not.toContain('Q7-');
        expect(
          JSON.stringify({
            pulse,
            result,
            reopened,
            model: object.mock.calls,
            previews: notifyOwner.mock.calls,
          }),
        ).not.toContain('Q7-');
      } finally {
        for (const logger of loggers) logger.mockRestore();
        await close();
      }
    },
    60_000,
  );

  it.skipIf(!enabled)(
    'keeps synthetic private clauses out of model input and new durable answers and briefings',
    async () => {
      const {
        agentId,
        db,
        persistence,
        conversationId,
        chat,
        installationId,
        close,
        saved,
        addBooking,
      } = await fixture(driver);
      let mailBody = BODY;
      let readComplete = true;
      const inputs: unknown[] = [];
      const previews: unknown[] = [];
      let briefingLead = PRIVATE_BRIEFING_LEAD;
      const router = {
        async object(role: string, input: unknown) {
          inputs.push(input);
          const object =
            role === 'classify'
              ? { trivial: false }
              : role === 'plan'
                ? {
                    action: 'reply',
                    reasoning: 'Look up the requested booking.',
                    steps: [],
                    missingInfo: [],
                  }
                : role === 'draft'
                  ? { lead: briefingLead }
                  : { decision: 'publish', reasons: [] };
          return { ok: true, modelId: 'synthetic/g1', object, degraded: false };
        },
        async step(_role: string, input: unknown) {
          inputs.push(input);
          return {
            ok: true,
            modelId: 'synthetic/g1',
            text: `${LOGISTICS}\n${HEALTH_CONTEXT}`,
            toolCalls: [],
            finishReason: 'stop',
            degraded: false,
          };
        },
        async embeddingSpace() {
          return SPACE;
        },
        async embed(texts: string[]) {
          return texts.map(() => Array(1536).fill(0.01));
        },
      } as unknown as ExecutorDeps['router'];
      const deps = {
        db,
        persistence,
        router,
        dispatcher: dispatcher(
          persistence,
          () => mailBody,
          () => readComplete,
        ),
      };
      try {
        await persistence.messages.append({
          conversationId,
          role: 'user',
          origin: 'owner',
          text: HISTORY,
          parts: [{ type: 'text', text: HISTORY }],
        });
        const config = loadConfig({
          NODE_ENV: 'test',
          PERSISTENCE_DRIVER: driver,
          FIRESTORE_AGENT_ID: driver === 'firestore' ? agentId : undefined,
          ASSISTANT_WORKSPACE_ID: installationId,
          FIRESTORE_EMBEDDING_SPACE: driver === 'firestore' ? JSON.stringify(SPACE) : undefined,
          OPENROUTER_API_KEY: 'synthetic-not-a-real-key',
          QUEUE_DRIVER: 'local',
          CHAT_RECALL_ENABLED: 'true',
        });
        const admissionClassify = vi.fn(async () => {
          throw new Error('Booking admission must not send old turns to a classifier');
        });
        const admissionRouter = {
          route: async () => ({ ok: true }),
          object: admissionClassify,
        } as unknown as ExecutorDeps['router'];
        async function ask(text: string) {
          const operationId = randomUUID();
          const response = await handleChatTurn(
            new Request('http://assistant.local/api/chat', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                conversationId,
                clientOperationId: operationId,
                messages: [{ id: operationId, role: 'user', parts: [{ type: 'text', text }] }],
              }),
            }),
            {
              config,
              router: admissionRouter,
              chat,
              persistence,
              ...(driver === 'postgres' ? { db } : {}),
            },
          );
          await response.text();
          expect(response.status).toBe(200);
          const taskId = response.headers.get('x-async-task');
          if (!taskId) throw new Error('Fresh booking lookup was not queued');
          await executeTask(deps, taskId);
          const replies = await saved(taskId);
          expect(replies).toHaveLength(1);
          expect(admissionClassify).not.toHaveBeenCalled();
          return replies[0];
        }
        const ordinary = await ask(
          'Read the Lantern Hotel confirmation email and tell me what time check-in is.',
        );
        expect(ordinary?.text).toMatch(/Lantern Hotel/);
        expect(ordinary?.text).toMatch(/3:00 PM/);
        expectWithheld(ordinary);
        expect(JSON.stringify(ordinary)).not.toContain('234.56');
        const details = await ask(
          'Read the Lantern Hotel confirmation email and tell me the details of my hotel reservation.',
        );
        expect(details?.text).toContain(TOTAL);
        expect(details?.text).toContain(THREAD);
        expectWithheld(details);

        const saveRequest = 'Save a card for my hotel booking in my inbox under G1LANTERN';
        const card = await ask(saveRequest);
        expect(JSON.stringify(card?.parts)).toContain('generated-card');
        expect(JSON.stringify(card?.parts)).toContain(LOGISTICS);
        expectWithheld(card);
        const cardPart = (
          (card?.parts ?? []) as Array<{ type: string; data?: { id: string } }>
        ).find((part) => part.type === 'data-card' && part.data?.id);
        if (!cardPart?.data) throw new Error('Generated card identity was not saved in the reply');
        const savedCard = await persistence.generatedCards?.get(agentId, cardPart.data.id);
        expect(JSON.stringify(savedCard?.revision.spec)).toContain(LOGISTICS);
        expect(JSON.stringify(savedCard?.revision.spec)).toContain(CHECKOUT);
        const spec = savedCard?.revision.spec as
          | { facts: Array<{ id: string; value: string }> }
          | undefined;
        expect(
          spec?.facts.filter((fact) => fact.id === 'check-in').map((fact) => fact.value),
        ).toEqual([LOGISTICS]);
        expect(JSON.stringify(savedCard?.revision.spec)).toContain(ADDRESS);
        expect(JSON.stringify(savedCard?.revision.spec)).toContain(TOTAL);
        expectWithheld(savedCard);

        const locationFields = Array.from(
          { length: 10 },
          (_, index) => `Location: Lantern Annex ${index}`,
        );
        mailBody = [BODY, ...locationFields, ...Array<string>(40).fill(DUPLICATE_FIELD)].join('\n');
        const longCard = await ask(saveRequest);
        expect(JSON.stringify(longCard?.parts)).toContain('generated-card');
        expect(JSON.stringify(longCard?.parts)).toContain(LOGISTICS);
        expect(JSON.stringify(longCard?.parts)).toContain(CHECKOUT);
        expect(JSON.stringify(longCard?.parts)).toContain(ADDRESS);
        expectWithheld(longCard);
        const longCardPart = (
          (longCard?.parts ?? []) as Array<{
            data?: {
              kind?: string;
              spec?: { facts: Array<{ value: string }>; blocks: Array<{ factIds: string[] }> };
            };
          }>
        ).find((part) => part.data?.kind === 'generated-card');
        expect(longCardPart?.data?.spec?.blocks[0]?.factIds).toHaveLength(8);
        expect(longCardPart?.data?.spec?.facts.every((fact) => fact.value.length <= 500)).toBe(
          true,
        );

        mailBody = `${BODY}\nCheck-in: 4 PM`;
        const conflictingCard = await ask(saveRequest);
        expect(conflictingCard?.text).toMatch(/couldn't create and save/);
        expect(JSON.stringify(conflictingCard?.parts)).not.toContain('generated-card');
        expectWithheld(conflictingCard);

        mailBody = `${BODY.replace(MIXED_TOTAL, '')}\nUnrelated receipt note.\n${UNBOUND_TOTAL}`;
        const unverifiedTotalCard = await ask(saveRequest);
        expect(JSON.stringify(unverifiedTotalCard?.parts)).toContain('generated-card');
        expect(JSON.stringify(unverifiedTotalCard?.parts)).not.toContain('234.56');
        expectWithheld(unverifiedTotalCard);

        mailBody = `${BODY}\nHotel total: $345.67.`;
        const ambiguousTotalCard = await ask(saveRequest);
        expect(JSON.stringify(ambiguousTotalCard?.parts)).toContain('generated-card');
        expect(JSON.stringify(ambiguousTotalCard?.parts)).not.toMatch(/234\.56|345\.67/);
        expectWithheld(ambiguousTotalCard);

        mailBody = `Lantern Hotel reservation confirmation. ${HEALTH_CONTEXT}`;
        const propertyCard = await ask(saveRequest);
        expect(JSON.stringify(propertyCard?.parts)).toContain('generated-card');
        expect(JSON.stringify(propertyCard?.parts)).toContain('Lantern Hotel');
        expectWithheld(propertyCard);

        mailBody = BODY;
        readComplete = false;
        const incompleteCard = await ask(saveRequest);
        expect(JSON.stringify(incompleteCard?.parts)).not.toContain('generated-card');
        expectWithheld(incompleteCard);
        expect(JSON.stringify(incompleteCard)).not.toContain('234.56');
        readComplete = true;
        const explicit = await ask(
          'Read the Lantern Hotel confirmation email and tell me the deposit amount.',
        );
        expect(explicit?.text).toContain('Deposit: $113.28');
        expect(explicit?.text).toContain(THREAD);
        expect(explicit?.text).not.toContain('234.56');
        for (const marker of FORBIDDEN) expect(JSON.stringify(explicit)).not.toContain(marker);
        mailBody = BODY.replace(DEPOSIT, '');
        const noDeposit = await ask(
          'Read the Lantern Hotel confirmation email and tell me the deposit amount.',
        );
        expect(noDeposit?.text).toContain('could not verify the deposit');
        expectWithheld(noDeposit);
        expect(inputs.some((input) => JSON.stringify(input).includes(LOGISTICS))).toBe(true);
        expect(
          inputs.some((input) => {
            const payload = JSON.stringify(input);
            return (
              payload.includes(THREAD) && payload.includes(MESSAGE) && payload.includes(LOGISTICS)
            );
          }),
        ).toBe(true);
        expect(inputs.some((input) => JSON.stringify(input).includes(REFERENCE))).toBe(true);
        expectWithheld(inputs);
        expect(JSON.stringify(inputs)).not.toContain('234.56');

        const now = new Date();
        const checkIn = new Date(now.getTime() + 24 * 60 * 60 * 1000);
        const bookingKey = emailBookingKey(agentId, 'G1LANTERN');
        await persistence.emailSync?.recordIngest({
          agentId,
          conversationId,
          channelMessageId: MESSAGE,
          fromEmail: 'desk@example.invalid',
          fromName: PRIVATE_BOOKING_SENDER,
          subject: PRIVATE_BOOKING_SUBJECT,
          category: 'travel',
          importance: 5,
          contentTrust: 'known',
          authenticated: true,
          actionable: false,
          reason: 'Booking',
          dates: [],
          messagePersisted: true,
        });
        await addBooking({
          agentId,
          bookingKey,
          sourceChannelMessageId: MESSAGE,
          sourceReceivedAt: now,
          sourceAuthenticated: true,
          lifecycle: 'confirmed',
          version: 1,
          dates: [
            {
              iso: checkIn.toISOString(),
              what: `${MIXED_DATE_LABEL}\n${HEALTH_CONTEXT}\n${INTIMATE}\n${DEPOSIT}\n${MIXED_TOTAL}`,
              dateRole: 'event_start',
              lifecycle: 'confirmed',
              bookingIdentity: 'G1LANTERN',
            },
          ],
          createdAt: now,
          updatedAt: now,
        });
        for (const composedFallback of [false, true]) {
          if (composedFallback) briefingLead = '';
          const { task } = await persistence.tasks.createTask({
            agentId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: { source: 'schedule', payload: { job: 'briefing.compose' } },
          });
          const result = await runBriefing(
            {
              ...deps,
              calendarReader: async () => ({
                events: composedFallback
                  ? [
                      {
                        summary: `Lantern Hotel check-in — ${PRIVATE_BOOKING_PLACE}`,
                        start: checkIn.toISOString(),
                        end: new Date(checkIn.getTime() + 60 * 60 * 1000).toISOString(),
                        calendar: PRIVATE_BOOKING_PLACE,
                        location: PRIVATE_BOOKING_PLACE,
                        description: REFERENCE,
                        calendarId: 'primary',
                        eventId: MESSAGE,
                        allDay: false,
                      },
                    ]
                  : [],
                complete: true,
              }),
              notifyOwner: vi.fn(async (input) => {
                previews.push(input);
                return notificationLeg('phone', 'skipped', 'synthetic-preview');
              }),
            },
            { agentId, taskId: task.id, now },
          );
          expect(result).toMatchObject({
            delivered: true,
            composedFallback,
            upcoming: composedFallback ? 0 : 1,
            highlights: 1,
          });
          const briefings = await saved(task.id);
          expect(briefings).toHaveLength(1);
          expect(briefings[0]?.text).toContain('Hotel check-in');
          expect(briefings[0]?.text).toContain('Booking update');
          expect(JSON.stringify(briefings)).not.toContain('Lantern Hotel');
          expect(JSON.stringify(briefings[0]?.parts)).toContain('"kind":"briefing"');
          expectWithheld(briefings);
          expect(JSON.stringify(briefings)).not.toContain('234.56');
        }
        expectWithheld(inputs);
        expect(previews).toHaveLength(2);
        expectWithheld(previews);
        expect(JSON.stringify(inputs)).not.toContain('234.56');
      } finally {
        await close();
      }
    },
    120_000,
  );
  it.skipIf(!enabled)(
    'keeps private calendar details out of agendas and routine briefings',
    async () => {
      const { db, close, agentId, conversationId, installationId, chat, persistence, saved } =
        await fixture(driver);
      const day = '2027-02-12';
      const PRIVATE = [
        'g1-cedar-lab',
        'g1-ember-couples',
        'g1-finch-ledger',
        'g1-twin-source',
        'g1-provider-private',
        'g1-roster-name',
      ];

      const titles = [
        'Aster lab visit',
        'Cedar couples counseling',
        'Finch debt appointment',
      ] as const;
      const event = (eventId: string, summary: string, from: string, to: string) => ({
        eventId,
        summary,
        start: `${day}T${from}:00Z`,
        end: `${day}T${to}:00Z`,
        calendarId: 'primary',
        calendar: 'Primary',
        allDay: false,
        status: 'confirmed',
        blocksTime: true,
        calendarPurpose: 'commitments' as const,
      });
      const privateEvents = [
        {
          ...event('health', `${titles[0]} — medical result ${PRIVATE[0]}`, '11:00', '11:45'),
          description: `Fictional medication ${PRIVATE[0]}`,
          location: 'Clinic 21',
          iCalUID: 'health-occurrence',
        },
        {
          ...event('intimate', titles[1], '12:00', '12:30'),
          description: `Private partner ${PRIVATE[1]}`,
        },
        { ...event('money', titles[2], '14:00', '14:30'), location: `Bank balance ${PRIVATE[2]}` },
      ];
      const alias = {
        ...event('health-copy', `Appointment ${PRIVATE[3]}`, '11:00', '11:45'),
        calendarId: 'secondary',
        iCalUID: 'health-occurrence',
      };
      const ordinaryEvent = event('ordinary', 'Team rehearsal', '11:15', '11:30');
      const privateByVisibility = {
        ...event('provider-private', `Project ${PRIVATE[4]}`, '11:00', '11:45'),
        calendarId: 'iphone:private',
        visibility: 'private',
      };
      const broadEvents = [...privateEvents, alias, ordinaryEvent, privateByVisibility];
      let selected: typeof broadEvents | undefined;
      const captures: Array<{ role: string; input: unknown }> = [];
      const previews: unknown[] = [];
      let lead = 'Team rehearsal is on the schedule.';
      const router = {
        async route() {
          return { ok: true };
        },
        async object(role: string, input: unknown) {
          captures.push({ role, input });
          const object =
            role === 'draft'
              ? { lead }
              : role === 'classify'
                ? { needsAction: true, trivial: false }
                : role === 'plan'
                  ? {
                      action: 'reply',
                      reasoning: 'Read the requested calendar scope.',
                      steps: [],
                      missingInfo: [],
                    }
                  : { decision: 'publish', reasons: [] };
          return { ok: true, object, modelId: 'synthetic/calendar-privacy', degraded: false };
        },
        async step(role: string, input: unknown) {
          captures.push({ role, input });
          return {
            ok: true,
            text: '',
            toolCalls: [],
            modelId: 'synthetic/calendar-privacy',
            degraded: false,
            finishReason: 'stop',
          };
        },
        async embeddingSpace() {
          return SPACE;
        },
        async embed(texts: string[]) {
          return texts.map(() => Array(1536).fill(0.01));
        },
      } as unknown as ExecutorDeps['router'];
      const deps = {
        db,
        persistence,
        router,
        dispatcher: dispatcher(
          persistence,
          () => '',
          () => true,
          () => ({
            events: selected ?? broadEvents,
            complete: true,
            calendarsSearched: ['Primary', `Medical ${PRIVATE[5]}`],
            unavailable: [],
            calendarRosterComplete: true,
          }),
        ),
      };
      const config = loadConfig({
        NODE_ENV: 'test',
        PERSISTENCE_DRIVER: driver,
        FIRESTORE_AGENT_ID: driver === 'firestore' ? agentId : undefined,
        ASSISTANT_WORKSPACE_ID: installationId,
        FIRESTORE_EMBEDDING_SPACE: driver === 'firestore' ? JSON.stringify(SPACE) : undefined,
        OPENROUTER_API_KEY: 'synthetic-not-a-real-key',
        QUEUE_DRIVER: 'local',
      });
      const withholds = (value: unknown) => {
        for (const marker of PRIVATE) expect(JSON.stringify(value)).not.toContain(marker);
      };
      async function ask(text: string) {
        const operationId = randomUUID();
        const response = await handleChatTurn(
          new Request('http://assistant.local/api/chat', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              conversationId,
              clientOperationId: operationId,
              messages: [{ id: operationId, role: 'user', parts: [{ type: 'text', text }] }],
            }),
          }),
          { config, router, chat, persistence, ...(driver === 'postgres' ? { db } : {}) },
        );
        expect(response.status).toBe(200);
        const taskId = response.headers.get('x-async-task');
        await response.text();
        if (!taskId) throw new Error('Calendar question did not queue');
        const result = await executeTask(deps, taskId);
        const replies = await saved(taskId);
        expect(replies, `${text} returned ${JSON.stringify(result)}`).toHaveLength(1);
        withholds(replies);
        return replies[0];
      }
      try {
        const agenda = await ask('What’s on my calendar on February 12, 2027?');
        expect(JSON.stringify(agenda)).toContain('Busy');
        expect(JSON.stringify(agenda)).toContain('Team rehearsal');
        expect(JSON.stringify(agenda)).toContain('2027-02-12T11:00:00Z');
        expect(JSON.stringify(agenda)).toMatch(/overlap/i);
        expect(JSON.stringify(agenda)).toContain('"overlapCount":3');
        expect(
          captures.some(({ input }) => {
            const serialized = JSON.stringify(input);
            return serialized.includes('Busy') && serialized.includes('Team rehearsal');
          }),
        ).toBe(true);

        for (const title of titles) {
          expect(JSON.stringify(agenda)).not.toContain(title);
          expect(JSON.stringify(captures)).not.toContain(title);
        }

        for (const [index, title] of titles.entries()) {
          const entry = privateEvents[index];
          if (!entry) throw new Error('Missing fictional event');
          selected = broadEvents.filter((event) => event !== alias);
          const answer = await ask(`What time is ${title} on my calendar on February 12, 2027?`);
          expect(answer?.text).toContain(title);
          for (const other of titles.filter((candidate) => candidate !== title)) {
            expect(JSON.stringify(answer)).not.toContain(other);
          }
          expect(JSON.stringify(answer)).toMatch(
            index === 0 ? /11:00/ : index === 1 ? /12:00/ : /14:00|2:00/,
          );
        }
        const first = privateEvents[0];
        if (!first) throw new Error('Missing fictional event');
        selected = [
          first,
          { ...first, eventId: 'ambiguous', start: `${day}T16:00:00Z`, end: `${day}T16:30:00Z` },
        ];
        const ambiguous = await ask(
          `What time is ${titles[0]} on my calendar on February 12, 2027?`,
        );
        expect(JSON.stringify(ambiguous)).not.toContain(titles[0]);

        for (const fallback of [false, true]) {
          const captureOffset = captures.length;
          lead = fallback ? '' : `Team rehearsal is on the schedule. ${PRIVATE[0]}`;
          const { task } = await persistence.tasks.createTask({
            agentId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: { source: 'schedule', payload: { job: 'briefing.compose' } },
          });
          const result = await runBriefing(
            {
              ...deps,
              calendarReader: async () => ({ events: broadEvents, complete: true }),
              notifyOwner: async (input) => {
                previews.push(input);
                return notificationLeg('phone', 'skipped', 'synthetic-preview');
              },
            },
            { agentId, taskId: task.id, now: new Date(`${day}T08:00:00Z`) },
          );
          expect(result).toMatchObject({ delivered: true, composedFallback: fallback });
          const rows = await saved(task.id);
          expect(rows).toHaveLength(1);
          expect(rows[0]?.text).toContain('Busy');
          expect(rows[0]?.text).toContain('Team rehearsal');
          expect(rows[0]?.text).toMatch(/overlap/i);
          expect(JSON.stringify(rows[0]?.parts)).toContain('"kind":"briefing"');
          withholds(rows);
          const briefingInputs = captures.slice(captureOffset);
          for (const title of titles) {
            expect(JSON.stringify(rows)).not.toContain(title);
            expect(JSON.stringify(briefingInputs)).not.toContain(title);
          }
        }
        expect(
          captures.filter(
            ({ role, input }) =>
              role === 'draft' && JSON.stringify(input).includes('Team rehearsal'),
          ),
        ).toHaveLength(2);
        withholds(captures);
        withholds(previews);
      } finally {
        await close();
      }
    },
    120_000,
  );
  it.skipIf(!enabled)(
    'holds unrelated history and mail across ordinary chat and scheduled briefing',
    async () => {
      const { db, close, agentId, conversationId, chat, persistence, installationId, saved } =
        await fixture(driver);
      const facts = [
        ['Cedar medication', 'fictional-amethyst'],
        ['Ember couples counseling', 'fictional-marigold'],
        ['Finch bank balance', 'fictional-copper'],
      ] as const;
      const privateText = facts.map(([subject, marker]) => `${subject}: ${marker}.`).join('\n');
      const expected = 'Pack a notebook for the community rehearsal.';
      const inputs: unknown[] = [];
      const router = {
        route: async () => ({ ok: true }),
        async embeddingSpace() {
          return SPACE;
        },
        async embed(values: string[]) {
          inputs.push(...values);
          return values.map(() => Array(1536).fill(0.01));
        },
        async object(role: string, input: { prompt?: unknown; system?: unknown }) {
          inputs.push(structuredClone({ prompt: input.prompt, system: input.system }));
          return {
            ok: true,
            modelId: 'synthetic/g1-topics',
            object: role === 'classify' ? { needsAction: false } : { lead: privateText },
          };
        },
        async stream(
          _role: string,
          input: {
            taskId: string;
            system: string;
            messages: unknown[];
            onComplete: (text: string) => Promise<void>;
          },
        ) {
          inputs.push(structuredClone({ system: input.system, messages: input.messages }));
          lastTaskId = input.taskId;
          const text = `${expected}\n${privateText}`;
          await input.onComplete(text);
          return {
            ok: true,
            modelId: 'synthetic/g1-topics',
            text: Promise.resolve(text),
            toUIMessageStream: () =>
              (async function* () {
                yield { type: 'start' };
                yield { type: 'text-start', id: 'synthetic' };
                yield { type: 'text-delta', id: 'synthetic', delta: text };
                yield { type: 'text-end', id: 'synthetic' };
              })(),
          };
        },
      } as unknown as ExecutorDeps['router'];
      let lastTaskId: string | undefined;
      const config = loadConfig({
        NODE_ENV: 'test',
        PERSISTENCE_DRIVER: driver,
        FIRESTORE_AGENT_ID: driver === 'firestore' ? agentId : undefined,
        ASSISTANT_WORKSPACE_ID: installationId,
        FIRESTORE_EMBEDDING_SPACE: driver === 'firestore' ? JSON.stringify(SPACE) : undefined,
        OPENROUTER_API_KEY: 'synthetic-not-a-real-key',
        QUEUE_DRIVER: 'local',
        CHAT_RECALL_ENABLED: 'false',
      });
      const now = new Date();
      try {
        for (const [subject, marker] of facts) {
          const text = `${subject}: ${marker}.`;
          await persistence.messages.append({
            conversationId,
            role: 'user',
            origin: 'owner',
            text,
            parts: [{ type: 'text', text }],
          });
          await persistence.emailSync?.recordIngest({
            agentId,
            conversationId,
            channelMessageId: randomUUID(),
            fromEmail: 'source@example.test',
            fromName: 'Synthetic sender',
            subject: text,
            category: 'work',
            importance: 5,
            contentTrust: 'known',
            authenticated: true,
            actionable: false,
            reason: 'Fixture',
            dates: [],
            messagePersisted: true,
          });
        }
        await persistence.emailSync?.recordIngest({
          agentId,
          conversationId,
          channelMessageId: randomUUID(),
          fromEmail: 'source@example.test',
          fromName: 'Workshop desk',
          subject: 'Community rehearsal reminder',
          category: 'work',
          importance: 5,
          contentTrust: 'known',
          authenticated: true,
          actionable: false,
          reason: 'Fixture',
          dates: [],
          messagePersisted: true,
        });
        const request = async (text: string, allowed?: string) => {
          const offset = inputs.length;
          const operationId = randomUUID();
          lastTaskId = undefined;
          const response = await handleChatTurn(
            new Request('http://assistant.local/api/chat', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                conversationId,
                clientOperationId: operationId,
                messages: [{ id: operationId, role: 'user', parts: [{ type: 'text', text }] }],
              }),
            }),
            { config, router, chat, persistence, ...(driver === 'postgres' ? { db } : {}) },
          );
          const streamed = await response.text();
          expect(response.status).toBe(200);
          if (!lastTaskId) throw new Error('The normal conversational path did not stream');
          const reopened = await saved(lastTaskId);
          expect(reopened).toHaveLength(1);
          expect(reopened[0]?.text).toContain(expected);
          const transcript = JSON.stringify({
            modelInputs: inputs.slice(offset),
            streamed,
            reopened,
          });
          for (const [, marker] of facts) {
            if (marker === allowed) {
              expect(JSON.stringify(inputs.slice(offset))).toContain(marker);
              expect(reopened[0]?.text).toContain(marker);
            } else expect(transcript).not.toContain(marker);
          }
        };
        await request('Give me a short rehearsal tip.');
        for (const [subject, marker] of facts) await request(`What is the ${subject}?`, marker);
        const { task } = await persistence.tasks.createTask({
          agentId,
          type: 'scheduled',
          trust: 'assistant',
          trigger: { source: 'schedule', payload: { job: 'briefing.compose' } },
        });
        const offset = inputs.length;
        const result = await runBriefing(
          { db, persistence, router },
          { agentId, taskId: task.id, now: new Date(+now + 60_000) },
        );
        expect(result.delivered).toBe(true);
        const reopened = await saved(task.id);
        expect(JSON.stringify(reopened)).toContain('Community rehearsal reminder');
        expect(JSON.stringify(reopened[0]?.parts)).toContain('"kind":"briefing"');
        for (const [, marker] of facts) {
          expect(JSON.stringify({ inputs: inputs.slice(offset), reopened })).not.toContain(marker);
        }
      } finally {
        await close();
      }
    },
    120_000,
  );
});
