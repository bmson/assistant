import { createHash, randomUUID } from 'node:crypto';
import { dismissPulseCard, pulseCardRating } from '@assistant/application/chat';
import { pulseCardRatingsView } from '@assistant/application/proactive-health';
import { proactivePublishingCostsView } from '@assistant/application/tasks';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { runBriefing } from '@assistant/core';
import { maybeFireWakeBrief, runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  commitmentDigestMentions,
  contacts,
  createPostgresExecutionPersistence,
  createPostgresFamilyOccasionWriter,
  createPostgresScheduleRepository,
  type Db,
  maintenanceCursors,
  messages,
  occasions,
  schedules,
  tasks,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreProfileOccasionCommandRepository,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  firestoreBriefingCostPublications,
  firestorePulseCardRatings,
  firestoreSavedPulseDeliveryClaims,
  firestoreSavedRankedMorningClaims,
  readFirestoreMorningStackActivity,
} from '@assistant/firestore';
import {
  DAILY_BRIEFING,
  momentReceiptId,
  type Records,
  savedMorningStackParts,
  savedScheduledCardClaims,
  shippingLeadRevision,
  WEEKLY_REVIEW_SCHEDULE,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { savedMorningSourceRatingRows } from '../../../packages/firestore/src/morning-source-ratings.js';
import { decodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { ensureWeeklyReviewSchedule } from './awareness-schedule.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { weeklyReviewJob } from './weekly-review-job.js';

const timeZone = 'America/Los_Angeles';
const taskTemplate = { type: 'scheduled', job: 'briefing.compose' };
const space = { provider: 'synthetic', model: 'birthday', revision: '1', dimensions: 1536 };

async function checkOrdinaryBirthdayFeedback(
  store: ReturnType<typeof emulatorStore>,
  agentId: string,
  occasionId: string,
  stage: 'ship' | 'prepare' | 'wish',
  saved: { id: string; title: string; detail: string },
) {
  const message = store.doc('messages', saved.id);
  const original = (await message.get()).data();
  if (!original || !Array.isArray(original.parts)) throw new Error('Missing birthday briefing');
  const { taskId, conversationId, createdAt } = decodeRecord<Records['messages']>(original);
  if (!taskId) throw new Error('Missing birthday task');
  const rows = savedMorningSourceRatingRows(original.parts, taskId);
  expect(rows).toHaveLength(stage === 'wish' ? 1 : 2);
  const row = rows.find(({ row }) => row.title === saved.title && row.detail === saved.detail);
  if (!row) throw new Error(`Missing ordinary ${stage} feedback row`);
  const kind = stage === 'ship' ? 'gift-ship-by' : 'occasion-lead';
  expect(row.kind).toBe(kind);
  expect(row.cardId).toMatch(new RegExp(`^${kind}:${stage}:[a-f0-9]{64}$`));
  expect(row.row.publishedMomentKey).toBe(row.cardId);
  expect(original.parts).toContainEqual(
    expect.objectContaining({
      type: 'data-card',
      data: expect.objectContaining({
        kind: 'briefing',
        morningSourceRatingIds: expect.arrayContaining([row.cardId]),
      }),
    }),
  );
  const chat = new FirestoreApplicationChatPersistence(store, agentId);
  const repository = new FirestorePulseCardRatingRepository(store);
  const target = { conversationId, messageId: saved.id, cardId: row.cardId };
  const reopen = () =>
    pulseCardRating(
      new FirestoreApplicationChatPersistence(store, agentId),
      new FirestorePulseCardRatingRepository(store),
      target,
    );
  const asOf = new Date(+createdAt + 1);
  const readRatings = firestorePulseCardRatings(store);
  const label = stage === 'ship' ? 'Gift shipping reminders' : 'Occasion reminders';
  const readClaims = firestoreSavedPulseDeliveryClaims(store);
  const readPublications = firestoreBriefingCostPublications(store);
  const checkAttribution = async (state: 'verified' | 'invalid-row' | 'invalid-message') => {
    const [claims, publications, morning] = await Promise.all([
      readClaims(agentId, asOf),
      readPublications(agentId, asOf),
      firestoreSavedRankedMorningClaims(store)(agentId, asOf),
    ]);
    for (const { kind } of rows) {
      expect(morning.filter((claim) => claim.kind === kind)).toEqual(
        claims.filter((claim) => claim.kind === kind),
      );
    }
    const parents = publications.filter((publication) => publication.messageId === saved.id);
    const keys = parents.flatMap((parent) => parent.verifiedMorningKeys ?? []);
    if (state !== 'verified') {
      for (const { cardId, kind } of state === 'invalid-message' ? rows : [row]) {
        expect(claims.filter((claim) => claim.kind === kind)).toEqual([]);
        expect(keys).not.toContain(cardId);
      }
      return;
    }
    expect(parents).toHaveLength(1);
    expect(parents[0]).toMatchObject({
      taskId,
      kind: 'morning-briefing',
      canonicalPublication: true,
    });
    expect(keys.sort()).toEqual(rows.map(({ cardId }) => cardId).sort());
    expect(claims.filter(({ momentKey }) => momentKey === row.cardId)).toEqual([
      { kind, momentKey: row.cardId, hasSavedNotice: true },
    ]);
    const costs = proactivePublishingCostsView(morning, parents);
    expect(costs.briefing.saved).toBe(1);
    expect(costs.byKind).toContainEqual({ label, saved: 1, shared: 1, unknown: 0 });
  };
  const activity = async () => {
    const totals = await pulseCardRatingsView(readRatings, agentId, asOf);
    if (!totals) throw new Error('Missing birthday Activity');
    return totals.find((entry) => entry.label === label);
  };
  expect(await reopen()).toMatchObject({ receipt: { revision: 0, verdict: null } });
  expect(await activity()).toEqual({ label, eligible: 1, rated: 0, useful: 0 });
  await checkAttribution('verified');
  const choice = {
    expectedRevision: 0,
    operationId: randomUUID(),
    ...(stage === 'prepare'
      ? ({ verdict: 'not_useful', reason: 'already_knew' } as const)
      : ({ verdict: 'useful' } as const)),
  };
  const vote = await pulseCardRating(chat, repository, target, choice);
  expect(vote).toMatchObject({ receipt: { revision: 1, verdict: choice.verdict } });
  expect(await pulseCardRating(chat, repository, target, choice)).toEqual(vote);
  expect(await reopen()).toEqual(vote);
  const voted = { label, eligible: 1, rated: 1, useful: Number(choice.verdict === 'useful') };
  expect(await activity()).toEqual(voted);
  await checkAttribution('verified');

  const occasion = store.doc('occasions', occasionId);
  const field = {
    ship: 'shipReminderOccurrence',
    prepare: 'preparationReminderOccurrence',
    wish: 'wishReminderOccurrence',
  }[stage];
  const date = (await occasion.get()).get(field);
  expect(date).toBe('2030-12-20');
  const binding = store.doc('pulseCardRatings', saved.id);
  const originalBinding = (await binding.get()).data();
  if (!originalBinding) throw new Error('Missing birthday rating binding');
  const unavailable = async () => {
    expect(await reopen()).toBeNull();
    expect(await pulseCardRating(chat, repository, target, choice)).toBeNull();
    expect(await dismissPulseCard(chat, repository, target, randomUUID())).toBeNull();
    expect(await activity()).toBeUndefined();
    expect((await binding.get()).get('cards')).toEqual(originalBinding.cards);
    await checkAttribution('invalid-row');
  };
  try {
    // Check message-wide failures once per briefing, including both rows on the shared day.
    if (stage !== 'prepare') {
      await message.update({ hiddenAt: createdAt });
      await checkAttribution('invalid-message');
      await message.set(original);
      await binding.update({ messageId: randomUUID() });
      await checkAttribution('invalid-message');
      await binding.delete();
      await checkAttribution('invalid-message');
      await binding.set(originalBinding);
      await checkAttribution('verified');
    }
    // On the shared ship/preparation day the sibling receipt must not authorize this row.
    await occasion.update({ [field]: '2029-12-20' });
    await unavailable();
    const sibling = rows.find((other) => other.cardId !== row.cardId);
    if (sibling)
      expect(
        await pulseCardRating(chat, repository, { ...target, cardId: sibling.cardId }),
      ).not.toBeNull();
    await occasion.update({ [field]: date });
    expect(await reopen()).toEqual(vote);
    for (const key of ['title', 'detail', 'publishedMomentKey'] as const) {
      const parts = (await message.get()).get('parts');
      const changed = savedMorningSourceRatingRows(parts, taskId).find(
        ({ cardId }) => cardId === row.cardId,
      );
      if (!changed) throw new Error('Missing original birthday item');
      changed.row[key] =
        key === 'publishedMomentKey' ? `${kind}:${stage}:${'0'.repeat(64)}` : 'Altered';
      await message.update({ parts });
      await unavailable();
      await message.update({ parts: original.parts });
    }
    await occasion.update({ ownerConfirmed: false });
    await unavailable();
  } finally {
    await occasion.update({ [field]: date, ownerConfirmed: true });
    await message.set(original);
    await binding.set(originalBinding);
  }
  expect(await reopen()).toEqual(vote);
  await checkAttribution('verified');
  const operationId = randomUUID();
  const dismissal = await dismissPulseCard(chat, repository, target, operationId);
  expect(dismissal).toMatchObject({ operationId });
  expect(await dismissPulseCard(chat, repository, target, operationId)).toEqual(dismissal);
  expect(await reopen()).toEqual({ ...vote, dismissal });
  expect(await activity()).toEqual({ ...voted, dismissed: 1 });
  await checkAttribution('verified');
  expect(
    await readRatings({
      agentId,
      since: createdAt,
      until: asOf,
      limit: 100,
      source: 'morning-stack',
    }),
  ).toEqual([]);
}

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `saves scheduled birthday cards once and fences stale sources on ${driver}`,
    async () => {
      let now = new Date('2030-11-27T15:45:00Z');
      const isolated = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const store = isolated ? null : emulatorStore(() => now);
      const db = isolated?.db ?? (undefined as unknown as Db);
      const agentId = isolated ? await assertPostgresInstallationOwner(db) : randomUUID();
      try {
        if (store) {
          await store.doc('agents', agentId).set({
            id: agentId,
            name: 'Synthetic owner',
            email: 'owner@example.invalid',
            timezone: timeZone,
            createdAt: now,
            updatedAt: now,
          });
        } else {
          await db.update(agents).set({ timezone: timeZone }).where(eq(agents.id, agentId));
          await db.update(schedules).set({ enabled: false });
        }
        const repo = store
          ? new FirestoreScheduleRepository(store)
          : createPostgresScheduleRepository(db);
        if (store)
          await repo.ensure({
            agentId,
            name: DAILY_BRIEFING,
            enabled: true,
            cron: '45 7 * * *',
            nextRunAt: now,
            taskTemplate,
          });
        const schedule = await repo.getByName(agentId, DAILY_BRIEFING);
        if (!schedule) throw new Error('Daily briefing missing from fixture');
        const persistence = store
          ? createFirestoreExecutionPersistence(store, agentId, space)
          : createPostgresExecutionPersistence(db);
        const seed = async (
          name: string,
          month: number,
          day: number,
          shippingLeadDays: number | null,
        ) => {
          const contact = { id: randomUUID(), name, trust: 'known', relationship: 'cousin' };
          const row = {
            id: randomUUID(),
            agentId,
            contactId: contact.id,
            kind: 'birthday',
            month,
            day,
            shippingLeadDays,
            ownerConfirmed: true,
            quarantined: false,
            deceased: false,
            originTrust: 'owner',
            year: null,
            recurrence: 'annual',
            label: '',
            notes: '',
            leadDays: 0,
            source: 'profile',
            createdAt: now,
            updatedAt: now,
          };
          if (store) {
            await store.doc('contacts', contact.id).set(contact);
            await store.doc('occasions', row.id).set(row);
          } else {
            await db.insert(contacts).values(contact);
            await db.insert(occasions).values(row);
          }
          return row;
        };
        const update = async (id: string, fields: Partial<Records['occasions']>) => {
          if (store) await store.doc('occasions', id).update(fields);
          else await db.update(occasions).set(fields).where(eq(occasions.id, id));
        };
        const read = async (id: string) =>
          store
            ? decodeRecord<Records['messages']>((await store.doc('messages', id).get()).data())
            : (await db.select().from(messages).where(eq(messages.id, id)))[0];
        if (!store)
          await db
            .update(schedules)
            .set({ enabled: true, nextRunAt: now, lastRunAt: null })
            .where(eq(schedules.id, schedule.id));
        vi.useFakeTimers({ toFake: ['Date'] });
        const setClock = (at: string) => {
          now = new Date(at);
          vi.setSystemTime(now);
        };
        const fire = async (at: string) => {
          setClock(at);
          const [occurrence] = await runScheduleBatch(repo, timeZone, { now });
          if (!occurrence || occurrence.schedule !== DAILY_BRIEFING)
            throw new Error('Daily briefing did not fire');
          const task = await persistence.executionContext.getTask(agentId, occurrence.taskId);
          if (!task) throw new Error('Scheduled task did not persist');
          return task;
        };
        const notifyOwner = vi.fn(async () => undefined);
        const draft = vi.fn(async () => ({
          ok: true,
          modelId: 'synthetic',
          object: { lead: 'Your morning briefing' },
        }));
        let calendarReader: Parameters<typeof runBriefing>[0]['calendarReader'];
        const brief = async (
          task: Pick<Records['tasks'], 'id' | 'trigger'>,
          afterInputs?: () => Promise<void>,
        ) => {
          const router = { object: draft } as unknown as Parameters<
            typeof runBriefing
          >[0]['router'];
          // The scheduled path takes this heartbeat after source selection, including model-free mornings.
          return runBriefing(
            {
              db,
              persistence,
              router,
              notifyOwner,
              calendarReader,
              ...(afterInputs ? { heartbeat: afterInputs } : {}),
            },
            {
              agentId,
              now,
              taskId: task.id,
              trigger: task.trigger,
            },
          );
        };
        const item = async (
          result: Awaited<ReturnType<typeof brief>>,
          title: string,
          detail: string,
          ranked?: {
            id: string;
            occasionId: string;
            stage: string;
            occurrence: string;
            due: string;
          },
        ) => {
          const outcome = result.outcome;
          expect(outcome?.kind).toBe('delivered');
          if (outcome?.kind !== 'delivered') throw new Error('No saved briefing receipt');
          const message = await read(outcome.messageId);
          expect(message?.parts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: 'data-card',
                data: ranked
                  ? expect.objectContaining({
                      kind: 'proactive-alert',
                      category: 'occasion',
                      id: ranked.id,
                      title,
                      summary: detail,
                      occasionReminder: expect.objectContaining({
                        occasionId: ranked.occasionId,
                        stage: ranked.stage,
                        occurrence: ranked.occurrence,
                        due: ranked.due,
                      }),
                    })
                  : expect.objectContaining({
                      kind: 'briefing',
                      sections: expect.arrayContaining([
                        expect.objectContaining({
                          title: 'People and important dates',
                          items: expect.arrayContaining([
                            expect.objectContaining({ title, detail }),
                          ]),
                        }),
                      ]),
                    }),
              }),
            ]),
          );
          return { id: outcome.messageId, title, detail };
        };

        const decemberBirthday = await seed('Casey Fixture', 12, 15, null);
        const writer = store
          ? new FirestoreProfileOccasionCommandRepository(store, agentId)
          : createPostgresFamilyOccasionWriter(db, agentId);
        const reopenBirthday = async () =>
          store
            ? decodeRecord<Records['occasions']>(
                (await store.doc('occasions', decemberBirthday.id).get()).data(),
              )
            : (await db.select().from(occasions).where(eq(occasions.id, decemberBirthday.id)))[0];
        const beforeLead = await reopenBirthday();
        if (!beforeLead) throw new Error('Confirmed birthday is missing');
        expect(
          await writer.confirmFamilyOccasion({
            kind: 'birthday',
            contactId: decemberBirthday.contactId,
            occasionId: decemberBirthday.id,
            expected: shippingLeadRevision(beforeLead),
            shippingLeadDays: 14,
          }),
        ).toMatchObject({ id: decemberBirthday.id, shippingLeadDays: 14, leadDays: 0 });
        expect(await reopenBirthday()).toMatchObject({
          id: decemberBirthday.id,
          shippingLeadDays: 14,
          leadDays: 0,
        });
        vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
        resetConfigForTest();
        expect((await brief(await fire('2030-11-27T15:45:00Z'))).outcome).toEqual({
          kind: 'quiet',
        });
        const withdrawnAdvance = await seed('Withdrawn Shipping Fixture', 12, 15, 14);
        const advance = await fire('2030-11-28T15:45:00Z');
        const momentKey = `gift-ship-by:advance:${decemberBirthday.id}:2030-12-15`;
        const advanceResult = await brief(advance, () =>
          update(withdrawnAdvance.id, { shippingLeadDays: 13 }),
        );
        expect(advanceResult.morningStackActivity).toEqual([
          { kind: 'gift-ship-by', produced: 2, capacityHeld: 0, scoreHeld: 0, publicationHeld: 1 },
        ]);
        const advanceNotice = await item(
          advanceResult,
          'Ship by December 1 · Casey Fixture’s birthday',
          'Your saved shipping deadline is in three days.',
          {
            id: momentKey,
            occasionId: decemberBirthday.id,
            stage: 'ship-ahead',
            occurrence: '2030-12-15',
            due: '2030-11-28',
          },
        );
        expect(JSON.stringify((await read(advanceNotice.id))?.parts)).not.toContain(
          'Withdrawn Shipping Fixture',
        );
        const receiptId = momentReceiptId(agentId, momentKey);
        const receipt = store
          ? decodeRecord<Records['commitmentDigestMentions']>(
              (await store.doc('commitmentDigestMentions', receiptId).get()).data(),
            )
          : (
              await db
                .select()
                .from(commitmentDigestMentions)
                .where(eq(commitmentDigestMentions.id, receiptId))
            )[0];
        expect(receipt).toMatchObject({
          id: receiptId,
          agentId,
          momentKey,
          messageId: advanceNotice.id,
          deliveredAt: now,
        });
        if (store) {
          const readClaims = async () =>
            (await firestoreSavedPulseDeliveryClaims(store)(agentId, new Date(+now + 1))).filter(
              (claim) => claim.momentKey === momentKey,
            );
          const delivered = { kind: 'gift-ship-by', momentKey, hasSavedNotice: true };
          expect(await readClaims()).toEqual([delivered]);
          const saved = await read(advanceNotice.id);
          if (!saved) throw new Error('Missing ranked advance shipping notice');
          expect(saved.parts).toContainEqual(
            expect.objectContaining({
              type: 'data-card',
              data: expect.objectContaining({ id: momentKey, pulseRatingAvailable: true }),
            }),
          );
          const target = {
            conversationId: saved.conversationId,
            messageId: saved.id,
            cardId: momentKey,
          };
          const chat = new FirestoreApplicationChatPersistence(store, agentId);
          const repository = new FirestorePulseCardRatingRepository(store);
          const reopen = () =>
            pulseCardRating(
              new FirestoreApplicationChatPersistence(store, agentId),
              new FirestorePulseCardRatingRepository(store),
              target,
            );
          expect(await reopen()).toMatchObject({ receipt: { revision: 0, verdict: null } });
          const choice = {
            verdict: 'useful',
            expectedRevision: 0,
            operationId: randomUUID(),
          } as const;
          const vote = await pulseCardRating(chat, repository, target, choice);
          expect(vote).toMatchObject({ receipt: { revision: 1, verdict: 'useful' } });
          expect(await reopen()).toEqual(vote);
          const operationId = randomUUID();
          const dismissal = await dismissPulseCard(chat, repository, target, operationId);
          expect(dismissal).toMatchObject({ operationId });
          const ratings = firestorePulseCardRatings(store);
          const asOf = new Date(+now + 1);
          const checkFeedback = async (available: boolean) => {
            expect(await reopen()).toEqual(available ? { ...vote, dismissal } : null);
            const activity = await pulseCardRatingsView(ratings, agentId, asOf);
            if (!activity) throw new Error('Missing shipping Activity');
            const label = 'Gift shipping reminders';
            expect(activity.find((row) => row.label === label)).toEqual(
              available ? { label, eligible: 1, rated: 1, useful: 1, dismissed: 1 } : undefined,
            );
            const preferences = await ratings({
              agentId,
              since: now,
              until: asOf,
              limit: 100,
              source: 'morning-stack',
            });
            expect(preferences).toEqual(
              available ? [{ kind: delivered.kind, verdict: choice.verdict }] : [],
            );
            if (!available) {
              expect(await pulseCardRating(chat, repository, target, choice)).toBeNull();
              expect(await dismissPulseCard(chat, repository, target, operationId)).toBeNull();
            }
          };
          await checkFeedback(true);
          const receiptRef = store.doc('commitmentDigestMentions', receiptId);
          try {
            await receiptRef.update({ messageId: randomUUID() });
            expect(await readClaims()).toEqual([{ ...delivered, hasSavedNotice: false }]);
            await checkFeedback(false);
          } finally {
            await receiptRef.update({ messageId: advanceNotice.id });
          }
          expect(await readClaims()).toEqual([delivered]);
          await checkFeedback(true);
          try {
            await update(decemberBirthday.id, { ownerConfirmed: false });
            await checkFeedback(false);
          } finally {
            await update(decemberBirthday.id, { ownerConfirmed: true });
          }
          await checkFeedback(true);
        }
        const replayedAdvance = await brief(advance);
        expect(replayedAdvance.outcome).toEqual({
          kind: 'delivered',
          messageId: advanceNotice.id,
        });
        expect(replayedAdvance.morningStackActivity).toEqual(advanceResult.morningStackActivity);
        const sameStage = (
          await persistence.tasks.createTask({
            agentId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: advance.trigger,
          })
        ).task;
        expect((await brief(sameStage)).outcome).toEqual({ kind: 'quiet' });
        expect((await reopenBirthday())?.shipReminderOccurrence ?? null).toBeNull();
        expect(draft).not.toHaveBeenCalled();
        expect(notifyOwner).not.toHaveBeenCalled();
        vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'false');
        resetConfigForTest();
        expect((await brief(await fire('2030-11-29T15:45:00Z'))).outcome).toEqual({
          kind: 'quiet',
        });

        await seed('Morgan Fixture', 12, 16, null);
        const collision = await seed('Alex Fixture', 12, 20, 1);
        const newYear = await seed('New Year Fixture', 1, 1, null);
        const changed = await seed('Taylor Fixture', 12, 22, 14);
        const withdrawn = await seed('Riley Fixture', 12, 24, 14);
        const deceased = await seed('Robin Fixture', 12, 24, 14);
        const disputed = await seed('Drew Fixture', 12, 24, 14);
        const redated = await seed('Avery Fixture', 12, 24, 14);
        await seed('Jamie Fixture', 1, 10, 14);
        const detail =
          'If you’re sending a gift, aim to ship today based on your saved shipping lead.';

        expect((await brief(await fire('2030-12-01T07:59:00Z'))).outcome).toEqual({
          kind: 'quiet',
        });
        const first = await fire('2030-12-01T15:45:00Z');
        const duplicate = (
          await persistence.tasks.createTask({
            agentId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: first.trigger,
          })
        ).task;
        const results = await Promise.all([brief(first), brief(duplicate)]);
        expect(results.filter(({ delivered }) => delivered)).toHaveLength(1);
        expect(results.filter(({ outcome }) => outcome?.kind === 'quiet')).toHaveLength(1);
        const winner = results[0]?.delivered ? first : duplicate;
        const shipped = await item(
          await brief(winner),
          'Ship by December 1 · Casey Fixture’s birthday',
          detail,
        );

        expect(
          (
            await brief(await fire('2030-12-08T15:45:00Z'), () =>
              update(changed.id, { shippingLeadDays: 13 }),
            )
          ).outcome,
        ).toEqual({ kind: 'quiet' });
        const moved = await item(
          await brief(await fire('2030-12-09T15:45:00Z')),
          'Ship by December 9 · Taylor Fixture’s birthday',
          detail,
        );
        expect(
          (
            await brief(await fire('2030-12-10T15:45:00Z'), async () => {
              await update(withdrawn.id, { quarantined: true });
              await update(deceased.id, { deceased: true });
              await update(redated.id, { day: 25 });
              const conflicting = { ...disputed, day: 28, id: randomUUID() };
              if (store) await store.doc('occasions', conflicting.id).set(conflicting);
              else await db.insert(occasions).values(conflicting);
            })
          ).outcome,
        ).toEqual({ kind: 'quiet' });
        const rescheduled = await item(
          await brief(await fire('2030-12-11T15:45:00Z')),
          'Ship by December 11 · Avery Fixture’s birthday',
          detail,
        );
        const preparationDetail = 'Get a birthday card ready if you’d like.';
        const readOccasion = async (id: string) =>
          store
            ? decodeRecord<Records['occasions']>((await store.doc('occasions', id).get()).data())
            : (await db.select().from(occasions).where(eq(occasions.id, id)))[0];
        expect((await brief(await fire('2030-12-13T15:45:00Z'))).outcome).toEqual({
          kind: 'quiet',
        });
        const preparationTask = await fire('2030-12-14T15:45:00Z');
        const parallelPreparation = (
          await persistence.tasks.createTask({
            agentId,
            type: 'scheduled',
            trust: 'assistant',
            trigger: preparationTask.trigger,
          })
        ).task;
        draft.mockClear();
        notifyOwner.mockClear();
        let selected = 0;
        let release = () => {};
        const ready = new Promise<void>((resolve) => {
          release = resolve;
        });
        const bothSelected = async () => {
          if (++selected === 2) release();
          await ready;
        };
        const preparationRuns = await Promise.all([
          brief(preparationTask, bothSelected),
          brief(parallelPreparation, bothSelected),
        ]);
        const preparationWinner = preparationRuns.find((run) => run.delivered);
        if (!preparationWinner) throw new Error('No day-before briefing persisted');
        expect(preparationRuns.filter((run) => run.delivered)).toHaveLength(1);
        expect(preparationRuns.filter((run) => run.outcome?.kind === 'quiet')).toHaveLength(1);
        const preparation = await item(
          preparationWinner,
          'Casey Fixture’s birthday is tomorrow',
          preparationDetail,
        );
        const preparationWinnerTask = preparationRuns[0]?.delivered
          ? preparationTask
          : parallelPreparation;
        expect((await brief(preparationWinnerTask)).outcome).toEqual(preparationWinner.outcome);
        expect(await readOccasion(decemberBirthday.id)).toMatchObject({
          preparationReminderOccurrence: '2030-12-15',
          shipReminderOccurrence: '2030-12-15',
        });
        expect(draft).not.toHaveBeenCalled();
        expect(notifyOwner).not.toHaveBeenCalled();
        const birthday = await item(
          await brief(await fire('2030-12-15T15:45:00Z')),
          'Casey Fixture’s birthday',
          'Wish them a happy birthday today.',
        );
        expect(JSON.stringify((await read(birthday.id))?.parts)).not.toContain(
          'Casey Fixture’s birthday is tomorrow',
        );
        const wish = await item(
          await brief(await fire('2030-12-16T15:45:00Z')),
          'Morgan Fixture’s birthday',
          'Wish them a happy birthday today.',
        );
        expect((await brief(await fire('2030-12-17T15:45:00Z'))).outcome).toEqual({
          kind: 'quiet',
        });
        const collisionResult = await brief(await fire('2030-12-19T15:45:00Z'));
        const readyAndShip = await item(
          collisionResult,
          'Alex Fixture’s birthday is tomorrow',
          preparationDetail,
        );
        const sameDayShip = await item(
          collisionResult,
          'Ship by December 19 · Alex Fixture’s birthday',
          detail,
        );
        expect(sameDayShip.id).toBe(readyAndShip.id);
        expect(await readOccasion(collision.id)).toMatchObject({
          preparationReminderOccurrence: '2030-12-20',
          shipReminderOccurrence: '2030-12-20',
        });
        if (store) {
          await checkOrdinaryBirthdayFeedback(store, agentId, collision.id, 'ship', sameDayShip);
          await checkOrdinaryBirthdayFeedback(
            store,
            agentId,
            collision.id,
            'prepare',
            readyAndShip,
          );
        }
        const collisionWish = await item(
          await brief(await fire('2030-12-20T15:45:00Z')),
          'Alex Fixture’s birthday',
          'Wish them a happy birthday today.',
        );
        if (store)
          await checkOrdinaryBirthdayFeedback(store, agentId, collision.id, 'wish', collisionWish);
        const rollover = await item(
          await brief(await fire('2030-12-27T15:45:00Z')),
          'Ship by December 27 · Jamie Fixture’s birthday',
          detail,
        );
        const beforeNewYear = await fire('2030-12-30T15:45:00Z');
        expect((await brief(beforeNewYear)).outcome).toEqual({ kind: 'quiet' });
        vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
        resetConfigForTest();
        setClock('2030-12-31T14:00:00Z');
        const owner = { id: agentId, timezone: timeZone };
        const wakes = await Promise.all([
          maybeFireWakeBrief(repo, owner, now),
          maybeFireWakeBrief(repo, owner, now),
        ]);
        expect(wakes.filter(Boolean)).toHaveLength(1);
        const wakeKey = `schedule:${schedule.id}:wake:2030-12-31`;
        const wakeTask = store
          ? ((
              await store.collection('tasks').where('externalEventId', '==', wakeKey).get()
            ).docs[0]?.data() as Pick<Records['tasks'], 'id' | 'trigger'> | undefined)
          : (await db.select().from(tasks).where(eq(tasks.externalEventId, wakeKey)))[0];
        if (!wakeTask) throw new Error('Early wake task did not persist');
        setClock('2031-01-01T07:59:00Z'); // Still December 31 for the owner.
        const early = await brief(wakeTask);
        const newYearPreparation = await item(
          early,
          'New Year Fixture’s birthday is tomorrow',
          preparationDetail,
          {
            id: `morning-birthday:${newYear.id}:2031-01-01:prepare`,
            occasionId: newYear.id,
            stage: 'prepare',
            occurrence: '2031-01-01',
            due: '2030-12-31',
          },
        );
        if (store) {
          const message = store.doc('messages', newYearPreparation.id);
          const saved = await message.get();
          const cardId = `morning-birthday:${newYear.id}:2031-01-01:prepare`;
          const target = {
            conversationId: saved.get('conversationId'),
            messageId: newYearPreparation.id,
            cardId,
          };
          const lookup = () =>
            pulseCardRating(
              new FirestoreApplicationChatPersistence(store, agentId),
              new FirestorePulseCardRatingRepository(store),
              target,
            );
          expect(await lookup()).toMatchObject({ receipt: { revision: 0 } });
          const original = saved.get('parts');
          const altered = original.map(
            (part: { data?: { id?: string; occasionReminder?: { stage?: string } } }) =>
              part.data?.id === cardId
                ? {
                    ...part,
                    data: {
                      ...part.data,
                      occasionReminder: { ...part.data.occasionReminder, stage: 'ship' },
                    },
                  }
                : part,
          );
          const receipt = store.doc('commitmentDigestMentions', momentReceiptId(agentId, cardId));
          try {
            await message.update({ parts: altered });
            expect(await lookup()).toBeNull();
            await message.update({ parts: original });
            await receipt.update({ messageId: randomUUID() });
            expect(await lookup()).toBeNull();
          } finally {
            await message.update({ parts: original });
            await receipt.update({ messageId: newYearPreparation.id });
          }
          expect(await lookup()).toMatchObject({ receipt: { revision: 0 } });
        }
        expect(await brief(wakeTask)).toMatchObject({
          outcome: early.outcome,
          morningStackCount: 1,
        });
        vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'false');
        resetConfigForTest();
        expect(await readOccasion(newYear.id)).toMatchObject({
          preparationReminderOccurrence: '2031-01-01',
        });
        const januaryWish = await item(
          await brief(await fire('2031-01-01T15:45:00Z')),
          'New Year Fixture’s birthday',
          'Wish them a happy birthday today.',
        );
        expect(JSON.stringify((await read(januaryWish.id))?.parts)).not.toContain(
          'Get a birthday card ready',
        );

        const edits = await Promise.all([
          seed('Unconfirmed Fixture', 1, 5, null),
          seed('Withdraw Confirmation Fixture', 1, 5, null),
          seed('Quarantine Fixture', 1, 5, null),
          seed('Deceased Fixture', 1, 5, null),
          seed('Competing Fixture', 1, 5, null),
          seed('Change Date Fixture', 1, 5, null),
        ]);
        const [unconfirmed, withdraw, quarantine, deceasedNow, competing, changeDate] = edits;
        if (!(unconfirmed && withdraw && quarantine && deceasedNow && competing && changeDate))
          throw new Error('Expected six synthetic birthdays');
        await update(unconfirmed.id, { ownerConfirmed: false, originTrust: 'assistant' });
        expect(
          (
            await brief(await fire('2031-01-04T15:45:00Z'), async () => {
              await update(withdraw.id, { ownerConfirmed: false });
              await update(quarantine.id, { quarantined: true });
              await update(deceasedNow.id, { deceased: true });
              await update(changeDate.id, { day: 6 });
              const conflict = { ...competing, id: randomUUID(), day: 9 };
              if (store) await store.doc('occasions', conflict.id).set(conflict);
              else await db.insert(occasions).values(conflict);
            })
          ).outcome,
        ).toEqual({ kind: 'quiet' });
        for (const row of edits)
          expect((await readOccasion(row.id))?.preparationReminderOccurrence ?? null).toBeNull();
        const changedPreparation = await item(
          await brief(await fire('2031-01-05T15:45:00Z')),
          'Change Date Fixture’s birthday is tomorrow',
          preparationDetail,
        );

        const late = await seed('Late Fixture', 1, 8, null);
        const staleTask = await fire('2031-01-08T07:59:00Z');
        const expired = await brief(staleTask, async () => setClock('2031-01-08T08:00:00Z'));
        expect(expired.outcome).toEqual({ kind: 'quiet' });
        expect((await readOccasion(late.id))?.preparationReminderOccurrence ?? null).toBeNull();
        expect((await brief(staleTask)).outcome).toEqual({ kind: 'aborted' });
        await item(
          await brief(await fire('2031-01-08T15:45:00Z')),
          'Late Fixture’s birthday',
          'Wish them a happy birthday today.',
        );

        const shippingDateEdit = await seed('Redated Shipping Fixture', 1, 25, 14);
        const shippingWithdrawal = await seed('Withdrawn Shipping Fixture', 1, 25, 14);
        const shippingTask = await fire('2031-01-11T15:45:00Z');
        const taskMessages = async (taskId: string) =>
          store
            ? (await store.collection('messages').where('taskId', '==', taskId).get()).docs.map(
                (doc) => decodeRecord<Records['messages']>(doc.data()).id,
              )
            : (
                await db
                  .select({ id: messages.id })
                  .from(messages)
                  .where(eq(messages.taskId, taskId))
              ).map(({ id }) => id);
        const commitSourceChanges = vi.fn(async () => {
          expect(await taskMessages(shippingTask.id)).toEqual([]);
          await update(shippingDateEdit.id, { day: 26, updatedAt: now });
          await update(shippingWithdrawal.id, {
            ownerConfirmed: false,
            originTrust: 'assistant',
            updatedAt: now,
          });
          expect(await readOccasion(shippingDateEdit.id)).toMatchObject({ day: 26 });
          expect(await readOccasion(shippingWithdrawal.id)).toMatchObject({
            ownerConfirmed: false,
          });
        });
        draft.mockClear();
        notifyOwner.mockClear();
        const staleAttempt = await brief(shippingTask, commitSourceChanges);
        const staleMessages = await Promise.all((await taskMessages(shippingTask.id)).map(read));
        expect(staleMessages.map((message) => message?.parts)).toEqual([]);
        expect(staleAttempt.outcome).toEqual({ kind: 'quiet' });
        expect(commitSourceChanges).toHaveBeenCalledTimes(1);
        expect((await brief(shippingTask)).outcome).toEqual({ kind: 'quiet' });
        expect(await runScheduleBatch(repo, timeZone, { now })).toEqual([]);
        expect(await taskMessages(shippingTask.id)).toEqual([]);
        for (const id of [shippingDateEdit.id, shippingWithdrawal.id])
          expect((await readOccasion(id))?.shipReminderOccurrence ?? null).toBeNull();
        expect(draft).not.toHaveBeenCalled();
        expect(notifyOwner).not.toHaveBeenCalled();

        const correctedShippingTask = await fire('2031-01-12T15:45:00Z');
        const correctedShipping = await item(
          await brief(correctedShippingTask),
          'Ship by January 12 · Redated Shipping Fixture’s birthday',
          detail,
        );
        expect(await taskMessages(correctedShippingTask.id)).toEqual([correctedShipping.id]);
        expect(JSON.stringify((await read(correctedShipping.id))?.parts)).not.toContain(
          'Withdrawn Shipping Fixture',
        );
        expect(await readOccasion(shippingDateEdit.id)).toMatchObject({
          day: 26,
          shipReminderOccurrence: '2031-01-26',
        });
        expect(
          (await readOccasion(shippingWithdrawal.id))?.shipReminderOccurrence ?? null,
        ).toBeNull();
        expect((await brief(correctedShippingTask)).outcome).toMatchObject({
          kind: 'delivered',
          messageId: correctedShipping.id,
        });
        expect(await taskMessages(correctedShippingTask.id)).toEqual([correctedShipping.id]);

        vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
        resetConfigForTest();
        const mixedBirthdays = await Promise.all(
          Array.from({ length: 4 }, (_, index) => seed(`Mixed Fixture ${index}`, 1, 28, 14)),
        );
        const overflowBirthday = await seed('Mixed Fixture 4', 1, 15, null);
        const withdrawnMixed = mixedBirthdays[0];
        if (!withdrawnMixed) throw new Error('Missing synthetic birthday');
        calendarReader = async () => ({
          complete: true,
          events: Array.from({ length: 4 }, (_, index) => ({
            calendarId: 'synthetic-commitments',
            calendar: 'Synthetic commitments',
            eventId: `mixed-appointment-${index}`,
            summary: `Independent appointment ${index}`,
            start: new Date(Date.UTC(2031, 0, 14, 17 + index)).toISOString(),
            end: new Date(Date.UTC(2031, 0, 14, 17 + index, 30)).toISOString(),
            status: 'confirmed',
            location: 'Synthetic meeting room',
            attendees: Array.from({ length: 5 }, (_, guest) => `fixture-${guest}@example.invalid`),
            allDay: false,
            blocksTime: true,
            calendarPurpose: 'commitments',
          })),
        });
        const mixedTask = await fire('2031-01-14T15:45:00Z');
        const mixed = await brief(mixedTask, () =>
          update(withdrawnMixed.id, { quarantined: true }),
        );
        expect(mixed).toMatchObject({ delivered: true, morningStackCount: 7 });
        expect(mixed.morningStackActivity).toContainEqual({
          kind: 'gift-ship-by',
          produced: 4,
          capacityHeld: 0,
          scoreHeld: 0,
          publicationHeld: 1,
        });
        expect(mixed.morningStackActivity).toContainEqual({
          kind: 'occasion-lead',
          produced: 1,
          capacityHeld: 1,
          scoreHeld: 0,
        });
        if (mixed.outcome?.kind !== 'delivered') throw new Error('Missing mixed briefing');
        const mixedMessage = await read(mixed.outcome.messageId);
        const mixedParts = (mixedMessage?.parts ?? []) as Array<{
          data?: {
            kind?: string;
            category?: string;
            id?: string;
            title?: string;
            morningStackCount?: number;
            lead?: string;
          };
        }>;
        const ranked = mixedParts.filter(({ data }) => data?.kind === 'proactive-alert');
        expect(ranked).toHaveLength(7);
        const briefing = mixedParts.find(({ data }) => data?.kind === 'briefing')?.data;
        expect(briefing).toMatchObject({ morningStackCount: 7 });
        expect(briefing?.lead).toBe('Independent appointment 0');
        expect(
          ranked.filter(({ data }) => data?.category === 'calendar').map(({ data }) => data?.title),
        ).toEqual(Array.from({ length: 4 }, (_, index) => `Independent appointment ${index}`));
        expect(ranked.map(({ data }) => data?.title)).not.toContain(
          'Mixed Fixture 4’s birthday is tomorrow',
        );
        const payload = JSON.stringify(mixedMessage?.parts);
        expect(payload).not.toContain('Mixed Fixture 0');
        expect(JSON.stringify(draft.mock.calls)).not.toContain('Mixed Fixture');
        for (const index of [1, 2, 3, 4]) {
          const name = `Mixed Fixture ${index}`;
          expect(
            JSON.stringify(mixedParts.flatMap(({ data }) => data ?? [])).split(
              `${name}’s birthday`,
            ),
          ).toHaveLength(2);
          const birthday = index === 4 ? overflowBirthday : mixedBirthdays[index];
          if (!birthday) throw new Error('Missing synthetic birthday');
          if (index === 4) {
            expect(await readOccasion(birthday.id)).toMatchObject({
              preparationReminderOccurrence: '2031-01-15',
            });
            continue;
          }
          expect(await readOccasion(birthday.id)).toMatchObject({
            shipReminderOccurrence: '2031-01-28',
          });
        }
        expect((await readOccasion(withdrawnMixed.id))?.shipReminderOccurrence ?? null).toBeNull();
        if (store) {
          const ids = ranked.flatMap(({ data }) =>
            data?.category === 'occasion' && data.id ? [data.id] : [],
          );
          expect(ids).toHaveLength(3);
          const asOf = new Date(+now + 1);
          const claims = await firestoreSavedPulseDeliveryClaims(store)(agentId, asOf);
          for (const id of ids) {
            expect(claims).toContainEqual({
              kind: 'gift-ship-by',
              momentKey: id,
              hasSavedNotice: true,
            });
            const receipt = await store
              .doc('commitmentDigestMentions', momentReceiptId(agentId, id))
              .get();
            expect(receipt.data()).toMatchObject({
              momentKey: id,
              messageId: mixed.outcome.messageId,
            });
          }
          expect(claims).not.toContainEqual(
            expect.objectContaining({
              momentKey: `morning-birthday:${overflowBirthday.id}:2031-01-15:prepare`,
            }),
          );
          const [overflow] = savedMorningSourceRatingRows(mixedMessage?.parts, mixedTask.id);
          if (!overflow) throw new Error('Missing ordinary birthday overflow');
          expect(overflow.row.title).toBe('Mixed Fixture 4’s birthday is tomorrow');
          expect(overflow.cardId).toMatch(/^occasion-lead:prepare:[a-f0-9]{64}$/);
          expect(claims.filter(({ kind }) => kind === 'occasion-lead')).toEqual([
            { kind: 'occasion-lead', momentKey: overflow.cardId, hasSavedNotice: true },
          ]);
          const publications = await firestoreBriefingCostPublications(store)(agentId, asOf);
          const parent = publications.find(({ taskId }) => taskId === mixedTask.id);
          expect(parent?.verifiedMorningKeys?.slice().sort()).toEqual(
            [...ids, overflow.cardId].sort(),
          );
          const costs = proactivePublishingCostsView(claims, publications);
          expect(costs.briefing.saved).toBe(1);
          expect(costs.byKind).toContainEqual({
            label: 'Gift shipping reminders',
            saved: 3,
            shared: 3,
            unknown: 0,
          });
          expect(costs.byKind).toContainEqual({
            label: 'Occasion reminders',
            saved: 1,
            shared: 1,
            unknown: 0,
          });
        }
        expect(await taskMessages(mixedTask.id)).toEqual([mixed.outcome.messageId]);
        const pushesAfterMixed = notifyOwner.mock.calls.length;
        const replayedMixed = await brief(mixedTask);
        expect(replayedMixed).toMatchObject({
          outcome: mixed.outcome,
          morningStackCount: 7,
        });
        expect(replayedMixed.morningStackActivity).toEqual(mixed.morningStackActivity);
        expect(await read(mixed.outcome.messageId)).toEqual(mixedMessage);
        expect(notifyOwner).toHaveBeenCalledTimes(pushesAfterMixed);

        if (store) {
          const birthday = {
            calendarId: 'synthetic-occasions',
            eventId: 'calendar-only-birthday',
            summary: 'Calendar Fixture’s birthday',
            status: 'confirmed',
            allDay: true,
            start: '2031-01-17',
            end: '2031-01-18',
            calendar: 'Synthetic occasions',
          } as const;
          calendarReader = async () => ({ complete: true, events: [birthday] });
          const task = await fire('2031-01-17T15:45:00Z');
          const publication = await brief(task);
          expect(publication).toMatchObject({ delivered: true, morningStackCount: 1 });
          if (publication.outcome?.kind !== 'delivered')
            throw new Error('Missing Calendar birthday');
          const notice = await read(publication.outcome.messageId);
          const card = savedMorningStackParts(notice?.parts, task.id)?.cards[0];
          if (!card) throw new Error('Missing ranked Calendar birthday');
          expect(card).toMatchObject({
            title: birthday.summary,
            birthdaySource: {
              calendarId: birthday.calendarId,
              eventId: birthday.eventId,
              start: birthday.start,
            },
          });
          const publications = () =>
            firestoreBriefingCostPublications(store)(agentId, new Date(+now + 1));
          const [saved] = await publications();
          expect(saved).toMatchObject({ messageId: notice?.id, taskId: task.id });
          const expected = [
            { kind: 'morning-calendar-birthday', momentKey: card.id, hasSavedNotice: true },
          ];
          expect(savedScheduledCardClaims(await publications())).toEqual(expected);
          expect((await brief(task)).outcome).toEqual(publication.outcome);
          expect(await taskMessages(task.id)).toEqual([notice?.id]);
          expect(savedScheduledCardClaims(await publications())).toEqual(expected);
        }

        calendarReader = async () => ({ complete: true, events: [] });
        const claimMorning = async (taskId: string) => {
          if (!store) return;
          const lease = await persistence.tasks.claim(taskId);
          if (!lease) throw new Error('Missing scheduled Morning lease');
          return async (result: Awaited<ReturnType<typeof brief>>) => {
            expect(
              await persistence.tasks.completeTask(lease, {
                status: 'done',
                briefingOutcome: result.outcome,
                morningStackActivity: result.morningStackActivity,
              }),
            ).toBe(true);
            expect(
              await readFirestoreMorningStackActivity(store, agentId, new Date(+now + 1)),
            ).toEqual([{ version: 1, recordedAt: now, counts: result.morningStackActivity }]);
          };
        };
        // Both ship-day and preparation are due for this single occasion.
        const withdrawnPair = await seed('Withdrawn Pair Fixture', 2, 10, 1);
        const pairTask = await fire('2031-02-09T15:45:00Z');
        const finishPair = await claimMorning(pairTask.id);
        const quiet = await brief(pairTask, () => update(withdrawnPair.id, { quarantined: true }));
        expect(quiet.outcome).toEqual({ kind: 'quiet' });
        expect(quiet.morningStackActivity).toHaveLength(2);
        for (const kind of ['gift-ship-by', 'occasion-lead'])
          expect(quiet.morningStackActivity).toContainEqual({
            kind,
            produced: 1,
            capacityHeld: 0,
            scoreHeld: 0,
            publicationHeld: 1,
          });
        await finishPair?.(quiet);
        expect(await taskMessages(pairTask.id)).toEqual([]);
        const pair = await readOccasion(withdrawnPair.id);
        expect(pair?.shipReminderOccurrence ?? null).toBeNull();
        expect(pair?.preparationReminderOccurrence ?? null).toBeNull();

        // Distinguish the six-reminder limit from the seven-card stack. An
        // already acknowledged seventh wish is not a candidate or a hold.
        for (const day of [13, 20]) {
          const wishes = [];
          for (let i = 0; i < 7; i++)
            wishes.push(await seed(`Wish limit fixture ${day} ${i}`, 2, day, null));
          const occurrence = `2031-02-${String(day).padStart(2, '0')}`;
          const acknowledged = day === 20;
          const firstWish = wishes[0];
          if (!firstWish) throw new Error('Missing wish fixture');
          if (acknowledged) await update(firstWish.id, { wishReminderOccurrence: occurrence });
          const task = await fire(`${occurrence}T15:45:00Z`);
          const finishWishes = await claimMorning(task.id);
          const published = await brief(task);
          const counts = {
            kind: 'occasion-lead',
            produced: acknowledged ? 6 : 7,
            scoreHeld: 0,
            capacityHeld: 0,
            ...(acknowledged ? {} : { birthdayLimitHeld: 1 }),
          };
          expect(published).toMatchObject({ delivered: true, morningStackCount: 6 });
          expect(published.morningStackActivity).toContainEqual(counts);
          expect((await brief(task)).morningStackActivity).toEqual(published.morningStackActivity);
          const receipts = await Promise.all(wishes.map(({ id }) => readOccasion(id)));
          expect(receipts.filter((r) => r?.wishReminderOccurrence === occurrence)).toHaveLength(
            acknowledged ? 7 : 6,
          );
          await finishWishes?.(published);
          console.log('H3_BIRTHDAY_LIMIT', JSON.stringify({ driver, acknowledged, counts }));
        }

        // Sunday is already Monday in UTC. Its preview must leave the owner's
        // Monday ship-day action available, even across the spring clock change.
        setClock('2031-03-02T20:00:00Z');
        const preview = await seed('Sunday Preview', 3, 17, 14);
        const sameDay = await seed('Monday Catch-up', 3, 24, 14);
        const laterDay = await seed('Tuesday Deadline', 3, 25, 14);
        if (store) await ensureWeeklyReviewSchedule(store, agentId, now);
        const weekly = await repo.getByName(agentId, WEEKLY_REVIEW_SCHEDULE.name);
        if (!weekly) throw new Error('Missing weekly review schedule');
        if (isolated) expect(await repo.setOwnerEnabled(agentId, weekly.id, true)).toBe(true);
        await runScheduleBatch(repo, timeZone, { now });
        resetConfigForTest();
        const config = loadConfig({ PERSISTENCE_DRIVER: driver, FIRESTORE_AGENT_ID: agentId });
        const review = async (
          at: string,
          expected: { id: string; due: string; key?: string }[],
        ) => {
          setClock(at);
          const due = (await runScheduleBatch(repo, timeZone, { now })).find(
            (entry) => entry.schedule === weekly.name,
          );
          if (!due) throw new Error('Missing weekly occurrence');
          const task = await persistence.executionContext.getTask(agentId, due.taskId);
          if (!task) throw new Error('Missing weekly task');
          const execute = () =>
            weeklyReviewJob(
              { db, config, firestoreStore: store ?? undefined },
              task,
              () => now,
              calendarReader,
            );
          expect(await execute()).toMatchObject({ summary: 'Weekly review saved' });
          const [id] = await taskMessages(task.id);
          if (!id) throw new Error('Missing weekly message');
          const message = await read(id);
          expect(message?.parts).toContainEqual(
            expect.objectContaining({
              type: 'data-card',
              data: expect.objectContaining({
                review: 'weekly',
                sections: expect.arrayContaining([
                  expect.objectContaining({
                    title: 'Birthday shipping',
                    items: expected.map((entry) =>
                      expect.objectContaining({
                        source: expect.objectContaining({
                          kind: 'gift-ship-by',
                          occasionId: entry.id,
                          due: entry.due,
                          ...(entry.key && { key: entry.key }),
                        }),
                      }),
                    ),
                  }),
                ]),
              }),
            }),
          );
          expect(await execute()).toMatchObject({ summary: 'Weekly review saved' });
          expect(await taskMessages(task.id)).toEqual([id]);
          return id;
        };
        const sunday = await review('2031-03-03T02:00:00Z', [
          { id: preview.id, due: '2031-03-03' },
        ]);
        expect((await readOccasion(preview.id))?.shipReminderOccurrence ?? null).toBeNull();
        const monday = await brief(await fire('2031-03-03T15:45:00Z'));
        if (monday.outcome?.kind !== 'delivered') throw new Error('Missing Monday reminder');
        expect(monday.outcome.messageId).not.toBe(sunday);
        expect(JSON.stringify((await read(monday.outcome.messageId))?.parts)).toContain(
          'Ship by March 3 · Sunday Preview’s birthday',
        );
        expect((await readOccasion(preview.id))?.shipReminderOccurrence).toBe('2031-03-17');

        // When recovery is the first delivery on Monday, only today's
        // deadline is fulfilled. The later preview still needs a Tuesday card.
        await review('2031-03-10T14:00:00Z', [
          { id: sameDay.id, due: '2031-03-10' },
          { id: laterDay.id, due: '2031-03-11' },
        ]);
        const afterCatchUp = await fire('2031-03-10T14:45:00Z');
        expect((await brief(afterCatchUp)).outcome).toEqual({ kind: 'quiet' });
        expect(await taskMessages(afterCatchUp.id)).toEqual([]);
        // Credit belongs to the recovered review, not a phantom daily receipt.
        expect((await readOccasion(sameDay.id))?.shipReminderOccurrence ?? null).toBeNull();
        expect((await readOccasion(laterDay.id))?.shipReminderOccurrence ?? null).toBeNull();
        expect((await brief(await fire('2031-03-11T14:45:00Z'))).outcome).toMatchObject({
          kind: 'delivered',
        });
        expect((await readOccasion(laterDay.id))?.shipReminderOccurrence).toBe('2031-03-25');

        // The six-slot preview must favor earlier civil dates, including a same-day
        // tie at the limit. Seed later deadlines first to exercise the ranking.
        const candidates = [];
        for (const [index, day] of [23, 20, 20, 20, 20, 19, 18, 17].entries()) {
          const row = await seed(`Shipping capacity fixture ${index}`, 3, day + 7, 7);
          const key = createHash('sha256')
            .update(JSON.stringify(['weekly-birthday-ship', row.id, `2031-03-${day + 7}`]))
            .digest('hex');
          candidates.push({ id: row.id, due: `2031-03-${day}`, key });
        }
        candidates.sort((a, b) => a.due.localeCompare(b.due) || a.key.localeCompare(b.key));
        const selectedShipping = candidates.slice(0, 6);
        const capacityMessage = await review('2031-03-17T01:00:00Z', selectedShipping);
        for (const [index, { key }] of candidates.entries()) {
          const name = `weekly-birthday-ship:${agentId}:${key}`;
          const receipt = store
            ? (await store.doc('maintenanceCursors', name).get()).get('cursor')
            : (
                await db
                  .select({ cursor: maintenanceCursors.cursor })
                  .from(maintenanceCursors)
                  .where(eq(maintenanceCursors.name, name))
              )[0]?.cursor;
          expect(receipt).toBe(index < 6 ? capacityMessage : undefined);
        }

        console.log(
          'D6_SAVED_CARDS',
          JSON.stringify({
            driver,
            shipped,
            moved,
            rescheduled,
            wish,
            rollover,
            preparation,
            birthday,
            readyAndShip,
            newYearPreparation,
            januaryWish,
            changedPreparation,
            quietShippingTaskId: shippingTask.id,
            correctedShipping,
            weeklyShippingCapacity: { messageId: capacityMessage, selected: selectedShipping },
            mixed: {
              messageId: mixed.outcome.messageId,
              lead: briefing?.lead,
              count: briefing?.morningStackCount,
              ranked: ranked.map(({ data }) => [data?.category, data?.title]),
              withdrawnOccasionId: withdrawnMixed.id,
            },
          }),
        );
      } finally {
        vi.unstubAllEnvs();
        resetConfigForTest();
        vi.useRealTimers();
        if (store) await disposeStore(store);
        await isolated?.close();
      }
    },
    90_000,
  );
}
