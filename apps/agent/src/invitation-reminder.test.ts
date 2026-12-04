import { createHash, randomUUID } from 'node:crypto';
import {
  agents,
  commitmentDigestMentions,
  conversations,
  type Db,
  emailIngest,
  messages,
  readPostgresInvitationReminders,
  signals,
  tasks,
} from '@assistant/db';
import { createFirestoreExecutionPersistence } from '@assistant/firestore';
import {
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
            } = {},
          ) => {
            const sourceId = randomUUID();
            const providerMessageId = options.providerMessageId ?? randomUUID();
            const rfc = `<${providerMessageId}@example.test>`;
            const received = options.received ?? RECEIVED;
            const prior = options.prior;
            const threadId = prior?.threadId ?? `thread-${reference}`;
            const channelMessageId = `gmail:${providerMessageId}`;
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
              text: 'Synthetic fixture',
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
            task: Awaited<ReturnType<typeof makeTask>>,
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
          expect(notifyOwner).not.toHaveBeenCalled();
          expect(model).not.toHaveBeenCalled();

          now = new Date('2030-11-22T07:45:00-08:00');
          vi.setSystemTime(now);
          const providerMessageId = 'fixture-club-rsvp';
          const sourceHref = `https://mail.google.com/mail/u/0/#all/${providerMessageId}`;
          const invitation = await seed('CLUB-RSVP', {
            received: new Date(+now - 2 * DAY),
            providerMessageId,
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
                start: '2030-11-22T09:00:00-08:00',
                end: '2030-11-22T12:00:00-08:00',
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
                      source: { href: sourceHref },
                    }),
                  ],
                }),
              ]),
            }),
          });
          const invitationKey = `rsvp-pending:first:${invitation.invitationIdentity}`;
          const newReceipts = async () => (await receipts()).filter(({ id }) => id !== receipt.id);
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
