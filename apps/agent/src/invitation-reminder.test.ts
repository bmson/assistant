import { createHash, randomUUID } from 'node:crypto';
import {
  agents,
  commitmentDigestMentions,
  conversations,
  createPostgresScheduleRepository,
  type Db,
  emailIngest,
  messages,
  readPostgresInvitationReminders,
  signals,
  tasks,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import {
  emailTextHash,
  type InvitationSignal,
  invitationReminderReceiptId,
  parseSignal,
  planInvitationResponse,
  type Records,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  ownerNoticeObservationFence,
  postOwnerNoticeWithDecisionFence,
} from '../../../packages/core/src/chat.js';
import {
  type BriefingCalendarReader,
  runBriefing,
} from '../../../packages/core/src/workflow/briefing.js';
import {
  maybeFireWakeBrief,
  runScheduleBatch,
  upsertSchedule,
} from '../../../packages/core/src/workflow/schedules.js';
import { exportWorkspaceSnapshot } from '../../../packages/db/src/workspace-migration.js';
import {
  decodeRecord,
  encodeRecord,
  type InstallationStore,
} from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { importWorkspaceBundle } from '../../../packages/firestore/src/workspace-migration.js';
import { invitationSignalId } from '../../../packages/persistence/src/invitation-signal.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const DAY = 86_400_000;
const DUE = new Date('2030-11-19T15:45:00Z');
const RECEIVED = new Date(+DUE - 2 * DAY);
const ZONE = 'America/Los_Angeles';
const SPACE = {
  provider: 'synthetic',
  model: 'invitation-reminder',
  dimensions: 1536,
  revision: '1',
};
const SLOT = { due: DUE, previous: new Date(+DUE - DAY), timeZone: ZONE };

describe('first invitation reminder', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `publishes and fences the exact source on ${driver}`,
      async () => {
        const isolated = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
        const db = isolated?.db ?? (undefined as unknown as Db);
        const agentId = randomUUID();
        const conversationId = randomUUID();
        const owner = {
          id: agentId,
          name: 'Fixture owner',
          email: 'fixture-owner@example.test',
          timezone: ZONE,
          workspacePrefix: `rsvp/${agentId}`,
        };
        const organizer = 'fixture-organizer@example.test';
        let store: InstallationStore | undefined;
        let now = new Date(+DUE);
        try {
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(now);
          if (isolated) {
            await db.insert(agents).values(owner);
            await db.insert(conversations).values({
              id: conversationId,
              agentId,
              channel: 'chat',
              trust: 'owner',
              isPrimary: true,
            });
          } else {
            store = emulatorStore(() => now);
            await store.doc('agents', agentId).set(encodeRecord(owner));
            await store.doc('conversations', conversationId).set({
              id: conversationId,
              agentId,
              channel: 'chat',
              trust: 'owner',
              isPrimary: true,
              archivedAt: null,
              archived: false,
            });
          }
          const persistence = store
            ? createFirestoreExecutionPersistence(store, agentId, SPACE)
            : undefined;
          const writeSignal = async (signal: InvitationSignal) => {
            expect(parseSignal(signal)).toEqual(signal);
            if (store) await store.doc('signals', signal.id).set(encodeRecord(signal));
            else
              await db
                .insert(signals)
                .values({ ...signal, record: signal })
                .onConflictDoUpdate({ target: signals.id, set: { record: signal } });
          };
          const evidence = (sourceId: string) => ({
            sourceId,
            quote: 'Synthetic organizer request',
          });
          const seed = async (
            reference: string,
            options: {
              deadline?: string;
              eventDate?: string;
              providerMessageId?: string;
              received?: Date;
              prior?: InvitationSignal;
              cancelled?: boolean;
              quoted?: boolean;
              explicitEmailReply?: boolean;
            } = {},
          ) => {
            const sourceId = randomUUID();
            const providerMessageId = options.providerMessageId ?? randomUUID();
            const rfc = `<${providerMessageId}@example.test>`;
            const received = options.received ?? RECEIVED;
            const prior = options.prior;
            const threadId = prior?.threadId ?? `thread-${reference}`;
            const channelMessageId = `gmail:${providerMessageId}`;
            const text = options.explicitEmailReply
              ? 'Please RSVP by replying to this email.'
              : 'Synthetic fixture';
            const hash = emailTextHash(text);
            const mail = {
              id: randomUUID(),
              agentId,
              conversationId,
              channelMessageId,
              providerMessageId,
              sourceMessageId: rfc,
              providerThreadId: threadId,
              providerReceivedAt: received,
              mailbox: owner.email,
              fromEmail: organizer,
              subject: `Fixture ${reference}`,
              ingestMode: 'direct',
              authenticated: true,
              contentTrust: 'known',
              admittedSourceKind: 'message',
              admittedSourceId: sourceId,
              pipelineStage: 'complete',
              messagePersisted: true,
              ...(options.explicitEmailReply
                ? {
                    emailContentProvenance: {
                      version: 1 as const,
                      mode: 'direct' as const,
                      authenticated: true,
                      hasExternalOrUnknown: false,
                      sourceLength: text.length,
                      storedLength: text.length,
                      prefixLength: 0,
                      sourceHash: hash,
                      bodyHash: hash,
                      messageHash: hash,
                      spans: [{ author: 'sender' as const, start: 0, end: text.length }],
                      parts: [],
                    },
                  }
                : {}),
              importance: 1,
              dates: [],
              createdAt: received,
              updatedAt: received,
            };
            const message = {
              id: sourceId,
              conversationId,
              role: 'user',
              origin: 'known_contact',
              channelMessageId,
              parts: [],
              text,
              createdAt: received,
            };
            if (store) {
              await store.doc('emailIngest', mail.id).set(encodeRecord(mail));
              await store.doc('messages', sourceId).set(encodeRecord(message));
            } else {
              await db.insert(emailIngest).values(mail);
              await db.insert(messages).values(message);
            }
            const eventDate = options.eventDate ?? '2030-12-06';
            const deadline = options.deadline ?? '2030-12-01';
            const signal: InvitationSignal = {
              id: '',
              kind: 'invitation',
              agentId,
              version: 1,
              subjectPersonIds: [agentId],
              invitationIdentity: createHash('sha256')
                .update(JSON.stringify([agentId, owner.email, organizer, reference]))
                .digest('hex'),
              eventReference: reference,
              recipient: owner.email,
              organizer,
              threadId,
              sourceMessageId: rfc,
              inReplyTo: prior?.sourceMessageId ?? null,
              sourceReceivedAt: received.toISOString(),
              invitationSourceId: prior?.invitationSourceId ?? sourceId,
              rootMessageId: prior?.rootMessageId ?? rfc,
              title: `Fixture ${reference}`,
              eventDate,
              rsvpDeadline: deadline,
              at: `${eventDate}T00:00:00.000Z`,
              requestsRsvp: true,
              lifecycle: options.cancelled ? 'cancelled' : 'active',
              responseStatus: options.cancelled ? 'unknown' : 'awaiting',
              reply: null,
              replaces: prior?.id ?? null,
              validFrom: received.toISOString(),
              validTo: null,
              supersededBy: null,
              sourceRefs: [{ kind: 'email', id: sourceId }],
              organizerEvidence: {
                reference: evidence(sourceId),
                action: evidence(sourceId),
                eventDate: evidence(sourceId),
                deadline: evidence(sourceId),
                pending: options.cancelled ? null : evidence(sourceId),
              },
            };
            signal.id = invitationSignalId(signal);
            if (prior)
              await writeSignal({ ...prior, validTo: signal.validFrom, supersededBy: signal.id });
            if (!options.quoted) await writeSignal(signal);
            return signal;
          };
          const revoke = async (signal: InvitationSignal) => {
            const id = signal.sourceRefs[0].id;
            if (store) await store.doc('messages', id).update({ hiddenAt: now });
            else await db.update(messages).set({ hiddenAt: now }).where(eq(messages.id, id));
          };
          const notifyOwner = vi.fn(async () => undefined);
          const model = vi.fn<(_role: string, input: { prompt: string }) => Promise<unknown>>(
            () => {
              throw new Error('Reminder alone must not call a model');
            },
          );
          const makeTask = async (date: Date) => {
            const scheduleId = 'daily-rsvp-fixture';
            const occurrenceId = `schedule:${scheduleId}:${date.toISOString()}`;
            const trigger = {
              source: 'schedule' as const,
              externalEventId: occurrenceId,
              payload: {
                schedule: 'daily-briefing',
                scheduleId,
                occurrenceId,
                job: 'briefing.compose',
              },
            };
            const input = {
              agentId,
              type: 'scheduled' as const,
              trust: 'assistant' as const,
              trigger,
            };
            const task = persistence
              ? (await persistence.tasks.createTask(input)).task
              : (await db.insert(tasks).values(input).returning())[0];
            if (!task) throw new Error('Missing scheduled task');
            return { taskId: task.id, trigger };
          };
          const briefing = (
            task: { taskId: string; trigger: unknown },
            calendarReader?: BriefingCalendarReader,
          ) =>
            runBriefing(
              {
                db,
                persistence,
                calendarReader,
                router: { object: model } as unknown as Parameters<typeof runBriefing>[0]['router'],
                notifyOwner,
              },
              { ...task, agentId, now },
            );
          const receipts = async () =>
            store
              ? (await store.collection('commitmentDigestMentions').get()).docs.map((doc) =>
                  decodeRecord<Records['commitmentDigestMentions']>(doc.data()),
                )
              : db
                  .select()
                  .from(commitmentDigestMentions)
                  .where(eq(commitmentDigestMentions.agentId, agentId));
          const readMessage = async (id: string) =>
            store
              ? decodeRecord<Records['messages']>((await store.doc('messages', id).get()).data())
              : (await db.select().from(messages).where(eq(messages.id, id)))[0];

          await seed('TOO-EARLY', { received: new Date(+RECEIVED + 1) });
          await seed('EXPIRED', { deadline: '2030-11-18' });
          await seed('EVENT-OVER', { eventDate: '2030-11-19', deadline: '2030-11-19' });
          await seed('QUOTED', { quoted: true });
          await revoke(await seed('REVOKED'));
          const cancelled = await seed('CANCELLED');
          await seed('CANCELLED', {
            prior: cancelled,
            received: new Date(+RECEIVED + 1000),
            cancelled: true,
          });
          const pendingDecline = await seed('DECLINED');
          const response = planInvitationResponse(
            pendingDecline,
            {
              messageId: randomUUID(),
              rfcMessageId: '<decline@example.test>',
              inReplyTo: pendingDecline.sourceMessageId,
              threadId: pendingDecline.threadId,
              from: owner.email,
              to: organizer,
              sentAt: new Date(+DUE - 2).toISOString(),
              status: 'declined',
              quote: 'RSVP for DECLINED: declined.',
            },
            new Date(+DUE - 1).toISOString(),
          );
          if (!response) throw new Error('Fixture decline failed to match its source');
          await writeSignal(response.close);
          await writeSignal(response.next);

          const chosen = await seed('CHOSEN');
          const current = await seed('CHOSEN', {
            prior: chosen,
            received: new Date(+RECEIVED + 1000),
          });
          const task = await makeTask(DUE);
          const result = await briefing(task);
          expect(result.delivered).toBe(true);
          const [receipt] = await receipts();
          if (!receipt) throw new Error('Missing reminder receipt');
          const momentKey = `rsvp-pending:first:${current.invitationIdentity}`;
          expect(receipt).toMatchObject({
            id: invitationReminderReceiptId(agentId, momentKey),
            agentId,
            momentKey,
            deliveredAt: DUE,
          });
          expect(result.outcome).toEqual({ kind: 'delivered', messageId: receipt.messageId });
          const message = await readMessage(receipt.messageId);
          expect(message?.text).toContain('RSVP requested');
          const parts = JSON.stringify(message?.parts);
          expect(parts).toContain(current.sourceMessageId.slice(1).split('@')[0]);
          for (const denied of [
            'TOO-EARLY',
            'EXPIRED',
            'EVENT-OVER',
            'QUOTED',
            'REVOKED',
            'CANCELLED',
            'DECLINED',
          ])
            expect(parts).not.toContain(denied);
          expect((await briefing(task)).outcome).toEqual(result.outcome);
          await seed('CHOSEN', { prior: current, received: new Date(+DUE - 1000) });
          expect((await briefing(await makeTask(DUE))).outcome).toEqual({ kind: 'quiet' });

          const changed = await seed('RACE');
          const batch = await (persistence?.briefing?.invitationReminders
            ? persistence.briefing.invitationReminders(owner, SLOT, now)
            : readPostgresInvitationReminders(db, owner, SLOT, now));
          expect(batch).toMatchObject([{ signalId: changed.id }]);
          const notice = persistence?.ownerNotices ?? db;
          const observationFence = await ownerNoticeObservationFence(notice, agentId);
          await revoke(changed);
          const publication = await postOwnerNoticeWithDecisionFence(notice, {
            agentId,
            now,
            observationFence,
            text: 'Synthetic stale message',
            suggestionSourceRefs: [],
            requiredSuggestionSourceRefs: [],
            securityIncidents: [],
            invitationReminders: { slot: SLOT, items: batch },
          });
          expect(publication).toMatchObject({
            status: 'stale',
            inactiveInvitationReminderKeys: [batch[0]?.momentKey],
          });
          expect(await receipts()).toEqual([receipt]);

          if (isolated && process.env.FIRESTORE_EMULATOR_HOST) {
            const destination = emulatorStore();
            try {
              const target = {
                projectId: 'demo-assistant-test',
                databaseId: '(default)',
                installationId: destination.installationId,
              };
              const bundle = await exportWorkspaceSnapshot({
                databaseUrl: isolated.databaseUrl,
                agentId,
                target,
                tables: [
                  'agents',
                  'commitment_digest_mentions',
                  'conversations',
                  'messages',
                  'tasks',
                ],
              });
              await importWorkspaceBundle(destination, bundle, {
                sourceAgentId: agentId,
                target,
                mode: 'write',
              });
              await expect(
                importWorkspaceBundle(destination, bundle, {
                  sourceAgentId: agentId,
                  target,
                  mode: 'verify',
                }),
              ).resolves.toMatchObject({ mode: 'verify' });
              expect(
                decodeRecord<Records['commitmentDigestMentions']>(
                  (await destination.doc('commitmentDigestMentions', receipt.id).get()).data(),
                ),
              ).toEqual(receipt);
              expect((await destination.doc('messages', receipt.messageId).get()).exists).toBe(
                true,
              );
            } finally {
              await disposeStore(destination);
            }
          }

          await seed('MISSED');
          now = new Date(+DUE + 2 * DAY);
          vi.setSystemTime(now);
          expect((await briefing(await makeTask(now))).outcome).toEqual({ kind: 'quiet' });
          const cronDue = new Date(+DUE + 3 * DAY);
          const wakeDue = new Date(+cronDue - 3_600_000);
          now = wakeDue;
          vi.setSystemTime(now);
          const atWake = await seed('AT-WAKE', { received: new Date(+wakeDue - 2 * DAY) });
          const afterWake = await seed('AFTER-WAKE', {
            received: new Date(+wakeDue - 2 * DAY + 1),
          });
          const repository = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          const schedule = await upsertSchedule(repository, {
            agentId,
            name: 'daily-briefing',
            timezone: ZONE,
            cron: '45 7 * * *',
            taskTemplate: { job: 'briefing.compose' },
            nextRunAt: cronDue,
          });
          expect(await maybeFireWakeBrief(repository, owner, now)).toBe(true);
          const wakeId = `schedule:${schedule.id}:wake:2030-11-22`;
          const wakeTask = store
            ? (await persistence?.tasks.findDueTasks())?.find(
                (candidate) => candidate.externalEventId === wakeId,
              )
            : (await db.select().from(tasks).where(eq(tasks.externalEventId, wakeId)))[0];
          if (!wakeTask) throw new Error('Missing saved first-open task');
          now = new Date(+wakeDue + 60_000);
          vi.setSystemTime(now);
          const wake = { taskId: wakeTask.id, trigger: wakeTask.trigger };
          const woke = await briefing(wake);
          const wakeReceipt = (await receipts()).find(
            (item) => item.momentKey === `rsvp-pending:first:${atWake.invitationIdentity}`,
          );
          if (!wakeReceipt)
            throw new Error('The wake briefing must save the eligible RSVP receipt');
          expect(woke.outcome).toEqual({ kind: 'delivered', messageId: wakeReceipt.messageId });
          const wakeMessage = await readMessage(wakeReceipt.messageId);
          expect(JSON.stringify(wakeMessage?.parts)).toContain(atWake.title);
          expect(JSON.stringify(wakeMessage?.parts)).not.toContain(afterWake.title);
          expect((await briefing(wake)).outcome).toEqual(woke.outcome);
          expect(
            (await receipts()).some(
              (item) => item.momentKey === `rsvp-pending:first:${afterWake.invitationIdentity}`,
            ),
          ).toBe(false);

          now = cronDue;
          vi.setSystemTime(now);
          const runDailySchedule = async () => {
            const batch = await runScheduleBatch(repository, ZONE, { now });
            const occurrenceId = `schedule:${schedule.id}:${now.toISOString()}`;
            for (const item of batch.filter(({ schedule: name }) => name === schedule.name)) {
              const candidate = store
                ? await persistence?.tasks.getTask(item.taskId)
                : (await db.select().from(tasks).where(eq(tasks.id, item.taskId)))[0];
              if (candidate?.agentId === agentId && candidate.externalEventId === occurrenceId)
                return candidate;
            }
            return undefined;
          };
          expect(await runDailySchedule()).toBeUndefined();

          now = new Date(+cronDue + DAY);
          vi.setSystemTime(now);
          const next = await runDailySchedule();
          if (!next) throw new Error('Missing next scheduled briefing');
          const scheduled = await briefing({ taskId: next.id, trigger: next.trigger });
          const laterReceipt = (await receipts()).find(
            (item) => item.momentKey === `rsvp-pending:first:${afterWake.invitationIdentity}`,
          );
          if (!laterReceipt)
            throw new Error('The next briefing must pick up the RSVP that matured after wake');
          expect(scheduled.outcome).toEqual({
            kind: 'delivered',
            messageId: laterReceipt.messageId,
          });
          const nextMessage = await readMessage(laterReceipt.messageId);
          expect(JSON.stringify(nextMessage?.parts)).toContain(afterWake.title);
          expect(JSON.stringify(nextMessage?.parts)).not.toContain(atWake.title);
          expect(await receipts()).toHaveLength(3);
          expect(notifyOwner).not.toHaveBeenCalled();
          expect(model).not.toHaveBeenCalled();

          const earlierReceipts = new Set((await receipts()).map(({ id }) => id));
          now = new Date(+DUE + 5 * DAY);
          vi.setSystemTime(now);
          const providerMessageId = 'fixture-club-rsvp';
          const sourceHref = `https://mail.google.com/mail/u/0/#all/${providerMessageId}`;
          const invitation = await seed('CLUB-RSVP', {
            received: new Date(+now - 2 * DAY),
            providerMessageId,
            deadline: '2030-11-29',
          });
          const eventTitle = 'Library workshop setup';
          const calendarReader: BriefingCalendarReader = async () => ({
            complete: true,
            events: [
              {
                calendarId: 'fixture-commitments',
                eventId: 'fixture-library-workshop',
                calendar: 'Commitments',
                calendarPurpose: 'commitments',
                summary: eventTitle,
                status: 'confirmed',
                blocksTime: true,
                allDay: false,
                location: 'Example Library',
                start: new Date(+now + 75 * 60_000).toISOString(),
                end: new Date(+now + 255 * 60_000).toISOString(),
              },
            ],
          });
          model.mockImplementationOnce(async (_role, { prompt }) => ({
            ok: true,
            modelId: SPACE.model,
            degraded: false,
            object: { lead: (JSON.parse(prompt) as string[])[0] },
          }));
          const mixedTask = await makeTask(now);
          const mixed = await briefing(mixedTask, calendarReader);
          if (mixed.outcome?.kind !== 'delivered') throw new Error('Mixed briefing was not saved');
          const saved = await readMessage(mixed.outcome.messageId);
          expect(saved?.parts).toContainEqual({
            type: 'data-card',
            data: expect.objectContaining({
              kind: 'proactive-alert',
              category: 'calendar',
              title: eventTitle,
            }),
          });
          expect(saved?.parts).toContainEqual({
            type: 'data-card',
            data: expect.objectContaining({
              kind: 'briefing',
              sections: expect.arrayContaining([
                expect.objectContaining({
                  title: 'RSVP reminders',
                  items: [
                    expect.objectContaining({
                      title: invitation.title,
                      source: { href: sourceHref, label: 'Review invitation' },
                    }),
                  ],
                }),
              ]),
            }),
          });
          const invitationKey = `rsvp-pending:first:${invitation.invitationIdentity}`;
          const newReceipts = async () =>
            (await receipts()).filter(({ id }) => !earlierReceipts.has(id));
          const firstReceipts = await newReceipts();
          expect(firstReceipts).toMatchObject([
            {
              id: invitationReminderReceiptId(agentId, invitationKey),
              agentId,
              momentKey: invitationKey,
              messageId: mixed.outcome.messageId,
              deliveredAt: now,
            },
          ]);
          expect((await briefing(mixedTask, calendarReader)).outcome).toEqual(mixed.outcome);
          expect(await newReceipts()).toEqual(firstReceipts);

          now = new Date(+DUE + 6 * DAY);
          vi.setSystemTime(now);
          expect((await briefing(await makeTask(now))).outcome).toEqual({ kind: 'quiet' });
          now = new Date(+DUE + 7 * DAY);
          vi.setSystemTime(now);
          const deadlineTask = await makeTask(now);
          const deadlineNotice = await briefing(deadlineTask);
          const deadlineKey = `rsvp-pending:deadline:${invitation.invitationIdentity}:2030-11-29`;
          const deadlineReceipt = (await newReceipts()).find(
            (row) => row.momentKey === deadlineKey,
          );
          if (!deadlineReceipt) throw new Error('Missing three-day RSVP receipt');
          expect(deadlineNotice.outcome).toEqual({
            kind: 'delivered',
            messageId: deadlineReceipt.messageId,
          });
          expect(deadlineReceipt.messageId).not.toBe(mixed.outcome.messageId);
          expect(JSON.stringify((await readMessage(deadlineReceipt.messageId))?.parts)).toContain(
            sourceHref,
          );
          expect((await briefing(deadlineTask)).outcome).toEqual(deadlineNotice.outcome);
          expect((await briefing(await makeTask(now))).outcome).toEqual({ kind: 'quiet' });
          expect(await newReceipts()).toHaveLength(2);

          const pushesBeforeShortNotice = notifyOwner.mock.calls.length;
          const shortNoticeDay = new Date(+DUE + 10 * DAY);
          now = new Date(+shortNoticeDay - DAY);
          vi.setSystemTime(now);
          const shortNotice = await seed('SHORT-NOTICE', {
            received: now,
            deadline: '2030-12-02',
            providerMessageId: 'fixture-short-notice',
          });
          const shortDeadlineKey = `rsvp-pending:deadline:${shortNotice.invitationIdentity}:2030-12-02`;
          const shortFirstKey = `rsvp-pending:first:${shortNotice.invitationIdentity}`;
          const shortReceipts = async () =>
            (await receipts()).filter(({ momentKey }) =>
              [shortDeadlineKey, shortFirstKey].includes(momentKey),
            );
          const explicit = await seed('EXPLICIT-SHORT-NOTICE', {
            received: now,
            deadline: '2030-12-02',
            providerMessageId: 'fixture-explicit-short-notice',
            explicitEmailReply: true,
          });
          const explicitKey = `rsvp-pending:first:${explicit.invitationIdentity}`;
          await briefing(await makeTask(now));
          expect(await shortReceipts()).toEqual([]);

          now = shortNoticeDay;
          vi.setSystemTime(now);
          const shortTask = await makeTask(now);
          const shortPublication = await briefing(shortTask);
          const [shortReceipt] = await shortReceipts();
          expect(shortReceipt).toMatchObject({ momentKey: shortDeadlineKey, deliveredAt: now });
          if (!shortReceipt) throw new Error('Missing short-notice deadline receipt');
          expect(shortPublication.outcome).toEqual({
            kind: 'delivered',
            messageId: shortReceipt.messageId,
          });
          const reopenedShortNotice = await readMessage(shortReceipt.messageId);
          expect(JSON.stringify(reopenedShortNotice?.parts)).toContain('fixture-short-notice');
          const explicitReceipt = (await receipts()).find(
            ({ momentKey }) => momentKey === explicitKey,
          );
          expect(explicitReceipt).toMatchObject({
            messageId: shortReceipt.messageId,
            deliveredAt: now,
          });
          const savedParts = reopenedShortNotice?.parts as
            | Array<{ data?: { sections?: Array<{ items?: unknown[] }> } }>
            | undefined;
          const items = savedParts?.flatMap(
            ({ data }) => data?.sections?.flatMap(({ items }) => items ?? []) ?? [],
          );
          expect(items).toContainEqual(
            expect.objectContaining({
              publishedMomentKey: explicitKey,
              invitationEmailReply: {
                signalId: explicit.id,
                momentKey: explicitKey,
                providerMessageId: 'fixture-explicit-short-notice',
                threadId: explicit.threadId,
              },
            }),
          );
          expect((await briefing(shortTask)).outcome).toEqual(shortPublication.outcome);
          expect((await briefing(await makeTask(now))).outcome).toEqual({ kind: 'quiet' });

          now = new Date(+shortNoticeDay + DAY);
          vi.setSystemTime(now);
          expect((await briefing(await makeTask(now))).outcome).toEqual({ kind: 'quiet' });
          expect(await shortReceipts()).toEqual([shortReceipt]);
          expect(await readMessage(shortReceipt.messageId)).toEqual(reopenedShortNotice);
          const revised = await seed('SHORT-NOTICE', {
            received: now,
            prior: shortNotice,
            deadline: '2030-12-05',
            providerMessageId: 'fixture-revised-short-notice',
          });
          // The ordinary slot overlaps the prior civil day for wake catch-up.
          // Choose a T−3 date outside that lookback for a distinct deadline receipt.
          now = new Date(+shortNoticeDay + 3 * DAY);
          vi.setSystemTime(now);
          const revisedKey = `rsvp-pending:deadline:${revised.invitationIdentity}:2030-12-05`;
          const revisedTask = await makeTask(now);
          const revisedNotice = await briefing(revisedTask);
          const revisedReceipt = (await receipts()).find(
            ({ momentKey }) => momentKey === revisedKey,
          );
          expect(revisedReceipt).toMatchObject({ momentKey: revisedKey, deliveredAt: now });
          if (!revisedReceipt) throw new Error('Missing revised deadline receipt');
          expect(revisedNotice.outcome).toEqual({
            kind: 'delivered',
            messageId: revisedReceipt.messageId,
          });
          expect(JSON.stringify((await readMessage(revisedReceipt.messageId))?.parts)).toContain(
            'fixture-revised-short-notice',
          );
          expect((await briefing(revisedTask)).outcome).toEqual(revisedNotice.outcome);
          expect(await shortReceipts()).toEqual([shortReceipt]);
          expect(notifyOwner).toHaveBeenCalledTimes(pushesBeforeShortNotice);
          console.info(
            'D1_RSVP_SHORT_NOTICE',
            JSON.stringify({
              driver,
              taskId: shortTask.taskId,
              receipt: shortReceipt,
              explicitReceipt,
              revisedReceipt,
            }),
          );
        } finally {
          vi.useRealTimers();
          if (store) await disposeStore(store);
          await isolated?.close();
        }
      },
      120_000,
    );
  }
});
