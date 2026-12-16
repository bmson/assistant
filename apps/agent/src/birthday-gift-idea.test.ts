import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  dismissPulseCard,
  getChatConversationView,
  pulseCardRating,
} from '@assistant/application/chat';
import { pulseCardRatingsView } from '@assistant/application/proactive-health';
import {
  confirmReviewedFamilyOccasion,
  profileMemoryCommands,
  reviewFamilyOccasions,
} from '@assistant/application/profile';
import { decideSuggestion, snoozeSuggestionUntil } from '@assistant/application/suggestions';
import {
  proactivePublishingCostsView,
  savedPulseDeliveriesView,
} from '@assistant/application/tasks';
import { resetConfigForTest } from '@assistant/config';
import { runBriefing } from '@assistant/core';
import { listSituationPacks } from '@assistant/core/situations';
import { maybeFireWakeBrief, runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  commitmentDigestMentions,
  contacts,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  createPostgresFamilyOccasionWriter,
  createPostgresHouseholdHandoffRepository,
  createPostgresProfilePeopleReadRepository,
  createPostgresScheduleRepository,
  type Db,
  maintenanceCursors,
  memories,
  messages,
  occasions,
  postgresScheduledSuggestionDismissals,
  readPostgresSavedBriefing,
  schedules,
  setPostgresSchoolDeadlinePreference,
  suggestions,
  tasks,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreHouseholdHandoffRepository,
  createFirestoreProfileMemoryCommandPersistence,
  embeddingSpaceKey,
  FirestoreApplicationChatPersistence,
  FirestoreMorningSuggestionRatingRepository,
  FirestoreProfileOccasionCommandRepository,
  FirestoreProfilePeopleReadRepository,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  FirestoreSituationPackReadRepository,
  FirestoreSituationToolRepository,
  FirestoreSuggestionDecisionRepository,
  firestoreBriefingPublicationEvidence,
  firestorePulseCardRatings,
  firestoreSavedPulseDeliveryClaims,
  firestoreScheduledSuggestionDismissals,
  readFirestoreMorningStackActivity,
  readFirestoreSavedBriefing,
  setFirestoreSchoolDeadlinePreference,
} from '@assistant/firestore';
import {
  birthdayGiftPartType,
  birthdayGiftReceipt,
  DAILY_BRIEFING,
  giftThankYouPartType,
  momentReceiptId,
  morningGiftIdeaKey,
  morningGiftThanksKey,
  notificationLeg,
  parseBirthdayGiftReference,
  parseGiftThankYouReference,
  type Records,
  savedMorningStackParts,
  savedScheduledCardClaims,
  scheduledSuggestionKinds,
  scheduledSuggestionTargets,
} from '@assistant/persistence';
import { registerSituationTools, ToolDispatcher, ToolRegistry } from '@assistant/tools';
import { and, eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { acceptedBirthdayGiftPlanKey } from '../../../packages/core/src/workflow/accepted-suggestion-intent.js';
import { acceptSuggestion } from '../../../packages/core/src/workflow/suggestions.js';
import { decodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import {
  admitSchoolCutoff,
  SCHOOL_LINK,
  SCHOOL_SENDER,
  SCHOOL_SOURCE,
} from './school-form-email.fixture.js';

const zone = 'America/Los_Angeles';
const ownerEmail = 'owner@example.test';
const space = { provider: 'synthetic', model: 'birthday-gift', revision: '1', dimensions: 1536 };
const clockFor = (day: string) => `${day}T15:45:00.000Z`;

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `saves and reopens a private preference-based birthday idea on ${driver}`,
    async () => {
      let now = new Date(clockFor('2031-11-23'));
      const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const store = sql ? null : emulatorStore(() => now);
      const db = sql?.db as Db;
      const ownerId = sql ? await assertPostgresInstallationOwner(db) : randomUUID();
      const setClock = (value: string) => {
        now = new Date(value);
        vi.setSystemTime(now);
      };
      try {
        vi.useFakeTimers({ toFake: ['Date'] });
        setClock(now.toISOString());
        if (store) {
          await store.doc('agents', ownerId).set({
            id: ownerId,
            email: ownerEmail,
            name: 'Synthetic owner',
            timezone: zone,
            createdAt: now,
            updatedAt: now,
          });
        } else {
          await db
            .update(agents)
            .set({ timezone: zone, email: ownerEmail })
            .where(eq(agents.id, ownerId));
          await db.update(schedules).set({ enabled: false });
        }
        const repo = store
          ? new FirestoreScheduleRepository(store)
          : createPostgresScheduleRepository(db);
        const taskTemplate = { type: 'scheduled', job: 'briefing.compose' };
        if (store)
          await repo.ensure({
            agentId: ownerId,
            name: DAILY_BRIEFING,
            enabled: true,
            cron: '45 7 * * *',
            nextRunAt: now,
            taskTemplate,
          });
        else
          await db
            .update(schedules)
            .set({ enabled: true, nextRunAt: now, lastRunAt: null })
            .where(eq(schedules.name, DAILY_BRIEFING));
        const makeRuntime = () =>
          store
            ? createFirestoreExecutionPersistence(store, ownerId, space)
            : createPostgresExecutionPersistence(db);
        const chat = store
          ? new FirestoreApplicationChatPersistence(store, ownerId)
          : createPostgresApplicationChatPersistence(db);
        const editor = profileMemoryCommands(
          store ? createFirestoreProfileMemoryCommandPersistence(store, space) : db,
          {
            embed: async () => [Array.from({ length: 1536 }, (_, index) => (index === 0 ? 1 : 0))],
            embedWithIdentity: async () => ({
              embeddings: [Array.from({ length: 1536 }, (_, index) => (index === 0 ? 1 : 0))],
              embeddingSpaceKey: embeddingSpaceKey(space),
            }),
          },
        );
        const person = async (name: string, month: number, day: number, confirmed = true) => {
          const contact = {
            id: randomUUID(),
            name,
            trust: 'known',
            relationship: 'cousin',
            identityAuthority: 'owner' as const,
          };
          const occasion = {
            id: randomUUID(),
            agentId: ownerId,
            contactId: contact.id,
            kind: 'birthday',
            month,
            day,
            year: null,
            label: '',
            notes: '',
            recurrence: 'annual',
            ownerConfirmed: confirmed,
            originTrust: confirmed ? 'owner' : 'assistant',
            leadDays: 0,
            quarantined: false,
            deceased: false,
            createdAt: now,
            updatedAt: now,
          };
          if (store) {
            await store.doc('contacts', contact.id).set(contact);
            await store.doc('occasions', occasion.id).set(occasion);
          } else {
            await db.insert(contacts).values(contact);
            await db.insert(occasions).values(occasion);
          }
          return occasion;
        };
        const note = async (
          subjectContactId: string,
          content: string,
          domain: 'preferences' | 'relationships' = 'preferences',
        ) => {
          expect(
            await editor.createMemory({
              content,
              domain,
              importance: '3',
              pinned: false,
              subjectContactId,
            }),
          ).toEqual({});
          const rows = store
            ? (
                await store
                  .collection('memories')
                  .where('subjectContactId', '==', subjectContactId)
                  .get()
              ).docs.map((row) => decodeRecord<Records['memories']>(row.data()))
            : await db
                .select()
                .from(memories)
                .where(
                  and(
                    eq(memories.agentId, ownerId),
                    eq(memories.subjectContactId, subjectContactId),
                  ),
                );
          const saved = rows.find((row) => row.content === content);
          expect(saved).toMatchObject({
            subjectContactId,
            ownerConfirmed: true,
            source: 'manual',
            agentId: ownerId,
          });
          if (!saved) throw new Error('People preference was not saved');
          return saved.id;
        };
        const setBirthday = (id: string, fields: Partial<Records['occasions']>) =>
          store
            ? store.doc('occasions', id).update(fields)
            : db.update(occasions).set(fields).where(eq(occasions.id, id));
        const art = await person('Avery Fixture', 12, 15, false);
        const optedOut = await person('Opt-out Fixture', 12, 14);
        const homonym = await person('Avery Fixture', 12, 15);
        const bird = await person('Robin Fixture', 1, 10, false);
        const blocked = await person('Blocked Fixture', 12, 16);
        const moving = await person('Moved Fixture', 12, 17);
        const forgetting = await person('Forgotten Fixture', 12, 19);
        const unconfirmed = await person('Unconfirmed Fixture', 12, 20, false);
        const midnight = await person('Midnight Fixture', 12, 26);
        const people = store
          ? new FirestoreProfilePeopleReadRepository(store, ownerId)
          : createPostgresProfilePeopleReadRepository(db, ownerId, () => now);
        const birthdayWriter = store
          ? new FirestoreProfileOccasionCommandRepository(store, ownerId)
          : createPostgresFamilyOccasionWriter(db, ownerId);
        for (const birthday of [art, bird]) {
          const { rows } = await reviewFamilyOccasions(people, [], '');
          const row = rows.find(
            ({ person, kind }) => person.id === birthday.contactId && kind === 'birthday',
          );
          if (!row) throw new Error('Birthday was absent from the ordinary People review');
          expect(
            await confirmReviewedFamilyOccasion(people, birthdayWriter, {
              contactId: birthday.contactId,
              kind: 'birthday',
              month: String(birthday.month),
              day: String(birthday.day),
              deceased: false,
              expected: row.expected,
            }),
          ).toMatchObject({ id: birthday.id, ownerConfirmed: true, year: null });
        }
        await note(optedOut.contactId, 'She enjoys birdwatching.');
        await note(optedOut.contactId, 'No gifts.');
        const artNote = await note(art.contactId, 'Likes watercolor painting.');
        await note(homonym.contactId, 'They like skiing.');
        const birdNote = await note(bird.contactId, 'Enjoys birdwatching.');
        await note(blocked.contactId, 'Enjoys watercolor painting but dislikes art supplies.');
        await note(moving.contactId, 'Loves watercolor painting.');
        const forgottenNote = await note(forgetting.contactId, 'Loves birdwatching.');
        await note(unconfirmed.contactId, 'They like birdwatching.');
        await note(midnight.contactId, 'She likes watercolor painting.');
        const draft = vi.fn(async () => ({
          ok: true,
          modelId: 'synthetic',
          object: { lead: 'Account notice needs review.' },
        }));
        const phone = vi.fn(async (..._input: unknown[]) => notificationLeg('phone', 'delivered'));
        const run = (
          task: Pick<Records['tasks'], 'id' | 'trigger'>,
          beforePublication?: () => Promise<void>,
          overrides?: Pick<
            Parameters<typeof runBriefing>[0],
            'householdAgendaReader' | 'householdHandoffReader'
          >,
        ) =>
          runBriefing(
            {
              db,
              persistence: makeRuntime(),
              notifyOwner: phone,
              router: { object: draft } as unknown as Parameters<typeof runBriefing>[0]['router'],
              ...overrides,
              ...(beforePublication
                ? {
                    heartbeat: beforePublication,
                  }
                : {}),
            },
            { agentId: ownerId, now, taskId: task.id, trigger: task.trigger },
          );
        const publishForVotes = async (...args: Parameters<typeof run>) => {
          if (!store) return run(...args);
          const { tasks } = makeRuntime();
          const lease = await tasks.claim(args[0].id);
          if (!lease) throw new Error('Missing scheduled briefing lease');
          const result = await run(...args);
          expect(
            await tasks.completeTask(lease, {
              status: 'done',
              briefingOutcome: result.outcome,
              morningStackActivity: result.morningStackActivity,
            }),
          ).toBe(true);
          return result;
        };
        const fire = async (day: string) => {
          setClock(clockFor(day));
          const [result] = await runScheduleBatch(repo, zone, { now });
          if (result?.schedule !== DAILY_BRIEFING)
            throw new Error('Ordinary briefing did not queue');
          const task = await makeRuntime().executionContext.getTask(ownerId, result.taskId);
          if (!task) throw new Error('Scheduled briefing does not exist');
          return task;
        };
        const readback = async (
          taskId: string,
          expected: { idea: string; person: string; noteId: string; birthday: string },
        ) => {
          const publication = store
            ? await readFirestoreSavedBriefing(store, ownerId, taskId)
            : await readPostgresSavedBriefing(db, ownerId, taskId);
          if (!publication) throw new Error('No durable briefing publication');
          const raw = (
            await chat.listMessagesByIds(ownerId, publication.conversationId, [
              publication.messageId,
            ])
          )?.[0];
          const savedParts = Array.isArray(raw?.parts) ? raw.parts : [];
          expect(JSON.stringify(raw)).not.toContain(expected.idea);
          const reference = parseBirthdayGiftReference(
            savedParts.find((part) => part.type === birthdayGiftPartType)?.data,
          );
          expect(reference, JSON.stringify(raw)).toMatchObject({
            memoryId: expected.noteId,
            birthday: expected.birthday,
          });
          if (!reference) throw new Error('Gift source reference missing');
          const key = birthdayGiftReceipt(ownerId, reference);
          const receipt = store
            ? (await store.doc('maintenanceCursors', key).get()).get('cursor')
            : (
                await db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, key))
              )[0]?.cursor;
          expect(receipt).toBe(publication.messageId);
          const view = await getChatConversationView(chat, publication.conversationId, { now });
          const message = view?.messages.find(({ id }) => id === publication.messageId);
          expect(JSON.stringify(message)).toContain(`${expected.idea} for ${expected.person}`);
          expect(JSON.stringify(message)).not.toContain(reference.contentHash);
          const proposals = savedParts.filter(
            (part) => part.type === 'suggestion' && part.birthdayGiftPlan === true,
          );
          expect(proposals).toHaveLength(1);
          expect(proposals[0]).toMatchObject({ summary: 'Plan this birthday gift' });
          expect(JSON.stringify(message)).toContain('Plan this birthday gift');
          expect(await chat.getConversation(randomUUID(), publication.conversationId)).toBeNull();
          return { publication, key, reference, message, savedParts, proposal: proposals[0] };
        };
        const packs = () =>
          store
            ? new FirestoreSituationPackReadRepository(store).list(ownerId)
            : listSituationPacks(db, ownerId);
        const parkPack = async (
          proposal: { suggestionId?: unknown; proposedAction?: unknown } | undefined,
        ) => {
          const runtime = makeRuntime();
          if (
            typeof proposal?.suggestionId !== 'string' ||
            typeof proposal.proposedAction !== 'string'
          )
            throw new Error('Saved gift planning proposal missing');
          const json = /with exactly these arguments: (\{.*\})\. Create only/u.exec(
            proposal.proposedAction,
          )?.[1];
          if (!json) throw new Error('Exact proposal arguments missing');
          const accepted = store
            ? await new FirestoreSuggestionDecisionRepository(store, ownerId).decide(
                proposal.suggestionId,
                'accepted',
                now,
              )
            : await acceptSuggestion(db, proposal.suggestionId, { now });
          expect(accepted).toMatchObject({ ok: true, taskId: expect.any(String) });
          if (!accepted.ok || !accepted.taskId) throw new Error('Proposal was not accepted');
          const queued = await runtime.tasks.getTask(accepted.taskId);
          if (!queued) throw new Error('No accepted proposal task');
          const task = await runtime.tasks.claim(queued.id, queued.queueGeneration);
          if (!task) throw new Error('No active accepted proposal task');
          const registry = registerSituationTools(
            new ToolRegistry(),
            store ? new FirestoreSituationToolRepository(store, ownerId) : undefined,
          );
          const dispatcher = new ToolDispatcher(
            db,
            registry,
            runtime.toolExecution,
            runtime.costs,
            runtime.approvals,
            runtime.approvalPolicies,
          );
          const context = {
            taskId: task.id,
            agentId: ownerId,
            trust: 'owner' as const,
            tainted: true,
            conversationId: task.conversationId ?? undefined,
            db,
            now: () => now,
            signal: new AbortController().signal,
            log: async () => {},
          };
          const suggestionId = proposal.suggestionId;
          const savedProposal = runtime.suggestions
            ? await runtime.suggestions.acceptedForTask({
                agentId: ownerId,
                suggestionId,
                taskId: task.id,
              })
            : ((
                await db
                  .select()
                  .from(suggestions)
                  .where(and(eq(suggestions.id, suggestionId), eq(suggestions.agentId, ownerId)))
              )[0] ?? null);
          const acceptedBirthdayGiftPlan = acceptedBirthdayGiftPlanKey({
            task,
            proposal: savedProposal,
          });
          if (!acceptedBirthdayGiftPlan) throw new Error('No canonical birthday plan authority');
          const forged = await dispatcher.dispatch({
            task,
            step: 1,
            toolName: 'situations.change',
            modelToolCallId: randomUUID(),
            args: { action: 'create', title: 'Unrelated pack', creationKey: 'unrelated-pack' },
            ctx: { ...context, acceptedBirthdayGiftPlan },
            provenance: { plannerVersion: 1, promptVersion: 1, model: 'synthetic/no-provider' },
          });
          expect(forged).toMatchObject({ kind: 'rejected' });
          const modelToolCallId = randomUUID();
          const parked = await dispatcher.dispatch({
            task,
            step: 1,
            toolName: 'situations.change',
            modelToolCallId,
            args: JSON.parse(json),
            ctx: { ...context, acceptedBirthdayGiftPlan },
            provenance: { plannerVersion: 1, promptVersion: 1, model: 'synthetic/no-provider' },
          });
          if (parked.kind !== 'awaiting_approval')
            throw new Error(`Expected owner approval: ${JSON.stringify(parked)}`);
          expect(
            await runtime.tasks.parkForApproval(task, {}, [
              {
                approvalId: parked.approvalId,
                dbToolCallId: parked.toolCallId,
                toolCallId: modelToolCallId,
                toolName: 'situations.change',
              },
            ]),
          ).toBe(true);
          const approve = async () => {
            expect(
              await runtime.approvals.resolve({
                approvalId: parked.approvalId,
                decision: 'approved',
                via: 'web',
                expectedAgentId: ownerId,
              }),
            ).toMatchObject({ ok: true });
            const woke = await runtime.tasks.getTask(task.id);
            if (!woke || !(await runtime.tasks.claim(task.id, woke.queueGeneration)))
              throw new Error('Approved proposal was not reclaimed');
            return dispatcher.executeApproved(parked.toolCallId, context);
          };
          return { approve, retry: () => dispatcher.executeApproved(parked.toolCallId, context) };
        };
        const quiet = async (day: string) =>
          expect((await run(await fire(day))).outcome?.kind).toBe('quiet');
        const optedOutTask = await fire('2031-11-23');
        expect((await run(optedOutTask)).outcome?.kind).toBe('quiet');
        const withheld = store
          ? await readFirestoreSavedBriefing(store, ownerId, optedOutTask.id)
          : await readPostgresSavedBriefing(db, ownerId, optedOutTask.id);
        expect(withheld).toBeNull();
        const optedOutKey = birthdayGiftReceipt(ownerId, {
          contactId: optedOut.contactId,
          occasionId: optedOut.id,
          birthday: '2031-12-14',
          due: '2031-11-23',
        });
        const optedOutReceipt = store
          ? (await store.doc('maintenanceCursors', optedOutKey).get()).exists
          : (
              await db
                .select()
                .from(maintenanceCursors)
                .where(eq(maintenanceCursors.name, optedOutKey))
            ).length > 0;
        expect(optedOutReceipt).toBe(false);
        setClock('2031-11-24T14:00:00.000Z');
        const owner = { id: ownerId, timezone: zone };
        const wake = await Promise.all([
          maybeFireWakeBrief(repo, owner, now),
          maybeFireWakeBrief(repo, owner, now),
        ]);
        expect(wake.filter(Boolean)).toHaveLength(1);
        const schedule = await repo.getByName(ownerId, DAILY_BRIEFING);
        const wakeKey = `schedule:${schedule?.id}:wake:2031-11-24`;
        const artsTask = store
          ? (
              await store.collection('tasks').where('externalEventId', '==', wakeKey).get()
            ).docs.map((doc) => decodeRecord<Records['tasks']>(doc.data()))[0]
          : (await db.select().from(tasks).where(eq(tasks.externalEventId, wakeKey)))[0];
        if (!artsTask) throw new Error('Ordinary wake briefing missing');
        const duplicate = (
          await makeRuntime().tasks.createTask({
            agentId: ownerId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: artsTask.trigger,
          })
        ).task;
        const raced = await Promise.all([run(artsTask), run(duplicate)]);
        expect(raced.filter((row) => row.delivered)).toHaveLength(1);
        const winner = raced[0]?.delivered ? artsTask : duplicate;
        const artSaved = await readback(winner.id, {
          idea: 'A small watercolor set',
          person: 'Avery Fixture',
          noteId: artNote,
          birthday: '2031-12-15',
        });
        expect(await run(winner)).toMatchObject({
          outcome: { kind: 'delivered', messageId: artSaved.publication.messageId },
        });
        setClock(clockFor('2031-11-24'));
        expect(await runScheduleBatch(repo, zone, { now })).toEqual([]);
        expect(phone).not.toHaveBeenCalled();
        expect(draft).not.toHaveBeenCalled();
        const readDismissals = store
          ? firestoreScheduledSuggestionDismissals(store)
          : postgresScheduledSuggestionDismissals(db);
        const dismissals = () => readDismissals(ownerId, new Date(+now + 1));
        const artPlan = await parkPack(artSaved.proposal);
        expect(await packs()).toEqual([]);
        const approved = await artPlan.approve();
        expect(approved).toMatchObject({
          kind: 'executed',
          result: { ok: true, packId: expect.any(String) },
        });
        expect(await artPlan.retry()).toEqual(approved);
        expect(await packs()).toEqual([
          expect.objectContaining({
            title: 'Birthday gift plan · Avery Fixture',
            data: expect.objectContaining({
              items: [
                expect.objectContaining({ title: 'Confirmed birthday', details: '2031-12-15' }),
                expect.objectContaining({ title: 'Gift idea', details: 'A small watercolor set' }),
                expect.objectContaining({ title: 'Check budget and delivery' }),
              ],
            }),
          }),
        ]);
        await setBirthday(art.id, { day: 16 });
        await quiet('2031-11-25');
        await setBirthday(art.id, { day: 15 });
        expect(await editor.correctMemory(artNote, 'Dislikes watercolor painting.')).toEqual({});
        const afterCorrection = await getChatConversationView(
          chat,
          artSaved.publication.conversationId,
          { now },
        );
        expect(JSON.stringify(afterCorrection?.messages)).not.toContain('A small watercolor set');
        expect(
          (
            await run(await fire('2031-11-26'), async () => {
              await setBirthday(moving.id, { day: 18 });
            })
          ).outcome?.kind,
        ).toBe('quiet');
        await setBirthday(moving.id, { ownerConfirmed: false });
        await quiet('2031-11-27');
        expect(
          (await run(await fire('2031-11-28'), () => editor.forgetMemory(forgottenNote))).outcome
            ?.kind,
        ).toBe('quiet');
        await quiet('2031-11-29');
        expect(
          (
            await run(await fire('2031-12-05'), async () => {
              setClock('2031-12-06T08:01:00.000Z');
            })
          ).outcome?.kind,
        ).toBe('quiet');
        setClock(clockFor('2031-12-19'));
        const cutoff = '2031-12-22';
        const schoolSourceId = await admitSchoolCutoff({
          db: sql?.db ?? null,
          persistence: makeRuntime(),
          agentId: ownerId,
          ownerEmail,
          now,
          cutoff,
          body: 'The school art show is December 27.\nPlease submit the art order form by 2031-12-22.',
        });
        const preference = store
          ? await setFirestoreSchoolDeadlinePreference(store, ownerId, true)
          : await setPostgresSchoolDeadlinePreference(db, ownerId, true);
        expect(preference).toBe(true);
        const december = await fire('2031-12-20');
        const arrivalNote = await note(
          bird.contactId,
          'Gift from Robin Fixture arrived on 2031-12-19.',
          'relationships',
        );
        // PostgreSQL stamps createdAt with its own clock, outside this fixture's clock.
        if (!store)
          await db.update(memories).set({ createdAt: now }).where(eq(memories.id, arrivalNote));
        vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
        resetConfigForTest();
        const firstBird = await publishForVotes(december);
        expect(firstBird.outcome?.kind, JSON.stringify(december.trigger)).toBe('delivered');
        const birds = await readback(december.id, {
          idea: 'A pocket bird guide',
          person: 'Robin Fixture',
          noteId: birdNote,
          birthday: '2032-01-10',
        });
        const thanks = birds.savedParts.find(({ type }) => type === giftThankYouPartType);
        expect(parseGiftThankYouReference(thanks?.data)).toMatchObject({
          contactId: bird.contactId,
          memoryId: arrivalNote,
          arrival: '2031-12-19',
        });
        expect(JSON.stringify(birds.message)).toContain('Thank Robin Fixture for the gift');
        const ranked = savedMorningStackParts(birds.savedParts, december.id);
        const thanksReference = parseGiftThankYouReference(thanks?.data);
        if (!ranked || !thanksReference) throw new Error('Missing saved private ranked stack');
        const ideaKey = morningGiftIdeaKey(birds.reference);
        const thanksKey = morningGiftThanksKey(thanksReference);
        const schoolMomentKey = createHash('sha256')
          .update(JSON.stringify([ownerEmail, SCHOOL_SENDER, 'art order form', cutoff]))
          .digest('hex');
        expect(ranked.cards).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: ideaKey, title: 'Birthday gift idea', summary: '' }),
            expect.objectContaining({ id: thanksKey, title: 'Gift thank-you', summary: '' }),
            expect.objectContaining({
              id: `school-form-deadline:${schoolMomentKey}`,
              title: 'art order form',
              date: cutoff,
              precision: 'date',
              source: {
                channelMessageId: `gmail:${SCHOOL_SOURCE}`,
                href: SCHOOL_LINK,
                messageId: schoolSourceId,
                providerMessageId: SCHOOL_SOURCE,
              },
            }),
          ]),
        );
        expect(ranked.cards.length).toBeLessThanOrEqual(7);
        const giftRating = store ? new FirestorePulseCardRatingRepository(store) : null;
        const rateGift = (cardId: string, choice?: Parameters<typeof pulseCardRating>[3]) =>
          giftRating
            ? pulseCardRating(
                chat,
                giftRating,
                {
                  cardId,
                  conversationId: birds.publication.conversationId,
                  messageId: birds.publication.messageId,
                },
                choice,
              )
            : null;
        const giftFeedback = {
          verdict: 'not_useful',
          reason: 'already_knew',
          expectedRevision: 0,
          operationId: randomUUID(),
        } as const;
        const reopenedParts = JSON.stringify(birds.message);
        expect(reopenedParts.match(/A pocket bird guide for Robin Fixture/g)).toHaveLength(1);
        expect(reopenedParts.match(/Thank Robin Fixture for the gift/g)).toHaveLength(1);
        expect(reopenedParts).not.toContain(thanksReference.contentHash);
        expect(JSON.stringify(birds.savedParts)).not.toContain('Thank Robin Fixture');
        if (store) {
          for (const key of [ideaKey, thanksKey]) {
            const receipt = await store
              .doc('commitmentDigestMentions', momentReceiptId(ownerId, key))
              .get();
            expect(receipt.data()).toMatchObject({
              agentId: ownerId,
              momentKey: key,
              messageId: birds.publication.messageId,
            });
          }
        }
        if (store) {
          for (const key of [ideaKey, thanksKey]) {
            expect(birds.message?.parts).toContainEqual(
              expect.objectContaining({
                type: 'data-card',
                data: expect.objectContaining({ id: key, pulseRatingAvailable: true }),
              }),
            );
            expect(await rateGift(key)).toMatchObject({
              receipt: { revision: 0, verdict: null },
            });
          }
          expect(await rateGift(`${thanksKey}-missing`)).toBeNull();
          expect(await rateGift(thanksKey, { ...giftFeedback, reason: undefined })).toBeNull();
          const rated = await rateGift(thanksKey, giftFeedback);
          expect(rated).toMatchObject({
            receipt: { revision: 1, verdict: 'not_useful' },
            feedback: { reason: giftFeedback.reason, operationId: giftFeedback.operationId },
          });
          expect(await rateGift(thanksKey, giftFeedback)).toEqual(rated);
          expect(await rateGift(ideaKey)).toMatchObject({
            receipt: { revision: 0, verdict: null },
          });
          expect(
            await rateGift(ideaKey, {
              verdict: 'useful',
              expectedRevision: 0,
              operationId: randomUUID(),
            }),
          ).toMatchObject({ receipt: { revision: 1, verdict: 'useful' } });
          expect(
            await giftRating?.rating({
              agentId: randomUUID(),
              conversationId: birds.publication.conversationId,
              messageId: birds.publication.messageId,
              cardId: thanksKey,
            }),
          ).toBeNull();
          expect(
            await pulseCardRatingsView(
              firestorePulseCardRatings(store),
              ownerId,
              new Date(+now + 1),
            ),
          ).toEqual(
            expect.arrayContaining([
              { label: 'Occasion reminders', eligible: 1, rated: 1, useful: 1 },
              { label: 'Gift thank-you reminders', eligible: 1, rated: 1, useful: 0 },
            ]),
          );
          const claims = await firestoreSavedPulseDeliveryClaims(store)(
            ownerId,
            new Date(+now + 1),
          );
          expect(claims).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: 'occasion-lead',
                momentKey: ideaKey,
                hasSavedNotice: true,
              }),
              expect.objectContaining({
                kind: 'thank-you',
                momentKey: thanksKey,
                hasSavedNotice: true,
              }),
            ]),
          );
        }
        vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'false');
        resetConfigForTest();
        expect(JSON.stringify(birds.message)).toContain(SCHOOL_LINK);
        expect(JSON.stringify(birds.message)).not.toMatch(/December 27|School arts newsletter/);
        expect(await run(december)).toMatchObject({
          outcome: { kind: 'delivered', messageId: birds.publication.messageId },
        });
        const output = process.env.D8_SCHOOL_GIFT_EVIDENCE;
        if (output)
          await writeFile(
            join(output, `${driver}.json`),
            JSON.stringify(
              {
                task: december,
                schoolSourceId,
                saved: birds,
                decision: firstBird,
                phone: phone.mock.calls.length,
                model: draft.mock.calls.length,
              },
              null,
              2,
            ),
          );
        const birdPlan = await parkPack(birds.proposal);
        const unrated = store ? { useful: 0, notUseful: 0, unverifiedRatings: 0 } : {};
        const acceptedGift = {
          kind: 'birthday-gift-plan',
          eligible: 1,
          dismissed: 0,
          ...unrated,
        };
        expect(await dismissals()).toContainEqual(acceptedGift);
        // Accepting a plan and liking the ranked idea are separate from rating the plan.
        const acceptedId = birds.proposal?.suggestionId;
        if (typeof acceptedId !== 'string') throw new Error('Missing accepted gift target');
        const acceptedVote = { suggestionId: acceptedId, verdict: 'not_useful' as const };
        if (store) {
          const ratings = new FirestoreMorningSuggestionRatingRepository(store, ownerId);
          expect(await ratings.read(birds.publication)).toEqual([
            { suggestionId: acceptedId, verdict: null },
          ]);
          const acceptedDoc = store.doc('suggestions', acceptedId);
          const before = (await acceptedDoc.get()).data();
          expect(before?.status).toBe('accepted');
          expect(await ratings.rate({ ...birds.publication, ...acceptedVote })).toEqual(
            acceptedVote,
          );
          expect((await acceptedDoc.get()).data()).toEqual(before);
          expect(await dismissals()).toContainEqual({ ...acceptedGift, notUseful: 1 });
          expect(await rateGift(ideaKey)).toMatchObject({
            receipt: { revision: 1, verdict: 'useful' },
          });
        }
        expect(await packs()).toHaveLength(1);
        const lateOptOut = await note(bird.contactId, 'For 2032, no gifts.');
        const reopenMixed = async () => {
          const view = await getChatConversationView(chat, birds.publication.conversationId, {
            now,
          });
          return JSON.stringify(
            view?.messages.find(({ id }) => id === birds.publication.messageId),
          );
        };
        const withoutPlan = await reopenMixed();
        expect(withoutPlan).not.toContain('Plan this birthday gift');
        expect(withoutPlan).not.toContain(ideaKey);
        expect(withoutPlan).toContain('Thank Robin Fixture for the gift');
        if (store) {
          const ratings = new FirestoreMorningSuggestionRatingRepository(store, ownerId);
          expect(await ratings.read(birds.publication)).toEqual([]);
          expect(await ratings.rate({ ...birds.publication, ...acceptedVote })).toBeNull();
          expect(await dismissals()).toContainEqual({ ...acceptedGift, unverifiedRatings: 1 });
          expect(await rateGift(ideaKey)).toBeNull();
          expect(await rateGift(thanksKey)).toMatchObject({
            receipt: { revision: 1, verdict: 'not_useful' },
          });
        }
        expect(await birdPlan.approve()).toMatchObject({ kind: 'executed', result: { ok: false } });
        expect(await packs()).toHaveLength(1);
        await editor.forgetMemory(arrivalNote);
        const withoutThanks = await reopenMixed();
        expect(withoutThanks).not.toContain('Thank Robin Fixture for the gift');
        expect(withoutThanks).not.toContain(thanksKey);
        expect(withoutThanks).toContain(SCHOOL_LINK);
        if (store) {
          expect(await rateGift(thanksKey, giftFeedback)).toBeNull();
          const remaining = await pulseCardRatingsView(
            firestorePulseCardRatings(store),
            ownerId,
            new Date(+now + 1),
          );
          expect(remaining).not.toBeNull();
          expect(remaining?.map(({ label }) => label)).not.toEqual(
            expect.arrayContaining(['Occasion reminders']),
          );
          expect(remaining?.map(({ label }) => label)).not.toEqual(
            expect.arrayContaining(['Gift thank-you reminders']),
          );
        }
        await editor.forgetMemory(lateOptOut);
        const order = await person('Order Fixture', 1, 17);
        const orderNote = await note(order.contactId, 'Order Fixture likes watercolor painting.');
        const ideaTask = await fire('2031-12-27');
        expect((await run(ideaTask)).outcome?.kind).toBe('delivered');
        await readback(ideaTask.id, {
          person: 'Order Fixture',
          idea: 'A small watercolor set',
          noteId: orderNote,
          birthday: '2032-01-17',
        });
        const declined = await person('No Gifts Fixture', 1, 17);
        const overdue = await person('Past Shipping Fixture', 1, 17);
        const withdrawnOrder = await person('Withdrawn Order Fixture', 1, 17);
        const channelOff = await person('Channel Off Fixture', 1, 16);
        for (const [target, name] of [
          [declined, 'No Gifts Fixture'],
          [overdue, 'Past Shipping Fixture'],
          [withdrawnOrder, 'Withdrawn Order Fixture'],
          [channelOff, 'Channel Off Fixture'],
        ] as const)
          await note(target.contactId, `${name} likes watercolor painting.`);
        await note(declined.contactId, 'No Gifts Fixture no gifts.');
        await setBirthday(overdue.id, { shippingLeadDays: 14 });
        vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
        resetConfigForTest();
        await quiet('2032-01-05');
        vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'false');
        resetConfigForTest();
        await quiet('2032-01-06');
        vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
        resetConfigForTest();
        const orderTask = await fire('2032-01-07');
        const beforeOrder = { draft: draft.mock.calls.length, phone: phone.mock.calls.length };
        const orderOutcome = (
          await run(orderTask, async () => {
            await note(withdrawnOrder.contactId, 'Withdrawn Order Fixture no gifts.');
          })
        ).outcome;
        expect(orderOutcome?.kind).toBe('delivered');
        const orderMessage = store
          ? await readFirestoreSavedBriefing(store, ownerId, orderTask.id)
          : await readPostgresSavedBriefing(db, ownerId, orderTask.id);
        expect(orderOutcome).toMatchObject({ messageId: orderMessage?.messageId });
        if (!orderMessage) throw new Error('Missing saved gift order briefing');
        const conversation = await getChatConversationView(chat, orderMessage.conversationId, {
          now,
        });
        const parts = JSON.stringify(
          conversation?.messages.find(({ id }) => id === orderMessage.messageId)?.parts,
        );
        expect(parts).toContain('Order a gift for Order Fixture’s birthday');
        for (const label of ['No Gifts', 'Past Shipping', 'Withdrawn Order', 'Channel Off'])
          expect(parts).not.toContain(label);
        const orderReceipt = async (id: string) => {
          const key = `occasion-lead:gift-order:${id}:2032-01-17`;
          return store
            ? (
                await store.doc('commitmentDigestMentions', momentReceiptId(ownerId, key)).get()
              ).get('messageId')
            : (
                await db
                  .select()
                  .from(commitmentDigestMentions)
                  .where(
                    and(
                      eq(commitmentDigestMentions.agentId, ownerId),
                      eq(commitmentDigestMentions.momentKey, key),
                    ),
                  )
              )[0]?.messageId;
        };
        expect(await orderReceipt(order.id)).toBe(orderMessage.messageId);
        for (const target of [declined, overdue, withdrawnOrder])
          expect(await orderReceipt(target.id)).toBeUndefined();
        if (store) {
          const key = `occasion-lead:gift-order:${order.id}:2032-01-17`;
          const readClaims = firestoreSavedPulseDeliveryClaims(store);
          const asOf = new Date(+now + 1);
          expect((await readClaims(ownerId, asOf)).filter((row) => row.momentKey === key)).toEqual([
            { kind: 'occasion-lead', momentKey: key, hasSavedNotice: true },
          ]);
          expect((await readClaims(randomUUID(), asOf)).some((row) => row.momentKey === key)).toBe(
            false,
          );
          expect(
            conversation?.messages.find(({ id }) => id === orderMessage.messageId)?.parts,
          ).toContainEqual(
            expect.objectContaining({
              type: 'data-card',
              data: expect.objectContaining({ id: key, pulseRatingAvailable: true }),
            }),
          );
          const target = {
            conversationId: orderMessage.conversationId,
            messageId: orderMessage.messageId,
            cardId: key,
          };
          const repository = new FirestorePulseCardRatingRepository(store);
          const reopen = () =>
            pulseCardRating(
              new FirestoreApplicationChatPersistence(store, ownerId),
              new FirestorePulseCardRatingRepository(store),
              target,
            );
          expect(await reopen()).toMatchObject({ receipt: { revision: 0, verdict: null } });
          const choice = { ...giftFeedback, operationId: randomUUID() };
          const vote = await pulseCardRating(chat, repository, target, choice);
          expect(vote).toMatchObject({
            receipt: { revision: 1, verdict: 'not_useful' },
            feedback: { reason: choice.reason, operationId: choice.operationId },
          });
          expect(await reopen()).toEqual(vote);
          const operationId = randomUUID();
          const dismissal = await dismissPulseCard(chat, repository, target, operationId);
          expect(dismissal).toMatchObject({ operationId });
          const ratings = firestorePulseCardRatings(store);
          const checkFeedback = async (available: boolean) => {
            expect(await reopen()).toEqual(available ? { ...vote, dismissal } : null);
            const activity = await pulseCardRatingsView(ratings, ownerId, asOf);
            if (!activity) throw new Error('Missing gift order Activity');
            const label = 'Occasion reminders';
            expect(activity.find((row) => row.label === label)).toEqual(
              available ? { label, eligible: 1, rated: 1, useful: 0, dismissed: 1 } : undefined,
            );
            const preferences = await ratings({
              agentId: ownerId,
              since: now,
              until: asOf,
              limit: 100,
              source: 'morning-stack',
            });
            expect(preferences).toEqual(
              available ? [{ kind: 'occasion-lead', verdict: choice.verdict }] : [],
            );
            if (!available) {
              expect(await pulseCardRating(chat, repository, target, choice)).toBeNull();
              expect(await dismissPulseCard(chat, repository, target, operationId)).toBeNull();
            }
          };
          await checkFeedback(true);
          const receipt = store.doc('commitmentDigestMentions', momentReceiptId(ownerId, key));
          try {
            await receipt.update({ messageId: `briefing:${ideaTask.id}` });
            await checkFeedback(false);
          } finally {
            await receipt.update({ messageId: orderMessage.messageId });
          }
          await checkFeedback(true);
          // The gift order also needs its own confirmed preference, even with a valid receipt.
          const orderPreference = store.doc('memories', orderNote);
          try {
            await orderPreference.update({ ownerConfirmed: false });
            await checkFeedback(false);
          } finally {
            await orderPreference.update({ ownerConfirmed: true });
          }
          await checkFeedback(true);
        }
        expect((await run(orderTask)).outcome).toEqual(orderOutcome);
        const competingOrder = (
          await makeRuntime().tasks.createTask({
            agentId: ownerId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: orderTask.trigger,
          })
        ).task;
        expect((await run(competingOrder)).outcome).toEqual({ kind: 'quiet' });
        expect(await orderReceipt(order.id)).toBe(orderMessage.messageId);
        expect(draft.mock.calls).toHaveLength(beforeOrder.draft);
        expect(phone.mock.calls).toHaveLength(beforeOrder.phone);
        vi.unstubAllEnvs();
        resetConfigForTest();

        const nextYear = await fire('2032-12-20');
        expect(phone).not.toHaveBeenCalled();
        expect(draft).not.toHaveBeenCalled();
        const email = makeRuntime().emailSync;
        if (!email) throw new Error('Security source repository unavailable');
        const channelMessageId = `gmail:${randomUUID()}`;
        const evidenceQuote =
          'Synthetic security alert D6-GIFT: new sign-in to owner@example.test.';
        const evidence = { providerIncidentRef: 'D6-GIFT', eventType: 'sign_in', evidenceQuote };
        await email.recordIngest({
          agentId: ownerId,
          channelMessageId,
          conversationId: null,
          fromEmail: 'security@example.test',
          fromName: 'Synthetic account security',
          subject: 'Synthetic sign-in alert',
          authenticated: true,
          contentTrust: 'known',
          category: 'security',
          importance: 5,
          actionable: false,
          reason: 'Synthetic account evidence',
          dates: [],
          securityEvidence: evidence,
        });
        await email.observeSecurityIncident({
          agentId: ownerId,
          channelMessageId,
          sourceMessageId: null,
          mailbox: 'owner@example.test',
          authenticated: true,
          evidence,
          sourceText: evidenceQuote,
          observedAt: now,
        });
        const handoffs = store
          ? createFirestoreHouseholdHandoffRepository(store)
          : createPostgresHouseholdHandoffRepository(db);
        const agenda = (day: string) => {
          const first = {
            calendarId: 'fixture-household',
            eventId: 'library',
            subjectId: 'child-a',
            start: `${day}T20:00:00Z`,
            end: `${day}T21:00:00Z`,
            destination: 'Fixture library',
          };
          const second = {
            calendarId: 'fixture-household',
            eventId: 'practice',
            subjectId: 'child-b',
            start: `${day}T20:30:00Z`,
            end: `${day}T21:30:00Z`,
            destination: 'Fixture sports hall',
          };
          return {
            first,
            second,
            events: [first, second].map((event) => ({
              ...event,
              calendar: 'Household fixture',
              summary: event.eventId,
              location: event.destination,
              status: 'confirmed',
              allDay: false,
              blocksTime: true,
              subjectAttribution: {
                state: 'attributed',
                people: [{ id: event.subjectId, label: event.subjectId }],
                basis: ['calendar'],
              },
            })),
          };
        };
        const plan = async (day: string, previous: string | null) => {
          const { first, second, events } = agenda(day);
          const revision = randomUUID();
          const deadline = new Date(first.start);
          const revisionKey = createHash('sha256').update(revision).digest('hex');
          expect(
            await handoffs.change(previous, {
              agentId: ownerId,
              revision,
              plan: {
                id: randomUUID(),
                connectionId: randomUUID(),
                ownerContactId: 'fixture-owner',
                recipientId: 'fixture-driver',
                recipientEmail: 'driver@example.test',
                recipientPhone: '+12025550101',
                ownerCalendarIds: [first.calendarId],
                ownerOrigin: 'Fixture owner origin',
                keeps: first,
                currentlyCovers: second,
                availabilityStart: `${day}T19:00:00Z`,
                availabilityEnd: `${day}T22:00:00Z`,
                sharing: { googleSubject: 'fixture-driver', tripOrigin: 'Fixture driver origin' },
              },
            }),
          ).toBe(true);
          const evidence = {
            kind: 'proposal' as const,
            revision: revisionKey,
            planRevision: revision,
            deadline,
            summary: 'Can the other driver cover practice?',
            actionLabel: 'Review text',
            draft: { to: '+12025550101', body: 'Can you cover practice?' },
            details: [{ label: 'Practice', value: 'Fixture sports hall' }],
          };
          return { revision, evidence, events };
        };
        const household = await plan('2032-12-20', null);
        const combined = await publishForVotes(nextYear, undefined, {
          householdAgendaReader: async () => ({
            householdCalendarSelection: true,
            complete: true,
            events: household.events,
          }),
          householdHandoffReader: async () => ({
            ...household.evidence,
            isPublicationCurrent: async () => true,
          }),
        });
        expect(combined.outcome?.kind).toBe('delivered');
        const again = await readback(nextYear.id, {
          idea: 'A pocket bird guide',
          person: 'Robin Fixture',
          noteId: birdNote,
          birthday: '2033-01-10',
        });
        expect(again.key).not.toBe(birds.key);
        const producedProposals = (counts: typeof combined.morningStackActivity) =>
          (counts ?? [])
            .filter(({ kind }) => Object.hasOwn(scheduledSuggestionKinds, kind))
            .sort((a, b) => a.kind.localeCompare(b.kind));
        if (store) {
          expect(producedProposals(combined.morningStackActivity)).toStrictEqual([
            { kind: 'birthday-gift-plan', produced: 1 },
            { kind: 'household-handoff', produced: 1 },
          ]);
          const activity = () =>
            readFirestoreMorningStackActivity(store, ownerId, new Date(+now + 1));
          const initialActivity = await activity();
          expect(initialActivity).toHaveLength(1);
          expect(initialActivity[0]?.counts).toStrictEqual(combined.morningStackActivity);
          expect(again.publication.morningStackActivity).toStrictEqual(
            combined.morningStackActivity,
          );
          // Recovery must use the original publication and must not produce another proposal.
          const replay = await run(nextYear);
          expect(replay.outcome).toEqual(combined.outcome);
          expect(replay.morningStackActivity).toStrictEqual(combined.morningStackActivity);
          expect(await activity()).toStrictEqual(initialActivity);
        }
        const target = scheduledSuggestionTargets(again.savedParts, nextYear.id, ownerId);
        const handoff = target.find(({ kind }) => kind === 'household-handoff');
        const giftPlan = target.find(({ kind }) => kind === 'birthday-gift-plan');
        if (!handoff || !giftPlan) throw new Error('Both saved briefing decisions are required');
        const initial = [
          { kind: 'household-handoff', eligible: 1, dismissed: 0, ...unrated },
          { kind: 'birthday-gift-plan', eligible: 1, dismissed: 0, ...unrated },
        ];
        const publication = again.publication;
        const verifyLinkedDeliveries = async (expected: typeof target, includeActivity = false) => {
          if (!store) throw new Error('Linked delivery evidence requires Firestore');
          const asOf = new Date(+now + 1);
          const { publications } = await firestoreBriefingPublicationEvidence(
            store,
            includeActivity,
          )(ownerId, asOf);
          const claims = savedScheduledCardClaims(publications).filter(
            ({ kind }) => kind === handoff.kind || kind === giftPlan.kind,
          );
          expect(claims).toHaveLength(expected.length);
          for (const { kind, suggestionId } of expected)
            expect(claims).toContainEqual({
              kind,
              momentKey: `${kind}:${suggestionId}`,
              hasSavedNotice: true,
            });
          // Repeated reads of a single shared briefing must not add another
          // delivery, or move the publisher's expense onto either suggestion.
          const costs = proactivePublishingCostsView([], publications);
          const deliveries = await savedPulseDeliveriesView(async () => [], ownerId, asOf, claims);
          for (const { kind } of target) {
            const label = scheduledSuggestionKinds[kind];
            const delivered = expected.some((row) => row.kind === kind);
            expect(deliveries.byKind.find((row) => row.label === label)).toEqual(
              delivered ? { label, delivered: 1, recordOnly: 0 } : undefined,
            );
            expect(costs.byKind.find((row) => row.label === label)).toEqual(
              delivered ? { label, saved: 1, shared: 1, unknown: 0 } : undefined,
            );
          }
          if (expected.length === 2) {
            expect(costs.briefing.saved).toBe(1);
            expect(
              proactivePublishingCostsView(claims, [...publications, ...publications]),
            ).toEqual(costs);
          }
        };
        const handoffVote = { suggestionId: handoff.suggestionId, verdict: 'useful' as const };
        const planVote = { suggestionId: giftPlan.suggestionId, verdict: 'not_useful' as const };
        const votes = [handoffVote, planVote];
        const reopenedVotes = async () => {
          if (!store) throw new Error('Firestore votes require a Firestore publication');
          return new FirestoreMorningSuggestionRatingRepository(store, ownerId).read(publication);
        };
        expect(await dismissals()).toEqual(initial);
        const suggest = store ? new FirestoreSuggestionDecisionRepository(store, ownerId) : null;
        const dismiss = (id: string) =>
          suggest ? suggest.decide(id, 'dismissed', now) : decideSuggestion(db, id, 'dismissed');
        setClock(new Date(+now + 60_000).toISOString());
        expect(
          await (suggest
            ? suggest.decide(giftPlan.suggestionId, 'snoozed', now)
            : snoozeSuggestionUntil(db, giftPlan.suggestionId)),
        ).toMatchObject({ ok: true });
        expect(await dismissals()).toEqual(initial);
        const rated = store
          ? initial.map((row) => ({
              ...row,
              useful: Number(row.kind === handoff.kind),
              notUseful: Number(row.kind === giftPlan.kind),
            }))
          : initial;
        if (store) {
          const ratings = new FirestoreMorningSuggestionRatingRepository(store, ownerId);
          await verifyLinkedDeliveries([handoff, giftPlan], true);
          const pending = await reopenedVotes();
          expect(pending).toHaveLength(2);
          expect(pending).toEqual(
            expect.arrayContaining(
              votes.map(({ suggestionId }) => ({ suggestionId, verdict: null })),
            ),
          );
          expect(await ratings.rate({ ...publication, ...acceptedVote })).toBeNull();
          expect(
            await new FirestoreMorningSuggestionRatingRepository(store, randomUUID()).rate({
              ...publication,
              ...handoffVote,
            }),
          ).toBeNull();
          expect(await ratings.rate({ ...publication, ...planVote, verdict: 'useful' })).toEqual({
            ...planVote,
            verdict: 'useful',
          });
          for (const vote of votes) {
            const doc = store.doc('suggestions', vote.suggestionId);
            const before = (await doc.get()).data();
            expect(before?.linkedMorningPublication).toMatchObject({
              version: 1,
              messageId: publication.messageId,
              kind: vote === planVote ? giftPlan.kind : handoff.kind,
            });
            expect(await ratings.rate({ ...publication, ...vote })).toEqual(vote);
            expect(await ratings.rate({ ...publication, ...vote })).toEqual(vote);
            expect((await doc.get()).data()).toEqual(before);
          }
          expect(await dismissals()).toEqual(rated);
        }
        for (const id of [handoff.suggestionId, giftPlan.suggestionId]) {
          expect(await dismiss(id)).toMatchObject({ ok: true });
          expect(await dismiss(id)).toMatchObject({ ok: true });
        }
        const approvedDismissals = rated.map((row) => ({ ...row, dismissed: 1 }));
        expect(await dismissals()).toEqual(approvedDismissals);
        expect(
          (await readDismissals(randomUUID(), new Date(+now + 1))).map(({ eligible }) => eligible),
        ).toEqual([0, 0]);
        const savedMessageId = again.publication.messageId;
        const hide = (hiddenAt: Date | null) =>
          store
            ? store.doc('messages', savedMessageId).update({ hiddenAt })
            : db.update(messages).set({ hiddenAt }).where(eq(messages.id, savedMessageId));
        await hide(now);
        expect((await dismissals()).map(({ eligible }) => eligible)).toEqual([0, 0]);
        if (store) {
          await verifyLinkedDeliveries([]);
          expect(await reopenedVotes()).toEqual([]);
          expect(
            await new FirestoreMorningSuggestionRatingRepository(store, ownerId).rate({
              ...publication,
              ...planVote,
            }),
          ).toBeNull();
        }
        await hide(null);
        expect(await dismissals()).toEqual(approvedDismissals);
        if (store) {
          const ratings = new FirestoreMorningSuggestionRatingRepository(store, ownerId);
          const saved = await reopenedVotes();
          expect(saved).toHaveLength(2);
          expect(saved).toEqual(expect.arrayContaining(votes));
          await verifyLinkedDeliveries([handoff, giftPlan]);
          const message = store.doc('messages', savedMessageId);
          const originalMessage = (await message.get()).data();
          if (!originalMessage) throw new Error('Missing shared briefing');
          const copyId = `briefing:${randomUUID()}`;
          const copy = store.doc('messages', copyId);
          await copy.create({ ...originalMessage, id: copyId, channelMessageId: copyId });
          try {
            await verifyLinkedDeliveries([]);
          } finally {
            await copy.delete();
          }
          // Damage to one proposal must not erase its sibling's vote or infer a new decision.
          const isolated = async (kind: typeof giftPlan.kind, missing = false) => {
            const gift = kind === giftPlan.kind;
            const rejected = gift ? planVote : handoffVote;
            expect(await reopenedVotes()).toEqual([gift ? handoffVote : planVote]);
            expect(await ratings.rate({ ...publication, ...rejected })).toBeNull();
            expect(await dismissals()).toEqual(
              approvedDismissals.map((row) =>
                row.kind === kind
                  ? {
                      kind,
                      eligible: missing ? 0 : 1,
                      dismissed: missing ? 0 : 1,
                      useful: 0,
                      notUseful: 0,
                      unverifiedRatings: missing ? 0 : 1,
                    }
                  : row,
              ),
            );
          };
          const proposal = store.doc('suggestions', giftPlan.suggestionId);
          const original = (await proposal.get()).data();
          if (!original?.linkedMorningPublication) throw new Error('Missing gift plan proof');
          const { linkedMorningPublication, ...legacy } = original;
          await proposal.set(legacy);
          try {
            await isolated(giftPlan.kind);
            await verifyLinkedDeliveries([handoff]);
            await proposal.update({
              linkedMorningPublication: {
                ...linkedMorningPublication,
                messageId: birds.publication.messageId,
              },
            });
            await isolated(giftPlan.kind);
          } finally {
            await proposal.set(original);
          }
          const parent = store.doc('pulseCardRatings', savedMessageId);
          const before = (await parent.get()).data();
          if (!before?.morningSuggestionVotes?.[handoff.suggestionId])
            throw new Error('Missing handoff vote');
          await parent.update({
            [`morningSuggestionVotes.${handoff.suggestionId}.kind`]: giftPlan.kind,
          });
          try {
            await isolated(handoff.kind);
            // Corrupt feedback cannot invalidate a saved publication.
            await verifyLinkedDeliveries([handoff, giftPlan]);
          } finally {
            await parent.set(before);
          }
          const parts = originalMessage.parts;
          if (!Array.isArray(parts)) throw new Error('Missing Morning parts');
          const gift = parts.find((part) => part.suggestionId === giftPlan.suggestionId);
          if (!gift) throw new Error('Missing saved plan');
          await message.update({ parts: [...parts, gift] });
          try {
            await isolated(giftPlan.kind, true);
            await verifyLinkedDeliveries([handoff]);
            await message.update({
              parts: parts.map((part) =>
                part === gift ? { ...gift, summary: 'Different plan' } : part,
              ),
            });
            await isolated(giftPlan.kind);
          } finally {
            await message.update({ parts });
          }
          const receipt = store.doc('maintenanceCursors', again.key);
          await receipt.update({ cursor: birds.publication.messageId });
          try {
            await isolated(giftPlan.kind, true);
          } finally {
            await receipt.update({ cursor: savedMessageId });
          }
          await setBirthday(bird.id, { ownerConfirmed: false });
          try {
            await isolated(giftPlan.kind);
            await verifyLinkedDeliveries([handoff]);
          } finally {
            await setBirthday(bird.id, { ownerConfirmed: true });
          }
          const current = await handoffs.read(ownerId);
          if (!current?.plan?.sharing) throw new Error('Missing shared driving plan');
          for (const replacement of [
            { ...current, revision: randomUUID() },
            { ...current, plan: { ...current.plan, sharing: null } },
          ]) {
            expect(await handoffs.change(current.revision, replacement)).toBe(true);
            try {
              await isolated(handoff.kind);
              await verifyLinkedDeliveries([giftPlan]);
            } finally {
              expect(await handoffs.change(replacement.revision, current)).toBe(true);
            }
          }
          expect(await reopenedVotes()).toEqual(saved);
          expect(await dismissals()).toEqual(approvedDismissals);
          // At the handoff deadline only the voting window ends. The
          // original visible publication still counts in the 24-hour report.
          const beforeDeadline = now.toISOString();
          setClock(household.evidence.deadline.toISOString());
          try {
            expect(await reopenedVotes()).toEqual([planVote]);
            await verifyLinkedDeliveries([handoff, giftPlan], true);
          } finally {
            setClock(beforeDeadline);
          }
        }
        console.log(
          'H3_SCHEDULED_SUGGESTION_DISMISSALS',
          driver,
          savedMessageId,
          handoff.suggestionId,
          giftPlan.suggestionId,
        );
        expect(phone).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(phone.mock.calls)).toContain('1 security notice');
        expect(JSON.stringify(phone.mock.calls)).not.toMatch(/gift|bird guide|Robin Fixture/u);
        expect(JSON.stringify(draft.mock.calls)).not.toMatch(
          /gift|bird guide|Robin Fixture|birdwatching/u,
        );
        await editor.forgetMemory(birdNote);
        const afterForget = await getChatConversationView(chat, again.publication.conversationId, {
          now,
        });
        expect(JSON.stringify(afterForget?.messages)).not.toContain('A pocket bird guide');
        expect(
          (await dismissals()).find(({ kind }) => kind === 'household-handoff')?.dismissed,
        ).toBe(1);
        const withdrawn = await fire('2032-12-21');
        const changed = await plan('2032-12-21', household.revision);
        let revoked = false;
        const withdrawnResult = await run(withdrawn, undefined, {
          householdAgendaReader: async () => ({
            householdCalendarSelection: true,
            complete: true,
            events: changed.events,
          }),
          householdHandoffReader: async () => ({
            ...changed.evidence,
            isPublicationCurrent: async () => {
              revoked = await handoffs.change(changed.revision, {
                agentId: ownerId,
                revision: randomUUID(),
                plan: null,
              });
              return true;
            },
          }),
        });
        expect(revoked).toBe(true);
        if (store) expect(producedProposals(withdrawnResult.morningStackActivity)).toEqual([]);
        const afterWithdrawal = store
          ? await readFirestoreSavedBriefing(store, ownerId, withdrawn.id)
          : await readPostgresSavedBriefing(db, ownerId, withdrawn.id);
        if (afterWithdrawal) {
          const [row] =
            (await chat.listMessagesByIds(ownerId, afterWithdrawal.conversationId, [
              afterWithdrawal.messageId,
            ])) ?? [];
          expect(scheduledSuggestionTargets(row?.parts, withdrawn.id, ownerId)).toEqual([]);
        }
        const afterWindow = await readDismissals(ownerId, new Date(+now + 120_000));
        expect(afterWindow.map(({ eligible, dismissed }) => [eligible, dismissed])).toEqual([
          [0, 0],
          [0, 0],
        ]);
        console.log(
          'D6_GIFT_READBACK',
          JSON.stringify({
            driver,
            artSaved,
            birds,
            again,
            orderMessage,
            optOut: { taskId: optedOutTask.id, publication: withheld, consumed: optedOutReceipt },
            corrections: { omittedAfterEdit: true, omittedAfterForget: true },
            phoneCalls: phone.mock.calls,
            modelCalls: draft.mock.calls.length,
          }),
        );
      } finally {
        vi.unstubAllEnvs();
        resetConfigForTest();
        vi.useRealTimers();
        if (store) await disposeStore(store);
        await sql?.close();
      }
    },
    120_000,
  );
}
