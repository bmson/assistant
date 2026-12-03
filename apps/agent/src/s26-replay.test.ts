import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { extractOwnerIntent } from '@assistant/core/workflow/owner-intent';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  conversations,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  messages,
  notificationOutbox,
  schedules,
  tasks,
} from '@assistant/db';
import { FirestoreScheduleRepository } from '@assistant/firestore';
import { calendarModule } from '@assistant/modules';
import type { Records } from '@assistant/persistence';
import { ApnsClient } from '@assistant/tools/modules/push';
import { and, eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { decodeRecord, encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { buildDeps, composeFirestoreAgent } from './deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { type ReplayTick, scoreReplayCase } from './proactive-replay-score.js';
import { meetingControls, meetingDue, meetingReminderReplay } from './s26-replay-case.js';
import { executeAgentTask } from './task-runner.js';

const zone = 'America/Los_Angeles';
const calendarId = 's26-primary';
const title = "Parents' association meeting";
const deviceToken = 'a'.repeat(64);
const ownerEmail = 's26-owner@example.test';
const space = {
  provider: 'openai',
  model: 'text-embedding-3-small',
  dimensions: 1536,
  revision: '1',
};
const at = (day: number, hour: number, minute = 0) =>
  new Date(Date.UTC(2026, 11, 2 + day, hour + 8, minute));
const meeting = (day: number) => ({
  id: `s26-meeting-${day + 2}`,
  summary: title,
  status: 'confirmed',
  start: { dateTime: at(day, 19, 30).toISOString(), timeZone: zone },
  end: { dateTime: at(day, 20).toISOString(), timeZone: zone },
  hangoutLink: `https://meeting.example.test/parents-${day + 2}`,
  organizer: { email: 'school-organizer@example.test' },
  attendees: [{ email: ownerEmail, responseStatus: 'accepted', self: true }],
});
type ReminderCard = { kind: string; id: string; title: string };
type ToolReminder = { reminderId: string; nextFires: string; text: string };

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `replays the optional S26 meeting reminder on ${driver}`,
    async () => {
      if (!process.env.ASSISTANT_TEST_TARGET_TOKEN) throw new Error('Use a disposable test target');
      let now = at(-1, 17);
      const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const fixtureStore = driver === 'firestore' ? emulatorStore(() => now) : null;
      const db = sql?.db;
      let worker: ReturnType<typeof buildDeps> | undefined;
      try {
        vi.stubEnv('METADATA_SERVER_DETECTION', 'none');
        vi.stubEnv('ASSISTANT_MODULES', 'reminders,push,calendar');
        vi.stubEnv('OWNER_EMAIL', ownerEmail);
        vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'synthetic-s26-client');
        vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'synthetic-s26-secret');
        vi.stubEnv('BOT_GOOGLE_REFRESH_TOKEN', 'synthetic-s26-refresh');
        vi.stubEnv('QUEUE_DRIVER', 'inert');
        vi.stubEnv('PERSISTENCE_DRIVER', driver);
        if (sql) vi.stubEnv('DATABASE_URL', sql.databaseUrl);
        resetConfigForTest();

        const agentId = db ? await assertPostgresInstallationOwner(db) : randomUUID();
        const owner = {
          id: agentId,
          name: 'Synthetic owner',
          email: ownerEmail,
          timezone: zone,
          workspacePrefix: 's26',
          createdAt: now,
          updatedAt: now,
        };
        const chat = {
          id: randomUUID(),
          agentId,
          channel: 'chat',
          trust: 'owner',
          title: 'S26 owner chat',
          isPrimary: true,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        if (db) {
          await db
            .update(agents)
            .set({ email: ownerEmail, timezone: zone })
            .where(eq(agents.id, agentId));
          await db.update(schedules).set({ enabled: false });
          await db.insert(conversations).values(chat);
        } else if (fixtureStore) {
          await fixtureStore.doc('agents', agentId).set(encodeRecord(owner));
          await fixtureStore.doc('conversations', chat.id).set(encodeRecord(chat));
        }

        vi.useFakeTimers({ toFake: ['Date'] });
        const clock = (time: Date) => {
          now = time;
          vi.setSystemTime(now);
        };
        clock(now);
        const providerReceipts: Array<{ at: Date; taskId: string | undefined; apnsId: string }> =
          [];
        vi.spyOn(ApnsClient.prototype, 'configured').mockReturnValue(true);
        const send = vi.spyOn(ApnsClient.prototype, 'send').mockImplementation(async (alert) => {
          expect(alert.token).toBe(deviceToken);
          const receipt = { at: now, taskId: alert.data?.taskId, apnsId: randomUUID() };
          providerReceipts.push(receipt);
          return { ok: true, apnsId: receipt.apnsId };
        });

        worker = fixtureStore
          ? composeFirestoreAgent(
              loadConfig({
                ...process.env,
                ASSISTANT_WORKSPACE_ID: fixtureStore.installationId,
                FIRESTORE_AGENT_ID: agentId,
                FIRESTORE_EMBEDDING_SPACE: JSON.stringify(space),
                GCP_PROJECT: 'demo-assistant-test',
              }),
            )
          : buildDeps();
        const runtime = worker;
        const persistence = runtime.persistence ?? (db && createPostgresExecutionPersistence(db));
        const scheduler = db
          ? createPostgresScheduleRepository(db)
          : fixtureStore && new FirestoreScheduleRepository(fixtureStore);
        if (!scheduler || !persistence?.deviceTokens)
          throw new Error('Missing disposable adapters');
        const store = () => {
          if (!fixtureStore) throw new Error('Missing disposable Firestore store');
          return fixtureStore;
        };
        await persistence.deviceTokens.register(agentId, {
          token: deviceToken,
          platform: 'ios',
          environment: 'sandbox',
        });
        const calendar = runtime.modules.requireExports(calendarModule);
        vi.spyOn(calendar, 'api').mockImplementation(async (url) => {
          const path = new URL(url);
          if (path.pathname.endsWith('/users/me/calendarList'))
            return {
              items: [
                {
                  id: calendarId,
                  summary: 'Owner calendar',
                  primary: true,
                  accessRole: 'owner',
                  timeZone: zone,
                  dataOwner: runtime.config.ASSISTANT_EMAIL,
                },
              ],
            };
          if (!path.pathname.endsWith(`/calendars/${calendarId}/events`))
            throw new Error('Unexpected synthetic calendar request');
          const min = Date.parse(path.searchParams.get('timeMin') ?? '');
          const max = Date.parse(path.searchParams.get('timeMax') ?? '');
          return {
            items: [-1, 0, 1]
              .map(meeting)
              .filter(
                ({ start }) =>
                  Date.parse(start.dateTime) >= min && Date.parse(start.dateTime) < max,
              ),
          };
        });
        const context = (taskId: string) => ({
          taskId,
          agentId,
          conversationId: chat.id,
          trust: 'owner' as const,
          tainted: false,
          db: runtime.db,
          now: () => now,
          requestAt: now,
          requestTimeZone: zone,
          signal: new AbortController().signal,
          log: async () => {},
        });
        const calendarTool = runtime.registry.get('calendar.list_events')?.tool;
        if (!calendarTool) throw new Error('Missing ordinary calendar read');
        const readMeeting = async (day: number) => {
          const result = await calendarTool.execute(
            calendarTool.inputSchema.parse({
              timeMin: at(day, 17).toISOString(),
              timeMax: at(day, 21).toISOString(),
            }),
            context(randomUUID()),
          );
          const found = result as {
            complete: boolean;
            events: Array<{
              eventId: string;
              calendarId: string;
              summary: string;
              start: string;
              links: Array<{ type: string; url: string }>;
            }>;
          };
          expect(found).toMatchObject({
            complete: true,
            events: [
              {
                eventId: meeting(day).id,
                calendarId,
                summary: title,
                links: expect.arrayContaining([
                  { type: 'video', label: 'Video meeting', url: meeting(day).hangoutLink },
                ]),
              },
            ],
          });
          const event = found.events[0];
          if (!event) throw new Error('No source-linked meeting');
          expect(+new Date(event.start)).toBe(+at(day, 19, 30));
          return event;
        };
        const ownerAction = async (
          text: string,
          toolName: string,
          args: Record<string, unknown>,
        ) => {
          const turn = {
            id: randomUUID(),
            conversationId: chat.id,
            role: 'user',
            origin: 'owner',
            text,
            parts: [{ type: 'text', text }],
            createdAt: now,
          };
          if (db) await db.insert(messages).values(turn);
          else await store().doc('messages', turn.id).set(encodeRecord(turn));
          const { task } = await persistence.tasks.createTask({
            agentId,
            conversationId: chat.id,
            type: 'adhoc',
            trust: 'owner',
            trigger: { source: 'internal', payload: { ownerMessageId: turn.id } },
          });
          const lease = await persistence.tasks.claim(task.id);
          if (!lease) throw new Error('Missing owner request lease');
          const ownerIntent = extractOwnerIntent({ trust: 'owner', text });
          const receipt = await runtime.dispatcher.dispatch({
            task: lease,
            step: 0,
            modelToolCallId: randomUUID(),
            toolName,
            args,
            ctx: {
              ...context(task.id),
              taskLeaseToken: lease.leaseToken,
              ownerIntent,
              directOwnerChatText: text,
            },
            provenance: { plannerVersion: 1, promptVersion: 1, model: 'scripted-s26-owner-turn' },
          });
          await persistence.tasks.completeTask(lease, { status: 'done' });
          expect(receipt.kind).toBe('executed');
          if (receipt.kind !== 'executed')
            throw new Error(`Owner action ${toolName} did not execute`);
          return { turn, ownerIntent, receipt };
        };
        const optIn = async (day: number) => {
          clock(at(day, 17));
          const event = await readMeeting(day);
          const link = event.links.find(({ type }) => type === 'video')?.url;
          const text = `${event.summary} at 19:30. Join: ${link}`;
          const atTime = new Date(+new Date(event.start) - 30 * 60_000).toISOString();
          const action = await ownerAction(
            `Remind me at 19:00 today for the 19:30 video meeting: ${event.summary}. Include the link ${link}.`,
            'reminder.create',
            { text, at: atTime },
          );
          expect(action.ownerIntent.authorizedScopes).toContain('personal_write');
          const receipt = action.receipt.result as ToolReminder;
          expect(receipt).toMatchObject({
            created: true,
            kind: 'once',
            timezone: zone,
            text,
            nextFires: atTime,
          });
          const { items } = await scheduler.listPage(agentId);
          const schedule = items.find(({ id }) => id === receipt.reminderId);
          expect(schedule).toMatchObject({
            id: receipt.reminderId,
            agentId,
            nextRunAt: at(day, 19),
            taskTemplate: { job: 'reminder.notify', conversationId: chat.id, reminderText: text },
          });
          if (!schedule) throw new Error('No saved reminder');
          return { event, text, receipt, action, schedule };
        };
        const sweep = async (day: number) => {
          clock(at(day, 19));
          return runScheduleBatch(scheduler, zone, { now });
        };
        const readMessages = async () =>
          db
            ? await db
                .select()
                .from(messages)
                .where(and(eq(messages.conversationId, chat.id), eq(messages.role, 'assistant')))
            : (
                await store()
                  .collection('messages')
                  .where('conversationId', '==', chat.id)
                  .where('role', '==', 'assistant')
                  .get()
              ).docs.map((doc) => decodeRecord<Records['messages']>(doc.data()));
        const readPush = async () =>
          db
            ? await db
                .select()
                .from(notificationOutbox)
                .where(
                  and(
                    eq(notificationOutbox.agentId, agentId),
                    eq(notificationOutbox.adapter, 'push'),
                  ),
                )
            : (
                await store()
                  .collection('notificationOutbox')
                  .where('agentId', '==', agentId)
                  .where('adapter', '==', 'push')
                  .get()
              ).docs.map((doc) => decodeRecord<Records['notificationOutbox']>(doc.data()));

        const unrequestedMeeting = await readMeeting(-1);
        const unrequested = await sweep(-1);
        const preOptIn = {
          unrequestedMeeting,
          fired: unrequested,
          messages: await readMessages(),
          push: await readPush(),
          calls: send.mock.calls.length,
        };
        const accepted = await optIn(0);
        clock(new Date(+at(0, 19) - 60_000));
        const beforeDue = await runScheduleBatch(scheduler, zone, { now });
        const earlyResults = [];
        for (const { taskId } of beforeDue)
          earlyResults.push(await executeAgentTask(runtime, taskId));
        const fired = await sweep(0);
        const results = [];
        for (const { taskId } of fired) results.push(await executeAgentTask(runtime, taskId));
        const dueId = (beforeDue[0] ?? fired[0])?.taskId;
        const task = dueId ? await persistence.tasks.getTask(dueId) : null;
        const occurrenceId = `schedule:${accepted.schedule.id}:${at(0, 19).toISOString()}`;
        const notices = await readMessages();
        const outbox = await readPush();
        const scheduleAfter = await scheduler.getByName(agentId, accepted.schedule.name);
        const stamp = (scheduleAfter?.taskTemplate as { reminderDeliveredAt?: string } | undefined)
          ?.reminderDeliveredAt;
        const saved = dueId ? notices.find(({ taskId }) => taskId === dueId) : undefined;
        const occurrenceReceipts =
          fixtureStore && dueId
            ? (
                await fixtureStore
                  .collection('reminderDeliveries')
                  .where('taskId', '==', dueId)
                  .get()
              ).docs.map((doc) => doc.data())
            : [];
        const savedParts = saved?.parts as Array<{ type: string; data?: ReminderCard }> | undefined;
        const card = savedParts?.find(
          ({ type, data }) => type === 'data-card' && data?.id === `reminder-fired:${dueId}`,
        )?.data;
        const providerCall = providerReceipts.find(({ taskId }) => taskId === dueId);
        const acknowledged = outbox.find(
          (row) =>
            row.status === 'delivered' &&
            row.providerMessageId === providerCall?.apnsId &&
            (row.payload as { data?: { taskId?: string; conversationId?: string } })?.data
              ?.taskId === dueId &&
            (row.payload as { data?: { conversationId?: string } })?.data?.conversationId ===
              chat.id,
        );
        const settled = task?.status === 'done' && Boolean(stamp);
        const exactSource =
          task?.externalEventId === occurrenceId &&
          task.conversationId === chat.id &&
          saved?.text === accepted.text &&
          accepted.text.includes(accepted.event.summary) &&
          accepted.text.includes(meeting(0).hangoutLink);
        const durableCard = Boolean(
          card &&
            settled &&
            (!fixtureStore ||
              occurrenceReceipts.some(
                (entry) =>
                  entry.messageId === saved?.id &&
                  entry.scheduleId === accepted.schedule.id &&
                  entry.occurrenceId === occurrenceId,
              )),
        );
        const duePushCount = send.mock.calls.length - preOptIn.calls;

        // Recover the same occurrence after its delivery committed.
        const repeatable = {
          status: 'pending' as const,
          lockedUntil: null,
          leaseToken: null,
          runAfter: null,
        };
        if (dueId) {
          if (db) await db.update(tasks).set(repeatable).where(eq(tasks.id, dueId));
          else await store().doc('tasks', dueId).update(repeatable);
        }
        const repeat = dueId ? await executeAgentTask(runtime, dueId) : null;
        const repeated = {
          repeat,
          messages: await readMessages(),
          push: await readPush(),
          calls: send.mock.calls.length,
        };
        const cancel = await optIn(1);
        const cancelledDue = (await sweep(1))[0];
        if (!cancelledDue) throw new Error('No scheduled occurrence for cancellation control');
        const cancellation = await ownerAction(
          'Cancel my reminder for the Parents association meeting.',
          'reminder.cancel',
          { reminderId: cancel.schedule.id },
        );
        expect(cancellation.receipt.result).toMatchObject({ cancelled: true });
        const afterCancel = await executeAgentTask(runtime, cancelledDue.taskId);
        const cancelled = {
          cancel,
          cancelledDue,
          cancellation,
          afterCancel,
          messages: await readMessages(),
          push: await readPush(),
          calls: send.mock.calls.length,
        };

        const quiet = (
          name: keyof typeof meetingControls,
          ownerNotices: number,
          pushSinkCalls: number,
        ): ReplayTick => ({
          name,
          elapsedMinutes: 0,
          candidates: null,
          selected: null,
          reason: meetingControls[name],
          moments: [],
          ownerNotices,
          pushSinkCalls,
          pushAcknowledged: false,
        });
        const scored = scoreReplayCase(
          meetingReminderReplay,
          [
            {
              name: meetingDue,
              elapsedMinutes: 0,
              candidates: 1,
              selected: saved ? 'meeting-reminder' : null,
              reason: null,
              ownerNotices: notices.length - preOptIn.messages.length,
              pushSinkCalls: duePushCount,
              pushAcknowledged: Boolean(providerCall),
              moments: saved
                ? [
                    {
                      kind: 'meeting-reminder',
                      exactSource,
                      groundedCard:
                        card?.kind === 'proactive-alert' && card.title === accepted.text,
                      durableCard,
                      durablePushAcknowledged: Boolean(acknowledged),
                      // PostgreSQL's message timestamp uses the database host clock. The
                      // one-time reminder's durable delivery stamp uses the executor clock.
                      elapsedMinutes: (Date.parse(stamp ?? '') - +at(0, 19)) / 60_000,
                    },
                  ]
                : [],
            },
            quiet('meeting without opt-in', preOptIn.messages.length, preOptIn.calls),
            quiet(
              'same occurrence retry',
              repeated.messages.length - notices.length,
              repeated.calls - preOptIn.calls - duePushCount,
            ),
            quiet(
              'cancelled after scheduling',
              cancelled.messages.length - repeated.messages.length,
              cancelled.calls - repeated.calls,
            ),
          ],
          {
            noEarlyOccurrence: beforeDue.length === 0,
            persistedDeliveryTime: Boolean(stamp && Number.isFinite(Date.parse(stamp))),
            preOptIn: JSON.stringify(preOptIn),
            delivery: JSON.stringify({
              accepted,
              beforeDue,
              fired,
              task,
              earlyResults,
              results,
              occurrenceId,
              scheduleAfter,
              saved,
              occurrenceReceipts,
              providerCall,
              outbox,
              acknowledged,
            }),
            repeated: JSON.stringify(repeated),
            cancelled: JSON.stringify(cancelled),
          },
        );
        const output = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
        if (output)
          writeFileSync(
            join(output, `${driver}-meeting-reminder.json`),
            `${JSON.stringify([scored], null, 2)}\n`,
            { flag: 'wx' },
          );
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
        vi.unstubAllEnvs();
        resetConfigForTest();
        if (db && worker) await worker.db.$client.end();
        await Promise.all([sql?.close(), fixtureStore && disposeStore(fixtureStore)]);
      }
    },
    120_000,
  );
}
