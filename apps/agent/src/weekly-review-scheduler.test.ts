import { createHash, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dismissPulseCard, pulseCardRating } from '@assistant/application/chat';
import { pulseCardRatingsView } from '@assistant/application/proactive-health';
import {
  proactivePublishingCostsView,
  savedPulseDeliveriesView,
} from '@assistant/application/tasks';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { type BriefingCalendarReader, executeTask, getAgent } from '@assistant/core';
import type { CareWeekRequest } from '@assistant/core/proactive/care-coverage';
import {
  agents,
  contacts,
  createPostgresApplicationChatPersistence,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  maintenanceCursors,
  occasions,
  schedules,
  tasks,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  firestoreBriefingCostPublications,
  firestoreBriefingPublicationEvidence,
  firestorePulseCardRatings,
  firestoreSavedPulseDeliveryClaims,
} from '@assistant/firestore';
import { installModules } from '@assistant/modules';
import {
  embeddingModelId,
  savedScheduledPublicationClaims,
  WEEKLY_REVIEW_SCHEDULE,
  weeklyLogisticsRows,
} from '@assistant/persistence';
import { ToolRegistry } from '@assistant/tools/registry';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import type { BriefingCard } from '../../../packages/core/src/workflow/briefing-card.js';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';
import type { AgentDeps } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { runFirestoreSweep } from './firestore-sweep.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { runPostgresSweep } from './postgres-sweep.js';
import { weeklyReviewJob } from './weekly-review-job.js';

const space = { provider: 'synthetic', model: 'weekly-review', dimensions: 1536, revision: '1' };
const timeZone = 'America/Los_Angeles';
const ownerEmail = 'owner@example.test';

function forbidden<T>(name: string): T {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(`Unexpected ${name} access`);
      },
    },
  ) as T;
}

