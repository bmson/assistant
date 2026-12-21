import { randomUUID } from 'node:crypto';
import {
  dismissPulseCard,
  getChatConversationView,
  pulseCardRating,
} from '@assistant/application/chat';
import { pulseCardRatingsView } from '@assistant/application/proactive-health';
import { profileMemoryCommands } from '@assistant/application/profile';
import { proactivePublishingCostsView } from '@assistant/application/tasks';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { type ExecutorDeps, executeTask, runBriefing } from '@assistant/core';
import {
  maintainCommitments,
  readOrDecidePostgresSavedCommitmentCard,
  resolveCommitment,
} from '@assistant/core/memory/commitments';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  commitmentDigestMentions,
  commitments,
  contacts,
  conversations,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresHouseholdHandoffRepository,
  createPostgresScheduleRepository,
  type Db,
  emailIngest,
  googleCalendarConnections,
  googleHouseholdCalendarChoices,
  maintenanceCursors,
  messages,
  occasions,
  proactiveMoments,
  readPostgresSavedBriefing,
  schedules,
  suggestions,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreHouseholdHandoffRepository,
  createFirestoreProfileMemoryCommandPersistence,
  embeddingSpaceKey,
  FirestoreApplicationChatPersistence,
  FirestoreCommitmentMaintenanceRepository,
  FirestoreCommitmentMutationRepository,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  firestoreBriefingCostPublications,
  firestoreBriefingPublicationEvidence,
  firestorePulseCardRatings,
  firestoreSavedPulseDeliveryClaims,
  firestoreSavedRankedMorningClaims,
  setFirestoreSchoolDeadlinePreference,
} from '@assistant/firestore';
import {
  admittedBillEmailEvidence,
  type BirthdayGiftReference,
  billDueMomentKey,
  birthdayGiftPartType,
  birthdayGiftPlanOrigin,
  birthdayGiftReceipt,
  type CalendarDigestOccurrence,
  calendarDigestInterrupts,
  commitmentDueMomentKey,
  currentMorningCalendarChanges,
  DAILY_BRIEFING,
  type GoogleCalendarConnectionState,
  type HouseholdHandoffRecord,
  momentReceiptId,
  morningCalendarConflictPhaseKey,
  morningCommitmentCardId,
  notificationLeg,
  type Records,
  type SavedCommitmentCardDecision,
  type SavedCommitmentCardTarget,
  savedCommitmentCardBinding,
  savedMorningStackParts,
  savedOrdinaryMorningCommitmentRatingRows,
} from '@assistant/persistence';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { runPulse } from '../../../packages/core/src/proactive/pulse.js';
import { readRatingPreferences } from '../../../packages/core/src/proactive/rating-preferences.js';
import { findConflicts } from '../../../packages/core/src/workflow/briefing.js';
import type { HouseholdHandoffReader } from '../../../packages/core/src/workflow/household-conflict.js';
import { morningCalendarConflictKey } from '../../../packages/core/src/workflow/morning-stack.js';
import { readFirestoreBirthdayOrderFeedbackAuthority } from '../../../packages/firestore/src/birthday-gift-idea.js';
import { savedMorningSourceRatingRows } from '../../../packages/firestore/src/morning-source-ratings.js';
import {
  decodeRecord,
  encodeRecord,
  type InstallationStore,
  proactiveMomentDocumentId,
} from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const CALENDAR_TITLES = [
  'Studio rehearsal',
  'Library orientation',
  ...Array.from({ length: 6 }, (_, index) => `Planning session ${index + 1}`),
];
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
      `publishes only the current Dream facts on ${driver}`,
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
        const confirmedBirthday = async (day: number, name = `Studio Fixture ${day}`) => {
          const person = {
            id: randomUUID(),
            name,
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
        const handoffs = store
          ? createFirestoreHouseholdHandoffRepository(store)
          : createPostgresHouseholdHandoffRepository(db);
        const suggestionRowsForSource = async (key: string) =>
          store
            ? (await store.collection('suggestions').where('sourceRef', '==', key).get()).docs.map(
                (doc) => decodeRecord<Records['suggestions']>(doc.data()),
              )
            : await db
                .select()
                .from(suggestions)
                .where(and(eq(suggestions.agentId, agentId), eq(suggestions.sourceRef, key)));
        let readHandoff: HouseholdHandoffReader | undefined;
        let householdEvents: unknown[] = [];
        const stageHandoff = async (
          day: number,
          revoke: 'before' | 'during' | null,
          confirmed: boolean,
        ) => {
          const appointment = (index: number) => ({
            calendarId: 'approved-household',
            eventId: `appointment-${index}`,
            subjectId: `child-${index}`,
            start: new Date(+clock + (120 + 15 * index) * 60_000).toISOString(),
            end: new Date(+clock + (180 + 15 * index) * 60_000).toISOString(),
            destination: `Fictional venue ${index}`,
          });
          const keeps = appointment(1);
          const currentlyCovers = appointment(2);
          householdEvents = [keeps, currentlyCovers].map((event) => ({
            ...event,
            summary: `Fictional ${event.eventId}`,
            calendar: 'Confirmed household choice',
            status: confirmed ? 'confirmed' : 'tentative',
            blocksTime: true,
            allDay: false,
            subjectAttribution: {
              state: 'attributed',
              people: [{ id: event.subjectId, label: event.subjectId }],
              basis: ['calendar'],
            },
          }));
          const revision = randomUUID();
          const record = {
            agentId,
            revision,
            plan: {
              id: randomUUID(),
              connectionId: randomUUID(),
              ownerContactId: 'fixture-owner-contact',
              recipientId: 'fixture-driver',
              recipientEmail: 'driver@example.test',
              recipientPhone: '+12025550101',
              ownerCalendarIds: [keeps.calendarId],
              ownerOrigin: 'Fictional home',
              keeps,
              currentlyCovers,
              availabilityStart: clock.toISOString(),
              availabilityEnd: currentlyCovers.end,
              sharing: { googleSubject: 'fixture-subject', tripOrigin: 'Fictional studio' },
            },
          } satisfies HouseholdHandoffRecord;
          expect(
            await handoffs.change((await handoffs.read(agentId))?.revision ?? null, record),
          ).toBe(true);
          const reference = String(day).padStart(64, '0');
          readHandoff = async (requestedOwner) => {
            expect(requestedOwner).toBe(agentId);
            return {
              kind: 'proposal',
              planRevision: revision,
              revision: reference,
              deadline: new Date(keeps.start),
              summary: 'Fixture driver can cover the second appointment.',
              actionLabel: 'Review fixture handoff',
              details: [{ label: 'Availability', value: 'Shared fixture window' }],
              draft: { to: '+12025550101', body: 'Private fixture draft' },
              isPublicationCurrent: async () => {
                const current = (await handoffs.read(agentId))?.revision === revision;
                if (current && revoke) {
                  expect(
                    await handoffs.change(revision, {
                      ...record,
                      revision: randomUUID(),
                      plan: { ...record.plan, sharing: null },
                    }),
                  ).toBe(true);
                }
                return revoke === 'before' ? false : current;
              },
            };
          };
          return `household-handoff:${reference}`;
        };
        const notifyOwner = vi.fn(async (..._input: unknown[]) =>
          notificationLeg('phone', 'delivered'),
        );
        const confidentialTitle = 'Private fixture errand';
        const confidentialVenue = 'Private fixture venue';
        let ordinaryNews = false;
        let repeatedCalendarChanges = false;
        let calendarReads = 0;
        const setClock = (iso: string) => {
          clock = new Date(iso);
          vi.setSystemTime(clock);
        };
        let nominations = [1];
        let promiseDraft = false;
        const dreamModel = vi.fn(async (role: string, { prompt }: { prompt: string }) => {
          if (role === 'draft' && promiseDraft)
            return { ok: true, object: { lead: (JSON.parse(prompt) as string[])[0] } };
          if (role === 'draft' && (ordinaryNews || readHandoff))
            return {
              ok: true,
              object: {
                lead: ordinaryNews
                  ? `Two calendar events overlap this morning. ${confidentialTitle}.`
                  : 'Two calendar events overlap this morning.',
              },
            };
          if (role !== 'batch') throw new Error(`Unexpected briefing draft: ${prompt}`);
          expect(prompt).toContain('Verified morning facts');
          return {
            ok: true,
            object: {
              footnotes: [],
              hypotheses: [],
              anticipations: ['Invented ferry ticket at 9 AM.'],
              morningAnticipations: nominations,
            },
          };
        });
        const executor = {
          db,
          persistence,
          notifyOwner,
          router: { object: dreamModel },
          dispatcher: { toolDefs: () => [] },
          householdAgendaReader: async () => ({
            householdCalendarSelection: true,
            complete: true,
            events: householdEvents,
          }),
          householdHandoffReader: (...args: Parameters<HouseholdHandoffReader>) =>
            readHandoff?.(...args) ?? Promise.resolve(null),
          calendarReader: async () => ({
            complete: true,
            events: ordinaryNews
              ? [...CALENDAR_TITLES, confidentialTitle]
                  .map((summary, index) => ({
                    summary,
                    eventId: `event-${index}`,
                    calendarId: 'fixture-calendar',
                    calendar: 'Personal',
                    allDay: false,
                    status: 'confirmed',
                    blocksTime: true,
                    calendarPurpose: 'commitments',
                    ...(summary === confidentialTitle
                      ? { visibility: 'confidential', location: confidentialVenue }
                      : { location: index === 0 ? 'Alder rehearsal room' : 'Example library' }),
                    organizer: 'organizer@studio.example.test',
                    start: new Date(
                      +clock + (index < 2 ? 120 + 15 * index : 120 + 45 * index) * 60_000,
                    ).toISOString(),
                    end: new Date(
                      +clock + (index < 2 ? 180 + 15 * index : 150 + 45 * index) * 60_000,
                    ).toISOString(),
                  }))
                  .slice(repeatedCalendarChanges ? Math.min(2, Math.floor(++calendarReads / 2)) : 0)
              : [],
          }),
        } as unknown as ExecutorDeps;
        const fixtureMail = new Map<string, { body: string; time: Date }>();
        const fixtureMessage = (id: string) => {
          const fixture = fixtureMail.get(id);
          if (!fixture) throw new Error('Unexpected fixture mail read');
          return {
            id,
            threadId: `thread-${id}`,
            internalDate: String(+fixture.time),
            labelIds: ['INBOX'],
            payload: {
              headers: [
                { name: 'From', value: `Alder Studio <${ISSUER}>` },
                { name: 'Subject', value: 'Alder Studio statement' },
                { name: 'To', value: owner.email },
                { name: 'Message-ID', value: `<${id}@example.test>` },
                {
                  name: 'Authentication-Results',
                  value:
                    'mx.google.com; dmarc=pass header.from=alder-studio.example.test; dkim=pass header.d=alder-studio.example.test',
                },
              ],
              mimeType: 'text/plain',
              body: { data: Buffer.from(fixture.body).toString('base64url') },
            },
          };
        };
        const provider = async (path: string) => {
          if (path.endsWith('/profile')) return { emailAddress: owner.email };
          const thread = /\/threads\/(thread-[^?]+)/.exec(path)?.[1];
          if (thread)
            return { id: thread, messages: [fixtureMessage(thread.slice('thread-'.length))] };
          const id = /\/messages\/([^?]+)/.exec(path)?.[1];
          if (!id) throw new Error('Unexpected fixture mail read');
          return fixtureMessage(id);
        };
        const mailDeps = {
          persistence,
          config: {
            ...loadConfig(),
            EMAIL_INGEST_MODE: 'direct',
            GMAIL_SYNC_ENABLED: 'true',
            SCHOOL_FORM_ISSUERS: [ISSUER],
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
        const admitDirectFixture = async (body: string, time = clock) => {
          const id = randomUUID();
          fixtureMail.set(id, { body, time });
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
          if (!row) throw new Error('Missing canonical fixture mail');
          return { pointer, row, messageId: pointer.admittedSourceId, providerMessageId: id };
        };
        const admit = async (body: string) => {
          const { pointer, row, messageId, providerMessageId } = await admitDirectFixture(body);
          const fact = row && admittedBillEmailEvidence(row);
          if (!fact) throw new Error('Missing admitted invoice evidence');
          return {
            ...pointer,
            admittedSourceId: messageId,
            fact,
            providerMessageId,
            time: clock,
          };
        };
        const dream = async (expectedAnticipations?: number) => {
          const { task } = await persistence.tasks.createTask({
            agentId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: { source: 'schedule', payload: { job: 'dream.run' } },
          });
          const result = await executeTask(executor, task.id);
          expect(result.outcome, result.detail).toBe('done');
          if (expectedAnticipations !== undefined)
            expect(result.detail).toContain(`${expectedAnticipations} anticipation(s)`);
        };
        const briefing = async (runtime: ExecutorDeps = executor) => {
          const occurrences = await runScheduleBatch(scheduler, owner.timezone, { now: clock });
          const tasks = await Promise.all(
            occurrences
              .filter(({ schedule }) => schedule === DAILY_BRIEFING)
              .map(({ taskId }) => persistence.tasks.getTask(taskId)),
          );
          const task = tasks.find((candidate) => candidate?.agentId === agentId);
          if (!task) throw new Error('Missing scheduled morning occurrence');
          const result = await executeTask(runtime, task.id);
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
        const partsFor = async (id: string) =>
          (await noticeRows()).find((message) => message.id === id)?.parts;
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
            'mixed handoff withdrawn at commit',
            'mixed handoff withdrawn before publication',
            'mixed repeated Calendar changes',
            'mixed unconfirmed handoff',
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
            nominations = scenario === 'unsupported' ? [99] : [1, 1];
            const before = dreamModel.mock.calls.length;
            await dream();
            expect(dreamModel.mock.calls[before]?.[1].prompt).toContain(
              `"${invoiceId}","amount":"USD 24.00"`,
            );
            if (scenario === 'current') await dream();
            const mixed = scenario.startsWith('mixed');
            const birthday = mixed ? await confirmedBirthday(day) : null;
            const giftKey = birthday
              ? birthdayGiftReceipt(agentId, {
                  contactId: birthday.contactId,
                  occasionId: birthday.id,
                  birthday: `2027-02-${String(birthday.day).padStart(2, '0')}`,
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
            const withdrawInvoice =
              scenario === 'mixed invoice withdrawn' ||
              scenario === 'mixed handoff withdrawn before publication';
            if (scenario === 'withdrawn' || withdrawInvoice) {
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
            repeatedCalendarChanges = scenario === 'mixed repeated Calendar changes';
            calendarReads = 0;
            ordinaryNews =
              scenario === 'mixed' ||
              scenario === 'mixed gift withdrawn' ||
              repeatedCalendarChanges;
            readHandoff = undefined;
            householdEvents = [];
            const revokeHandoff =
              scenario === 'mixed handoff withdrawn at commit'
                ? 'during'
                : scenario === 'mixed handoff withdrawn before publication'
                  ? 'before'
                  : null;
            const handoffKey =
              mixed && scenario !== 'mixed invoice withdrawn' && !repeatedCalendarChanges
                ? await stageHandoff(day, revokeHandoff, scenario !== 'mixed unconfirmed handoff')
                : null;
            const publishesHandoff = Boolean(
              handoffKey && !revokeHandoff && scenario !== 'mixed unconfirmed handoff',
            );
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
            const publishesInvoice = shouldPublish && !withdrawInvoice;
            const publishesGift = mixed && scenario !== 'mixed gift withdrawn';
            const { task, receipt } = await briefing();
            if (withdrawal) {
              expect(withdrawal).toHaveBeenCalledTimes(1);
              withdrawal.mockRestore();
            }
            if (shouldPublish) {
              expect(receipt?.messageId).toBeTruthy();
              const saved = (await noticeRows()).find(({ id }) => id === receipt?.messageId);
              if (!saved) throw new Error('Missing saved briefing message');
              if (publishesInvoice) expect(saved?.text).toContain(`Invoice ${invoiceId}`);
              else expect(saved?.text).not.toContain(`Invoice ${invoiceId}`);
              expect(saved?.text).not.toContain('Studio Fixture');
              expect(saved?.text).not.toContain('Plan this birthday gift');
              if (withdrawInvoice) expect(saved?.text).toBe('');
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
              const ranked = (
                saved.parts as Array<{
                  data?: { kind?: string; id?: string; title?: string; summary?: string };
                }>
              ).flatMap(({ data }) => (data?.kind === 'proactive-alert' ? [data] : []));
              const expectedTitles = [
                ...(publishesInvoice ? [`Invoice ${invoiceId}`] : []),
                ...(ordinaryNews ? CALENDAR_TITLES.slice(repeatedCalendarChanges ? 2 : 0) : []),
              ].slice(0, 7);
              expect(receipt.morningStackCount).toBe(expectedTitles.length);
              expect(ranked.map(({ title }) => title)).toEqual(expectedTitles);
              const parts = saved.parts as Array<{
                type: string;
                suggestionId?: string;
                birthdayGiftPlan?: boolean;
              }>;
              expect(
                parts
                  .map((part) => (part.birthdayGiftPlan ? birthdayGiftPlanOrigin : part.type))
                  .sort(),
              ).toEqual(
                [
                  ...(store && !saved.text ? [] : ['text']),
                  'data-card',
                  ...ranked.map(() => 'data-card'),
                  ...(publishesGift ? [birthdayGiftPartType, birthdayGiftPlanOrigin] : []),
                  ...(publishesHandoff ? ['suggestion'] : []),
                ].sort(),
              );
              const giftPlanRows = giftKey ? await suggestionRowsForSource(giftKey) : [];
              expect(giftPlanRows).toHaveLength(Number(publishesGift));
              const giftPlanPart = parts.find(
                (part) => part.type === 'suggestion' && part.birthdayGiftPlan === true,
              );
              if (publishesGift) {
                expect(giftPlanRows[0]).toMatchObject({
                  conversationId: receipt.conversationId,
                  status: 'pending',
                  origin: birthdayGiftPlanOrigin,
                  sourceRef: giftKey,
                });
                expect(giftPlanPart).toMatchObject({ suggestionId: giftPlanRows[0]?.id });
                expect(JSON.stringify(reopened)).toContain('Plan this birthday gift');
              } else {
                expect(giftPlanPart).toBeUndefined();
                expect(JSON.stringify(reopened)).not.toContain('Plan this birthday gift');
              }
              const handoffRows = handoffKey ? await suggestionRowsForSource(handoffKey) : [];
              expect(handoffRows).toHaveLength(Number(publishesHandoff));
              const handoffPart = parts.find(
                (part) => part.type === 'suggestion' && !part.birthdayGiftPlan,
              );
              if (publishesHandoff) {
                expect(handoffRows[0]).toMatchObject({
                  conversationId: receipt.conversationId,
                  status: 'pending',
                  origin: 'household_handoff',
                  sourceRef: handoffKey,
                });
                expect(handoffPart).toMatchObject({ suggestionId: handoffRows[0]?.id });
              } else {
                expect(handoffPart).toBeUndefined();
              }
              expect(JSON.stringify(saved)).not.toContain('Private fixture draft');
              if (publishesInvoice) {
                expect(ranked[0]).toMatchObject({
                  id: key,
                  title: `Invoice ${invoiceId}`,
                  summary: `$24.00 due today · ${ISSUER}`,
                });
              }
              const receipts = await billLedger(key);
              expect(receipts).toEqual(
                publishesInvoice
                  ? [expect.objectContaining({ pinged: false, kind: 'bill-due' })]
                  : [],
              );
              if (scenario === 'mixed' && handoffKey && giftKey) {
                const replay = await runBriefing(executor, {
                  agentId,
                  now: clock,
                  taskId: task.id,
                  trigger: task.trigger,
                });
                expect(replay.outcome).toEqual({ kind: 'delivered', messageId: receipt.messageId });
                expect(replay.morningStackCount).toBe(7);
                expect(await giftLedger(giftKey)).toBe(receipt.messageId);
                expect(await suggestionRowsForSource(giftKey)).toEqual(giftPlanRows);
                expect(await billLedger(key)).toEqual(receipts);
                expect(await suggestionRowsForSource(handoffKey)).toEqual(handoffRows);
              }
              if (mixed) {
                console.log(
                  'D3_D6_D14_MIXED_READBACK',
                  JSON.stringify({
                    driver,
                    scenario,
                    publication: receipt,
                    giftKey,
                    giftReceipt: giftKey ? ((await giftLedger(giftKey)) ?? null) : null,
                    handoffKey,
                    handoffRows,
                    handoffPart,
                    billKey: key,
                    billReceipts: receipts,
                    message: reopened,
                    notices: notifyOwner.mock.calls.slice(phoneBefore),
                  }),
                );
              }
              if (repeatedCalendarChanges) {
                expect(calendarReads).toBe(4);
                for (const withdrawn of CALENDAR_TITLES.slice(0, 2)) {
                  expect(JSON.stringify(reopened)).not.toContain(withdrawn);
                }
                expect(saved.text).toContain('Some Calendar items changed');
                const replay = await runBriefing(executor, {
                  agentId,
                  now: clock,
                  taskId: task.id,
                  trigger: task.trigger,
                });
                expect(replay).toMatchObject({
                  outcome: { kind: 'delivered', messageId: receipt.messageId },
                  morningStackCount: 7,
                  pinged: false,
                });
                expect(calendarReads).toBe(4);
              } else if (ordinaryNews) {
                expect(saved?.text).toContain('Busy');
                for (const protectedDetail of [confidentialTitle, confidentialVenue]) {
                  expect(JSON.stringify(saved)).not.toContain(protectedDetail);
                  expect(JSON.stringify(reopened)).not.toContain(protectedDetail);
                  expect(JSON.stringify(dreamModel.mock.calls)).not.toContain(protectedDetail);
                }
                expect(JSON.stringify(reopened)).toContain('Alder rehearsal room');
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
                  text: repeatedCalendarChanges
                    ? 'Briefing: 6 events worth a look.'
                    : 'Briefing: 1 calendar conflict, 8 events worth a look.',
                  urgency: 'ambient',
                }),
              );
          }

          // Both kinds enter through one Dream output and one ordinary scheduled publication.
          // Start after the mixed scenarios so neither the daily occurrence nor the invoice is reused.
          setClock('2027-01-20T19:00:00Z');
          const jointInvoice = await admit(
            'Invoice ALDER-22: USD 24.00 is due on January 22, 2027.',
          );
          const invoiceKey = billDueMomentKey(jointInvoice.fact.identity);
          const promiseTitle = 'Return the borrowed library kit';
          const promiseId = randomUUID();
          const conversation = {
            id: randomUUID(),
            agentId,
            channel: 'chat' as const,
            trust: 'owner' as const,
          };
          const source = {
            id: randomUUID(),
            conversationId: conversation.id,
            role: 'user' as const,
            origin: 'owner' as const,
            text: 'I will return the borrowed library kit today.',
            parts: [],
          };
          const firstDeadline = new Date('2027-01-22T20:00:00Z');
          const promise = {
            id: promiseId,
            agentId,
            conversationId: conversation.id,
            title: promiseTitle,
            kind: 'promise',
            status: 'open',
            nextAction: 'Bring the kit to the library.',
            dueAt: firstDeadline,
            sourceMessageId: source.id,
            sourceOccurrenceKey: `v1:${agentId}:${conversation.id}:promise:${source.id}`,
            contentHash: 'synthetic-joint-dream-promise',
          };
          if (store) {
            await store.doc('conversations', conversation.id).set(
              encodeRecord({
                ...conversation,
                metadata: {},
                isPrimary: false,
                createdAt: clock,
                updatedAt: clock,
              }),
            );
            await store
              .doc('messages', source.id)
              .set(encodeRecord({ ...source, hiddenAt: null, createdAt: clock }));
            await store.doc('commitments', promiseId).set(
              encodeRecord({
                ...promise,
                resolvedAt: null,
                snoozedUntil: null,
                createdAt: clock,
                updatedAt: clock,
              }),
            );
          } else {
            await db.insert(conversations).values(conversation);
            await db.insert(messages).values(source);
            await db.insert(commitments).values(promise);
          }
          ordinaryNews = false;
          readHandoff = undefined;
          householdEvents = [];
          promiseDraft = true;
          setClock('2027-01-22T08:30:00Z');
          nominations = [1, 2];
          await dream(3);
          setClock('2027-01-22T15:45:00Z');

          const first = await briefing();
          const firstKey = commitmentDueMomentKey(promiseId, firstDeadline);
          async function reopenRanked(
            receipt: NonNullable<Awaited<ReturnType<typeof briefing>>['receipt']>,
          ) {
            const view = await getChatConversationView(chat, receipt.conversationId, {
              now: clock,
            });
            const saved = view?.messages.find(({ id }) => id === receipt.messageId);
            if (!saved) throw new Error('Missing reopened morning briefing');
            expect(JSON.stringify(saved)).not.toContain('Invented ferry');
            return (saved.parts as Array<{ data?: { kind?: string; title?: string } }>).flatMap(
              ({ data }) => (data?.kind === 'proactive-alert' ? [data.title] : []),
            );
          }
          if (!first.receipt) throw new Error('Missing joint morning publication receipt');
          expect(first.receipt.morningStackCount).toBe(2);
          expect(await reopenRanked(first.receipt)).toEqual(['Invoice ALDER-22', promiseTitle]);
          const firstText = store
            ? (await store.doc('messages', first.receipt.messageId).get()).get('text')
            : (await db.select().from(messages).where(eq(messages.id, first.receipt.messageId)))[0]
                ?.text;
          expect(firstText.split('Invoice ALDER-22')).toHaveLength(2);
          expect(firstText.split(promiseTitle)).toHaveLength(2);
          expect(firstText).toContain('Due today at 12:00 PM. Bring the kit to the library.');
          const promiseRow = store
            ? decodeRecord<Records['commitments']>(
                (await store.doc('commitments', promiseId).get()).data(),
              )
            : (await db.select().from(commitments).where(eq(commitments.id, promiseId)))[0];
          if (!promiseRow?.updatedAt) throw new Error('Missing current commitment revision');
          const morningPart = savedMorningStackParts(
            await partsFor(first.receipt.messageId),
            first.task.id,
          )?.cards.find(({ title }) => title === promiseTitle);
          expect(morningPart).toMatchObject({
            id: `morning-commitment:${promiseId}:${+firstDeadline}`,
            category: 'commitment',
            summary: 'Due today at 12:00 PM',
            dueAt: firstDeadline.toISOString(),
            commitmentAction: {
              id: promiseId,
              dueAt: firstDeadline.toISOString(),
              expectedUpdatedAt: promiseRow.updatedAt.toISOString(),
            },
          });
          expect(
            (
              await runBriefing(executor, {
                agentId,
                now: clock,
                taskId: first.task.id,
                trigger: first.task.trigger,
              })
            ).outcome,
          ).toEqual({ kind: 'delivered', messageId: first.receipt.messageId });
          expect(await billLedger(invoiceKey)).toHaveLength(1);
          expect(await billLedger(firstKey)).toHaveLength(1);

          if (store) {
            const read = firestoreBriefingCostPublications(store);
            const readClaims = firestoreSavedPulseDeliveryClaims(store);
            const asOf = new Date(+clock + 1);
            const report = async () => {
              const publications = (await read(agentId, asOf)).filter(
                ({ taskId }) => taskId === first.task.id,
              );
              const claims = (await readClaims(agentId, asOf)).filter(
                ({ momentKey }) => momentKey === firstKey || momentKey === invoiceKey,
              );
              return {
                publications,
                claims,
                costs: proactivePublishingCostsView(claims, publications),
              };
            };
            const { publications, claims, costs } = await report();
            expect(claims).toContainEqual({
              kind: 'commitment-due',
              momentKey: firstKey,
              hasSavedNotice: true,
            });
            expect(claims).toContainEqual({
              kind: 'bill-due',
              momentKey: invoiceKey,
              hasSavedNotice: true,
            });
            expect(publications).toHaveLength(1);
            expect(publications[0]?.verifiedMorningKeys?.slice().sort()).toEqual(
              [invoiceKey, firstKey].sort(),
            );
            expect(costs.briefing.saved).toBe(1);
            expect(costs.byKind).toContainEqual({
              label: 'Bills due',
              saved: 1,
              shared: 1,
              unknown: 0,
            });
            expect(costs.sharedWithoutDispatch).toEqual([]);
            const message = store.doc('messages', first.receipt.messageId);
            const parts = await partsFor(first.receipt.messageId);
            if (!Array.isArray(parts)) throw new Error('Missing ranked commitment parts');
            const part = parts.find((part) => part?.data?.id === morningPart?.id);
            if (!part) throw new Error('Missing ranked commitment');
            const invoicePart = parts.find((part) => part?.data?.id === invoiceKey);
            if (!invoicePart) throw new Error('Missing ranked invoice');
            const invoiceRow = (
              await store.collection('proactiveMoments').where('momentKey', '==', invoiceKey).get()
            ).docs[0];
            if (!invoiceRow) throw new Error('Missing invoice delivery evidence');
            const savedInvoice = invoiceRow.data();
            const invoiceTime = decodeRecord<Records['proactiveMoments']>(savedInvoice).deliveredAt;
            if (!invoiceTime) throw new Error('Missing invoice delivery time');
            const expectOnlyRankedDelivery = async (key: string) => {
              const current = await report();
              expect(current.publications[0]?.verifiedMorningKeys).toEqual([key]);
              const ranked = await firestoreSavedRankedMorningClaims(store)(agentId, asOf);
              for (const evidence of [current.claims, ranked]) {
                expect
                  .soft(
                    evidence
                      .filter(
                        ({ momentKey, hasSavedNotice }) =>
                          hasSavedNotice && (momentKey === firstKey || momentKey === invoiceKey),
                      )
                      .map(({ momentKey }) => momentKey),
                  )
                  .toEqual([key]);
              }
              return current;
            };
            const expectUnverifiedInvoice = async () => {
              const current = await expectOnlyRankedDelivery(firstKey);
              // Even an independent read that still sees the original delivery cannot
              // attribute its cost from the raw bill ID on an unverified publication.
              expect(
                proactivePublishingCostsView(claims, current.publications).byKind,
              ).toContainEqual({
                label: 'Bills due',
                saved: 1,
                shared: 0,
                unknown: 1,
              });
            };
            try {
              await invoiceRow.ref.delete();
              await expectUnverifiedInvoice();
              await invoiceRow.ref.set({
                ...savedInvoice,
                deliveredAt: new Date(+invoiceTime - 1),
              });
              await expectUnverifiedInvoice();
              await invoiceRow.ref.set(savedInvoice);
              await message.update(encodeRecord({ parts: [...parts, invoicePart] }));
              await expectUnverifiedInvoice();
            } finally {
              await invoiceRow.ref.set(savedInvoice);
              await message.update(encodeRecord({ parts }));
            }
            const ref = (
              await store.collection('proactiveMoments').where('momentKey', '==', firstKey).get()
            ).docs[0]?.ref;
            const deliveredAt = (await billLedger(firstKey))[0]?.deliveredAt;
            if (!ref || !deliveredAt) throw new Error('Missing exact delivery time');
            try {
              await ref.update({ deliveredAt: new Date(+deliveredAt + 1) });
              await expectOnlyRankedDelivery(invoiceKey);
              await ref.update({ deliveredAt });
              await message.update(encodeRecord({ parts: [...parts, part] }));
              await expectOnlyRankedDelivery(invoiceKey);
              await message.update(
                encodeRecord({
                  parts: parts.map((p) =>
                    p === part ? { ...p, data: { ...p.data, dueAt: clock.toISOString() } } : p,
                  ),
                }),
              );
              await expectOnlyRankedDelivery(invoiceKey);
              await message.update(encodeRecord({ parts, hiddenAt: clock }));
              expect((await report()).publications).toEqual([]);
            } finally {
              await ref.update({ deliveredAt });
              await message.update(encodeRecord({ parts, hiddenAt: null }));
            }
            const restored = await report();
            expect(restored.costs.byKind).toEqual(costs.byKind);
            expect(restored.claims).toEqual(claims);
            expect(costs.byKind).toContainEqual({
              label: 'Commitments due',
              saved: 1,
              shared: 1,
              unknown: 0,
            });
          }

          // The next daily occurrence may publish the revised promise. The old
          // invoice, old nomination, and original due occurrence must stay quiet.
          const nextDeadline = new Date('2027-01-23T20:00:00Z');
          if (store)
            await store.doc('commitments', promiseId).update(encodeRecord({ dueAt: nextDeadline }));
          else
            await db
              .update(commitments)
              .set({ dueAt: nextDeadline })
              .where(eq(commitments.id, promiseId));
          setClock('2027-01-23T08:30:00Z');
          nominations = [1];
          await dream(2);
          setClock('2027-01-23T15:45:00Z');
          const next = await briefing();
          const nextKey = commitmentDueMomentKey(promiseId, nextDeadline);
          if (!next.receipt) throw new Error('Missing next morning publication receipt');
          expect(next.receipt.messageId).not.toBe(first.receipt.messageId);
          expect(await reopenRanked(next.receipt)).toEqual([promiseTitle]);
          expect(await billLedger(invoiceKey)).toHaveLength(1);
          expect(await billLedger(firstKey)).toHaveLength(1);
          expect(await billLedger(nextKey)).toHaveLength(1);
          if (store) {
            // The two briefs are exactly 24 hours apart. At the next read the
            // earlier publication has left the half-open Activity window.
            const read = firestoreBriefingCostPublications(store);
            const publications = await read(agentId, new Date(+clock + 1));
            expect(publications.some((row) => row.taskId === first.task.id)).toBe(false);
            const prior = await read(agentId, clock);
            expect(
              prior
                .find((row) => row.taskId === first.task.id)
                ?.verifiedMorningKeys?.slice()
                .sort(),
            ).toEqual([invoiceKey, firstKey].sort());
            expect(prior.some((row) => row.taskId === next.task.id)).toBe(false);
            expect(
              publications.find((row) => row.taskId === next.task.id)?.verifiedMorningKeys,
            ).toEqual([nextKey]);

            // Copy the original invoice into a different, otherwise valid ranked stack.
            // Its earlier delivery receipt cannot make it a child of this new briefing.
            const original = await partsFor(first.receipt.messageId);
            const copy =
              Array.isArray(original) && original.find((p) => p?.data?.id === invoiceKey);
            const parts = await partsFor(next.receipt.messageId);
            const stack = savedMorningStackParts(parts, next.task.id);
            if (!copy || !Array.isArray(parts) || !stack)
              throw new Error('Missing ranked fixtures');
            const message = store.doc('messages', next.receipt.messageId);
            const copied = parts.slice();
            const envelope = copied[stack.firstCardIndex - 1];
            copied[stack.firstCardIndex - 1] = {
              ...envelope,
              data: { ...envelope.data, morningStackCount: stack.cards.length + 1 },
            };
            copied.splice(stack.firstCardIndex, 0, copy);
            try {
              await message.update(encodeRecord({ parts: copied }));
              const current = (await read(agentId, new Date(+clock + 1))).find(
                (row) => row.taskId === next.task.id,
              );
              expect(current?.verifiedMorningKeys).toEqual([nextKey]);
            } finally {
              await message.update(encodeRecord({ parts }));
            }
          }
          console.log(
            'D14_SHARED_MORNING_READBACK',
            JSON.stringify({
              driver,
              first: {
                taskId: first.task.id,
                ...first.receipt,
                momentKeys: [invoiceKey, firstKey],
              },
              next: { taskId: next.task.id, ...next.receipt, momentKeys: [nextKey] },
            }),
          );
          promiseDraft = false;
          const issuerPaymentPage = {
            host: 'alder-studio.example.test',
            url: 'https://alder-studio.example.test/billing/pay',
          };
          const stageAdvanceBill = async (day: number, paymentUrl: string) => {
            const advanceDay = day - 3;
            setClock(`2027-01-${advanceDay}T14:00:00Z`);
            const invoice = await admit(
              `Invoice ALDER-${day}: USD 24.00 is due on January ${day}, 2027.\nPayment page for invoice ALDER-${day}: ${paymentUrl}`,
            );
            setClock(`2027-01-${advanceDay}T15:45:00Z`);
            await briefing();
            setClock(`2027-01-${advanceDay}T19:00:00Z`);
            const { task } = await persistence.tasks.createTask({
              agentId,
              type: 'scheduled',
              trust: 'assistant',
              trigger: { source: 'schedule', payload: { job: 'pulse.check' } },
            });
            const result = await executeTask(
              {
                ...executor,
                notifyOwner: undefined,
                emailThreadReader: async ({ threadId }) =>
                  threadId === `thread-${invoice.providerMessageId}`
                    ? {
                        threadId,
                        latestMessageId: invoice.providerMessageId,
                        latestReceivedAt: invoice.time,
                      }
                    : null,
              },
              task.id,
            );
            expect(result.outcome, result.detail).toBe('done');
            expect(result.detail).toContain('bill-due');
            const key = billDueMomentKey(invoice.fact.identity);
            const dueDayKey = `${key}:due-day:2027-01-${day}`;
            const notices = (await noticeRows()).filter((message) => message.taskId === task.id);
            expect(notices).toHaveLength(1);
            expect(notices[0]?.parts).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ data: expect.objectContaining({ id: key }) }),
              ]),
            );
            const parts = JSON.stringify(notices[0]?.parts);
            if (driver === 'firestore' && paymentUrl === issuerPaymentPage.url) {
              expect(notices[0]?.parts).toEqual(
                expect.arrayContaining([
                  expect.objectContaining({
                    data: expect.objectContaining({ id: key, billPaymentPage: issuerPaymentPage }),
                  }),
                ]),
              );
            } else {
              expect(parts).not.toContain('"billPaymentPage"');
              expect(parts).not.toContain(paymentUrl);
            }
            const ledger = await billLedger(key);
            expect(ledger).toEqual([
              expect.objectContaining({ kind: 'bill-due', deliveredAt: clock, pinged: false }),
            ]);
            expect(await billLedger(dueDayKey)).toEqual([]);
            return { key, dueDayKey, taskId: task.id, notices, ledger };
          };
          const unpaidAdvance = await stageAdvanceBill(27, issuerPaymentPage.url);
          const paidAdvance = await stageAdvanceBill(
            28,
            'https://different-issuer.example.test/pay',
          );
          setClock('2027-01-26T15:45:00Z');
          await briefing();
          expect(await billLedger(unpaidAdvance.dueDayKey)).toEqual([]);

          setClock('2027-01-27T08:30:00Z');
          nominations = [1];
          await dream(2);
          setClock('2027-01-27T15:45:00Z');
          const dueDay = await briefing();
          if (!dueDay.receipt) throw new Error('Missing due-day briefing receipt');
          const dueView = await getChatConversationView(chat, dueDay.receipt.conversationId, {
            now: clock,
          });
          const dueMessage = dueView?.messages.find(({ id }) => id === dueDay.receipt?.messageId);
          expect(dueMessage?.parts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                data: expect.objectContaining({
                  id: unpaidAdvance.dueDayKey,
                  ...(driver === 'firestore' ? { billPaymentPage: issuerPaymentPage } : {}),
                  title: 'Invoice ALDER-27',
                  summary: `$24.00 due today · ${ISSUER}`,
                }),
              }),
            ]),
          );
          const dueLedger = await billLedger(unpaidAdvance.dueDayKey);
          expect(dueLedger).toEqual([
            expect.objectContaining({ kind: 'bill-due', deliveredAt: clock, pinged: false }),
          ]);
          expect(await billLedger(unpaidAdvance.key)).toEqual(unpaidAdvance.ledger);
          expect(
            await runBriefing(executor, {
              agentId,
              now: clock,
              taskId: dueDay.task.id,
              trigger: dueDay.task.trigger,
            }),
          ).toMatchObject({ outcome: { kind: 'delivered', messageId: dueDay.receipt.messageId } });
          expect(await billLedger(unpaidAdvance.dueDayKey)).toEqual(dueLedger);

          setClock('2027-01-28T08:30:00Z');
          await dream(2);
          setClock('2027-01-28T14:00:00Z');
          await admit(
            'Payment received in full for invoice ALDER-28: USD 24.00. Balance due: USD 0.00.',
          );
          setClock('2027-01-28T15:45:00Z');
          const afterPayment = await briefing();
          expect(await billLedger(paidAdvance.dueDayKey)).toEqual([]);
          expect(await billLedger(paidAdvance.key)).toEqual(paidAdvance.ledger);
          const afterPaymentMessage = (await noticeRows()).find(
            ({ id }) => id === afterPayment.receipt?.messageId,
          );
          expect(JSON.stringify(afterPaymentMessage?.parts ?? [])).not.toContain(
            'Invoice ALDER-28',
          );
          console.info(
            'D1_BILL_STAGE_READBACK',
            JSON.stringify({
              driver,
              advance: unpaidAdvance,
              dueDay: {
                taskId: dueDay.task.id,
                publication: dueDay.receipt,
                dueLedger,
                message: dueMessage,
              },
              paidAdvance,
              afterPayment: afterPayment.receipt,
            }),
          );
          vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
          resetConfigForTest();
          setClock('2027-01-29T15:45:00Z');
          const accepted = {
            status: 'accepted' as const,
            identityVerified: true,
            basis: 'attendee-email' as const,
          };
          const conflictEvents = () =>
            [
              {
                eventId: 'appointment-one',
                summary: 'Private appointment fixture',
                visibility: 'private',
                start: new Date(+clock + 2 * 3_600_000).toISOString(),
                end: new Date(+clock + 3 * 3_600_000).toISOString(),
              },
              {
                eventId: 'appointment-two',
                summary: 'Fictional orientation',
                start: new Date(+clock + 2.5 * 3_600_000).toISOString(),
                end: new Date(+clock + 3.5 * 3_600_000).toISOString(),
              },
            ].map((event) => ({
              ...event,
              allDay: false,
              calendar: 'Owner calendar',
              calendarId: 'conflict-calendar',
              calendarPurpose: 'commitments' as const,
              blocksTime: true,
              ownerParticipation: accepted,
              status: 'confirmed',
            }));
          const readConflicts = async () => ({ complete: true, events: conflictEvents() });
          const conflictRuntime = {
            ...executor,
            calendarReader: readConflicts,
            notifyOwner: undefined,
            router: { object: vi.fn(async () => ({ ok: false })) },
          } as unknown as ExecutorDeps;
          const rankedConflict = await briefing(conflictRuntime);
          if (!rankedConflict.receipt) throw new Error('Missing saved Calendar conflict briefing');
          const conflictParts = await partsFor(rankedConflict.receipt.messageId);
          const rankedCards = savedMorningStackParts(conflictParts, rankedConflict.task.id)?.cards;
          const finding = rankedCards?.find(({ id }) =>
            id.startsWith('morning-calendar-conflict:'),
          );
          expect(finding).toMatchObject({
            title: 'Busy (Calendar) overlaps Fictional orientation (Owner calendar)',
            category: 'event',
          });
          if (!finding) throw new Error('Missing ranked Calendar conflict');
          expect(JSON.stringify(conflictParts)).not.toContain('Private appointment fixture');
          expect(JSON.stringify(conflictParts)).not.toContain('Accepted commitments overlap');
          expect(
            (
              await runBriefing(conflictRuntime, {
                agentId,
                now: clock,
                taskId: rankedConflict.task.id,
                trigger: rankedConflict.task.trigger,
              })
            ).outcome,
          ).toEqual({ kind: 'delivered', messageId: rankedConflict.receipt.messageId });
          if (store) {
            const ledger = await store
              .doc('commitmentDigestMentions', momentReceiptId(agentId, finding.id))
              .get();
            expect(ledger.data()).toMatchObject({
              agentId,
              momentKey: finding.id,
              messageId: rankedConflict.receipt.messageId,
            });
            const claims = await firestoreSavedPulseDeliveryClaims(store)(
              agentId,
              new Date(+clock + 1),
            );
            expect(claims).toContainEqual({
              kind: 'conflict-proposal',
              momentKey: finding.id,
              hasSavedNotice: true,
            });
            expect(finding.pulseRatingAvailable).toBe(true);
            const repository = new FirestorePulseCardRatingRepository(store);
            const target = { ...rankedConflict.receipt, cardId: finding.id };
            const choice = {
              operationId: randomUUID(),
              expectedRevision: 0,
              verdict: 'not_useful',
              reason: 'already_knew',
            } as const;
            const rated = await pulseCardRating(chat, repository, target, choice);
            expect(rated).toMatchObject({
              receipt: { verdict: 'not_useful', revision: 1 },
              feedback: { operationId: choice.operationId, reason: choice.reason },
              conflict: false,
            });
            expect(await pulseCardRating(chat, repository, target, choice)).toEqual(rated);
            const readVotes = persistence.pulse?.readCardRatings;
            const nextMorning = new Date(+clock + 24 * 60 * 60_000);
            const morningWeight = (owner = agentId, at = nextMorning) =>
              readRatingPreferences(readVotes, owner, at, 'morning-stack');
            expect((await morningWeight()).get('conflict-proposal')).toBeCloseTo(5 / 6);
            expect((await morningWeight(randomUUID())).size).toBe(0);
            expect((await morningWeight(agentId, clock)).size).toBe(0);
            expect(
              (await readRatingPreferences(readVotes, agentId, nextMorning, 'pulse')).has(
                'conflict-proposal',
              ),
            ).toBe(false);
            const originalLedger = ledger.data();
            if (!originalLedger) throw new Error('Missing conflict receipt for feedback');
            await ledger.ref.delete();
            try {
              expect(await pulseCardRating(chat, repository, target)).toBeNull();
              expect((await morningWeight()).has('conflict-proposal')).toBe(false);
            } finally {
              await ledger.ref.set(originalLedger);
            }
          }

          setClock('2027-01-30T15:45:00Z');
          let changingReads = 0;
          const moved = await briefing({
            ...conflictRuntime,
            calendarReader: async () => ({
              complete: true,
              events: conflictEvents().slice(++changingReads > 1 ? 1 : 0),
            }),
          });
          if (!moved.receipt) throw new Error('Missing independent Calendar item on source change');
          const movedParts = await partsFor(moved.receipt.messageId);
          expect(changingReads).toBeGreaterThanOrEqual(2);
          expect(JSON.stringify(movedParts)).toContain('Fictional orientation');
          expect(JSON.stringify(movedParts)).not.toContain('morning-calendar-conflict:');

          setClock('2027-01-31T15:45:00Z');
          const key = 'conflict-proposal:' + 'b'.repeat(64);
          const travel = await briefing({
            ...conflictRuntime,
            householdTravelReviewReader: async () => ({
              part: {
                type: 'data-card',
                data: {
                  id: key,
                  kind: 'proactive-alert',
                  category: 'event',
                  urgencyLabel: 'Check coverage',
                  title: 'Household conflict proposal',
                  summary: 'Confirm coverage before the fictional orientation.',
                },
              },
              startsAt: new Date(+clock + 2.5 * 3_600_000).toISOString(),
              grantId: randomUUID(),
              sources: conflictEvents(),
              stillCurrent: async () => true,
            }),
          });
          if (!travel.receipt) throw new Error('Missing saved household proposal');
          const travelParts = await partsFor(travel.receipt.messageId);
          const travelCards = savedMorningStackParts(travelParts, travel.task.id)?.cards;
          expect(travelCards?.map(({ id }) => id)).toContain(key);
          expect(JSON.stringify(travelParts).split(key)).toHaveLength(2);
          expect(JSON.stringify(travelParts)).not.toContain('morning-calendar-conflict:');
          console.log(
            'E1_RANKED_CALENDAR_CONFLICTS',
            JSON.stringify({
              driver,
              conflict: rankedConflict.receipt,
              finding: finding.id,
              moved: moved.receipt,
              travel: travel.receipt,
              travelKey: key,
            }),
          );
          if (store) {
            vi.stubEnv('CALENDAR_CHANGE_DIGEST_PREVIEW_ENABLED', 'true');
            resetConfigForTest();
            setClock('2027-02-01T15:40:00Z');
            const digestPersistence = createFirestoreExecutionPersistence(
              store,
              agentId,
              SPACE,
              true,
            );
            const digest = digestPersistence.googleCalendarConnection;
            if (
              !digest?.readCalendarDigest ||
              !digest.commitCalendarDigest ||
              !digestPersistence.ownerNotices?.postWithDecisionFence
            )
              throw new Error('Missing Firestore Calendar digest runtime');
            const sourceId = randomUUID();
            const calendarId = 'verified-selected-calendar';
            const connection: GoogleCalendarConnectionState = {
              version: 1,
              adopted: true,
              ownerId: agentId,
              revision: 1,
              flow: null,
              connection: {
                id: sourceId,
                credentialVersion: 0,
                status: 'connected',
                account: { subject: 'synthetic-owner', email: owner.email },
                scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
                connectedAt: clock.toISOString(),
                refreshLease: null,
                refreshTokenEncrypted: 'synthetic',
                accessTokenEncrypted: null,
                accessTokenExpiresAt: null,
              },
            };
            await store
              .doc('googleCalendarConnections', agentId)
              .set(encodeRecord({ agentId, state: connection }));
            await store.doc('googleHouseholdCalendarChoices', agentId).set(
              encodeRecord({
                agentId,
                settings: {
                  revision: randomUUID(),
                  connectionId: sourceId,
                  choices: [{ id: calendarId, purpose: 'school' }],
                },
              }),
            );
            const context = await digest.readCalendarDigest(agentId);
            if (!context) throw new Error('Missing explicit Calendar selection');
            const observation = (
              id: string,
              title: string,
              when: string,
            ): CalendarDigestOccurrence => ({
              sourceId,
              calendarId,
              occurrenceId: id,
              providerEventId: id,
              updatedAt: +clock - 120_000,
              revision: 'original',
              event: {
                title,
                start: when,
                end: new Date(Date.parse(when) + 3_600_000).toISOString(),
                location: 'Old fixture hall',
              },
            });
            const practice = observation(
              'practice',
              'Example practice',
              '2027-02-02T15:55:00.000Z',
            );
            const canceled = observation(
              'cancelled-class',
              'Example class',
              '2027-02-06T19:00:00.000Z',
            );
            const near = observation('near', 'Near appointment', '2027-02-01T21:00:00.000Z');
            const already = observation(
              'seen-by-pulse',
              'Already shown change',
              '2027-02-05T19:00:00.000Z',
            );
            const move = (
              row: CalendarDigestOccurrence,
              start: string,
            ): CalendarDigestOccurrence => ({
              ...row,
              updatedAt: +clock - 60_000,
              revision: 'revised',
              event: row.event && {
                ...row.event,
                start,
                end: new Date(Date.parse(start) + 3_600_000).toISOString(),
                location: 'New fixture hall',
              },
            });
            const movedPractice = move(practice, '2027-02-05T20:00:00.000Z');
            const movedAlready = move(already, '2027-02-05T20:00:00.000Z');
            expect(
              await digest.commitCalendarDigest(agentId, {
                ...context,
                observedAt: +clock - 120_000,
                revokedCalendarIds: [],
                occurrences: [practice, canceled, near, already],
              }),
            ).toBe(true);
            expect(
              await digest.commitCalendarDigest(agentId, {
                ...context,
                observedAt: +clock,
                revokedCalendarIds: [],
                occurrences: [
                  movedPractice,
                  { ...canceled, event: null, revision: 'cancelled', updatedAt: +clock - 60_000 },
                  move(near, '2027-02-02T23:00:00.000Z'),
                  movedAlready,
                ],
              }),
            ).toBe(true);
            const pulseKey = [
              'calendar-moved',
              calendarId,
              already.providerEventId,
              movedAlready.event?.start,
            ].join(':');
            await store.doc('proactiveMoments', 'synthetic-prior-calendar-move').set(
              encodeRecord({
                id: 'synthetic-prior-calendar-move',
                agentId,
                momentKey: pulseKey,
                kind: 'calendar-moved',
                summary: 'Older fixture Pulse',
                deliveredAt: new Date(+clock - 2 * 3_600_000),
                pinged: false,
              }),
            );
            const digestRuntime = {
              ...executor,
              persistence: digestPersistence,
              notifyOwner: undefined,
              router: { object: vi.fn(async () => ({ ok: false })) },
            } as unknown as ExecutorDeps;
            setClock('2027-02-01T15:45:00Z');
            const ranked = await briefing(digestRuntime);
            if (!ranked.receipt) throw new Error('Missing saved Calendar change digest briefing');
            const raw = await partsFor(ranked.receipt.messageId);
            const cards = savedMorningStackParts(raw, ranked.task.id)?.cards ?? [];
            const changeKeys = cards
              .filter(({ id }) => id.startsWith('change-digest:'))
              .map(({ id }) => id);
            expect(changeKeys).toHaveLength(2);
            const costReader = firestoreBriefingCostPublications(store);
            const coveredChanges = async () =>
              (await costReader(agentId, new Date(+clock + 1)))
                .find(({ taskId }) => taskId === ranked.task.id)
                ?.verifiedMorningKeys?.filter((key) => key.startsWith('change-digest:'))
                .sort();
            expect(await coveredChanges()).toEqual([...changeKeys].sort());
            const changedReceipt = store.doc(
              'commitmentDigestMentions',
              momentReceiptId(agentId, changeKeys[0]!),
            );
            await changedReceipt.update({ messageId: 'briefing:unrelated' });
            try {
              expect(await coveredChanges()).toEqual([changeKeys[1]]);
            } finally {
              await changedReceipt.update({ messageId: ranked.receipt.messageId });
            }

            expect(JSON.stringify(raw)).not.toMatch(
              /Example practice|Example class|New fixture hall|verified-selected-calendar/,
            );
            const viewSaved = async () => {
              if (!ranked.receipt) throw new Error('Missing prior receipt');
              const view = await getChatConversationView(chat, ranked.receipt.conversationId, {
                now: clock,
              });
              return view?.messages.find(({ id }) => id === ranked.receipt?.messageId);
            };
            const visible = JSON.stringify(await viewSaved());
            expect(visible).toContain('Calendar changed · Example practice');
            expect(visible).toContain('Cancelled · Example class');
            expect(visible).toContain('New fixture hall');
            expect(visible).not.toMatch(/Near appointment|Already shown change/);
            const currentDigest = await digest.readCalendarDigest(agentId);
            if (!currentDigest) throw new Error('Missing current Calendar digest');
            const cancelledKey = currentMorningCalendarChanges(currentDigest, clock).find(
              ({ change }) => change.occurrence.occurrenceId === canceled.occurrenceId,
            )?.key;
            const changedCard = cards.find(({ id }) => id === cancelledKey);
            const neighbor = cards.find(
              ({ id }) => id.startsWith('change-digest:') && id !== cancelledKey,
            );
            if (!changedCard || !neighbor) throw new Error('Missing rated change and neighbor');
            for (const card of [changedCard, neighbor]) {
              expect(card.pulseRatingAvailable).toBe(true);
              expect((await viewSaved())?.parts).toEqual(
                expect.arrayContaining([
                  expect.objectContaining({
                    data: expect.objectContaining({ id: card.id, pulseRatingAvailable: true }),
                  }),
                ]),
              );
            }
            const repository = new FirestorePulseCardRatingRepository(store);
            const target = { ...ranked.receipt, cardId: changedCard.id };
            const choice = {
              operationId: randomUUID(),
              expectedRevision: 0,
              verdict: 'not_useful',
              reason: 'already_knew',
            } as const;
            expect(
              await repository.rating({ ...target, agentId: randomUUID() }, choice),
            ).toBeNull();
            const rating = await pulseCardRating(chat, repository, target, choice);
            expect(rating).toMatchObject({
              receipt: { verdict: 'not_useful', revision: 1 },
              feedback: { operationId: choice.operationId, reason: choice.reason },
              conflict: false,
            });
            expect(await pulseCardRating(chat, repository, target)).toEqual(rating);
            expect(await pulseCardRating(chat, repository, target, choice)).toEqual(rating);
            expect(
              await pulseCardRating(chat, repository, { ...target, cardId: neighbor.id }),
            ).toMatchObject({ receipt: { verdict: null, revision: 0 } });
            expect(
              (
                await firestorePulseCardRatings(store)({
                  agentId,
                  since: new Date(+clock - 1000),
                  until: new Date(+clock + 1),
                  limit: 100,
                })
              ).filter(({ kind }) => kind === 'change-digest'),
            ).toEqual([
              { kind: 'change-digest', verdict: null },
              { kind: 'change-digest', verdict: 'not_useful' },
            ]);
            const dismissId = randomUUID();
            const dismiss = () =>
              dismissPulseCard(
                chat,
                new FirestorePulseCardRatingRepository(store),
                target,
                dismissId,
              );
            const dismissal = await dismiss();
            if (!dismissal) throw new Error('Missing Calendar card dismissal');
            expect(dismissal.operationId).toBe(dismissId);
            expect(await dismiss()).toEqual(dismissal);
            expect(await pulseCardRating(chat, repository, target, choice)).toEqual({
              ...rating,
              dismissal,
            });
            expect(
              await pulseCardRating(chat, repository, { ...target, cardId: neighbor.id }),
            ).toEqual({
              receipt: { verdict: null, revision: 0 },
              conflict: false,
            });
            const activity = await pulseCardRatingsView(
              firestorePulseCardRatings(store),
              agentId,
              new Date(+clock + 1),
            );
            expect(activity).toContainEqual(
              expect.objectContaining({ eligible: 2, rated: 1, useful: 0, dismissed: 1 }),
            );
            for (const key of changeKeys)
              expect(
                (
                  await store.doc('commitmentDigestMentions', momentReceiptId(agentId, key)).get()
                ).data(),
              ).toMatchObject({ agentId, momentKey: key, messageId: ranked.receipt.messageId });
            const claims = await firestoreSavedPulseDeliveryClaims(store)(
              agentId,
              new Date(+clock + 1),
            );
            for (const key of changeKeys)
              expect(claims).toContainEqual({
                kind: 'change-digest',
                momentKey: key,
                hasSavedNotice: true,
              });
            expect(
              (
                await runBriefing(digestRuntime, {
                  agentId,
                  now: clock,
                  taskId: ranked.task.id,
                  trigger: ranked.task.trigger,
                })
              ).outcome,
            ).toEqual({ kind: 'delivered', messageId: ranked.receipt.messageId });

            // At 07:45 the original slot was 24h10m away. At 08:00 it
            // enters Pulse's interrupt window while the same update is fresh.
            const receipt = store.doc(
              'commitmentDigestMentions',
              momentReceiptId(agentId, neighbor.id),
            );
            expect((await receipt.get()).get('messageId')).toBe(ranked.receipt.messageId);
            const pulse = digestPersistence.pulse;
            if (!pulse) throw new Error('Missing Calendar interrupt repository');
            const interruptPractice = async () => {
              const snapshot = await digest.readCalendarDigest?.(agentId);
              const candidate =
                snapshot &&
                calendarDigestInterrupts(snapshot, clock).find(
                  ({ change }) => change.occurrence.occurrenceId === practice.occurrenceId,
                );
              if (!candidate) throw new Error('Missing fresh practice move');
              const outcome = await pulse.admitNotice({
                agentId,
                now: clock,
                observationFence: await pulse.observationFence(agentId),
                pacing: {
                  gapSince: new Date(+clock - 3_600_000),
                  windowSince: new Date(+clock - 86_400_000),
                  dailyCap: 5,
                },
                moment: {
                  kind: candidate.kind,
                  key: candidate.momentKey,
                  summary: 'Practice moved',
                },
                notice: { text: 'Practice moved', extraParts: [] },
                calendarDigestInterrupt: candidate.witness,
              });
              return { candidate, outcome };
            };
            setClock('2027-02-01T16:00:00Z');
            const repeat = await interruptPractice();
            expect(repeat.candidate.witness.digestKey).toBe(neighbor.id);
            expect(repeat.outcome.status).toBe('already-said');
            expect(
              (
                await store
                  .collection('proactiveMoments')
                  .where('momentKey', '==', repeat.candidate.momentKey)
                  .get()
              ).empty,
            ).toBe(true);
            expect((await receipt.get()).get('messageId')).toBe(ranked.receipt.messageId);

            // A genuinely new revision of this very occurrence can still interrupt.
            setClock('2027-02-01T16:05:00Z');
            expect(
              await digest.commitCalendarDigest(agentId, {
                ...context,
                observedAt: +clock,
                revokedCalendarIds: [],
                occurrences: [
                  { ...move(practice, '2027-02-01T22:00:00.000Z'), revision: 'now-today' },
                ],
              }),
            ).toBe(true);
            const newer = await interruptPractice();
            expect(newer.candidate.witness.digestKey).not.toBe(neighbor.id);
            expect(newer.outcome.status).toBe('persisted');
            expect((await interruptPractice()).outcome.status).toBe('already-said');
            setClock('2027-02-01T16:10:00Z');

            const after = {
              ...move(practice, '2027-02-05T21:00:00.000Z'),
              revision: 'revised-again',
            };
            expect(
              await digest.commitCalendarDigest(agentId, {
                ...context,
                observedAt: +clock,
                revokedCalendarIds: [],
                occurrences: [after],
              }),
            ).toBe(true);
            setClock('2027-02-02T15:45:00Z');
            expect(
              (
                await readRatingPreferences(
                  digestPersistence.pulse?.readCardRatings,
                  agentId,
                  clock,
                  'morning-stack',
                )
              ).get('change-digest'),
            ).toBeCloseTo(5 / 6);
            const feedbackCommitment = {
              ...promise,
              id: randomUUID(),
              title: 'Review the rehearsal checklist',
              nextAction: 'Open the synthetic checklist',
              confidence: '1.0000',
              dueAt: new Date('2027-02-06T21:00:00Z'),
              contentHash: 'synthetic-ranked-feedback',
              createdAt: clock,
              updatedAt: clock,
            };
            await store
              .doc('commitments', feedbackCommitment.id)
              .set(encodeRecord(feedbackCommitment));
            const learned = await briefing(digestRuntime);
            if (!learned.receipt) throw new Error('Missing feedback-ranked morning briefing');
            const learnedCards =
              savedMorningStackParts(await partsFor(learned.receipt.messageId), learned.task.id)
                ?.cards ?? [];
            const commitmentIndex = learnedCards.findIndex(
              ({ title }) => title === feedbackCommitment.title,
            );
            const changeIndex = learnedCards.findIndex(({ id }) => id.startsWith('change-digest:'));
            expect(commitmentIndex).toBeGreaterThanOrEqual(0);
            expect(changeIndex).toBeGreaterThan(commitmentIndex);
            await store.doc('commitments', feedbackCommitment.id).delete();

            setClock('2027-02-03T15:45:00Z');
            expect(
              await digest.commitCalendarDigest(agentId, {
                ...context,
                observedAt: +clock,
                revokedCalendarIds: [],
                occurrences: [
                  {
                    ...move(practice, '2027-02-06T21:00:00.000Z'),
                    revision: 'withdraw-during-save',
                  },
                ],
              }),
            ).toBe(true);
            const post = digestPersistence.ownerNotices.postWithDecisionFence;
            let selectionWithdrawn = false;
            const withdrawn = await briefing({
              ...digestRuntime,
              persistence: {
                ...digestPersistence,
                ownerNotices: {
                  ...digestPersistence.ownerNotices,
                  postWithDecisionFence: async (input) => {
                    if (!selectionWithdrawn && input.morningCalendarChangeKeys?.length) {
                      expect(
                        await digest.saveHousehold(
                          agentId,
                          sourceId,
                          context.authority.selectionRevision,
                          {
                            revision: randomUUID(),
                            choices: [{ id: calendarId, purpose: 'ignore' }],
                          },
                        ),
                      ).toBe(true);
                      selectionWithdrawn = true;
                    }
                    return post(input);
                  },
                },
              },
            });
            expect(selectionWithdrawn).toBe(true);
            expect(withdrawn.receipt).toBeNull();
            expect(await pulseCardRating(chat, repository, target)).toBeNull();
            expect(await pulseCardRating(chat, repository, target, choice)).toBeNull();
            expect(await dismiss()).toBeNull();
            expect(JSON.stringify(await viewSaved()) ?? '').not.toMatch(
              /Example class|Example practice|New fixture hall/,
            );
            console.log(
              'E1_CALENDAR_DIGEST_READBACK',
              JSON.stringify({
                publication: ranked.receipt,
                changeKeys,
                learnedPublication: learned.receipt,
                learnedCardOrder: learnedCards.map(({ id }) => id),
                withdrawnTask: withdrawn.task.id,
              }),
            );
          }
          vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'false');
          resetConfigForTest();
          setClock(store ? '2027-02-04T15:45:00Z' : '2027-02-01T15:45:00Z');
          ordinaryNews = true;
          repeatedCalendarChanges = false;
          readHandoff = undefined;
          const actions = store ? new FirestoreCommitmentMutationRepository(store, agentId) : null;
          const action = (
            target: SavedCommitmentCardTarget,
            choice?: SavedCommitmentCardDecision,
          ) =>
            store
              ? actions!.savedCard(target, choice)
              : readOrDecidePostgresSavedCommitmentCard(db, target, choice, () => clock);
          const ordinaryDue = new Date(+clock + 8 * 60 * 60_000);
          const ordinary = await Promise.all(
            ['Return a studio pass', 'Bring a library map', 'Collect the hall key'].map(
              async (title) => {
                const prompt = {
                  ...source,
                  id: randomUUID(),
                  text: `I will ${title.toLowerCase()}.`,
                };
                const row = {
                  ...promise,
                  id: randomUUID(),
                  title,
                  dueAt: ordinaryDue,
                  sourceMessageId: prompt.id,
                  sourceOccurrenceKey: `v1:${agentId}:${conversation.id}:promise:${prompt.id}`,
                  contentHash: randomUUID(),
                  details: '',
                  confidence: '1.00',
                  updatedAt: clock,
                };
                if (store) {
                  await store
                    .doc('messages', prompt.id)
                    .set(encodeRecord({ ...prompt, hiddenAt: null, createdAt: clock }));
                  await store.doc('commitments', row.id).set(
                    encodeRecord({
                      ...row,
                      resolvedAt: null,
                      snoozedUntil: null,
                      createdAt: clock,
                    }),
                  );
                } else {
                  await db.insert(messages).values(prompt);
                  await db.insert(commitments).values(row);
                }
                return row;
              },
            ),
          );
          const ordinaryPublished = await briefing();
          if (!ordinaryPublished.receipt) throw new Error('Missing ordinary Morning rows');
          const saved = await partsFor(ordinaryPublished.receipt.messageId);
          const targetFor = (id: string) => ({
            agentId,
            conversationId: ordinaryPublished.receipt!.conversationId,
            messageId: ordinaryPublished.receipt!.messageId,
            cardId: morningCommitmentCardId({ id, dueAt: ordinaryDue.toISOString() }),
          });
          expect(ordinaryPublished.receipt.morningStackCount).toBe(7);
          for (const row of ordinary) {
            const target = targetFor(row.id);
            expect(
              savedMorningStackParts(saved, ordinaryPublished.task.id)?.cards,
            ).not.toContainEqual(expect.objectContaining({ id: target.cardId }));
            expect(savedCommitmentCardBinding(saved, target.cardId)).toEqual({
              id: row.id,
              dueAt: ordinaryDue.toISOString(),
              expectedUpdatedAt: row.updatedAt.toISOString(),
            });
            expect(await billLedger(commitmentDueMomentKey(row.id, ordinaryDue))).toEqual([]);
          }
          const [completeRow, wakeRow, independentRow] = ordinary;
          if (!completeRow || !wakeRow || !independentRow)
            throw new Error('Missing ordinary commitment fixture');
          const exact = targetFor(completeRow.id);
          const expectOrdinaryDeliveries = async (expected: typeof ordinary) => {
            if (!store) throw new Error('Ordinary delivery proof requires Firestore');
            const asOf = new Date(+clock + 1);
            const [activity, supplement, { publications }] = await Promise.all([
              firestoreSavedPulseDeliveryClaims(store)(agentId, asOf),
              firestoreSavedRankedMorningClaims(store)(agentId, asOf),
              firestoreBriefingPublicationEvidence(store)(agentId, asOf),
            ]);
            const promises = (rows: typeof activity) =>
              rows
                .filter(({ kind }) => kind === 'commitment-due')
                .sort((a, b) => a.momentKey.localeCompare(b.momentKey));
            const keys = expected.map(({ id }) => commitmentDueMomentKey(id, ordinaryDue)).sort();
            const claims = promises(activity);
            expect(claims).toStrictEqual(
              keys.map((momentKey) => ({
                kind: 'commitment-due',
                momentKey,
                hasSavedNotice: true,
              })),
            );
            expect(promises(supplement)).toStrictEqual(claims);
            const parents = publications.filter(({ messageId }) => messageId === exact.messageId);
            expect(parents).toHaveLength(1);
            const [parent] = parents;
            if (parent?.kind !== 'morning-briefing' || !('verifiedMorningKeys' in parent))
              throw new Error('Missing Morning Briefing delivery evidence');
            expect(
              parent.verifiedMorningKeys?.filter((key) => key.startsWith('commitment-due:')).sort(),
            ).toStrictEqual(keys);
            const costs = proactivePublishingCostsView(claims, parents);
            expect(costs.briefing.saved).toBe(1);
            expect(costs.byKind.find(({ label }) => label === 'Commitments due')).toEqual(
              keys.length
                ? { label: 'Commitments due', saved: keys.length, shared: keys.length, unknown: 0 }
                : undefined,
            );
            const report = JSON.stringify({ claims, parents, costs });
            for (const row of ordinary) {
              expect(report).not.toContain(row.title);
              expect(report).not.toContain(row.sourceMessageId);
              expect(report).not.toContain(row.contentHash);
            }
          };
          if (store) {
            await expectOrdinaryDeliveries(ordinary);
            const replay = await runBriefing(executor, {
              agentId,
              now: clock,
              taskId: ordinaryPublished.task.id,
              trigger: ordinaryPublished.task.trigger,
            });
            expect(replay.outcome).toEqual({ kind: 'delivered', messageId: exact.messageId });
            await expectOrdinaryDeliveries(ordinary);
            const original = (await store.doc('messages', exact.messageId).get()).data();
            if (!original) throw new Error('Missing ordinary briefing');
            const copyId = `briefing:${randomUUID()}`;
            const copy = store.doc('messages', copyId);
            await copy.create({ ...original, id: copyId, channelMessageId: copyId });
            try {
              await expectOrdinaryDeliveries([]);
            } finally {
              await copy.delete();
            }
          }
          const ratingRepository = store ? new FirestorePulseCardRatingRepository(store) : null;
          const ordinaryFeedback = savedOrdinaryMorningCommitmentRatingRows(
            Array.isArray(saved) ? saved : [],
            ordinaryPublished.task.id,
          );
          const expectedIds = ordinary.map(({ id }) => targetFor(id).cardId);
          expect(new Set(ordinaryFeedback?.rows.map(({ cardId }) => cardId))).toEqual(
            new Set(expectedIds),
          );
          expect(ordinaryFeedback?.marker).toEqual(
            store ? expect.arrayContaining(expectedIds) : undefined,
          );
          const rate = (
            target: SavedCommitmentCardTarget,
            choice?: Parameters<typeof pulseCardRating>[3],
          ) => (ratingRepository ? pulseCardRating(chat, ratingRepository, target, choice) : null);
          if (store)
            expect(await rate(exact)).toEqual({
              receipt: { verdict: null, revision: 0 },
              conflict: false,
            });
          expect(await action(exact)).toEqual({ status: 'active', canSnooze: true });
          const foreignOwner = randomUUID();
          if (!store) {
            await db.insert(agents).values({
              ...owner,
              id: foreignOwner,
              email: 'other-owner@example.test',
              workspacePrefix: foreignOwner,
            });
          }
          expect(await action({ ...exact, agentId: foreignOwner }, 'done')).toBeNull();
          expect(await action({ ...exact, messageId: randomUUID() }, 'done')).toBeNull();
          expect(
            await action({ ...exact, cardId: targetFor(randomUUID()).cardId }, 'done'),
          ).toBeNull();
          const snoozed = await action(exact, 'snooze');
          expect(snoozed).toMatchObject({ status: 'snoozed', canDone: true });
          expect(await action(exact)).toEqual(snoozed);
          if (store) expect(await rate(exact)).toMatchObject({ receipt: { revision: 0 } });
          const closed = await action(exact, 'done');
          expect(closed).toMatchObject({ status: 'done', receipt: { id: completeRow.id } });
          expect(await action(exact, 'done')).toEqual(closed);
          expect(await action(exact)).toEqual(closed);
          if (snoozed?.status !== 'snoozed') throw new Error('Missing fixed Snooze receipt');
          expect(await action(exact, 'snooze')).toEqual({
            ...closed,
            operationReceipt: snoozed.receipt,
          });

          if (store) await expectOrdinaryDeliveries(ordinary);
          const wakeTarget = targetFor(wakeRow.id);
          const wake = await action(wakeTarget, 'snooze');
          if (wake?.status !== 'snoozed') throw new Error('Missing waking Snooze receipt');
          const independent = targetFor(independentRow.id);
          const independentlySnoozed = await action(independent, 'snooze');
          if (independentlySnoozed?.status !== 'snoozed')
            throw new Error('Missing independent Snooze receipt');
          setClock(new Date(+clock + 60_000).toISOString());
          // Close through the ordinary commitment editor, independent of the card receipt.
          if (store) {
            expect(await actions?.resolve(independentRow.id, 'Owner confirmed independently')).toBe(
              true,
            );
          } else {
            expect(
              await resolveCommitment(
                db,
                agentId,
                independentRow.id,
                'Owner confirmed independently',
              ),
            ).toBe(true);
          }
          expect(await action(independent)).toEqual({ status: 'review' });
          expect(await action(independent, 'snooze')).toEqual({
            status: 'review',
            operationReceipt: independentlySnoozed.receipt,
          });
          setClock(wake.receipt.snoozedUntil);
          expect(await action(wakeTarget)).toEqual({ status: 'active', canSnooze: false });
          if (store)
            await maintainCommitments(
              new FirestoreCommitmentMaintenanceRepository(store),
              agentId,
              clock,
            );
          else await maintainCommitments(db, agentId, clock);
          expect(await action(wakeTarget)).toEqual({ status: 'review' });
          expect(await action(wakeTarget, 'done')).toBeNull();
          expect(await action(wakeTarget, 'snooze')).toEqual({
            status: 'review',
            operationReceipt: wake.receipt,
          });
          if (store)
            await store
              .doc('messages', wakeRow.sourceMessageId)
              .update(encodeRecord({ hiddenAt: clock }));
          else
            await db
              .update(messages)
              .set({ hiddenAt: clock })
              .where(eq(messages.id, wakeRow.sourceMessageId));
          expect(await action(wakeTarget)).toBeNull();
          expect(await action(wakeTarget, 'snooze')).toBeNull();
          if (store) {
            await expectOrdinaryDeliveries([completeRow, independentRow]);
            const choice = {
              operationId: randomUUID(),
              expectedRevision: 0,
              verdict: 'not_useful',
              reason: 'already_knew',
            } as const;
            expect(await rate({ ...exact, conversationId: randomUUID() }, choice)).toBeNull();
            expect(
              await ratingRepository?.rating({ ...exact, agentId: foreignOwner }, choice),
            ).toBeNull();
            expect(await rate(exact, { ...choice, reason: undefined })).toBeNull();
            expect(await rate(wakeTarget, choice)).toBeNull();
            const rated = await rate(exact, choice);
            expect(rated).toMatchObject({
              receipt: { revision: 1, verdict: 'not_useful' },
              feedback: { operationId: choice.operationId, reason: choice.reason },
              conflict: false,
            });
            expect(await rate(exact)).toEqual(rated);
            expect(await rate(exact, choice)).toEqual(rated);
            expect(await rate(exact, { ...choice, operationId: randomUUID() })).toMatchObject({
              receipt: rated?.receipt,
              feedback: rated?.feedback,
              conflict: true,
            });
            expect(await rate(independent)).toMatchObject({
              receipt: { revision: 0, verdict: null },
            });
            expect(await action(exact)).toEqual(closed);

            await expectOrdinaryDeliveries([completeRow, independentRow]);
            const savedBinding = await store.doc('pulseCardRatings', exact.messageId).get();
            const deliveredAt = decodeRecord<{ deliveredAt?: Date }>(
              savedBinding.data(),
            )?.deliveredAt;
            if (!(deliveredAt instanceof Date)) throw new Error('Missing rating delivery time');
            const savedRows = savedBinding.get('cards');
            expect(savedRows).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  cardId: exact.cardId,
                  revision: 1,
                  ordinaryCommitmentRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
                  ordinaryCommitmentProof: expect.stringMatching(/^[a-f0-9]{64}$/),
                  feedback: expect.objectContaining({ operationId: choice.operationId }),
                }),
              ]),
            );
            const read = firestorePulseCardRatings(store);
            const until = new Date(+clock + 1);
            expect(
              (
                await read({
                  agentId,
                  since: deliveredAt,
                  until,
                  limit: 100,
                  source: 'morning-stack',
                })
              ).filter(({ kind }) => kind === 'commitment-due'),
            ).toEqual([]);
            const activity = await pulseCardRatingsView(read, agentId, until);
            expect(activity).toContainEqual({
              label: 'Commitments due',
              eligible: 2,
              rated: 1,
              useful: 0,
            });
            expect(JSON.stringify(activity)).not.toContain(choice.reason);

            // A damaged private publication proof affects only its own delivery.
            // The independent feedback receipt still verifies against its source.
            const damaged = savedRows.map((row: { cardId: string }) =>
              row.cardId === exact.cardId ? { ...row, ordinaryCommitmentProof: 'invalid' } : row,
            );
            await savedBinding.ref.update({ cards: damaged });
            try {
              await expectOrdinaryDeliveries([independentRow]);
              expect(await rate(exact)).toEqual(rated);
            } finally {
              await savedBinding.ref.update({ cards: savedRows });
            }
            const ordinaryIndex = ordinaryFeedback?.index;
            if (!Array.isArray(saved) || ordinaryIndex === undefined)
              throw new Error('Missing saved briefing envelope');
            const envelopeRef = store.doc('messages', exact.messageId);
            const envelope = saved[ordinaryIndex];
            const sections = envelope.data.sections;
            const commitmentSection = sections.find(
              ({ type, title }: { type: unknown; title: unknown }) =>
                type === 'attention' && title === 'Commitments to follow through',
            );
            await envelopeRef.update(
              encodeRecord({
                parts: saved.map((part, index) =>
                  index === ordinaryIndex
                    ? {
                        ...envelope,
                        data: { ...envelope.data, sections: [...sections, commitmentSection] },
                      }
                    : part,
                ),
              }),
            );
            expect(await rate(exact, choice)).toBeNull();
            await expectOrdinaryDeliveries([]);
            await envelopeRef.update(encodeRecord({ parts: saved }));
            const commitmentRef = store.doc('commitments', completeRow.id);
            await commitmentRef.update({ title: 'A different studio errand' });
            await expectOrdinaryDeliveries([independentRow]);
            for (const { id } of ordinary)
              expect(await billLedger(commitmentDueMomentKey(id, ordinaryDue))).toEqual([]);
            expect(await rate(exact, choice)).toBeNull();
            expect(await rate(independent)).toMatchObject({ receipt: { revision: 0 } });
            expect(
              (await store.doc('pulseCardRatings', exact.messageId).get()).get('cards'),
            ).toEqual(savedRows);
            console.info(
              'E4_ORDINARY_COMMITMENT_RATING_READBACK',
              JSON.stringify({
                agentId,
                taskId: ordinaryPublished.task.id,
                target: exact,
                rated,
                activity,
                rankedCommitmentVotes: [],
              }),
            );
          }
          console.info(
            'E4_ORDINARY_COMMITMENT_READBACK',
            JSON.stringify({
              driver,
              saved: ordinaryPublished.receipt,
              exact: exact.cardId,
              snoozed,
              closed,
              wake: wake.receipt,
            }),
          );
          if (store) {
            vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
            vi.stubEnv('EMAIL_INGEST_MODE', 'direct');
            vi.stubEnv('GMAIL_SYNC_ENABLED', 'true');
            resetConfigForTest();
            setClock('2027-02-05T15:45:00.000Z');
            expect(await setFirestoreSchoolDeadlinePreference(store, agentId, true)).toBe(true);
            const school = await admitDirectFixture(
              'School arts newsletter.\nPlease submit the art order form by 2027-02-07.',
            );
            const rsvp = await admitDirectFixture(
              [
                'Event ID: SYN-LIBRARY-RSVP',
                "You're invited to the library workshop on 2027-02-12.",
                'Please RSVP by 2027-02-10.',
                'We are still awaiting your RSVP.',
              ].join('\n'),
              new Date('2027-02-03T15:00:00.000Z'),
            );
            const birthday = await confirmedBirthday(22);
            await store.doc('occasions', birthday.id).update({ shippingLeadDays: 4 });
            const orderBirthday = await confirmedBirthday(25);

            // Seven directly source-backed, imminent promises compete through the ordinary ranker.
            for (let i = 0; i < 7; i++) {
              const prompt = {
                ...source,
                id: randomUUID(),
                text: `I will close station ${i + 1} today.`,
              };
              await store
                .doc('messages', prompt.id)
                .set(encodeRecord({ ...prompt, hiddenAt: null, createdAt: clock }));
              const id = randomUUID();
              await store.doc('commitments', id).set(
                encodeRecord({
                  ...promise,
                  id,
                  title: `Close station ${i + 1}`,
                  nextAction: 'Use its saved checklist',
                  dueAt: new Date(+clock + (i + 1) * 60_000),
                  sourceMessageId: prompt.id,
                  sourceOccurrenceKey: `v1:${agentId}:${conversation.id}:promise:${prompt.id}`,
                  contentHash: randomUUID(),
                  confidence: '1.0000',
                  updatedAt: clock,
                  createdAt: clock,
                  resolvedAt: null,
                  snoozedUntil: null,
                }),
              );
            }
            const overflow = await briefing();
            if (!overflow.receipt) throw new Error('Missing saturated Morning briefing');
            const parts = await partsFor(overflow.receipt.messageId);
            const rows = savedMorningSourceRatingRows(parts, overflow.task.id);
            const stack = savedMorningStackParts(parts, overflow.task.id);
            const setup = await store.collection('signals').where('agentId', '==', agentId).get();
            console.info(
              'E4_MORNING_SOURCE_FIXTURE',
              JSON.stringify({
                signalKinds: setup.docs.map((doc) => doc.get('kind')),
                ranked: stack?.cards.map(({ id, title }) => ({ id, title })),
                sections: stack?.sections,
                activity: overflow.receipt.morningStackActivity,
                ordinary: rows.map(({ kind, cardId }) => ({ kind, cardId })),
              }),
            );
            expect(overflow.receipt.morningStackCount).toBe(7);
            expect(rows.map(({ kind }) => kind).sort()).toEqual([
              'gift-ship-by',
              'occasion-lead',
              'occasion-lead',
              'occasion-lead',
              'rsvp-pending',
              'school-form-deadline',
            ]);
            expect(
              rows
                .filter(({ kind }) => kind === 'occasion-lead')
                .map(({ cardId }) => cardId.split(':')[1])
                .sort(),
            ).toEqual(['gift-order', 'prepare', 'wish']);
            for (const { cardId } of rows) {
              expect(savedMorningStackParts(parts, overflow.task.id)?.cards).not.toContainEqual(
                expect.objectContaining({ id: cardId }),
              );
            }
            const publicationId = overflow.receipt.messageId;
            const asOf = new Date(+clock + 1);
            const readClaims = firestoreSavedPulseDeliveryClaims(store);
            const readPublications = firestoreBriefingCostPublications(store);
            const overflowKeys = new Set(rows.map(({ cardId }) => cardId));
            expect(overflowKeys.size).toBe(6);
            const readMorning = firestoreSavedRankedMorningClaims(store);
            const expectOverflowDeliveries = async (withheld?: string) => {
              const [allClaims, allPublications, morning] = await Promise.all([
                readClaims(agentId, asOf),
                readPublications(agentId, asOf),
                readMorning(agentId, asOf),
              ]);
              const claims = allClaims.filter(({ momentKey }) => overflowKeys.has(momentKey));
              const supplement = morning.filter(({ momentKey }) => overflowKeys.has(momentKey));
              expect(
                supplement
                  .filter(({ hasSavedNotice }) => hasSavedNotice)
                  .map(({ momentKey }) => momentKey)
                  .sort(),
              ).toEqual([...overflowKeys].filter((key) => key !== withheld).sort());
              const publications = allPublications.filter(
                ({ taskId }) => taskId === overflow.task.id,
              );
              expect(publications).toHaveLength(1);
              expect(publications[0]).toMatchObject({
                kind: 'morning-briefing',
                messageId: publicationId,
                canonicalPublication: true,
              });
              const verified = publications[0]?.verifiedMorningKeys?.filter((key) =>
                overflowKeys.has(key),
              );
              expect(verified?.sort()).toEqual(
                [...overflowKeys].filter((key) => key !== withheld).sort(),
              );
              for (const { kind, cardId } of rows) {
                const matches = claims.filter(({ momentKey }) => momentKey === cardId);
                if (cardId === withheld) {
                  expect(matches.filter(({ hasSavedNotice }) => hasSavedNotice)).toEqual([]);
                } else {
                  expect(matches).toEqual([{ kind, momentKey: cardId, hasSavedNotice: true }]);
                }
              }
              if (withheld) return;
              const costs = proactivePublishingCostsView(claims, publications);
              expect(proactivePublishingCostsView(supplement, publications)).toEqual(costs);
              expect(costs.briefing.saved).toBe(1);
              for (const [label, saved] of [
                ['Gift shipping reminders', 1],
                ['Occasion reminders', 3],
                ['School form deadlines', 1],
                ['RSVP reminders', 1],
              ] as const)
                expect(costs.byKind).toContainEqual({ label, saved, shared: saved, unknown: 0 });
            };
            await expectOverflowDeliveries();
            const schoolKey = rows.find(({ kind }) => kind === 'school-form-deadline')?.cardId;
            if (!schoolKey) throw new Error('Missing section school deadline');
            const schoolReceipt = store.doc(
              'proactiveMoments',
              proactiveMomentDocumentId(agentId, schoolKey),
            );
            expect((await schoolReceipt.get()).get('messageId')).toBe(publicationId);
            try {
              await schoolReceipt.update({ messageId: `briefing:${randomUUID()}` });
              await expectOverflowDeliveries(schoolKey);
            } finally {
              await schoolReceipt.update({ messageId: publicationId });
            }
            for (const prefix of ['gift-ship-by:advance:', 'occasion-lead:gift-order:']) {
              const row = rows.find(({ cardId }) => cardId.startsWith(prefix));
              if (!row) throw new Error(`Missing ${prefix} delivery`);
              const receipt = store.doc(
                'commitmentDigestMentions',
                momentReceiptId(agentId, row.cardId),
              );
              expect((await receipt.get()).get('messageId')).toBe(publicationId);
              await receipt.update({ messageId: 'briefing:unrelated' });
              try {
                await expectOverflowDeliveries(row.cardId);
              } finally {
                await receipt.update({ messageId: publicationId });
              }
            }
            for (const [stage, field, occurrence] of [
              ['prepare', 'preparationReminderOccurrence', '2027-02-06'],
              ['wish', 'wishReminderOccurrence', '2027-02-05'],
            ] as const) {
              const row = rows.find(({ cardId }) => cardId.startsWith(`occasion-lead:${stage}:`));
              if (!row) throw new Error(`Missing ${stage} delivery`);
              const occasions = await store
                .collection('occasions')
                .where('agentId', '==', agentId)
                .where(field, '==', occurrence)
                .get();
              const [source] = occasions.docs;
              if (!source || occasions.size !== 1 || source.get('ownerConfirmed') !== true)
                throw new Error(`Missing confirmed ${stage} birthday`);
              await source.ref.update({ ownerConfirmed: false });
              try {
                await expectOverflowDeliveries(row.cardId);
              } finally {
                await source.ref.update({ ownerConfirmed: true });
              }
            }
            await expectOverflowDeliveries();
            const overflowTarget = (cardId: string) => ({
              agentId,
              conversationId: overflow.receipt!.conversationId,
              messageId: overflow.receipt!.messageId,
              cardId,
            });
            const repository = new FirestorePulseCardRatingRepository(store);
            const choice = {
              expectedRevision: 0,
              verdict: 'not_useful',
              reason: 'already_knew',
              operationId: randomUUID(),
            } as const;
            const savedVotes = [];
            for (const { cardId, kind } of rows) {
              const target = overflowTarget(cardId);
              expect(await pulseCardRating(chat, repository, target)).toMatchObject({
                receipt: { revision: 0, verdict: null },
              });
              const operation = { ...choice, operationId: randomUUID() };
              const voted = await pulseCardRating(chat, repository, target, operation);
              expect(voted).toMatchObject({
                receipt: { revision: 1, verdict: 'not_useful' },
                feedback: { reason: choice.reason, operationId: operation.operationId },
              });
              expect(await pulseCardRating(chat, repository, target)).toEqual(voted);
              expect(await pulseCardRating(chat, repository, target, operation)).toEqual(voted);
              savedVotes.push({ kind, target, voted });
            }
            const read = firestorePulseCardRatings(store);
            const until = new Date(+clock + 1);
            const activity = await pulseCardRatingsView(read, agentId, until);
            for (const label of [
              'School form deadlines',
              'RSVP reminders',
              'Gift shipping reminders',
            ])
              expect(activity).toContainEqual({ label, eligible: 1, rated: 1, useful: 0 });
            expect(activity).toContainEqual({
              label: 'Occasion reminders',
              eligible: 3,
              rated: 3,
              useful: 0,
            });
            const binding = await store.doc('pulseCardRatings', overflow.receipt.messageId).get();
            const deliveredAt = decodeRecord<{ deliveredAt?: Date }>(binding.data())?.deliveredAt;
            if (!(deliveredAt instanceof Date)) throw new Error('Missing rating delivery time');
            const learned = await read({
              agentId,
              since: deliveredAt,
              until,
              limit: 100,
              source: 'morning-stack',
            });
            expect(learned).toEqual([]);
            const schoolRow = rows.find(({ kind }) => kind === 'school-form-deadline');
            const rsvpRow = rows.find(({ kind }) => kind === 'rsvp-pending');
            const birthdayRow = rows.find(({ kind }) => kind === 'gift-ship-by');
            if (!schoolRow || !rsvpRow || !birthdayRow)
              throw new Error('Missing exact source targets');
            await store.doc('messages', school.messageId).update({ hiddenAt: clock });
            expect(
              await pulseCardRating(chat, repository, overflowTarget(schoolRow.cardId)),
            ).toBeNull();
            expect(
              await pulseCardRating(chat, repository, overflowTarget(rsvpRow.cardId)),
            ).not.toBeNull();
            await store.doc('messages', rsvp.messageId).update({ hiddenAt: clock });
            expect(
              await pulseCardRating(chat, repository, overflowTarget(rsvpRow.cardId)),
            ).toBeNull();
            expect(
              await pulseCardRating(chat, repository, overflowTarget(birthdayRow.cardId)),
            ).not.toBeNull();
            const order = savedVotes.find(({ target }) =>
              target.cardId.startsWith('occasion-lead:gift-order:'),
            );
            if (!order?.voted?.feedback) throw new Error('Missing exact order feedback');
            const cards = binding.get('cards') as {
              cardId: string;
              morningSourceProof?: { gift?: BirthdayGiftReference };
            }[];
            const gift = cards.find(({ cardId }) => cardId === order.target.cardId)
              ?.morningSourceProof?.gift;
            expect(gift).toMatchObject({
              occasionId: orderBirthday.id,
              birthday: '2027-02-15',
              due: '2027-02-05',
              stage: 'order',
            });
            if (!gift) throw new Error('Missing saved order authority');
            const operation = { ...choice, operationId: order.voted.feedback.operationId };
            setClock('2027-02-06T08:05:00.000Z');
            // Reopen the prior day's exact order receipt against preferences that are current now.
            expect(await pulseCardRating(chat, repository, order.target, operation)).toEqual(
              order.voted,
            );
            const otherBirthday = await confirmedBirthday(25, 'Lighthouse Fixture');
            const currentAuthority = (target: BirthdayGiftReference) =>
              store.db.runTransaction(
                (tx) =>
                  readFirestoreBirthdayOrderFeedbackAuthority(
                    store,
                    tx,
                    agentId,
                    target,
                    deliveredAt,
                    clock,
                  ),
                { readOnly: true },
              );
            const otherAuthority = await currentAuthority({
              ...gift,
              contactId: otherBirthday.contactId,
              occasionId: otherBirthday.id,
            });
            if (!otherAuthority) throw new Error('Missing distinct owned order authority');
            const ratingRef = store.doc('pulseCardRatings', order.target.messageId);
            await ratingRef.update(
              encodeRecord({
                cards: cards.map((card) =>
                  card.cardId === order.target.cardId
                    ? {
                        ...card,
                        morningSourceProof: {
                          ...card.morningSourceProof,
                          gift: otherAuthority.reference,
                        },
                      }
                    : card,
                ),
              }),
            );
            expect(await pulseCardRating(chat, repository, order.target, operation)).toBeNull();
            expect(
              await pulseCardRating(chat, repository, overflowTarget(birthdayRow.cardId)),
            ).not.toBeNull();
            await ratingRef.update({ cards });
            expect(await pulseCardRating(chat, repository, order.target, operation)).toEqual(
              order.voted,
            );
            await editor.forgetMemory(gift.memoryId);
            expect(await pulseCardRating(chat, repository, order.target, operation)).toBeNull();
            expect(
              await pulseCardRating(chat, repository, overflowTarget(birthdayRow.cardId)),
            ).not.toBeNull();
            expect(
              await editor.createMemory({
                content: 'Studio Fixture 25 likes birdwatching.',
                domain: 'preferences',
                importance: '3',
                pinned: false,
                subjectContactId: orderBirthday.contactId,
              }),
            ).toEqual({});
            const replacement = await currentAuthority(gift);
            expect(replacement?.reference.memoryId).toEqual(expect.any(String));
            expect(replacement?.reference.memoryId).not.toBe(gift.memoryId);
            expect(await pulseCardRating(chat, repository, order.target)).toBeNull();
            expect(await pulseCardRating(chat, repository, order.target, operation)).toBeNull();
            expect(
              await pulseCardRating(chat, repository, overflowTarget(birthdayRow.cardId)),
            ).not.toBeNull();
            expect(
              (await store.doc('pulseCardRatings', order.target.messageId).get()).get('cards'),
            ).toEqual(cards);
            console.info(
              'E4_BIRTHDAY_ORDER_RATING_READBACK',
              JSON.stringify({
                target: order.target,
                receipt: order.voted,
                publishedAt: deliveredAt,
                reopenedAt: clock,
                originalAuthority: gift,
                replacementAuthority: replacement?.reference,
                independentShippingCardId: birthdayRow.cardId,
                deniedOtherOwnedAuthority: otherAuthority.reference,
              }),
            );
            await store.doc('occasions', birthday.id).update({ ownerConfirmed: false });
            expect(
              await pulseCardRating(chat, repository, overflowTarget(birthdayRow.cardId)),
            ).toBeNull();
            console.info(
              'E4_MORNING_SOURCE_RATING_READBACK',
              JSON.stringify({
                taskId: overflow.task.id,
                notice: overflow.receipt,
                savedVotes,
                activity,
                rankedFeedback: learned,
              }),
            );
          }
          vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
          resetConfigForTest();
          const targetDate = Date.parse('2027-03-03T18:00:00Z');
          const stableConflict = (starts: number, scope: string) =>
            [0, 30].map((offset, index) => ({
              calendarId: 'accepted-conflict-source',
              calendar: 'Owner calendar',
              eventId: `${scope}-${index}`,
              status: 'confirmed',
              blocksTime: true,
              allDay: false,
              ownerParticipation: accepted,
              summary: index === 0 ? 'Private procedure fixture' : 'Fictional orientation',
              visibility: index === 0 ? 'private' : 'public',
              start: new Date(starts + offset * 60_000).toISOString(),
              end: new Date(starts + (offset + 60) * 60_000).toISOString(),
            }));
          const hour = 3_600_000;
          let pair = stableConflict(targetDate, 'verified');
          let complete = true;
          let wideReads = 0;
          let changeOnRecheck: (() => Promise<void>) | undefined;
          let selected: { connectionId: string; revision: string } | undefined;
          const phaseRuntime: ExecutorDeps = {
            ...conflictRuntime,
            calendarReader: async ({ timeMin, timeMax }) => {
              const requested = +timeMax - +timeMin;
              expect([36 * hour, 14 * 24 * hour]).toContain(requested);
              if (requested === 14 * 24 * hour) wideReads++;
              const prior = selected;
              const events = pair.filter(
                ({ start, end }) => +new Date(start) <= +timeMax && +new Date(end) > +timeMin,
              );
              if (requested === 14 * 24 * hour && wideReads === 2) await changeOnRecheck?.();
              return { events, complete, ...(prior ? { selection: prior } : {}) };
            },
          };
          const runPhase = async (when: string) => {
            setClock(when);
            wideReads = 0;
            const outcome = await briefing(phaseRuntime);
            const parts = outcome.receipt ? await partsFor(outcome.receipt.messageId) : [];
            const findings =
              savedMorningStackParts(parts, outcome.task.id)?.cards.filter(({ id }) =>
                id.startsWith('morning-calendar-conflict:'),
              ) ?? [];
            return { ...outcome, parts, findings };
          };
          const readStage = async (key: string) =>
            store
              ? decodeRecord<Records['commitmentDigestMentions'] | undefined>(
                  (
                    await store.doc('commitmentDigestMentions', momentReceiptId(agentId, key)).get()
                  ).data(),
                )
              : (
                  await db
                    .select()
                    .from(commitmentDigestMentions)
                    .where(eq(commitmentDigestMentions.momentKey, key))
                )[0];
          const [pairFacts] = findConflicts(pair, owner.timezone);
          const pairKey = pairFacts && morningCalendarConflictKey(pairFacts);
          if (!pairKey) throw new Error('Missing accepted conflict identity');
          const advanceKey = morningCalendarConflictPhaseKey(pairKey, 'advance');
          const dayKey = morningCalendarConflictPhaseKey(pairKey, 'day-of');
          expect((await runPhase('2027-02-16T15:45:00Z')).findings).toEqual([]);
          complete = false;
          expect((await runPhase('2027-02-20T15:45:00Z')).findings).toEqual([]);
          complete = true;
          const advance = await runPhase('2027-02-21T15:45:00Z');
          expect(advance.findings.map(({ id }) => id)).toEqual([advanceKey]);
          expect(JSON.stringify(advance.parts)).toContain('Busy (Calendar)');
          expect(JSON.stringify(advance.parts)).toContain(
            'Review the two invitations in Calendar.',
          );
          expect(JSON.stringify(advance.parts)).not.toContain('Private procedure fixture');
          expect(await readStage(advanceKey)).toMatchObject({
            agentId,
            momentKey: advanceKey,
            messageId: advance.receipt?.messageId,
          });
          expect(await readStage(dayKey)).toBeUndefined();
          expect((await runPhase('2027-03-02T15:45:00Z')).findings).toEqual([]);
          const sameDay = await runPhase('2027-03-03T15:45:00Z');
          expect(sameDay.findings.map(({ id }) => id)).toEqual([dayKey]);
          expect(await readStage(dayKey)).toMatchObject({
            agentId,
            momentKey: dayKey,
            messageId: sameDay.receipt?.messageId,
          });
          expect(sameDay.receipt?.messageId).not.toBe(advance.receipt?.messageId);
          expect(JSON.stringify(sameDay.parts)).not.toContain('Private procedure fixture');
          expect(
            (
              await runBriefing(phaseRuntime, {
                agentId,
                now: clock,
                taskId: sameDay.task.id,
                trigger: sameDay.task.trigger,
              })
            ).outcome,
          ).toEqual({ kind: 'delivered', messageId: sameDay.receipt?.messageId });

          pair = stableConflict(Date.parse('2027-03-14T18:00:00Z'), 'moved');
          const [unconfirmedPair] = findConflicts(pair, owner.timezone);
          const unconfirmedKey = unconfirmedPair && morningCalendarConflictKey(unconfirmedPair);
          if (!unconfirmedKey) throw new Error('Missing unconfirmed fixture pair');
          changeOnRecheck = async () => {
            pair = pair.slice(0, 1);
          };
          // The second broad read must see the disappearance itself.
          const disappearingRuntime: ExecutorDeps = {
            ...phaseRuntime,
            calendarReader: async (window) => {
              const response = await phaseRuntime.calendarReader?.(window);
              return wideReads === 2
                ? { ...response, events: pair, complete: true }
                : (response ?? { events: [], complete: false });
            },
          };
          setClock('2027-03-04T15:45:00Z');
          wideReads = 0;
          await briefing(disappearingRuntime);
          expect(wideReads).toBeGreaterThanOrEqual(2);
          expect(
            await readStage(morningCalendarConflictPhaseKey(unconfirmedKey, 'advance')),
          ).toBeUndefined();

          const connectionId = randomUUID();
          const revision = randomUUID();
          const settings = {
            connectionId,
            revision,
            choices: [{ id: 'accepted-conflict-source', purpose: 'household' as const }],
          };
          const connection: GoogleCalendarConnectionState = {
            version: 1,
            adopted: true,
            ownerId: agentId,
            revision: 1,
            flow: null,
            connection: {
              id: connectionId,
              credentialVersion: 0,
              status: 'connected',
              account: { subject: 'fixture-owner', email: owner.email },
              scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
              connectedAt: clock.toISOString(),
              refreshLease: null,
              refreshTokenEncrypted: 'fixture',
              accessTokenEncrypted: null,
              accessTokenExpiresAt: null,
            },
          };
          if (store) {
            await store
              .doc('googleCalendarConnections', agentId)
              .set(encodeRecord({ agentId, state: connection }));
            await store
              .doc('googleHouseholdCalendarChoices', agentId)
              .set(encodeRecord({ agentId, settings }));
          } else {
            await db
              .insert(googleCalendarConnections)
              .values({ agentId, state: connection })
              .onConflictDoUpdate({
                target: googleCalendarConnections.agentId,
                set: { state: connection },
              });
            await db
              .insert(googleHouseholdCalendarChoices)
              .values({ agentId, settings })
              .onConflictDoUpdate({
                target: googleHouseholdCalendarChoices.agentId,
                set: { settings },
              });
          }
          selected = { connectionId, revision };
          pair = stableConflict(Date.parse('2027-03-16T18:00:00Z'), 'withdrawn');
          const [withdrawalPair] = findConflicts(pair, owner.timezone);
          const withdrawalKey = withdrawalPair && morningCalendarConflictKey(withdrawalPair);
          if (!withdrawalKey) throw new Error('Missing withdrawal fixture pair');
          let revokedConflict = false;
          changeOnRecheck = async () => {
            const repository = persistence.googleCalendarConnection;
            if (!repository) throw new Error('Missing Calendar settings writer');
            expect(
              await repository.saveHousehold(agentId, connectionId, revision, {
                revision: randomUUID(),
                choices: [{ id: 'accepted-conflict-source', purpose: 'ignore' }],
              }),
            ).toBe(true);
            revokedConflict = true;
          };
          const withdrawn = await runPhase('2027-03-06T15:45:00Z');
          expect(revokedConflict).toBe(true);
          expect(withdrawn.findings).toEqual([]);
          expect(
            await readStage(morningCalendarConflictPhaseKey(withdrawalKey, 'advance')),
          ).toBeUndefined();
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
