import { randomUUID } from 'node:crypto';
import { getChatConversationView } from '@assistant/application/chat';
import { profileMemoryCommands } from '@assistant/application/profile';
import { loadConfig } from '@assistant/config';
import { type ExecutorDeps, executeTask, runBriefing } from '@assistant/core';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  contacts,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  emailIngest,
  maintenanceCursors,
  messages,
  occasions,
  proactiveMoments,
  readPostgresSavedBriefing,
  schedules,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreProfileMemoryCommandPersistence,
  embeddingSpaceKey,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import {
  admittedBillEmailEvidence,
  billDueMomentKey,
  birthdayGiftReceipt,
  DAILY_BRIEFING,
  notificationLeg,
  type Records,
} from '@assistant/persistence';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { runPulse } from '../../../packages/core/src/proactive/pulse.js';
import {
  decodeRecord,
  encodeRecord,
  type InstallationStore,
} from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const ISSUER = 'billing@alder-studio.example.test';
const SPACE = {
  provider: 'synthetic',
  model: 'dream-morning-fixture',
  dimensions: 1536,
  revision: '1',
};

function unavailable<T>(name: string): T {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(`Unexpected ${name}`);
      },
    },
  ) as T;
}

describe('D14 grounded Dream nominations in the scheduled morning briefing', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `publishes an unpaid invoice at most once on ${driver}`,
      async () => {
        const isolated = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
        const agentId = isolated
          ? await assertPostgresInstallationOwner(isolated.db)
          : randomUUID();
        const owner = {
          id: agentId,
          name: 'Fixture Owner',
          email: 'owner@example.test',
          timezone: 'America/Los_Angeles',
          workspacePrefix: `dream/${agentId}`,
        };
        let clock = new Date('2027-01-09T19:00:00Z');
        const db = isolated?.db ?? unavailable<Db>('SQL on Firestore');
        const store: InstallationStore | null =
          driver === 'firestore' ? emulatorStore(() => clock) : null;
        const persistence = store
          ? createFirestoreExecutionPersistence(store, agentId, SPACE)
          : {
              ...createPostgresExecutionPersistence(db),
              emailSync: createPostgresEmailSyncRepository(db, agentId),
            };
        const sync = persistence.emailSync;
        if (!sync) throw new Error('Email sync repository missing');
        const scheduler = store
          ? new FirestoreScheduleRepository(store)
          : createPostgresScheduleRepository(db);
        const chat = store
          ? new FirestoreApplicationChatPersistence(store, agentId)
          : createPostgresApplicationChatPersistence(db);
        const editor = profileMemoryCommands(
          store ? createFirestoreProfileMemoryCommandPersistence(store, SPACE) : db,
          {
            embed: async () => [Array.from({ length: SPACE.dimensions }, () => 1)],
            embedWithIdentity: async () => ({
              embeddings: [Array.from({ length: SPACE.dimensions }, () => 1)],
              embeddingSpaceKey: embeddingSpaceKey(SPACE),
            }),
          },
        );
        const confirmedBirthday = async (day: number) => {
          const person = {
            id: randomUUID(),
            name: `Studio Fixture ${day}`,
            identityAuthority: 'owner' as const,
          };
          const birthday = {
            id: randomUUID(),
            agentId,
            contactId: person.id,
            kind: 'birthday',
            month: 2,
            day: day - 10,
            year: null,
            recurrence: 'annual',
            ownerConfirmed: true,
            originTrust: 'owner',
            leadDays: 0,
            quarantined: false,
            deceased: false,
            createdAt: clock,
            updatedAt: clock,
          };
          if (store) {
            await store.doc('contacts', person.id).set(person);
            await store.doc('occasions', birthday.id).set(encodeRecord(birthday));
          } else {
            await db.insert(contacts).values(person);
            await db.insert(occasions).values(birthday);
          }
          expect(
            await editor.createMemory({
              content: `${person.name} likes watercolor painting.`,
              domain: 'preferences',
              importance: '3',
              pinned: false,
              subjectContactId: person.id,
            }),
          ).toEqual({});
          return birthday;
        };
        const giftLedger = async (key: string) =>
          store
            ? (await store.doc('maintenanceCursors', key).get()).get('cursor')
            : (
                await db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, key))
              )[0]?.cursor;
        const notifyOwner = vi.fn(async (..._input: unknown[]) =>
          notificationLeg('phone', 'delivered'),
        );
        let ordinaryNews = false;
        const setClock = (iso: string) => {
          clock = new Date(iso);
          vi.setSystemTime(clock);
        };
        let nomination: number | undefined = 1;
        const dreamModel = vi.fn(async (role: string, { prompt }: { prompt: string }) => {
          if (role === 'draft' && ordinaryNews)
            return { ok: true, object: { lead: 'Two calendar events overlap this morning.' } };
          if (role !== 'batch') throw new Error(`Unexpected briefing draft: ${prompt}`);
          expect(prompt).toContain('Verified morning facts');
          return {
            ok: true,
            object: {
              footnotes: [],
              hypotheses: [],
              anticipations: ['Invented ferry ticket at 9 AM.'],
              billAnticipation: nomination,
            },
          };
        });
        const executor = {
          db,
          persistence,
          notifyOwner,
          router: { object: dreamModel },
          dispatcher: { toolDefs: () => [] },
          calendarReader: async () => ({
            complete: true,
            events: ordinaryNews
              ? ['Studio rehearsal', 'Library orientation'].map((summary, index) => ({
                  summary,
                  eventId: `event-${index}`,
                  calendarId: 'fixture-calendar',
                  calendar: 'Personal',
                  allDay: false,
                  start: new Date(+clock + (120 + 15 * index) * 60_000).toISOString(),
                  end: new Date(+clock + (180 + 15 * index) * 60_000).toISOString(),
                }))
              : [],
          }),
        } as unknown as ExecutorDeps;
        const fixtureMail = new Map<string, { body: string; time: Date }>();
        const provider = async (path: string) => {
          const id = /\/messages\/([^?]+)\??/.exec(path)?.[1];
          const fixture = id && fixtureMail.get(id);
          if (!id || !fixture) throw new Error('Unexpected fixture mail read');
          return {
            id,
            threadId: `thread-${id}`,
            internalDate: String(+fixture.time),
            labelIds: ['INBOX'],
            payload: {
              headers: [
                { name: 'From', value: `Alder Studio <${ISSUER}>` },
                { name: 'Subject', value: 'Alder Studio statement' },
                {
                  name: 'Authentication-Results',
                  value: 'mx.google.com; dmarc=pass header.from=alder-studio.example.test',
                },
              ],
              mimeType: 'text/plain',
              body: { data: Buffer.from(fixture.body).toString('base64url') },
            },
          };
        };
        const mailDeps = {
          persistence,
          config: {
            ...loadConfig(),
            EMAIL_INGEST_MODE: 'direct',
            GMAIL_SYNC_ENABLED: 'true',
            ASSISTANT_MODULES: ['google'],
          },
          durableEmailObservers: [
            {
              identity: {
                key: 'google.direct-email-routing',
                version: 1,
                workClass: 'idempotent_db',
              },
            },
          ],
          googleClient: { configured: () => true, api: provider },
          router: unavailable('email model call'),
          workspace: unavailable('attachment write'),
          operationalReady: async () => true,
        } as unknown as EmailSyncDeps;
        const admit = async (body: string) => {
          const id = randomUUID();
          fixtureMail.set(id, { body, time: clock });
          expect(
            await processMessage(mailDeps, agentId, owner.email, new Map([[ISSUER, 'known']]), id),
          ).toBe('triaged');
          const key = `gmail:${id}`;
          const pointer = await sync.ingestRecord(key);
          if (!pointer?.admittedSourceId) throw new Error('Missing canonical invoice source');
          if (store)
            await store.doc('emailIngest', pointer.id).update(encodeRecord({ createdAt: clock }));
          else
            await db
              .update(emailIngest)
              .set({ createdAt: clock })
              .where(eq(emailIngest.id, pointer.id));
          const row = store
            ? decodeRecord<Records['emailIngest']>(
                (await store.doc('emailIngest', pointer.id).get()).data(),
              )
            : (await db.select().from(emailIngest).where(eq(emailIngest.id, pointer.id)))[0];
          const fact = row && admittedBillEmailEvidence(row);
          if (!fact) throw new Error('Missing admitted invoice evidence');
          return {
            ...pointer,
            admittedSourceId: pointer.admittedSourceId,
            fact,
            providerMessageId: id,
            time: clock,
          };
        };
        const dream = async () => {
          const { task } = await persistence.tasks.createTask({
            agentId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: { source: 'schedule', payload: { job: 'dream.run' } },
          });
          const result = await executeTask(executor, task.id);
          expect(result.outcome, result.detail).toBe('done');
        };
        const briefing = async () => {
          const occurrences = await runScheduleBatch(scheduler, owner.timezone, { now: clock });
          const tasks = await Promise.all(
            occurrences
              .filter(({ schedule }) => schedule === DAILY_BRIEFING)
              .map(({ taskId }) => persistence.tasks.getTask(taskId)),
          );
          const task = tasks.find((candidate) => candidate?.agentId === agentId);
          if (!task) throw new Error('Missing scheduled morning occurrence');
          const result = await executeTask(executor, task.id);
          expect(result.outcome, result.detail).toBe('done');
          const receipt = store
            ? await persistence.ownerNotices?.readBriefingPublication?.(agentId, task.id)
            : await readPostgresSavedBriefing(db, agentId, task.id);
          return { task, receipt };
        };
        const noticeRows = async () =>
          store
            ? (await store.collection('messages').where('role', '==', 'assistant').get()).docs.map(
                (doc) => decodeRecord<Records['messages']>(doc.data()),
              )
            : await db.select().from(messages).where(eq(messages.role, 'assistant'));
        const billLedger = async (key: string) =>
          store
            ? (
                await store.collection('proactiveMoments').where('momentKey', '==', key).get()
              ).docs.map((doc) => decodeRecord<Records['proactiveMoments']>(doc.data()))
            : await db
                .select()
                .from(proactiveMoments)
                .where(
                  and(eq(proactiveMoments.agentId, agentId), eq(proactiveMoments.momentKey, key)),
                );

        try {
          if (store) await store.doc('agents', agentId).set(encodeRecord(owner));
          else {
            await db.update(agents).set(owner).where(eq(agents.id, agentId));
            await db
              .delete(schedules)
              .where(and(eq(schedules.agentId, agentId), eq(schedules.name, DAILY_BRIEFING)));
          }
          await scheduler.ensure({
            agentId,
            name: DAILY_BRIEFING,
            enabled: true,
            cron: '45 7 * * *',
            nextRunAt: new Date('2027-01-10T15:45:00Z'),
            taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
          });

          const cases = [
            'unsupported',
            'current',
            'paid',
            'withdrawn',
            'already surfaced',
            'mixed',
            'mixed invoice withdrawn',
            'mixed gift withdrawn',
          ] as const;
          for (const [index, scenario] of cases.entries()) {
            const day = 10 + index;
            const invoiceId = `ALDER-${day}`;
            setClock(`2027-01-${String(day - 2).padStart(2, '0')}T19:00:00Z`);
            const invoice = await admit(
              `Invoice ${invoiceId}: USD 24.00 is due on January ${day}, 2027.`,
            );
            const key = billDueMomentKey(invoice.fact.identity);
            setClock(`2027-01-${day}T08:30:00Z`);
            nomination = scenario === 'unsupported' ? 5 : 1;
            const before = dreamModel.mock.calls.length;
            await dream();
            expect(dreamModel.mock.calls[before]?.[1].prompt).toContain(`${invoiceId}: USD 24.00`);
            if (scenario === 'current') await dream();
            const mixed = scenario.startsWith('mixed');
            const birthday = mixed ? await confirmedBirthday(day) : null;
            const giftKey = birthday
              ? birthdayGiftReceipt(agentId, {
                  contactId: birthday.contactId,
                  occasionId: birthday.id,
                  birthday: `2027-02-0${birthday.day}`,
                  due: `2027-01-${day}`,
                })
              : undefined;

            if (scenario === 'paid') {
              setClock(`2027-01-${day}T14:00:00Z`);
              await admit(
                `Payment received in full for invoice ${invoiceId}: USD 24.00. Balance due: USD 0.00.`,
              );
            }
            if (scenario === 'already surfaced') {
              setClock(`2027-01-${day}T15:30:00Z`);
              await runPulse(
                {
                  ...executor,
                  notifyOwner: undefined,
                  emailThreadReader: async ({ threadId }) => ({
                    threadId,
                    latestMessageId: invoice.providerMessageId,
                    latestReceivedAt: invoice.time,
                  }),
                },
                { agentId, now: clock },
              );
              expect(await billLedger(key)).toHaveLength(1);
            }
            const noticesBefore = (await noticeRows()).length;
            setClock(`2027-01-${day}T15:45:00Z`);
            let withdrawal: ReturnType<typeof vi.spyOn> | undefined;
            if (scenario === 'withdrawn' || scenario === 'mixed invoice withdrawn') {
              const read = sync.listSecurityAttentionCandidates.bind(sync);
              withdrawal = vi
                .spyOn(sync, 'listSecurityAttentionCandidates')
                .mockImplementationOnce(async (...args) => {
                  const sourceId = invoice.admittedSourceId;
                  if (store) {
                    await store
                      .doc(
                        invoice.admittedSourceKind === 'message'
                          ? 'messages'
                          : 'emailObserverSources',
                        sourceId,
                      )
                      .delete();
                  } else if (invoice.admittedSourceKind === 'message') {
                    await db.delete(messages).where(eq(messages.id, sourceId));
                  } else {
                    throw new Error('Fixture invoice should be admitted as a message');
                  }
                  return read(...args);
                });
            }
            ordinaryNews = scenario === 'mixed' || scenario === 'mixed gift withdrawn';
            if (scenario === 'mixed gift withdrawn' && birthday) {
              dreamModel.mockImplementationOnce(async (role) => {
                expect(role).toBe('draft');
                if (store)
                  await store.doc('occasions', birthday.id).update({ ownerConfirmed: false });
                else
                  await db
                    .update(occasions)
                    .set({ ownerConfirmed: false })
                    .where(eq(occasions.id, birthday.id));
                return { ok: true, object: { lead: 'Two calendar events overlap this morning.' } };
              });
            }
            const phoneBefore = notifyOwner.mock.calls.length;
            const shouldPublish = scenario === 'current' || mixed;
            const publishesInvoice = shouldPublish && scenario !== 'mixed invoice withdrawn';
            const publishesGift = mixed && scenario !== 'mixed gift withdrawn';
            const { task, receipt } = await briefing();
            if (withdrawal) {
              expect(withdrawal).toHaveBeenCalledTimes(1);
              withdrawal.mockRestore();
            }
            if (shouldPublish) {
              expect(receipt?.messageId).toBeTruthy();
              const saved = (await noticeRows()).find(({ id }) => id === receipt?.messageId);
              if (publishesInvoice) expect(saved?.text).toContain(`Invoice ${invoiceId}`);
              else expect(saved?.text).not.toContain(`Invoice ${invoiceId}`);
              expect(saved?.text).not.toContain('Studio Fixture');
              if (scenario === 'mixed invoice withdrawn') expect(saved?.text).toBe('');
              if (!receipt) throw new Error('Missing saved mixed briefing');
              const view = await getChatConversationView(chat, receipt.conversationId, {
                now: clock,
              });
              const reopened = view?.messages.find(({ id }) => id === receipt.messageId);
              expect(reopened).toBeDefined();
              if (publishesGift)
                expect(JSON.stringify(reopened)).toContain(
                  `A small watercolor set for Studio Fixture ${day}`,
                );
              else expect(JSON.stringify(reopened)).not.toContain('Studio Fixture');
              if (giftKey)
                expect(await giftLedger(giftKey)).toBe(
                  publishesGift ? receipt.messageId : undefined,
                );
              expect(saved?.text).not.toContain('Invented ferry');
              expect(saved?.parts).toHaveLength(publishesGift ? 3 : 2);
              if (publishesInvoice)
                expect(saved?.parts).toContainEqual(
                  expect.objectContaining({
                    type: 'data-card',
                    data: expect.objectContaining({
                      kind: 'briefing',
                      sections: expect.arrayContaining([
                        expect.objectContaining({
                          title: 'Due this morning',
                          items: [
                            {
                              title: `Invoice ${invoiceId}`,
                              detail: `$24.00 due today · ${ISSUER}`,
                            },
                          ],
                        }),
                      ]),
                    }),
                  }),
                );
              const receipts = await billLedger(key);
              expect(receipts).toEqual(
                publishesInvoice
                  ? [expect.objectContaining({ pinged: false, kind: 'bill-due' })]
                  : [],
              );
              if (mixed) {
                console.log(
                  'D6_D14_MIXED_READBACK',
                  JSON.stringify({
                    driver,
                    scenario,
                    publication: receipt,
                    giftKey,
                    giftReceipt: giftKey ? ((await giftLedger(giftKey)) ?? null) : null,
                    billKey: key,
                    billReceipts: receipts,
                    message: reopened,
                    notices: notifyOwner.mock.calls.slice(phoneBefore),
                  }),
                );
              }
              if (ordinaryNews) {
                expect(saved?.text).toContain('Studio rehearsal');
                expect(saved?.text).toContain('Library orientation');
              } else if (!mixed) {
                const repeat = await runBriefing(executor, {
                  agentId,
                  now: clock,
                  taskId: task.id,
                  trigger: task.trigger,
                });
                expect(repeat.outcome).toEqual({
                  kind: 'delivered',
                  messageId: receipt?.messageId,
                });
                const { task: newTask } = await persistence.tasks.createTask({
                  agentId,
                  type: 'scheduled',
                  trust: 'assistant',
                  trigger: task.trigger,
                });
                expect(
                  (
                    await runBriefing(executor, {
                      agentId,
                      now: clock,
                      taskId: newTask.id,
                      trigger: task.trigger,
                    })
                  ).outcome,
                ).toEqual({ kind: 'quiet' });
                expect(await billLedger(key)).toHaveLength(1);
              }
            } else {
              expect(receipt).toBeNull();
              expect(await billLedger(key)).toHaveLength(scenario === 'already surfaced' ? 1 : 0);
            }
            expect(await noticeRows()).toHaveLength(noticesBefore + (shouldPublish ? 1 : 0));
            expect(notifyOwner).toHaveBeenCalledTimes(phoneBefore + (ordinaryNews ? 1 : 0));
            if (ordinaryNews)
              expect(notifyOwner).toHaveBeenLastCalledWith(
                expect.objectContaining({
                  text: 'Briefing: 1 calendar conflict.',
                  urgency: 'ambient',
                }),
              );
          }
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