describe('E3 scheduled weekly review', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `saves once, suppresses unchanged findings, and recovers by civil week on ${driver}`,
      async () => {
        let now = new Date('2026-02-28T20:00:00Z');
        const clock = () => now;
        const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
        const store = driver === 'firestore' ? emulatorStore(clock) : undefined;
        const db = sql?.db ?? forbidden<Db>('PostgreSQL');
        try {
          const agentId = sql ? (await getAgent(db)).id : randomUUID();
          if (store) {
            await store
              .doc('agents', agentId)
              .set({ id: agentId, name: 'Synthetic owner', email: ownerEmail, timezone: timeZone });
            await seedBudget(store);
            await store
              .doc('modelRoles', 'embed')
              .set({ role: 'embed', primaryModel: embeddingModelId(space) });
          } else {
            await db.update(agents).set({ timezone: timeZone }).where(eq(agents.id, agentId));
            await db.update(schedules).set({ enabled: false });
            await db
              .update(schedules)
              .set({ enabled: true, nextRunAt: null })
              .where(eq(schedules.name, WEEKLY_REVIEW_SCHEDULE.name));
          }
          const saveBirthday = async (
            name: string,
            ownerConfirmed: boolean,
            day = 12,
            month = 3,
          ) => {
            const contact = { id: randomUUID(), name };
            const occasion = {
              id: randomUUID(),
              contactId: contact.id,
              agentId,
              kind: 'birthday',
              month,
              day,
              recurrence: 'annual',
              shippingLeadDays: 7,
              ownerConfirmed,
              quarantined: false,
              deceased: false,
            };
            if (store) {
              await store.doc('contacts', contact.id).set(contact);
              await store.doc('occasions', occasion.id).set(occasion);
            } else {
              await db.insert(contacts).values(contact);
              await db.insert(occasions).values(occasion);
            }
            return occasion.id;
          };
          const birthdayId = await saveBirthday('Confirmed birthday fixture', true);
          const unconfirmedId = await saveBirthday('Unconfirmed birthday fixture', false);
          const birthdayReceiptName = (id: string, occurrence = '2026-03-12') => {
            const key = createHash('sha256')
              .update(JSON.stringify(['weekly-birthday-ship', id, occurrence]))
              .digest('hex');
            return `weekly-birthday-ship:${agentId}:${key}`;
          };
          const birthdayReceipt = async (id: string, occurrence?: string) => {
            const name = birthdayReceiptName(id, occurrence);
            return store
              ? (await store.doc('maintenanceCursors', name).get()).get('cursor')
              : (
                  await db
                    .select()
                    .from(maintenanceCursors)
                    .where(eq(maintenanceCursors.name, name))
                )[0]?.cursor;
          };
          const overflowBirthdays: string[] = [];
          let withdrawnBirthday: string | undefined;
          if (store) {
            for (let index = 0; index < 6; index++) {
              overflowBirthdays.push(await saveBirthday(`Synthetic shipping ${index}`, true, 13));
            }
            withdrawnBirthday = await saveBirthday('Withdrawn shipping fixture', true);
            const receivedBirthday = await saveBirthday('Previously saved shipping fixture', true);
            const name = birthdayReceiptName(receivedBirthday);
            await store
              .doc('maintenanceCursors', name)
              .create({ name, cursor: randomUUID(), updatedAt: now });
          }
          resetConfigForTest();
          const config = loadConfig({
            PERSISTENCE_DRIVER: driver,
            FIRESTORE_AGENT_ID: agentId,
            FIRESTORE_EMBEDDING_SPACE: JSON.stringify(space),
            ASSISTANT_MODULES: '',
          });
          const persistence = store
            ? createFirestoreExecutionPersistence(store, agentId, space)
            : createPostgresExecutionPersistence(db);
          const repository = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          const registry = new ToolRegistry();
          const router = {
            embed: async (texts: string[]) =>
              texts.map(() => Array.from({ length: 1536 }, () => 1)),
            embeddingSpace: async () => space,
          } as unknown as AgentDeps['router'];
          const workspace = forbidden<AgentDeps['workspace']>('workspace');
          const notify = vi.fn(async () => {
            throw new Error('Unexpected outward notification');
          });
          const deps: AgentDeps = {
            config,
            db,
            persistence,
            firestoreStore: store,
            registry,
            router,
            workspace,
            dispatcher: forbidden('tool dispatcher'),
            modules: installModules([], {
              config,
              db,
              registry,
              router,
              persistence,
              workspace,
              workspacePrefix: 'test',
              workspaceRoot: '/tmp/test',
              repoRoot: '/tmp/test',
            }),
            outOfBandNotifier: { notifyOwner: notify, notifyApprovals: notify },
          };
          vi.useFakeTimers({ toFake: ['Date'] });
          const executor = executorDeps(deps, clock);
          const tick = async (at: string) => {
            now = new Date(at);
            vi.setSystemTime(now);
            // Frozen dates omit the intervening maintenance ticks.
            const heartbeat = 'scheduler-sweep-heartbeat-v1';
            if (store) {
              await store.doc('maintenanceCursors', heartbeat).delete();
              const report = await runFirestoreSweep(deps, { clock });
              if (!report.ready) throw new Error(report.error);
              return report.report.schedulesFired;
            }
            await db.delete(maintenanceCursors).where(eq(maintenanceCursors.name, heartbeat));
            const report = await runPostgresSweep(deps, { clock });
            expect(report.failedSteps).toEqual([]);
            return report.schedulesFired;
          };
          const nextDue = async () =>
            (
              await repository.getByName(agentId, WEEKLY_REVIEW_SCHEDULE.name)
            )?.nextRunAt?.toISOString();
          const openChat = () =>
            store
              ? new FirestoreApplicationChatPersistence(store, agentId)
              : createPostgresApplicationChatPersistence(db);
          const saved = async () => {
            const chat = openChat();
            const { conversations } = await chat.listConversations(agentId, { archived: false });
            const pages = await Promise.all(
              conversations.map(({ id }) => chat.listMessages(agentId, id)),
            );
            return pages
              .flatMap((page) => page?.messages ?? [])
              .filter(({ text }) => text?.startsWith('Weekly review ·'));
          };
          async function reopen({
            id,
            conversationId,
            taskId,
            text,
            parts,
            createdAt,
          }: Awaited<ReturnType<typeof saved>>[number]) {
            expect(await openChat().listMessagesByIds(agentId, conversationId, [id])).toMatchObject(
              [{ id, conversationId, taskId, text, parts, createdAt }],
            );
          }
          const key = `weekly-review-v1:${agentId}`;
          const readDecision = async () => {
            const cursor = store
              ? (await store.doc('maintenanceCursors', key).get()).get('cursor')
              : (
                  await db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, key))
                )[0]?.cursor;
            if (typeof cursor !== 'string') throw new Error('Missing weekly decision');
            return JSON.parse(cursor);
          };
          async function findOccurrence(dueAt: string) {
            const row = await repository.getByName(agentId, WEEKLY_REVIEW_SCHEDULE.name);
            if (!row) throw new Error('Missing weekly schedule');
            const externalEventId = `schedule:${row.id}:${new Date(dueAt).toISOString()}`;
            const matches = store
              ? (
                  await store
                    .collection('tasks')
                    .where('externalEventId', '==', externalEventId)
                    .get()
                ).docs.map((doc) => ({ id: doc.get('id') as string }))
              : await db
                  .select({ id: tasks.id })
                  .from(tasks)
                  .where(eq(tasks.externalEventId, externalEventId));
            return { externalEventId, matches };
          }
          async function taskFor(at: string, dueAt = at) {
            expect(await tick(at)).toBeGreaterThan(0);
            const { externalEventId, matches } = await findOccurrence(dueAt);
            expect(matches).toHaveLength(1);
            const id = matches[0]?.id;
            if (!id) throw new Error('Expected one scheduled task');
            const task = await persistence.executionContext.getTask(agentId, id);
            if (!task) throw new Error('Expected task readback');
            expect(task).toMatchObject({ externalEventId, status: 'pending' });
            return task;
          }

          // One overlap spans the next review window. Its title later changes,
          // without changing either event identity or the affected interval.
          const overlap = [
            {
              summary: 'Camp pickup plan',
              start: '2026-03-08T20:00:00Z',
              end: '2026-03-09T20:00:00Z',
              calendar: 'Family',
              allDay: false,
              calendarId: 'family',
              eventId: 'pickup',
              blocksTime: true,
              status: 'confirmed',
              calendarPurpose: 'commitments',
            },
            {
              summary: 'School travel',
              start: '2026-03-08T21:00:00Z',
              end: '2026-03-09T21:00:00Z',
              calendar: 'Family',
              allDay: false,
              calendarId: 'family',
              eventId: 'school',
              blocksTime: true,
              status: 'confirmed',
              calendarPurpose: 'commitments',
            },
          ] as const;
          const calendar: BriefingCalendarReader = async () => {
            if (store && withdrawnBirthday) {
              await store.doc('occasions', withdrawnBirthday).update({ ownerConfirmed: false });
            }
            return { events: [...overlap], complete: false };
          };
          await tick('2026-02-28T20:00:00Z');
          await tick('2026-03-02T01:59:00Z');
          expect((await findOccurrence('2026-03-02T02:00:00Z')).matches).toEqual([]);
          expect(await nextDue()).toBe('2026-03-02T02:00:00.000Z');
          const first = await taskFor('2026-03-02T02:00:00Z');
          const run = (task: typeof first) => weeklyReviewJob(deps, task, clock, calendar);
          expect(
            await Promise.all([
              executeTask({ ...executor, weeklyReviewJob: run }, first.id, first.queueGeneration),
              run(first),
            ]),
          ).toEqual([
            expect.objectContaining({ outcome: 'done', detail: 'Weekly review saved' }),
            { done: true, summary: 'Weekly review saved' },
          ]);
          const initial = await saved();
          expect(initial).toHaveLength(1);
          const [initialMessage] = initial;
          if (!initialMessage) throw new Error('Missing saved Sunday card');
          await reopen(initialMessage);
          expect(await readDecision()).toMatchObject({
            week: '2026-03-02',
            messageId: initialMessage.id,
          });
          expect(initial[0]?.parts).toContainEqual(
            expect.objectContaining({
              type: 'data-card',
              data: expect.objectContaining({
                review: 'weekly',
                date: '2026-03-02 to 2026-03-08',
                lead: 'Some calendars could not be checked.',
                sections: [
                  expect.objectContaining({
                    items: [
                      expect.objectContaining({
                        title: 'Camp pickup plan overlaps School travel',
                      }),
                    ],
                  }),
                  expect.objectContaining({
                    title: 'Birthday shipping',
                    items: expect.arrayContaining([
                      expect.objectContaining({
                        title: 'Ship by March 5 · Confirmed birthday fixture’s birthday',
                        source: expect.objectContaining({
                          kind: 'gift-ship-by',
                          occasionId: birthdayId,
                          occurrence: '2026-03-12',
                          due: '2026-03-05',
                        }),
                      }),
                    ]),
                  }),
                ],
              }),
            }),
          );
          expect(await run(first)).toMatchObject({ summary: 'Weekly review saved' });
          expect(await executeTask(executor, first.id, first.queueGeneration)).toMatchObject({
            outcome: 'not_claimable',
          });
          await reopen(initialMessage);
          expect((await saved()).map(({ id }) => id)).toEqual(initial.map(({ id }) => id));
          expect(await birthdayReceipt(birthdayId)).toBe(initialMessage.id);
          if (store) {
            const read = async () => {
              const asOf = new Date(+now + 1);
              const { publications, weeklyBirthdayShippingCandidates, weeklyConflictCandidates } =
                await firestoreBriefingPublicationEvidence(store, true)(agentId, asOf);
              const claims = await firestoreSavedPulseDeliveryClaims(store)(agentId, asOf);
              return {
                deliveries: (
                  await savedPulseDeliveriesView(
                    async () => [...claims, ...savedScheduledPublicationClaims(publications)],
                    agentId,
                    asOf,
                  )
                ).byKind,
                costs: proactivePublishingCostsView(claims, publications),
                weeklyBirthdayShippingCandidates,
                weeklyConflictCandidates,
              };
            };
            const verified = await read();
            expect(verified.weeklyBirthdayShippingCandidates).toEqual({
              produced: 7,
              capacityHeld: 1,
            });
            if (!withdrawnBirthday) throw new Error('Missing withdrawn shipping fixture');
            expect(await birthdayReceipt(withdrawnBirthday)).toBeUndefined();
            const overflowReceipts = await Promise.all(
              overflowBirthdays.map((id) => birthdayReceipt(id, '2026-03-13')),
            );
            expect(overflowReceipts.filter((value) => value === initialMessage.id)).toHaveLength(5);
            expect(overflowReceipts.filter((value) => value === undefined)).toHaveLength(1);
            expect(verified.deliveries).toContainEqual({
              label: 'Birthday shipping leads',
              delivered: 6,
              recordOnly: 0,
            });
            expect(verified.costs.byKind).toContainEqual({
              label: 'Birthday shipping leads',
              saved: 6,
              shared: 6,
              unknown: 0,
            });
            expect(verified.costs.sharedWithoutDispatch).toContainEqual({
              label: 'Birthday shipping leads',
              covered: 6,
              saved: 6,
            });
            expect(verified.costs.weeklyReviews).toMatchObject({
              saved: 1,
              known: 1,
              provenZero: 1,
            });
            const canonical = store.doc('messages', initialMessage.id);
            const original = (await canonical.get()).data();
            const originalParts = original?.parts;
            if (!Array.isArray(originalParts)) throw new Error('Missing saved publication parts');
            const label = 'Weekly calendar conflicts';
            expect(verified.weeklyConflictCandidates).toEqual({ produced: 1, capacityHeld: 0 });
            expect(verified.deliveries).toContainEqual({ label, delivered: 1, recordOnly: 0 });
            expect(verified.costs.byKind).toContainEqual({
              label,
              saved: 1,
              shared: 1,
              unknown: 0,
            });
            expect(verified.costs.sharedWithoutDispatch).toContainEqual({
              label,
              covered: 1,
              saved: 1,
            });
            const conflicts = (
              await store.collection('proactiveMoments').where('agentId', '==', agentId).get()
            ).docs.filter((row) => row.get('kind') === 'weekly-calendar-conflict');
            // Reporting must not reduce the owner's available Pulse alerts.
            expect(conflicts).toHaveLength(0);
            const decisionRef = store.doc('maintenanceCursors', `weekly-review-v1:${agentId}`);
            const decision = (await decisionRef.get()).get('cursor');
            const parsed = JSON.parse(decision);
            expect(parsed.conflictCounts).toEqual({
              produced: 1,
              section: expect.stringMatching(/^[a-f0-9]{64}$/),
              keys: [expect.stringMatching(/^weekly-calendar-conflict:[a-f0-9]{64}$/)],
            });
            try {
              await decisionRef.update({
                cursor: JSON.stringify({
                  ...parsed,
                  conflictCounts: { ...parsed.conflictCounts, produced: 2 },
                }),
              });
              expect((await read()).weeklyConflictCandidates).toBeNull();
              await decisionRef.update({
                cursor: JSON.stringify({ ...parsed, messageId: randomUUID() }),
              });
              const wrong = await read();
              expect(wrong.weeklyConflictCandidates).toBeNull();
              expect(wrong.deliveries.map((row) => row.label)).not.toContain(label);
              expect(wrong.costs.sharedWithoutDispatch.map((row) => row.label)).not.toContain(
                label,
              );
              await decisionRef.update({ cursor: decision });
              for (const override of [
                undefined,
                { messageId: initialMessage.id, produced: 1, indices: [1] },
                { messageId: initialMessage.id, produced: 1, indices: [0, 0] },
                { messageId: initialMessage.id, produced: 2, indices: [0] },
                { messageId: randomUUID(), produced: 1, indices: [0] },
              ]) {
                await canonical.update({
                  parts: originalParts.map((part) => {
                    if (part.type !== 'data-weekly-review-publication') return part;
                    const data = { ...part.data };
                    if (override) data.conflictCandidates = override;
                    else delete data.conflictCandidates;
                    return { ...part, data };
                  }),
                });
                const invalid = await read();
                expect(invalid.weeklyConflictCandidates).toBeNull();
                expect(invalid.weeklyBirthdayShippingCandidates).toEqual(
                  verified.weeklyBirthdayShippingCandidates,
                );
              }
              await canonical.update({
                parts: originalParts.map((part) =>
                  part.type !== 'data-card'
                    ? part
                    : {
                        ...part,
                        data: {
                          ...part.data,
                          sections: part.data.sections.map((section: { title: string }) =>
                            section.title === 'Week-ahead logistics'
                              ? {
                                  ...section,
                                  items: [{ title: 'Different overlap', detail: 'Changed' }],
                                }
                              : section,
                          ),
                        },
                      },
                ),
              });
              const edited = await read();
              expect(edited.weeklyConflictCandidates).toBeNull();
              expect(edited.deliveries.map((row) => row.label)).not.toContain(label);
            } finally {
              await canonical.update({ parts: originalParts });
              await decisionRef.update({ cursor: decision });
            }
            expect(await read()).toEqual(verified);
            const shippingKeys = weeklyLogisticsRows(originalParts, first.id).filter(
              ({ kind }) => kind === 'weekly-birthday-shipping',
            );
            const [firstRow, secondRow] = shippingKeys;
            if (!firstRow || !secondRow) throw new Error('Missing saved birthday shipping rows');
            const rating = new FirestorePulseCardRatingRepository(store);
            const chat = new FirestoreApplicationChatPersistence(store, agentId);
            const target = {
              conversationId: initialMessage.conversationId,
              messageId: initialMessage.id,
              cardId: firstRow.momentKey,
            };
            const secondTarget = { ...target, cardId: secondRow.momentKey };
            const useful = {
              verdict: 'useful',
              operationId: randomUUID(),
              expectedRevision: 0,
            } as const;
            const dismissId = randomUUID();
            const savedVote = await pulseCardRating(chat, rating, target, useful);
            expect(savedVote).toMatchObject({ receipt: { verdict: 'useful', revision: 1 } });
            expect(await pulseCardRating(chat, rating, target, useful)).toEqual(savedVote);
            const dismissed = await dismissPulseCard(chat, rating, secondTarget, dismissId);
            expect(dismissed).toMatchObject({ operationId: dismissId });
            expect(await dismissPulseCard(chat, rating, secondTarget, dismissId)).toEqual(
              dismissed,
            );
            expect(await pulseCardRating(chat, rating, secondTarget)).toMatchObject({
              receipt: { verdict: null, revision: 0 },
              dismissal: dismissed,
            });
            expect(await pulseCardRating(chat, rating, target)).toEqual(savedVote);
            expect(await rating.rating({ ...target, agentId: randomUUID() }, useful)).toBeNull();
            expect(
              await rating.dismiss({ ...secondTarget, agentId: randomUUID() }, dismissId),
            ).toBeNull();
            const feedback = await pulseCardRatingsView(
              firestorePulseCardRatings(store),
              agentId,
              new Date(+now + 1),
            );
            expect(feedback).toContainEqual({
              label: 'Birthday shipping leads',
              eligible: 6,
              rated: 1,
              useful: 1,
              dismissed: 1,
            });
            const schedule = await repository.getByName(agentId, WEEKLY_REVIEW_SCHEDULE.name);
            if (!schedule?.enabled) throw new Error('Expected enabled Weekly Review');
            const scheduleRef = store.doc('schedules', schedule.id);
            await scheduleRef.update({ enabled: false });
            try {
              expect(await pulseCardRating(chat, rating, target)).toBeNull();
              expect(await pulseCardRating(chat, rating, secondTarget, useful)).toBeNull();
              expect(await dismissPulseCard(chat, rating, target, randomUUID())).toBeNull();
              const paused = await pulseCardRatingsView(
                firestorePulseCardRatings(store),
                agentId,
                new Date(+now + 1),
              );
              expect(paused).not.toBeNull();
              expect(paused?.some((row) => row.label === 'Birthday shipping leads')).toBe(false);
            } finally {
              await scheduleRef.update({ enabled: true });
            }
            expect(await pulseCardRating(chat, rating, target)).toEqual(savedVote);
            const sourceRef = store.doc('occasions', birthdayId);
            const priorSource = (await sourceRef.get()).data();
            if (!priorSource) throw new Error('Missing saved birthday source');
            try {
              await sourceRef.update({ ownerConfirmed: false, updatedAt: new Date(+now + 1) });
              expect(await pulseCardRating(chat, rating, target, useful)).toBeNull();
              expect(await dismissPulseCard(chat, rating, target, randomUUID())).toBeNull();
              expect(
                await pulseCardRatingsView(
                  firestorePulseCardRatings(store),
                  agentId,
                  new Date(+now + 1),
                ),
              ).toContainEqual({
                label: 'Birthday shipping leads',
                eligible: 5,
                rated: 0,
                useful: 0,
                dismissed: 1,
              });
              await sourceRef.update({ ownerConfirmed: true });
              expect(await pulseCardRating(chat, rating, target)).toBeNull();
            } finally {
              await sourceRef.set(priorSource);
            }
            expect(await pulseCardRating(chat, rating, target)).toEqual(savedVote);
            await canonical.update({
              parts: originalParts.map((part) =>
                part.type === 'data-weekly-review-publication'
                  ? {
                      ...part,
                      data: {
                        ...part.data,
                        birthdayShippingCandidates: { messageId: initialMessage.id, produced: 5 },
                      },
                    }
                  : part,
              ),
            });
            try {
              const malformed = await read();
              expect(malformed.weeklyBirthdayShippingCandidates).toBeNull();
              expect(malformed.deliveries).toEqual(verified.deliveries);
            } finally {
              await canonical.update({ parts: originalParts });
            }
            const copyId = randomUUID();
            const copy = store.doc('messages', copyId);
            await copy.create({ ...original, id: copyId });
            const ambiguous = await read();
            expect(ambiguous.weeklyBirthdayShippingCandidates).toBeNull();
            expect(ambiguous.weeklyConflictCandidates).toBeNull();
            expect(ambiguous.deliveries).toEqual(verified.deliveries);
            expect(ambiguous.costs.byKind).toContainEqual({
              label: 'Birthday shipping leads',
              saved: 6,
              shared: 0,
              unknown: 6,
            });
            const bindingRef = store.doc('pulseCardRatings', initialMessage.id);
            const binding = (await bindingRef.get()).data();
            if (!binding) throw new Error('Missing saved birthday shipping binding');
            await bindingRef.delete();
            try {
              expect(await pulseCardRating(chat, rating, target, useful)).toBeNull();
              expect(await dismissPulseCard(chat, rating, target, randomUUID())).toBeNull();
              expect((await bindingRef.get()).exists).toBe(false);
            } finally {
              await bindingRef.create(binding);
            }
            const copiedBinding = store.doc('pulseCardRatings', copyId);
            await copiedBinding.create({ ...binding, messageId: copyId });
            try {
              expect(
                await pulseCardRating(chat, rating, { ...target, messageId: copyId }, useful),
              ).toBeNull();
              expect(
                await dismissPulseCard(
                  chat,
                  rating,
                  { ...target, messageId: copyId },
                  randomUUID(),
                ),
              ).toBeNull();
              const changedParts = (
                initialMessage.parts as { type: string; data?: BriefingCard }[]
              ).map((part) => {
                if (part.type !== 'data-card' || part.data?.kind !== 'briefing') return part;
                return {
                  ...part,
                  data: {
                    ...part.data,
                    sections: part.data.sections.map((section) =>
                      section.title === 'Birthday shipping' && 'items' in section
                        ? {
                            ...section,
                            items: section.items.map((row) => ({
                              ...row,
                              title: 'Changed synthetic row',
                            })),
                          }
                        : section,
                    ),
                  },
                };
              });
              await canonical.update({ parts: changedParts });
              expect(
                (await read()).costs.sharedWithoutDispatch.map((row) => row.label),
              ).not.toContain('Birthday shipping leads');
              expect(await pulseCardRating(chat, rating, target, useful)).toBeNull();
              expect((await read()).weeklyBirthdayShippingCandidates).toBeNull();
              expect((await read()).deliveries).toContainEqual({
                label: 'Birthday shipping leads',
                delivered: 0,
                recordOnly: 6,
              });
              await canonical.update({ parts: originalParts, hiddenAt: now });
              expect((await read()).weeklyConflictCandidates).toBeNull();
              expect(
                (await read()).costs.sharedWithoutDispatch.map((row) => row.label),
              ).not.toContain('Birthday shipping leads');
              expect(await pulseCardRating(chat, rating, target, useful)).toBeNull();
              expect(await dismissPulseCard(chat, rating, target, randomUUID())).toBeNull();
              expect((await read()).weeklyBirthdayShippingCandidates).toBeNull();
              expect((await read()).deliveries).toContainEqual({
                label: 'Birthday shipping leads',
                delivered: 0,
                recordOnly: 6,
              });
            } finally {
              await canonical.update({ parts: original?.parts, hiddenAt: null });
              await copy.delete();
              await copiedBinding.delete();
            }
            expect(await read()).toEqual(verified);
            const receipts = (
              await store.collection('proactiveMoments').where('agentId', '==', agentId).get()
            ).docs.filter((row) => row.get('kind') === 'weekly-birthday-shipping');
            expect(receipts).toHaveLength(6);
            const witness = receipts[0];
            if (!witness) throw new Error('Missing birthday shipping receipt');
            await witness.ref.delete();
            try {
              const legacy = await read();
              expect(legacy.weeklyBirthdayShippingCandidates).toBeNull();
              expect(legacy.deliveries).toContainEqual({
                label: 'Birthday shipping leads',
                delivered: 5,
                recordOnly: 0,
              });
            } finally {
              await witness.ref.set(witness.data());
            }

            expect(
              await firestoreBriefingCostPublications(store)(randomUUID(), new Date(+now + 1)),
            ).toEqual([]);
            const output = process.env.H3_WEEKLY_LOGISTICS_EVIDENCE;
            if (output)
              await writeFile(
                join(output, 'birthday-shipping.json'),
                JSON.stringify(
                  {
                    messageId: initialMessage.id,
                    metrics: verified,
                    feedback,
                  },
                  null,
                  2,
                ),
              );
          }

          expect(await birthdayReceipt(unconfirmedId)).toBeUndefined();

          // Sunday 18:00 moves an hour in UTC as daylight saving starts.
          expect(await nextDue()).toBe('2026-03-09T01:00:00.000Z');
          const quiet = await taskFor('2026-03-09T01:00:00Z');
          const routine: BriefingCalendarReader = vi.fn(async () => ({
            complete: true,
            events: [{ ...overlap[0], summary: 'Pickup plan, confirmed' }, overlap[1]],
          }));
          const runQuiet = (task: typeof quiet) => weeklyReviewJob(deps, task, clock, routine);
          expect(
            await executeTask(
              { ...executor, weeklyReviewJob: runQuiet },
              quiet.id,
              quiet.queueGeneration,
            ),
          ).toMatchObject({
            outcome: 'done',
            detail: 'Weekly review quiet',
          });
          expect(await runQuiet(quiet)).toMatchObject({ summary: 'Weekly review quiet' });
          expect(routine).toHaveBeenCalledTimes(1);
          expect(await readDecision()).toMatchObject({ week: '2026-03-09', messageId: null });
          expect(await saved()).toHaveLength(1);

          // Skip two stored Sundays. Monday 08:30 recovers the intended Monday.
          const late = await taskFor('2026-03-30T15:30:00Z', '2026-03-30T01:00:00Z');
          const recoveryBirthday = store
            ? await saveBirthday('Recovered shipping fixture', true, 9, 4)
            : null;
          expect((await findOccurrence('2026-03-16T01:00:00Z')).matches).toEqual([]);
          const readPlan = vi.fn(async ({ weekStart }: CareWeekRequest) => {
            const day = weekStart === '2026-03-30' ? '2026-03-31' : '2026-04-14';
            return {
              revision: `synthetic-school:${weekStart}`,
              expiresAt: new Date(+now + 30 * 60_000),
              children: [
                {
                  id: 'child-demo',
                  label: 'Child A',
                  timeZone,
                  school: 'google:school-demo',
                  days: { [day]: { start: `${day}T15:00:00Z`, end: `${day}T22:00:00Z` } },
                  schoolOverrides: {
                    [day]: { kind: 'early-dismissal' as const, pickupAt: `${day}T19:30:00Z` },
                  },
                },
              ],
            };
          });
          const grants = {
            revision: 'selected-school',
            sources: { 'google:school-demo': 'school' as const },
          };
          const readGrants = vi.fn(
            async (): Promise<
              import('@assistant/core/proactive/care-coverage').CareCoverageGrants
            > => grants,
          );
          const careExecutor = executorDeps(
            {
              ...deps,
              careCoverageSources: { readPlan, readGrants, readAvailability: async () => null },
            },
            clock,
          );
          // Withdraw the permission after C7 assesses the initial evidence.
          readGrants
            .mockResolvedValueOnce(grants)
            .mockResolvedValueOnce(grants)
            .mockResolvedValueOnce({ revision: 'withdrawn', sources: {} });
          expect(await careExecutor.weeklyReviewJob?.(late)).toMatchObject({
            done: false,
            summary: 'Weekly review waiting for source coverage',
          });
          expect(await saved()).toHaveLength(1);
          expect(await executeTask(careExecutor, late.id, late.queueGeneration)).toMatchObject({
            outcome: 'done',
            detail: 'Weekly review saved',
          });
          expect(readPlan).toHaveBeenCalledWith({
            ownerId: agentId,
            weekStart: '2026-03-30',
            timeZone,
            now,
          });
          const recovered = (await saved()).find(({ text }) =>
            text?.startsWith('Weekly review · 2026-03-30'),
          );
          expect(recovered?.text).toContain(
            'Child A · Early pickup. Tue, Mar 31, 12:30 PM. Care after pickup is unverified.',
          );
          if (!recovered) throw new Error('Missing recovered card');
          await reopen(recovered);
          const decision = await readDecision();
          expect(decision).toMatchObject({ week: '2026-03-30', messageId: recovered.id });
          if (store && recoveryBirthday) {
            const readRecoveredShipping = async () =>
              (await firestoreBriefingPublicationEvidence(store, true)(agentId, new Date(+now + 1)))
                .weeklyBirthdayShippingCandidates;
            expect(await birthdayReceipt(recoveryBirthday, '2026-04-09')).toBe(recovered.id);
            expect(await readRecoveredShipping()).toEqual({ produced: 1, capacityHeld: 0 });
            expect(await careExecutor.weeklyReviewJob?.(late)).toMatchObject({
              done: true,
              summary: 'Weekly review saved',
            });
            expect(await readRecoveredShipping()).toEqual({ produced: 1, capacityHeld: 0 });
          }
          const proofDirectory = process.env.ASSISTANT_SCHEMA152_PRODUCT_PROOF_DIR;
          if (proofDirectory) {
            await writeFile(
              join(proofDirectory, `catch-up-${driver}-readback.json`),
              JSON.stringify(
                {
                  executedAt: now.toISOString(),
                  occurrence: late.externalEventId,
                  recovered,
                  decision,
                },
                null,
                2,
              ),
              { mode: 0o600 },
            );
          }
          expect(await nextDue()).toBe('2026-04-06T01:00:00.000Z');
          await tick('2026-04-06T16:00:00Z');
          expect((await findOccurrence('2026-04-06T01:00:00Z')).matches).toEqual([]);
          expect(await nextDue()).toBe('2026-04-13T01:00:00.000Z');
          expect(await saved()).toHaveLength(2);

          // Exercise the normally composed care reader on an on-time Sunday.
          const sunday = await taskFor('2026-04-13T01:00:00Z');
          expect(await executeTask(careExecutor, sunday.id, sunday.queueGeneration)).toMatchObject({
            outcome: 'done',
            detail: 'Weekly review saved',
          });
          const onTime = (await saved()).find(({ taskId }) => taskId === sunday.id);
          if (!onTime) throw new Error('Missing on-time Sunday card');
          expect(onTime.text).toContain('Child A · Early pickup. Tue, Apr 14, 12:30 PM.');
          await reopen(onTime);
          const onTimeDecision = await readDecision();
          expect(onTimeDecision).toMatchObject({ week: '2026-04-13', messageId: onTime.id });
          await tick('2026-04-13T01:00:00Z');
          expect((await findOccurrence('2026-04-13T01:00:00Z')).matches).toHaveLength(1);
          expect(await executeTask(careExecutor, sunday.id, sunday.queueGeneration)).toMatchObject({
            outcome: 'not_claimable',
          });
          await reopen(onTime);
          expect(await saved()).toHaveLength(3);
          if (proofDirectory) {
            await writeFile(
              join(proofDirectory, `sunday-${driver}-readback.json`),
              JSON.stringify(
                {
                  occurrence: sunday.externalEventId,
                  taskId: sunday.id,
                  queueGeneration: sunday.queueGeneration,
                  messageId: onTime.id,
                  decision: onTimeDecision,
                },
                null,
                2,
              ),
              { mode: 0o600 },
            );
          }
          expect(notify).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
          resetConfigForTest();
          await Promise.all([sql?.close(), store && disposeStore(store)]);
        }
      },
      120_000,
    );
  }
});
