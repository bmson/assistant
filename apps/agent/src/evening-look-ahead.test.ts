import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordOwnerForegroundWithRepository } from '@assistant/application';
import { eveningCandidateActivityView } from '@assistant/application/tasks';
import { type ExecutorDeps, executeTask, runBriefing, runDueSchedules } from '@assistant/core';
import {
  agents,
  commitments,
  conversations,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  emailIngest,
  messages,
  proactiveMoments,
  schedules,
  signals,
  tasks,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreScheduleRepository,
  readFirestoreEveningActivity,
} from '@assistant/firestore';
import {
  type DeliverySignal,
  EVENING_LOOK_AHEAD_LABEL,
  emailTextHash,
  planDeliveryAdmission,
  prepareDeliverySignal,
  TOMORROW_CHECK_SCHEDULE,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { postgresPulseRepository } from '../../../packages/core/src/proactive/pulse.js';
import { readPostgresEveningDeliveries } from '../../../packages/core/src/workflow/briefing.js';
import { nextRun } from '../../../packages/core/src/workflow/schedule-time.js';
import { encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const TIMEZONE = 'America/Los_Angeles';
const NIGHT = new Date('2026-11-01T02:30:00Z'); // Saturday 19:30 PDT, before the fall clock change.
const DEADLINE = new Date('2026-11-02T02:00:00Z'); // Sunday 18:00 PST, Monday in UTC.
const LEGACY_TEMPLATE = TOMORROW_CHECK_SCHEDULE.taskTemplate;
const CUSTOM_TEMPLATE = { ...LEGACY_TEMPLATE, instruction: 'My personal evening checklist' };
const FORM_TITLE = 'Submit the school activity form';
const NEXT_STEP = 'Open the school portal';
const SPACE = { provider: 'synthetic', model: 'evening-fixture', dimensions: 1536, revision: '1' };

function forbidden<T>(name: string): T {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(`Evening job accessed ${name}`);
      },
    },
  ) as T;
}

