import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  commitmentDigestMentions,
  commitments,
  conversations,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresSettingsRepository,
  type Db,
  messages,
  proactiveMoments,
  schedules,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreScheduleRepository,
  FirestoreSettingsRepository,
} from '@assistant/firestore';
import {
  awarenessTaskSchedule,
  commitmentDigestMomentKey,
  commitmentDueMomentKey,
  DAILY_BRIEFING,
  inMomentHorizon,
  momentReceiptId,
  PROACTIVE_AWARENESS_SCHEDULE,
  type Records,
  scoreMoment,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { codeJobName, runCodeJob } from '../../../packages/core/src/memory/jobs.js';
import { toSnapshotRow } from '../../../packages/core/src/proactive/calendar-diff.js';
import {
  type PulseAuditReadback,
  type PulseDeps,
  postgresPulseRepository,
  runPulse,
} from '../../../packages/core/src/proactive/pulse.js';
import { runBriefing } from '../../../packages/core/src/workflow/briefing.js';
import { decodeRecord, encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const START = Date.parse('2030-04-01T12:00:00Z');
const HOUR = 3_600_000;
const SPACE = { provider: 'synthetic', model: 'deadline', dimensions: 1536, revision: '1' };

describe('D1 moment framework', () => {
  it('multiplies the five factors without letting a zero become eligible', () => {
    const factors = {
      consequence: 3,
      urgency: 0.5,
      confidence: 0.75,
      novelty: 1,
      preference: 0.5,
    } as const;
    expect(scoreMoment(factors)).toBe(0.5625);
    for (const key of Object.keys(factors)) expect(scoreMoment({ ...factors, [key]: 0 })).toBe(0);
    expect(inMomentHorizon(new Date(START + 6 * HOUR + 1), new Date(START), 'interrupt')).toBe(
      false,
    );
    expect(inMomentHorizon(new Date(START + 14 * 24 * HOUR + 1), new Date(START), 'digest')).toBe(
      false,
    );
  });

  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `reopens a 14-day promise and its independent six-hour interrupt on ${driver}`,
      async () => {
        let now = new Date(START);
        const isolated = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
        const db = isolated?.db ?? (undefined as unknown as Db);
        const store = driver === 'firestore' ? emulatorStore(() => now) : null;
        try {
          vi.useFakeTimers({ toFake: ['Date'] });
          const setClock = (timestamp: number) => {
            now = new Date(timestamp);
            vi.setSystemTime(now);
          };
          setClock(START);
          const agentId = store ? randomUUID() : await assertPostgresInstallationOwner(db);
          if (store)
            await store.doc('agents', agentId).set({
              id: agentId,
              name: 'Fixture Owner',
              email: 'owner@example.test',
              timezone: 'UTC',
              workspacePrefix: 'd1-test',
            });
          else {
            await db.update(agents).set({ timezone: 'UTC' }).where(eq(agents.id, agentId));
            await db.delete(schedules).where(eq(schedules.agentId, agentId));
          }

          const persistence = store
            ? createFirestoreExecutionPersistence(store, agentId, SPACE)
            : createPostgresExecutionPersistence(db);
          const scheduler = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          const conversation = {
            id: randomUUID(),
            agentId,
            channel: 'chat',
            trust: 'owner',
            isPrimary: true,
          };
          if (store) await store.doc('conversations', conversation.id).set(conversation);
          else await db.insert(conversations).values(conversation);
          const seed = async (title: string, dueAt: Date, confidence = '0.9') => {
            const source = {
              id: randomUUID(),
              conversationId: conversation.id,
              role: 'user',
              origin: 'owner',
              text: `I will ${title}.`,
              parts: [],
              createdAt: now,
            };
            const row = {
              id: randomUUID(),
              agentId,
              conversationId: conversation.id,
              sourceMessageId: source.id,
              sourceOccurrenceKey: `v1:${agentId}:${conversation.id}:promise:${source.id}`,
              kind: 'promise',
              title,
              nextAction: title,
              details: '',
              status: 'open',
              dueAt,
              confidence,
              contentHash: randomUUID(),
              createdAt: now,
              updatedAt: now,
            };
            if (store) {
              await store.doc('messages', source.id).set(encodeRecord(source));
              await store.doc('commitments', row.id).set(encodeRecord(row));
            } else {
              await db.insert(messages).values(source);
              await db.insert(commitments).values(row);
            }
            return row;
          };
          const due = new Date(START + 14 * 24 * HOUR);
          const promise = await seed('Renew the fictional library card', due);
          const outside = await seed('Sort the fictional archive', new Date(+due + 1));
          const digestId = momentReceiptId(agentId, commitmentDigestMomentKey(promise.id, due));
          const message = async (id: string) =>
            store
              ? decodeRecord<Records['messages']>((await store.doc('messages', id).get()).data())
              : (await db.select().from(messages).where(eq(messages.id, id)))[0];
          const digestReceipt = async () =>
            store
              ? decodeRecord<Records['commitmentDigestMentions']>(
                  (await store.doc('commitmentDigestMentions', digestId).get()).data(),
                )
              : (
                  await db
                    .select()
                    .from(commitmentDigestMentions)
                    .where(eq(commitmentDigestMentions.id, digestId))
                )[0];
          const scheduledTask = async (name: string) => {
            const run = (await runScheduleBatch(scheduler, 'UTC', { now })).find(
              (result) => result.schedule === name,
            );
            if (!run) throw new Error(`No scheduled task for ${name}`);
            const task = await persistence.tasks.getTask(run.taskId);
            if (!task) throw new Error('Scheduled task did not reopen');
            return task;
          };

          await scheduler.ensure({
            agentId,
            name: DAILY_BRIEFING,
            nextRunAt: now,
            cron: '0 12 * * *',
            taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
          });
          const model = vi.fn(() => {
            throw new Error('Unexpected model call');
          });
          const router = { object: model } as unknown as Parameters<
            typeof runBriefing
          >[0]['router'];
          const briefing = (task: Awaited<ReturnType<typeof scheduledTask>>) =>
            runBriefing(
              { db, persistence, router },
              { agentId, now, taskId: task.id, trigger: task.trigger },
            );
          const first = await scheduledTask(DAILY_BRIEFING);
          const outcome = (await briefing(first)).outcome;
          const digest = await digestReceipt();
          if (!digest) throw new Error('No saved 14-day receipt');
          expect(outcome).toEqual({ kind: 'delivered', messageId: digest.messageId });
          const saved = JSON.stringify((await message(digest.messageId))?.parts);
          expect(saved).toContain(promise.title);
          expect(saved).not.toContain(outside.title);
          expect((await briefing(first)).outcome).toEqual(outcome);

          if (store) await store.doc('commitments', outside.id).update({ status: 'resolved' });
          else
            await db
              .update(commitments)
              .set({ status: 'resolved' })
              .where(eq(commitments.id, outside.id));
          setClock(START + 24 * HOUR);
          expect((await briefing(await scheduledTask(DAILY_BRIEFING))).outcome).toEqual({
            kind: 'quiet',
          });
          expect(await digestReceipt()).toEqual(digest);

          setClock(+due - 6 * HOUR - 20 * 60_000);
          await scheduler.ensure({
            agentId,
            name: 'pulse',
            nextRunAt: now,
            cron: '*/20 * * * *',
            taskTemplate: { type: 'scheduled', job: 'pulse.check' },
          });
          const pulse = async () => {
            const task = await scheduledTask('pulse');
            return {
              task,
              result: await runPulse({ db, persistence }, { agentId, now, taskId: task.id }),
            };
          };
          expect((await pulse()).result.delivered).toBeNull();
          setClock(+due - 6 * HOUR);
          const interrupt = await pulse();
          expect(interrupt.result.delivered).toBe('commitment-due');
          const key = commitmentDueMomentKey(promise.id, due);
          const ledgers = store
            ? (await store.collection('proactiveMoments').where('momentKey', '==', key).get()).docs
            : await db.select().from(proactiveMoments).where(eq(proactiveMoments.momentKey, key));
          expect(ledgers).toHaveLength(1);
          const savedInterrupt = store
            ? (
                await store.collection('messages').where('taskId', '==', interrupt.task.id).get()
              ).docs.map((doc) => decodeRecord<Records['messages']>(doc.data()))
            : await db.select().from(messages).where(eq(messages.taskId, interrupt.task.id));
          expect(savedInterrupt).toHaveLength(1);
          expect(savedInterrupt[0]?.id).not.toBe(digest.messageId);
          expect(JSON.stringify(savedInterrupt[0]?.parts)).toContain(key);
          vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
          resetConfigForTest();
          setClock(+due + 13 * HOUR);
          const lead = (id: string, minutes: number, location?: string) => ({
            eventId: id,
            calendarId: 'fixture-calendar',
            calendar: 'Fixture',
            calendarPurpose: 'commitments' as const,
            organizer: 'facilitator@studio.example.test',
            status: 'confirmed',
            summary: id,
            start: new Date(+now + minutes * 60_000).toISOString(),
            end: new Date(+now + (minutes + 190) * 60_000).toISOString(),
            blocksTime: true,
            allDay: false,
            location,
          });
          const calendarReader = vi.fn<NonNullable<PulseDeps['calendarReader']>>(
            async ({ timeMin, timeMax }) => {
              expect(+timeMax - +timeMin).toBe(6 * HOUR);
              return {
                complete: true,
                events: [
                  lead('Fictional remote workshop', 4, 'https://meeting.example.test'),
                  lead('Fictional museum visit', 30, 'Example Museum'),
                ],
              };
            },
          );
          const audit = vi.fn(async (_attempt: PulseAuditReadback) => undefined);
          const leadTask = await scheduledTask('pulse');
          expect(
            (
              await runPulse(
                { db, persistence, calendarReader, weeklyAuditObserver: audit },
                { agentId, now, taskId: leadTask.id },
              )
            ).delivered,
          ).toBe('event-lead');
          expect(calendarReader).toHaveBeenCalledOnce();
          const selectedMessage = audit.mock.calls[0]?.[0].delivery?.messageId;
          if (!selectedMessage) throw new Error('The Pulse event receipt did not reopen');
          expect((await message(selectedMessage))?.text).toContain('Fictional museum visit');
          // A separately scheduled review shares the durable occurrence and pacing fences.
          // A missing Calendar reader and a failed mail source cannot manufacture a finding.
          setClock(+now + 24 * HOUR);
          const awareness = PROACTIVE_AWARENESS_SCHEDULE;
          await scheduler.ensure({
            agentId,
            name: awareness.name,
            cron: awareness.cron,
            nextRunAt: now,
            taskTemplate: awareness.taskTemplate,
          });
          const reviewTask = await scheduledTask(awareness.name);
          const job = codeJobName(reviewTask);
          expect(job).toBe('life-awareness.review');
          if (!job) throw new Error('Managed awareness did not select its typed reader');
          const run = (task = reviewTask) => runCodeJob({ db, persistence, router }, job, task);
          expect((await run()).summary).toMatch(
            /no qualifying observation.*Calendar unavailable; mail unavailable/,
          );
          const dueForReview = new Date(+now + 5 * HOUR);
          const source = await seed('Return the fictional library map', dueForReview);
          const review = await run();
          expect(review.summary).toContain('commitment-due');
          const notice = store
            ? (
                await store.collection('messages').where('taskId', '==', reviewTask.id).get()
              ).docs.map((row) => decodeRecord<Records['messages']>(row.data()))
            : await db.select().from(messages).where(eq(messages.taskId, reviewTask.id));
          expect(notice).toHaveLength(1);
          expect(JSON.stringify(notice[0]?.parts)).toContain(
            commitmentDueMomentKey(source.id, dueForReview),
          );
          setClock(+now + 2 * HOUR);
          expect((await run()).summary).toContain('no qualifying observation');
          const secondRead = store
            ? (
                await store.collection('messages').where('taskId', '==', reviewTask.id).get()
              ).docs.map((row) => row.get('id'))
            : (
                await db
                  .select({ id: messages.id })
                  .from(messages)
                  .where(eq(messages.taskId, reviewTask.id))
              ).map((row) => row.id);
          expect(secondRead).toEqual([notice[0]?.id]);
          expect((await runPulse({ db, persistence }, { agentId, now })).delivered).toBeNull();
          setClock(+now + 24 * HOUR);
          const nearer = await seed(
            'Check a tentative fictional delivery',
            new Date(+now + HOUR),
            '0.2',
          );
          const verified = await seed(
            'Return a confirmed fictional delivery',
            new Date(+now + 2 * HOUR),
            '0.9',
          );
          const settings = store
            ? new FirestoreSettingsRepository(store, agentId)
            : createPostgresSettingsRepository(db);
          await settings.patchPulseKindPreferences(agentId, { 'commitment-due': false });
          const muted = await pulse();
          expect(muted.result).toMatchObject({ delivered: null, heldBy: 'kind-disabled' });
          const noticesFor = async (taskId: string) =>
            store
              ? (await store.collection('messages').where('taskId', '==', taskId).get()).docs.map(
                  (doc) => decodeRecord<Records['messages']>(doc.data()),
                )
              : db.select().from(messages).where(eq(messages.taskId, taskId));
          expect(await noticesFor(muted.task.id)).toEqual([]);
          await settings.patchPulseKindPreferences(agentId, { 'commitment-due': true });
          setClock(+now + 20 * 60_000);
          const ranked = await pulse();
          expect(ranked.result.delivered).toBe('commitment-due');
          const [savedRanked] = await noticesFor(ranked.task.id);
          const rankedKey = commitmentDueMomentKey(verified.id, verified.dueAt);
          const nearerKey = commitmentDueMomentKey(nearer.id, nearer.dueAt);
          expect(JSON.stringify(savedRanked?.parts)).toContain(rankedKey);
          expect(JSON.stringify(savedRanked?.parts)).not.toContain(nearerKey);
          const rankedLedger = async () =>
            store
              ? (
                  await store
                    .collection('proactiveMoments')
                    .where('momentKey', '==', rankedKey)
                    .get()
                ).docs
              : db.select().from(proactiveMoments).where(eq(proactiveMoments.momentKey, rankedKey));
          expect(await rankedLedger()).toHaveLength(1);
          expect(
            (await runPulse({ db, persistence }, { agentId, now, taskId: ranked.task.id }))
              .delivered,
          ).toBeNull();
          expect((await noticesFor(ranked.task.id)).map(({ id }) => id)).toEqual([savedRanked?.id]);
          expect(await rankedLedger()).toHaveLength(1);

          const subjectAttribution = {
            state: 'attributed',
            people: [{ id: 'fixture-person', label: 'Family member' }],
            basis: ['attendee'],
          };
          for (const scenario of ['partial', 'moved', 'unavailable', 'confirmed'] as const) {
            setClock(+now + 24 * HOUR);
            let calls = 0;
            const reader: NonNullable<PulseDeps['calendarReader']> = async (window) => {
              calls++;
              expect(window).toEqual({ timeMin: now, timeMax: new Date(+now + 6 * HOUR), agentId });
              if (calls === 2 && scenario === 'unavailable')
                throw new Error('Synthetic Calendar confirmation unavailable');
              const appointmentStart = calls === 2 && scenario === 'moved' ? 240 : 14;
              return {
                complete: scenario !== 'partial',
                events: [
                  lead('Fictional work review', 8),
                  { ...lead('Fictional library pickup', 12), subjectAttribution },
                  { ...lead('Fictional family appointment', appointmentStart), subjectAttribution },
                ].map((event) => ({ ...event, eventId: `${event.eventId}-${scenario}` })),
              };
            };

            const calendarTask = await scheduledTask('pulse');
            const runCalendar = () =>
              runPulse(
                { db, persistence, calendarReader: reader },
                { agentId, now, taskId: calendarTask.id },
              );
            expect((await runCalendar()).delivered).toBe('event-lead');
            const [savedLead] = await noticesFor(calendarTask.id);
            expect(savedLead?.text).toContain(
              scenario === 'confirmed' ? 'Fictional library pickup' : 'Fictional work review',
            );
            expect(savedLead?.text?.includes('same household member')).toBe(
              scenario === 'confirmed',
            );
            expect(calls).toBe(scenario === 'partial' ? 1 : 2);
            expect((await runCalendar()).delivered).toBeNull();
            const actualLead = await noticesFor(calendarTask.id);
            expect(actualLead.map(({ id }) => id)).toEqual([savedLead?.id]);
          }
          setClock(+now + 24 * HOUR);
          const calendarStore = persistence.pulse ?? postgresPulseRepository(db);
          await settings.patchPulseKindPreferences(agentId, { 'event-lead': false });
          const earlierOld = lead('Fictional rescheduled checkout', 5);
          const laterOld = lead('Fictional afternoon revision', 240);
          const moved = [lead(earlierOld.eventId, 300), lead(laterOld.eventId, 120)];
          await calendarStore.syncCalendarSnapshot(agentId, {
            cancelled: [],
            seen: [earlierOld, laterOld].flatMap((event) => {
              const snapshot = toSnapshotRow(event);
              return snapshot ? [snapshot] : [];
            }),
            staleBefore: now,
            now,
          });
          const readMoves: NonNullable<PulseDeps['calendarReader']> = async ({ timeMin }) => ({
            complete: true,
            events: moved.filter(({ start }) => Date.parse(start) >= +timeMin),
          });
          const runMoves = async () => {
            const task = await scheduledTask('pulse');
            return {
              task,
              result: await runPulse(
                { db, persistence, calendarReader: readMoves },
                { agentId, now, taskId: task.id },
              ),
            };
          };
          const firstMove = await runMoves();
          expect(firstMove.result.delivered).toBe('calendar-moved');
          const firstKey = `calendar-moved:fixture-calendar:${earlierOld.eventId}:${moved[0]?.start}`;
          const secondKey = `calendar-moved:fixture-calendar:${laterOld.eventId}:${moved[1]?.start}`;
          const [savedMove] = await noticesFor(firstMove.task.id);
          expect(JSON.stringify(savedMove?.parts)).toContain(firstKey);
          expect(await calendarStore.momentKeys(agentId, 'calendar-moved')).toEqual([firstKey]);
          setClock(+now + 65 * 60_000);
          const secondMove = await runMoves();
          expect(secondMove.result.delivered).toBe('calendar-moved');
          expect(JSON.stringify((await noticesFor(secondMove.task.id))[0]?.parts)).toContain(
            secondKey,
          );
          setClock(+now + 65 * 60_000);
          const replay = await runMoves();
          expect(replay.result.delivered).toBeNull();
          expect(await noticesFor(replay.task.id)).toEqual([]);
          expect((await calendarStore.momentKeys(agentId, 'calendar-moved')).sort()).toEqual(
            [firstKey, secondKey].sort(),
          );

          expect(
            codeJobName({
              ...reviewTask,
              trigger: {
                source: 'schedule',
                payload: {
                  scheduleId: awarenessTaskSchedule(reviewTask),
                  schedule: awareness.name,
                  instruction: 'An owner-customized review',
                },
              },
            }),
          ).toBeNull();
          expect(model).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllEnvs();
          resetConfigForTest();
          vi.useRealTimers();
          if (store) await disposeStore(store);
          await isolated?.close();
        }
      },
      120_000,
    );
  }
});