describe('Evening look-ahead through the ordinary scheduler', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `saves verified evening findings through ${driver}`,
      async () => {
        vi.stubEnv('METADATA_SERVER_DETECTION', 'none');
        const postgres = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
        const store = driver === 'firestore' ? emulatorStore(() => new Date()) : undefined;
        const db = postgres?.db ?? forbidden<Db>('SQL');
        // PostgreSQL timestamps durable messages with its real storage clock.
        const readbackHorizon = new Date(Math.max(Date.now(), +DEADLINE) + 86_400_000);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NIGHT);
        try {
          const agentId = randomUUID();
          const conversationId = randomUUID();
          const scheduleId = randomUUID();
          const messageId = randomUUID();
          const commitmentId = randomUUID();
          const owner = {
            id: agentId,
            name: 'Synthetic Owner',
            email: `${agentId}@example.test`,
            timezone: TIMEZONE,
            workspacePrefix: `test/${agentId}`,
          };
          const conversation = {
            id: conversationId,
            agentId,
            channel: 'chat',
            trust: 'owner',
            title: 'Owner chat',
            isPrimary: true,
            archivedAt: null,
            metadata: {},
            createdAt: NIGHT,
            updatedAt: NIGHT,
          };
          const source = {
            id: messageId,
            conversationId,
            role: 'user',
            origin: 'owner',
            hiddenAt: null,
            text: `${FORM_TITLE} Sunday at 6 PM. ${NEXT_STEP}.`,
            parts: [],
            createdAt: NIGHT,
          };
          const schedule = {
            id: scheduleId,
            agentId,
            name: TOMORROW_CHECK_SCHEDULE.name,
            cron: '30 19 * * 6',
            nextRunAt: NIGHT,
            enabled: false,
            taskTemplate: LEGACY_TEMPLATE,
            createdAt: NIGHT,
            updatedAt: NIGHT,
          };
          const commitment = {
            id: commitmentId,
            agentId,
            conversationId,
            sourceMessageId: messageId,
            sourceOccurrenceKey: `v1:${agentId}:${conversationId}:promise:${messageId}`,
            kind: 'promise',
            title: FORM_TITLE,
            nextAction: NEXT_STEP,
            details: 'Synthetic fee $37.41',
            contentHash: 'fixture',
            status: 'open',
            snoozedUntil: null,
            resolvedAt: null,
            dueAt: DEADLINE,
            createdAt: NIGHT,
            updatedAt: NIGHT,
          };
          if (store) {
            await store.doc('agents', agentId).set(encodeRecord(owner));
            await store.doc('conversations', conversationId).set(encodeRecord(conversation));
            await store.doc('messages', messageId).set(encodeRecord(source));
            await store.doc('schedules', scheduleId).set(encodeRecord(schedule));
          } else {
            // This disposable store is already seeded for a different owner.
            // Its due jobs must not compete with the fixture's clock.
            await db.update(schedules).set({ enabled: false });
            await db.insert(agents).values(owner);
            await db.insert(conversations).values(conversation);
            await db.insert(messages).values(source);
            await db.insert(schedules).values(schedule);
          }
          const repository = store ? new FirestoreScheduleRepository(store) : db;
          const persistence = store
            ? createFirestoreExecutionPersistence(store, agentId, SPACE)
            : createPostgresExecutionPersistence(db);
          const notifyOwner = vi.fn<NonNullable<ExecutorDeps['notifyOwner']>>();
          const plan = vi.fn(
            async (_role: string, _options: { taskId: string; prompt?: string }) => ({
              ok: true,
              object: {
                action: 'reply',
                reasoning: 'Routine calendar and mail fixture',
                steps: [],
                missingInfo: [],
              },
            }),
          );
          const step = vi.fn(async (_role: string, _options: { taskId: string }) => ({
            ok: true,
            modelId: 'synthetic-legacy',
            degraded: false,
            text: '',
            finishReason: 'stop',
            toolCalls: [],
          }));
          const deps: ExecutorDeps = {
            db,
            persistence,
            notifyOwner,
            router: {
              object: plan,
              step,
              embed: vi
                .fn()
                .mockResolvedValue([
                  Array.from({ length: 1536 }, (_, index) => (index === 0 ? 1 : 0)),
                ]),
              embeddingSpace: () => SPACE,
            } as unknown as ExecutorDeps['router'],
            dispatcher: {
              toolDefs: () => [],
              dispatch: forbidden('provider tool dispatch'),
            } as unknown as ExecutorDeps['dispatcher'],
          };
          async function editSchedule(
            update: Partial<Omit<typeof schedule, 'taskTemplate'>> & {
              taskTemplate?: { type: 'scheduled'; budgetUsdLimit: string; instruction: string };
            },
          ) {
            if (store) await store.doc('schedules', scheduleId).update(encodeRecord(update));
            else await db.update(schedules).set(update).where(eq(schedules.id, scheduleId));
          }
          async function editCommitment(
            update: Partial<Omit<typeof commitment, 'resolvedAt' | 'snoozedUntil'>> & {
              resolvedAt?: Date | null;
              snoozedUntil?: Date | null;
            },
          ) {
            if (store) await store.doc('commitments', commitmentId).update(encodeRecord(update));
            else await db.update(commitments).set(update).where(eq(commitments.id, commitmentId));
          }
          async function hideSource(hiddenAt: Date | null) {
            if (store) await store.doc('messages', messageId).update({ hiddenAt });
            else await db.update(messages).set({ hiddenAt }).where(eq(messages.id, messageId));
          }
          const fire = () => runDueSchedules(repository, TIMEZONE, { now: new Date() });
          async function takeOccurrence(minute: number): Promise<string> {
            const clock = new Date(NIGHT.getTime() + minute * 60_000);
            vi.setSystemTime(clock);
            await editSchedule({ nextRunAt: clock, enabled: true });
            const [result] = await fire();
            expect(result?.schedule).toBe(schedule.name);
            if (!result) throw new Error('No ordinary evening occurrence');
            return result.taskId;
          }
          async function executeLegacy(taskId: string) {
            const result = await executeTask(deps, taskId);
            expect(result, JSON.stringify(result)).toMatchObject({ outcome: 'done' });
            expect(plan.mock.calls.some(([, options]) => options.taskId === taskId)).toBe(true);
            expect(step.mock.calls.some(([, options]) => options.taskId === taskId)).toBe(true);
          }
          async function readHistory() {
            return persistence.executionContext.seedHistory({
              agentId,
              conversationId,
              before: readbackHorizon,
            });
          }
          async function readCards() {
            const history = await readHistory();
            return history.filter(
              (message) =>
                message.role === 'assistant' && message.text === EVENING_LOOK_AHEAD_LABEL,
            );
          }

          expect(await fire()).toEqual([]);
          async function readSchedule() {
            return store
              ? (await store.doc('schedules', scheduleId).get()).data()
              : (await db.select().from(schedules).where(eq(schedules.id, scheduleId)))[0];
          }
          expect((await readSchedule())?.enabled).toBe(false);

          await editSchedule({ taskTemplate: CUSTOM_TEMPLATE });
          const customId = await takeOccurrence(1);
          expect(
            (await persistence.executionContext.getTask(agentId, customId))?.trigger,
          ).toMatchObject({
            payload: { instruction: CUSTOM_TEMPLATE.instruction, eveningCommitmentCheck: false },
          });
          expect((await readSchedule())?.cron).toBe(schedule.cron);

          const outOfWindow = { ...commitment, dueAt: new Date('2026-11-02T08:00:00Z') };
          if (store) await store.doc('commitments', commitmentId).set(encodeRecord(outOfWindow));
          else await db.insert(commitments).values(outOfWindow);
          await editSchedule({ taskTemplate: LEGACY_TEMPLATE });
          const quietId = await takeOccurrence(2);
          expect(
            (await persistence.executionContext.getTask(agentId, quietId))?.trigger,
          ).toMatchObject({
            payload: { eveningCommitmentCheck: true, instruction: LEGACY_TEMPLATE.instruction },
          });
          await executeLegacy(quietId);
          expect(await readCards()).toEqual([]);

          const readCommitments = vi.spyOn(persistence.ownerContext, 'listOpenCommitments');
          readCommitments.mockRejectedValueOnce(new Error('synthetic source failure'));
          await executeLegacy(await takeOccurrence(3));
          expect(await readCards()).toEqual([]);

          await editCommitment({ dueAt: DEADLINE });
          // Capture the source before a real concurrent source mutation wins the publication race.
          readCommitments.mockRestore();
          const read = persistence.ownerContext.listOpenCommitments.bind(persistence.ownerContext);
          const raceRead = vi.spyOn(persistence.ownerContext, 'listOpenCommitments');
          raceRead.mockImplementationOnce(async (input) => {
            const observed = await read(input);
            await editCommitment({ status: 'resolved', resolvedAt: new Date() });
            return observed;
          });
          await executeLegacy(await takeOccurrence(4));
          expect(await readCards()).toEqual([]);
          await editCommitment({ status: 'open', resolvedAt: null });
          raceRead.mockImplementationOnce(async (input) => {
            const observed = await read(input);
            await hideSource(new Date());
            return observed;
          });
          await executeLegacy(await takeOccurrence(5));
          expect(await readCards()).toEqual([]);
          await hideSource(null);

          const late = await takeOccurrence(6);
          vi.setSystemTime(new Date('2026-11-01T08:00:00Z'));
          await executeLegacy(late);
          expect(await readCards()).toEqual([]);

          // A real eligible promise stays quiet under the retired stale status.
          await editCommitment({ status: 'stale' });
          await executeLegacy(await takeOccurrence(7));
          expect(await readCards()).toEqual([]);
          await editCommitment({ status: 'open' });

          // The same promise stays quiet once the owner changes the template.
          await editSchedule({ taskTemplate: CUSTOM_TEMPLATE });
          const edited = await takeOccurrence(8);
          const readsBeforeCustom = raceRead.mock.calls.length;
          step.mockResolvedValueOnce({
            ok: true,
            modelId: 'synthetic-legacy',
            degraded: false,
            text: 'Custom checklist checked.',
            finishReason: 'stop',
            toolCalls: [],
          });
          await executeLegacy(edited);
          expect(raceRead.mock.calls.length).toBe(readsBeforeCustom);
          expect(await readCards()).toEqual([]);
          await editSchedule({ taskTemplate: LEGACY_TEMPLATE });

          // The publication check also fences an owner edit after selection.
          raceRead.mockImplementationOnce(async (input) => {
            const observed = await read(input);
            await editSchedule({ taskTemplate: CUSTOM_TEMPLATE });
            return observed;
          });
          await executeLegacy(await takeOccurrence(9));
          expect(await readCards()).toEqual([]);
          await editSchedule({ taskTemplate: LEGACY_TEMPLATE });

          const positiveId = await takeOccurrence(10);
          const duplicateId = await takeOccurrence(11);
          await Promise.all([executeLegacy(positiveId), executeLegacy(duplicateId)]);
          const published = await readCards();
          expect(published).toHaveLength(1);
          expect(published[0]).toMatchObject({
            text: EVENING_LOOK_AHEAD_LABEL,
            parts: expect.arrayContaining([
              expect.objectContaining({
                type: 'data-card',
                data: expect.objectContaining({
                  kind: 'proactive-alert',
                  category: 'commitment',
                  title: FORM_TITLE,
                  summary: NEXT_STEP,
                  dueAt: DEADLINE.toISOString(),
                  commitmentAction: {
                    id: commitmentId,
                    dueAt: DEADLINE.toISOString(),
                    expectedUpdatedAt: NIGHT.toISOString(),
                  },
                  details: [{ label: 'Due', value: 'Tomorrow 6:00 PM' }],
                }),
              }),
            ]),
          });
          expect(JSON.stringify(published)).not.toContain('37.41');
          const inventory = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
          if (inventory)
            writeFileSync(
              join(inventory, `${driver}-commitment-parts.json`),
              JSON.stringify(published[0]?.parts),
            );
          const pulse = store ? persistence.pulse : postgresPulseRepository(db);
          expect(
            await pulse?.dueCommitments(agentId, {
              now: new Date('2026-11-01T21:00:00Z'),
              until: DEADLINE,
              limit: 5,
            }),
          ).toMatchObject([{ id: commitmentId }]);
          expect(
            await persistence.ownerContext.listOpenCommitments({
              agentId,
              now: new Date('2026-11-01T15:30:00Z'),
              limit: 5,
            }),
          ).toMatchObject([{ id: commitmentId }]);
          expect(notifyOwner).not.toHaveBeenCalled();

          // Tasks queued by the old scheduler still use the shipped prompt.
          const legacyQueued = await takeOccurrence(12);
          const queued = await persistence.executionContext.getTask(agentId, legacyQueued);
          if (!queued?.trigger || typeof queued.trigger !== 'object')
            throw new Error('Scheduled trigger missing');
          const { payload, ...trigger } = queued.trigger as { payload: Record<string, unknown> };
          const { eveningCommitmentCheck: _marker, ...legacyPayload } = payload;
          const legacyTrigger = {
            ...trigger,
            payload: { ...legacyPayload, instruction: LEGACY_TEMPLATE.instruction },
          };
          if (store) await store.doc('tasks', legacyQueued).update({ trigger: legacyTrigger });
          else
            await db
              .update(tasks)
              .set({ trigger: legacyTrigger })
              .where(eq(tasks.id, legacyQueued));
          const readsBeforeLegacy = raceRead.mock.calls.length;
          await executeLegacy(legacyQueued);
          expect(raceRead.mock.calls.length).toBeGreaterThan(readsBeforeLegacy);
          expect(await readCards()).toHaveLength(1);
          const builtInPlan = plan.mock.calls.find(([, options]) => options.taskId === quietId);
          expect(builtInPlan?.[1].prompt).toContain('calendar.list_events');
          expect(builtInPlan?.[1].prompt).toContain('gmail.search');

          // The same normal executor and notice repository now receive a
          // synthetic Google exception and fresh point read.
          const regularEvent = {
            calendarId: 'owner@example.test',
            eventId: 'choir-exception',
            recurringEventId: 'choir-series',
            summary: 'Choir rehearsal',
            calendar: 'Owner calendar',
            originalStartTime: DEADLINE.toISOString(),
            start: DEADLINE.toISOString(),
            end: '2026-11-02T03:00:00Z',
            status: 'confirmed',
            allDay: false,
          };
          const movedEvent = {
            ...regularEvent,
            start: '2026-11-03T17:00:00Z',
            end: '2026-11-03T18:00:00Z',
          };
          const calendarList = vi.fn(async () => ({ events: [movedEvent], complete: true }));
          const calendarCurrent = vi.fn(async () => movedEvent);
          deps.eveningCalendarReader = { list: calendarList, current: calendarCurrent };

          calendarList.mockResolvedValueOnce({ events: [regularEvent], complete: true });
          await executeLegacy(await takeOccurrence(13));
          calendarList.mockResolvedValueOnce({ events: [movedEvent], complete: false });
          await executeLegacy(await takeOccurrence(14));
          expect(calendarCurrent).not.toHaveBeenCalled();
          expect(await readCards()).toHaveLength(1);

          const invalidTimestampEvents = [
            { ...movedEvent, originalStartTime: '2026-11-02T02:00:00' },
            { ...movedEvent, start: '2026-11-31T17:00:00Z', end: '2026-12-01T18:00:00Z' },
          ];
          calendarList.mockResolvedValueOnce({ events: invalidTimestampEvents, complete: true });
          await executeLegacy(await takeOccurrence(15));
          expect(calendarCurrent).not.toHaveBeenCalled();

          calendarCurrent.mockResolvedValueOnce({
            ...movedEvent,
            recurringEventId: 'other-series',
          });
          await executeLegacy(await takeOccurrence(16));
          calendarCurrent.mockResolvedValueOnce(regularEvent);
          await executeLegacy(await takeOccurrence(17));
          calendarCurrent.mockRejectedValueOnce(new Error('provider permission withdrawn'));
          await executeLegacy(await takeOccurrence(18));
          expect(await readCards()).toHaveLength(1);

          calendarCurrent.mockImplementationOnce(async () => {
            await editSchedule({ enabled: false });
            return movedEvent;
          });
          await executeLegacy(await takeOccurrence(19));
          expect(await readCards()).toHaveLength(1);

          calendarCurrent.mockResolvedValueOnce({
            ...movedEvent,
            originalStartTime: '2026-11-01T18:00:00-08:00',
          });
          await executeLegacy(await takeOccurrence(20));
          expect(await readCards()).toHaveLength(2);
          await executeLegacy(await takeOccurrence(21));
          const withMove = await readCards();
          expect(withMove).toHaveLength(2);
          expect(withMove.flatMap((message) => message.parts)).toContainEqual({
            type: 'data-card',
            data: expect.objectContaining({
              kind: 'proactive-alert',
              category: 'event',
              urgencyLabel: 'Moved',
              title: 'Choir rehearsal',
              details: [
                { label: 'Originally', value: 'Sunday, November 1, 2026 at 6:00 PM PST' },
                { label: 'Now', value: 'Tuesday, November 3, 2026 at 9:00 AM PST' },
              ],
            }),
          });

          // Sunday evening is 25 hours after Saturday evening at the DST boundary.
          const cancelledEvent = {
            ...regularEvent,
            status: 'cancelled',
            summary: '',
            originalStartTime: '2026-11-02',
            start: '',
            end: '',
          };
          calendarList.mockResolvedValue({ events: [cancelledEvent], complete: true });
          calendarCurrent.mockResolvedValue(cancelledEvent);
          await executeLegacy(await takeOccurrence(25 * 60));
          const withCancellation = await readCards();
          expect(withCancellation).toHaveLength(3);
          expect(withCancellation.flatMap((message) => message.parts)).toContainEqual({
            type: 'data-card',
            data: expect.objectContaining({
              category: 'event',
              urgencyLabel: 'Cancelled',
              title: 'Recurring calendar event',
              details: [{ label: 'Originally', value: 'Monday, November 2, 2026' }],
            }),
          });
          expect(notifyOwner).not.toHaveBeenCalled();

          calendarList.mockResolvedValue({ events: [cancelledEvent], complete: false });
          const briefingStore = persistence.briefing;
          const readDelivery = store
            ? briefingStore?.eveningDeliveries?.bind(briefingStore)
            : readPostgresEveningDeliveries.bind(null, db);
          if (!readDelivery) throw new Error('Missing real evening mail reader');
          const readMail = vi.fn(readDelivery);
          deps.eveningDeliveryReader = readMail;
          const eveningMinute = 25 * 60;
          const oldDate = '2026-11-04';
          const revisedDate = '2026-11-02';
          const shipment = 'SYNTHETIC-PACKAGE-PRIVATE';
          async function insertMail(text: string, receivedAt: Date) {
            const providerMessageId = randomUUID();
            const sourceId = randomUUID();
            const channelMessageId = `gmail:${providerMessageId}`;
            const hash = emailTextHash(text);
            const admitted = {
              id: randomUUID(),
              agentId,
              conversationId,
              channelMessageId,
              providerMessageId,
              providerReceivedAt: receivedAt,
              fromEmail: 'dispatch@example.test',
              contentTrust: 'known',
              authenticated: true,
              ingestMode: 'direct',
              pipelineStage: 'message_persisted',
              scoreStatus: 'prepared',
              messagePersisted: true,
              admittedSourceKind: 'message',
              admittedSourceId: sourceId,
              emailContentProvenance: {
                version: 1 as const,
                mode: 'direct' as const,
                authenticated: true,
                sourceLength: text.length,
                storedLength: text.length,
                sourceHash: hash,
                bodyHash: hash,
                messageHash: hash,
                prefixLength: 0,
                hasExternalOrUnknown: false,
                spans: [{ start: 0, end: text.length, author: 'sender' as const }],
                parts: [],
              },
              createdAt: receivedAt,
              updatedAt: receivedAt,
            };
            const message = {
              ...source,
              id: sourceId,
              channelMessageId,
              text,
              origin: 'known_contact',
            };
            const signal = prepareDeliverySignal(admitted, text, sourceId);
            if (!signal) throw new Error('Missing fixture shipment signal');
            if (store) {
              await store.doc('messages', sourceId).set(encodeRecord(message));
              await store.doc('emailIngest', admitted.id).set(encodeRecord(admitted));
            } else {
              await db.insert(messages).values(message);
              await db.insert(emailIngest).values(admitted);
            }
            return { sourceId, signal, channelMessageId, ingestId: admitted.id };
          }
          async function saveSignal(signal: DeliverySignal) {
            if (store) await store.doc('signals', signal.id).set(encodeRecord(signal));
            else
              await db
                .insert(signals)
                .values({ ...signal, record: signal })
                .onConflictDoUpdate({ target: signals.id, set: { record: signal } });
          }
          async function hideMail(sourceId: string, hiddenAt: Date | null) {
            if (store) await store.doc('messages', sourceId).update({ hiddenAt });
            else await db.update(messages).set({ hiddenAt }).where(eq(messages.id, sourceId));
          }
          const original = await insertMail(
            `Store delivery ${shipment} is scheduled for ${oldDate}.`,
            new Date(+NIGHT - 120_000),
          );
          await saveSignal(original.signal);
          const routine = await insertMail(
            `Store delivery ROUTINE-PACKAGE is scheduled for ${revisedDate}.`,
            new Date(+NIGHT - 120_000),
          );
          await saveSignal(routine.signal);
          await executeLegacy(await takeOccurrence(eveningMinute + 1));
          expect(await readCards()).toHaveLength(3);
          if (store) await store.doc('signals', routine.signal.id).delete();
          else await db.delete(signals).where(eq(signals.id, routine.signal.id));

          const replacement = await insertMail(
            `Store delivery ${shipment} was moved from ${oldDate}. The current delivery date is ${revisedDate}.`,
            new Date(+NIGHT - 60_000),
          );
          const change = planDeliveryAdmission(replacement.signal, [original.signal]);
          if (!change?.close) throw new Error('Missing superseded shipment evidence');
          await saveSignal(change.close);
          await saveSignal(change.next);
          const editMailObligation = async (
            obligationStatus: 'open' | 'resolved' | 'snoozed',
            obligationSnoozedUntil: Date | null = null,
          ) => {
            const update = { obligationStatus, obligationSnoozedUntil };
            if (store)
              await store.doc('emailIngest', replacement.ingestId).update(encodeRecord(update));
            else
              await db
                .update(emailIngest)
                .set(update)
                .where(eq(emailIngest.id, replacement.ingestId));
          };

          await editSchedule({ taskTemplate: CUSTOM_TEMPLATE });
          const customMailId = await takeOccurrence(eveningMinute + 2);
          const priorMailReads = readMail.mock.calls.length;
          step.mockImplementationOnce(async () => ({
            ok: true,
            modelId: 'synthetic-legacy',
            degraded: false,
            text: 'Custom schedule response',
            finishReason: 'stop',
            toolCalls: [],
          }));
          await executeLegacy(customMailId);
          expect(readMail).toHaveBeenCalledTimes(priorMailReads);
          await editSchedule({ taskTemplate: LEGACY_TEMPLATE });

          const assistantHistory = async () =>
            (await readHistory()).filter(({ role }) => role === 'assistant');
          const beforeQuietMail = await assistantHistory();
          readMail.mockRejectedValueOnce(new Error('mail unavailable'));
          await executeLegacy(await takeOccurrence(eveningMinute + 3));
          expect(await assistantHistory()).toEqual(beforeQuietMail);
          const withdraw = vi.fn(() => hideMail(replacement.sourceId, new Date()));
          readMail.mockImplementationOnce(async (...args) => {
            const observed = await readDelivery(...args);
            if (observed.some(({ signalId }) => signalId === change.next.id)) await withdraw();
            return observed;
          });
          await executeLegacy(await takeOccurrence(eveningMinute + 4));
          expect(withdraw).toHaveBeenCalledTimes(1);
          expect(await assistantHistory()).toEqual(beforeQuietMail);
          await hideMail(replacement.sourceId, null);

          await editMailObligation('snoozed', new Date(+NIGHT + 27 * 60 * 60_000));
          await executeLegacy(await takeOccurrence(eveningMinute + 5));
          expect(await assistantHistory()).toEqual(beforeQuietMail);
          await editMailObligation('open');
          const resolveAfterRead = vi.fn(() => editMailObligation('resolved'));
          readMail.mockImplementationOnce(async (...args) => {
            const observed = await readDelivery(...args);
            if (observed.some(({ signalId }) => signalId === change.next.id))
              await resolveAfterRead();
            return observed;
          });
          await executeLegacy(await takeOccurrence(eveningMinute + 6));
          expect(resolveAfterRead).toHaveBeenCalledTimes(1);
          expect(await assistantHistory()).toEqual(beforeQuietMail);
          await editMailObligation('open');

          const mailId = await takeOccurrence(eveningMinute + 7);
          const repeatMailId = await takeOccurrence(eveningMinute + 8);
          const calendarReadsBeforeMail = calendarList.mock.calls.length;
          await Promise.all([executeLegacy(mailId), executeLegacy(repeatMailId)]);
          expect(calendarList.mock.calls.length).toBeGreaterThan(calendarReadsBeforeMail);
          await executeLegacy(await takeOccurrence(eveningMinute + 9));
          const withMail = await readCards();
          expect(withMail).toHaveLength(4);
          expect(withMail.flatMap((message) => message.parts)).toContainEqual({
            type: 'data-card',
            data: expect.objectContaining({
              title: 'Delivery moved to tomorrow',
              details: [
                { label: 'Originally', value: oldDate },
                { label: 'Now', value: revisedDate },
              ],
            }),
          });
          expect(JSON.stringify(withMail)).not.toContain(shipment);
          expect(notifyOwner).not.toHaveBeenCalled();

          const mailMoments = async () =>
            store
              ? (
                  await store.collection('proactiveMoments').where('agentId', '==', agentId).get()
                ).docs.map((doc) => doc.get('momentKey'))
              : (
                  await db
                    .select()
                    .from(proactiveMoments)
                    .where(eq(proactiveMoments.agentId, agentId))
                ).map(({ momentKey }) => momentKey);
          expect(await mailMoments()).toEqual([]);
          const morning = new Date('2026-11-02T16:05:00Z');
          vi.setSystemTime(morning);
          const briefing = await runBriefing(
            { db, persistence, router: deps.router },
            { agentId, now: morning },
          );
          expect(briefing.outcome?.kind).toBe('delivered');
          expect(await mailMoments()).toEqual([`delivery-today:${replacement.channelMessageId}`]);

          deps.builtInEveningLookAhead = true;
          const foregroundSchedules = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          const foreground = () =>
            recordOwnerForegroundWithRepository(foregroundSchedules, owner, new Date());
          const executeBuiltIn = async (taskId: string) => {
            const plannerCalls = plan.mock.calls.length;
            const modelCalls = step.mock.calls.length;
            expect(await executeTask(deps, taskId)).toMatchObject({ outcome: 'done' });
            expect(plan).toHaveBeenCalledTimes(plannerCalls);
            expect(step).toHaveBeenCalledTimes(modelCalls);
          };
          // A cutover after the two older cards were saved must retain the
          // newly available commitment without repeating those cards.
          await editCommitment({
            dueAt: new Date('2026-11-03T02:00:00Z'),
            status: 'open',
            resolvedAt: null,
          });
          calendarList.mockResolvedValue({ events: [cancelledEvent], complete: true });
          calendarCurrent.mockResolvedValue(cancelledEvent);
          await executeBuiltIn(await takeOccurrence(eveningMinute + 10));
          const savedAcrossUpgrade = (await readCards()).slice(4);
          expect(savedAcrossUpgrade).toHaveLength(1);
          const upgradeParts = savedAcrossUpgrade[0]?.parts;
          if (!Array.isArray(upgradeParts)) throw new Error('Missing saved upgrade card');
          expect(upgradeParts.filter((part) => part?.type === 'data-card')).toEqual([
            expect.objectContaining({ data: expect.objectContaining({ title: FORM_TITLE }) }),
          ]);

          const mondayEvening = eveningMinute + 24 * 60;
          const quietAt = new Date(+NIGHT + mondayEvening * 60_000);
          vi.setSystemTime(new Date(+quietAt - 60_000));
          const cron = TOMORROW_CHECK_SCHEDULE.cron;
          expect(nextRun(cron, TIMEZONE, new Date())).toEqual(quietAt);
          await editSchedule({ enabled: true, cron, nextRunAt: nextRun(cron, TIMEZONE) });
          const beforeReplacement = await assistantHistory();
          expect(await foreground()).toEqual({ ok: true, wakeBriefFired: false });
          expect((await foregroundSchedules.getByName(agentId, schedule.name))?.nextRunAt).toEqual(
            quietAt,
          );
          expect(await fire()).toEqual([]);
          vi.setSystemTime(quietAt);
          const [defaultRun] = await fire();
          expect(defaultRun?.schedule).toBe(TOMORROW_CHECK_SCHEDULE.name);
          if (!defaultRun) throw new Error('No default 19:30 evening occurrence');
          const quiet = defaultRun.taskId;
          expect(await fire()).toEqual([]);
          await executeBuiltIn(quiet);
          expect(await persistence.executionContext.getTask(agentId, quiet)).toMatchObject({
            status: 'done',
            progress: 'evening: no verified findings',
          });
          expect(await assistantHistory()).toEqual(beforeReplacement);
          const currentEveningActivity = async (targetDay: string) =>
            store
              ? (
                  await readFirestoreEveningActivity(store, agentId, new Date(Date.now() + 1))
                ).filter((row) => row.targetDay === targetDay)
              : [];
          expect(await currentEveningActivity('2026-11-03')).toEqual([]);

          const tuesday = '2026-11-03';
          const nextMail = await insertMail(
            `Store delivery ${shipment} was moved from ${revisedDate}. The current delivery date is ${tuesday}.`,
            new Date(),
          );
          const nextChange = planDeliveryAdmission(nextMail.signal, [change.next]);
          if (!nextChange?.close) throw new Error('Missing current rescheduled delivery');
          await saveSignal(nextChange.close);
          await saveSignal(nextChange.next);
          await editCommitment({
            dueAt: new Date('2026-11-04T02:00:00Z'),
            status: 'open',
            resolvedAt: null,
          });
          readMail.mockRejectedValueOnce(new Error('mail unavailable'));
          await editCommitment({ status: 'resolved', resolvedAt: new Date() });
          const unavailable = await takeOccurrence(mondayEvening + 1);
          await executeBuiltIn(unavailable);
          expect(await assistantHistory()).toEqual(beforeReplacement);
          expect(await currentEveningActivity(tuesday)).toEqual([]);
          await editCommitment({ status: 'open', resolvedAt: null });

          const lateCommitmentId = randomUUID();
          const lateSourceId = randomUUID();
          const lateTitle = 'Second confirmed promise tomorrow';
          if (store) {
            await store.doc('messages', lateSourceId).set(
              encodeRecord({
                ...source,
                id: lateSourceId,
                text: `${lateTitle} at 7 PM. ${NEXT_STEP}.`,
              }),
            );
            await store.doc('commitments', lateCommitmentId).set(
              encodeRecord({
                ...commitment,
                id: lateCommitmentId,
                title: lateTitle,
                sourceMessageId: lateSourceId,
                sourceOccurrenceKey: `v1:${agentId}:${conversationId}:promise:${lateSourceId}`,
                dueAt: new Date('2026-11-04T03:00:00Z'),
              }),
            );
          }
          const cancellationTuesday = { ...cancelledEvent, originalStartTime: tuesday };
          calendarList.mockResolvedValue({ events: [cancellationTuesday], complete: true });
          calendarCurrent.mockResolvedValue(cancellationTuesday);
          const first = await takeOccurrence(mondayEvening + 2);
          const duplicate = await takeOccurrence(mondayEvening + 3);
          await Promise.all([executeBuiltIn(first), executeBuiltIn(duplicate)]);
          const completed = await Promise.all(
            [first, duplicate].map((id) => persistence.executionContext.getTask(agentId, id)),
          );
          expect(completed.map((task) => task?.progress).sort()).toEqual([
            'evening: already saved',
            'evening: saved',
          ]);
          expect(await foreground()).toEqual({ ok: true, wakeBriefFired: false });
          const grouped = (await readCards()).slice(5);
          expect(grouped).toHaveLength(1);
          expect(grouped[0]?.parts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ data: expect.objectContaining({ title: FORM_TITLE }) }),
              expect.objectContaining({
                data: expect.objectContaining({ urgencyLabel: 'Cancelled' }),
              }),
              expect.objectContaining({
                data: expect.objectContaining({ title: 'Delivery moved to tomorrow' }),
              }),
            ]),
          );
          expect(JSON.stringify(grouped[0]?.parts)).not.toContain(lateTitle);
          if (store) {
            const observed = await currentEveningActivity(tuesday);
            expect(observed).toHaveLength(1);
            expect(eveningCandidateActivityView(observed)).toEqual(
              expect.arrayContaining([
                {
                  label: 'Evening commitments',
                  produced: 2,
                  sectionLimitHeld: 1,
                  sourceChangedHeld: 0,
                },
              ]),
            );
            const metadata = await Promise.all(
              [first, duplicate].map(async (id) =>
                (await store.doc('tasks', id).get()).get('eveningActivity'),
              ),
            );
            expect(metadata.filter(Boolean)).toHaveLength(1);
            for (const privateValue of [
              lateTitle,
              lateSourceId,
              lateCommitmentId,
              FORM_TITLE,
              messageId,
            ])
              expect(JSON.stringify(metadata)).not.toContain(privateValue);

            const canonical = store.doc(
              'messages',
              `evening-look-ahead:combined:${agentId}:${tuesday}`,
            );
            await canonical.update({ hiddenAt: new Date() });
            expect(await currentEveningActivity(tuesday)).toEqual([]);
            await canonical.update({ hiddenAt: null });
            expect(await currentEveningActivity(tuesday)).toEqual(observed);
          }
          expect(await mailMoments()).toEqual([`delivery-today:${replacement.channelMessageId}`]);

          const wednesday = '2026-11-04';
          const withdrawnMail = await insertMail(
            `Store delivery ${shipment} was moved from ${tuesday}. The current delivery date is ${wednesday}.`,
            new Date(),
          );
          const withdrawnChange = planDeliveryAdmission(withdrawnMail.signal, [nextChange.next]);
          if (!withdrawnChange?.close) throw new Error('Missing current mail to withdraw');
          await saveSignal(withdrawnChange.close);
          await saveSignal(withdrawnChange.next);
          const cancellationWednesday = { ...cancelledEvent, originalStartTime: wednesday };
          calendarList.mockResolvedValue({ events: [cancellationWednesday], complete: true });
          calendarCurrent.mockResolvedValue(cancellationWednesday);
          const withdrawAtSave = vi.fn(() => hideMail(withdrawnMail.sourceId, new Date()));
          readMail.mockImplementationOnce(async (...args) => {
            const observed = await readDelivery(...args);
            if (observed.some(({ signalId }) => signalId === withdrawnChange.next.id))
              await withdrawAtSave();
            return observed;
          });
          const tuesdayEvening = mondayEvening + 24 * 60;
          await executeBuiltIn(await takeOccurrence(tuesdayEvening));
          expect(withdrawAtSave).toHaveBeenCalledTimes(1);
          const afterWithdrawal = (await readCards()).slice(6);
          expect(afterWithdrawal).toHaveLength(1);
          const partsAfterWithdrawal = afterWithdrawal[0]?.parts;
          if (!Array.isArray(partsAfterWithdrawal)) throw new Error('Missing saved card parts');
          expect(partsAfterWithdrawal.filter((part) => part?.type === 'data-card')).toEqual([
            expect.objectContaining({
              data: expect.objectContaining({ urgencyLabel: 'Cancelled' }),
            }),
          ]);
          if (store) {
            expect(eveningCandidateActivityView(await currentEveningActivity(wednesday))).toEqual([
              {
                label: 'Evening calendar changes',
                produced: 1,
                sectionLimitHeld: 0,
                sourceChangedHeld: 0,
              },
              {
                label: 'Evening delivery changes',
                produced: 1,
                sectionLimitHeld: 0,
                sourceChangedHeld: 1,
              },
            ]);
          }

          const queuedBeforePause = await takeOccurrence(tuesdayEvening + 1);
          await editSchedule({ enabled: false });
          const beforePaused = await assistantHistory();
          const readsBeforePaused = calendarList.mock.calls.length;
          await executeBuiltIn(queuedBeforePause);
          expect(await fire()).toEqual([]);
          expect(await assistantHistory()).toEqual(beforePaused);
          expect(calendarList).toHaveBeenCalledTimes(readsBeforePaused);

          const queuedBeforeTimeEdit = await takeOccurrence(tuesdayEvening + 2);
          const customCron = '15 21 * * 6';
          await editSchedule({ cron: customCron });
          await executeBuiltIn(queuedBeforeTimeEdit);
          expect(await assistantHistory()).toEqual(beforePaused);
          expect(calendarList).toHaveBeenCalledTimes(readsBeforePaused);

          await editSchedule({ taskTemplate: CUSTOM_TEMPLATE });
          step.mockImplementationOnce(async () => ({
            ok: true,
            modelId: 'synthetic-legacy',
            degraded: false,
            text: 'Custom schedule response',
            finishReason: 'stop',
            toolCalls: [],
          }));
          await executeLegacy(await takeOccurrence(tuesdayEvening + 3));
          expect((await readSchedule())?.cron).toBe(customCron);
          expect(calendarList).toHaveBeenCalledTimes(readsBeforePaused);
          expect(await readCards()).toHaveLength(7);

          await editSchedule({ taskTemplate: LEGACY_TEMPLATE });
          calendarList.mockResolvedValue({ events: [], complete: false });
          const readSchool = vi.fn<NonNullable<ExecutorDeps['eveningSchoolCalendarReader']>>();
          deps.eveningSchoolCalendarReader = readSchool;
          deps.eveningSchoolWeekReader = async ({ now }) => ({
            plan: {
              revision: 'school-week',
              expiresAt: new Date(+now + 3600_000),
              children: [
                {
                  id: 'synthetic-child',
                  school: 'google:fixture-school',
                  schoolRevision: 'school-rhythm',
                  days: {
                    '2026-11-05': { start: '2026-11-05T16:00:00Z', end: '2026-11-06T01:00:00Z' },
                  },
                },
              ],
            },
            grants: { revision: 'school-grants', sources: { 'google:fixture-school': 'school' } },
          });
          const closure = {
            calendarId: 'fixture-school',
            eventId: 'one-closure',
            calendar: 'School Fixture',
            summary: 'School closed',
            allDay: true,
            status: 'confirmed',
            start: '2026-11-05',
            end: '2026-11-06',
          };
          const wednesdayEvening = tuesdayEvening + 24 * 60;
          const beforeSchool = await assistantHistory();
          readSchool.mockResolvedValueOnce({ complete: false, events: [closure] });
          await executeBuiltIn(await takeOccurrence(wednesdayEvening));
          readSchool.mockResolvedValueOnce({
            complete: true,
            events: [{ ...closure, summary: 'School closure planning' }],
          });
          await executeBuiltIn(await takeOccurrence(wednesdayEvening + 1));
          readSchool
            .mockResolvedValueOnce({ complete: true, events: [closure] })
            .mockResolvedValueOnce(null);
          await executeBuiltIn(await takeOccurrence(wednesdayEvening + 2));
          expect(await assistantHistory()).toEqual(beforeSchool);
          expect(readSchool).toHaveBeenCalledTimes(4);
          expect(readSchool).toHaveBeenCalledWith({
            agentId,
            timeMin: new Date('2026-11-05T08:00:00Z'),
            timeMax: new Date('2026-11-06T08:00:00Z'),
          });
          readSchool.mockResolvedValue({ complete: true, events: [closure] });
          const commitmentEvent = {
            calendarId: 'synthetic-owner',
            calendar: 'Calendar Fixture',
            allDay: false,
            blocksTime: true,
            status: 'confirmed',
            ownerParticipation: {
              status: 'accepted',
              identityVerified: true,
              basis: 'attendee-email',
            },
            start: '2026-11-05T18:00:00Z',
            end: '2026-11-05T19:00:00Z',
          } as const;
          deps.calendarReader = async () => ({
            complete: true,
            events: [
              { ...commitmentEvent, eventId: 'appt-1', summary: 'Private adjustment' },
              {
                ...commitmentEvent,
                eventId: 'appt-2',
                summary: 'Private reservation',
                end: '2026-11-05T18:30:00Z',
              },
            ],
          });
          deps.weeklyCareReader = async (request, report) => {
            expect(request.weekStart).toBe('2026-11-02');
            report?.({
              revision: 'care-revision',
              expiresAt: new Date(+request.now + 3600_000),
              isCurrent: async () => true,
            });
            return {
              status: 'assessed',
              days: [
                {
                  date: '2026-11-06',
                  childId: 'synthetic-child',
                  timeZone: 'Asia/Tokyo',
                  school: 'early-dismissal',
                  pickupAt: '2026-11-06T04:00:00Z',
                  holidays: [],
                  camp: 'none',
                  coverage: 'uncovered',
                  gaps: [{ start: '2026-11-06T04:00:00Z', end: '2026-11-06T09:00:00Z' }],
                },
                {
                  date: '2026-11-06',
                  childId: 'pickup-after-owner-midnight',
                  timeZone: 'Asia/Tokyo',
                  school: 'early-dismissal',
                  pickupAt: '2026-11-06T08:00:00Z',
                  holidays: [],
                  camp: 'none',
                  coverage: 'unverified',
                  gaps: [],
                },
              ],
            };
          };
          await executeBuiltIn(await takeOccurrence(wednesdayEvening + 3));
          await executeBuiltIn(await takeOccurrence(wednesdayEvening + 4));
          const schoolReadback = (await readCards()).slice(7);
          expect(schoolReadback).toHaveLength(1);
          expect(JSON.stringify(schoolReadback)).not.toContain('Private reservation');
          expect(JSON.stringify(schoolReadback)).not.toContain('pickup-after-owner-midnight');
          expect(schoolReadback[0]?.parts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                data: expect.objectContaining({
                  title: 'Confirmed calendar commitments overlap',
                }),
              }),
              expect.objectContaining({
                data: expect.objectContaining({
                  title: 'Care coverage gap tomorrow',
                  details: [
                    { label: 'Pickup', value: 'Tomorrow 8:00 PM' },
                    { label: 'Uncovered', value: 'Tomorrow 8:00 PM to Fri, Nov 6 12:00 AM' },
                  ],
                }),
              }),
              expect.objectContaining({
                data: expect.objectContaining({
                  title: 'School closure on a selected calendar',
                  details: [
                    { label: 'Date', value: 'Thursday, November 5, 2026' },
                    { label: 'School calendars', value: 'School Fixture' },
                  ],
                }),
              }),
            ]),
          );
          if (store) {
            const friday = '2026-11-06';
            deps.eveningSchoolCalendarReader = undefined;
            deps.calendarReader = undefined;
            deps.weeklyCareReader = undefined;
            await editCommitment({ dueAt: new Date('2026-11-07T02:00:00Z') });
            raceRead.mockImplementationOnce(async (input) => {
              const observed = await read(input);
              await hideSource(new Date());
              return observed;
            });
            const thursdayEvening = wednesdayEvening + 24 * 60;
            const heldOnly = await takeOccurrence(thursdayEvening);
            await executeBuiltIn(heldOnly);
            expect(
              (
                await store
                  .doc('messages', `evening-look-ahead:combined:${agentId}:${friday}`)
                  .get()
              ).exists,
            ).toBe(false);
            const held = await currentEveningActivity(friday);
            expect(held).toMatchObject([
              {
                outcome: 'held-only',
                counts: [
                  {
                    kind: 'evening-commitment',
                    produced: 1,
                    sectionLimitHeld: 0,
                    sourceChangedHeld: 1,
                  },
                ],
              },
            ]);
            // The next occurrence starts with the source already hidden.
            const privateSource = await takeOccurrence(thursdayEvening + 1);
            await executeBuiltIn(privateSource);
            expect(
              (await store.doc('tasks', privateSource).get()).get('eveningActivity'),
            ).toBeUndefined();
            expect(await currentEveningActivity(friday)).toEqual(held);
            await store.doc('privacyErasureJobs', agentId).set({
              agentId,
              generation: 'completed-evening-fixture-erasure',
              status: 'complete',
            });
            expect(await currentEveningActivity(friday)).toEqual([]);
          }
        } finally {
          vi.useRealTimers();
          if (postgres) await postgres.close();
          if (store) await disposeStore(store);
          vi.unstubAllEnvs();
        }
      },
      90_000,
    );
  }
});
