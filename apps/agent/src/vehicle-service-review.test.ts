import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dismissPulseCard, pulseCardRating } from '@assistant/application/chat';
import { pulseCardRatingsView } from '@assistant/application/proactive-health';
import {
  proactivePublishingCostsView,
  savedPulseDeliveriesView,
} from '@assistant/application/tasks';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { executeTask, runDueSchedules } from '@assistant/core';
import {
  agents,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  emailIngest,
  maintenanceCursors,
  messages,
  proactiveMoments,
  schedules,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  decodeRecord,
  FirestoreApplicationChatPersistence,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  firestoreBriefingCostPublications,
  firestoreBriefingPublicationEvidence,
  firestorePulseCardRatings,
  firestoreSavedPulseDeliveryClaims,
} from '@assistant/firestore';
import {
  type Records,
  savedScheduledPublicationClaims,
  WEEKLY_REVIEW_SCHEDULE,
  WEEKLY_REVIEW_TEMPLATE_KEY,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { ensureWeeklyReviewSchedule } from './awareness-schedule.js';
import { vehicleReplay, vehicleServiceReplay } from './h1-vehicle-replay-case.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { type ReplayTick, scoreReplayCase } from './proactive-replay-score.js';
import { weeklyReviewJob } from './weekly-review-job.js';
import { vehicleMomentId } from './weekly-vehicle-service.js';

const space = { provider: 'synthetic', model: 'service-review', dimensions: 1536, revision: '1' };
const from = vehicleReplay.from;
const currentLink = vehicleReplay.link;
const oldLink = 'https://dealer.example.test/service/old';
const firstSunday = new Date(vehicleReplay.weeklyAt);

describe('D9 vehicle-service Sunday review', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    const scenarios = [
      'maintenance-due',
      'missed-recovery',
      'missed-with-reminder-link',
      ...(driver === 'firestore'
        ? (['weekly-vehicle-activity', 'weekly-vehicle-activity-surplus-failure'] as const)
        : []),
    ] as const;
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST).each(scenarios)(
      `publishes one %s card and ledger entry on ${driver}`,
      async (scenario) => {
        let clock = new Date('2026-12-11T17:00:00Z');
        const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
        const store = driver === 'firestore' ? emulatorStore(() => clock) : undefined;
        const db =
          sql?.db ??
          new Proxy({} as Db, {
            get() {
              throw new Error('Unexpected PostgreSQL access in Firestore mode');
            },
          });
        const agentId = randomUUID();
        const owner = {
          id: agentId,
          email: 'maintenance-owner@example.test',
          name: 'Synthetic owner',
          timezone: 'America/Los_Angeles',
          workspacePrefix: `maintenance/${agentId}`,
        };
        try {
          if (store) {
            vi.stubEnv('PROACTIVE_VEHICLE_SERVICE_PREVIEW_ENABLED', 'true');
            resetConfigForTest();
            await store.doc('agents', agentId).set(owner);
            await ensureWeeklyReviewSchedule(store, agentId, new Date(+firstSunday - 60_000));
          } else {
            await db.insert(agents).values(owner);
            await db.insert(schedules).values({
              ...WEEKLY_REVIEW_SCHEDULE,
              agentId,
              seedTemplateKey: WEEKLY_REVIEW_TEMPLATE_KEY,
              nextRunAt: firstSunday,
            });
          }
          const persistence = store
            ? createFirestoreExecutionPersistence(store, agentId, space)
            : {
                ...createPostgresExecutionPersistence(db),
                emailSync: createPostgresEmailSyncRepository(db, agentId),
              };
          const config: ReturnType<typeof loadConfig> = {
            ...loadConfig(),
            PERSISTENCE_DRIVER: driver,
            PROACTIVE_VEHICLE_SERVICE_PREVIEW_ENABLED: true,
            FIRESTORE_AGENT_ID: agentId,
            EMAIL_INGEST_MODE: 'direct' as const,
            GMAIL_SYNC_ENABLED: 'true',
            ASSISTANT_MODULES: ['google'],
          };
          const notices = vi.fn(async () => {
            throw new Error('Unexpected notification');
          });
          const appointment = `Service appointment: ${vehicleReplay.booking} at ${vehicleReplay.appointmentAt}.`;
          const rebooking = 'Service appointment: SYN-NEW-BOOKING at 2026-12-29T16:00:00Z.';
          const admit = async (
            cycle: string,
            revision: number,
            links: string[],
            day: number,
            status: 'due' | 'booked' | 'missed' | 'rebooked' = 'due',
            appointmentLine = appointment,
          ) => {
            clock = new Date(`2026-12-${day}T${status === 'missed' ? '19' : '17'}:00:00Z`);
            const id = randomUUID();
            const body = [
              `Vehicle service: IONIQ 5; Vehicle: SYN-VEHICLE; Cycle: ${cycle}; Revision: ${revision}; Status: ${status}.`,
              ...(status === 'due' ? [] : [appointmentLine]),
              ...links.map((url) => `Dealer booking link: ${url}`),
            ].join('\n');
            const deps = {
              persistence,
              config,
              durableEmailObservers: [
                {
                  identity: {
                    key: 'google.direct-email-routing',
                    version: 1,
                    workClass: 'idempotent_db',
                  },
                },
              ],
              googleClient: {
                configured: () => true,
                api: async () => ({
                  id,
                  threadId: `synthetic-${cycle}`,
                  internalDate: String(+clock),
                  labelIds: ['INBOX'],
                  payload: {
                    headers: [
                      { name: 'From', value: from },
                      { name: 'Subject', value: 'Synthetic service reminder' },
                      {
                        name: 'Authentication-Results',
                        value: 'mx.google.com; dmarc=pass header.from=dealer.example.test',
                      },
                    ],
                    mimeType: 'text/plain',
                    body: { data: Buffer.from(body).toString('base64url') },
                  },
                }),
              },
              router: {
                object: async () => ({
                  ok: true,
                  object: {
                    category: 'transactional',
                    actionable: false,
                    importance: 3,
                    dates: [],
                    reason: 'Synthetic maintenance reminder',
                  },
                }),
              },
              notifyOwner: notices,
              operationalReady: async () => true,
            } as unknown as EmailSyncDeps;
            expect(
              await processMessage(deps, agentId, owner.email, new Map([[from, 'known']]), id),
            ).toBe('triaged');
            return `gmail:${id}`;
          };

          const failSurplus = scenario === 'weekly-vehicle-activity-surplus-failure';
          if (scenario === 'weekly-vehicle-activity' || failSurplus) {
            if (!store) throw new Error('Missing vehicle Activity store');
            const firestore = store;
            const repository = new FirestoreScheduleRepository(firestore);
            const read = firestoreBriefingPublicationEvidence(firestore, true);
            const counts = async (id = agentId) =>
              (await read(id, new Date(+clock + 1))).weeklyVehicleCandidates;
            const unavailable = new Proxy(
              {},
              {
                get() {
                  throw new Error('Unexpected tool or model call in Weekly Review');
                },
              },
            );
            const executor: Parameters<typeof executeTask>[0] = {
              db,
              persistence,
              router: unavailable as Parameters<typeof executeTask>[0]['router'],
              dispatcher: unavailable as Parameters<typeof executeTask>[0]['dispatcher'],
              weeklyReviewJob: async (task) => {
                const result = await weeklyReviewJob(
                  { config, db, firestoreStore: firestore },
                  task,
                  () => clock,
                  async () => ({ events: [], complete: true }),
                );
                // A saved message alone is insufficient while the task is still running.
                expect(await counts()).toBeNull();
                return result;
              },
            };
            const run = async (now: Date) => {
              clock = now;
              const fired = await runDueSchedules(repository, owner.timezone, {
                now,
                isJobEnabled: (job) => job === 'weekly-review.compose',
              });
              const taskId = fired.find(({ schedule }) => schedule === 'weekly-review')?.taskId;
              if (!taskId) throw new Error('Missing Weekly Review task');
              const task = await persistence.executionContext.getTask(agentId, taskId);
              if (!task) throw new Error('Missing scheduled Sunday occurrence');
              const execute = () => executeTask(executor, task.id, task.queueGeneration);
              expect(await execute()).toMatchObject({
                outcome: 'done',
                detail: 'Weekly review saved',
              });
              expect((await firestore.doc('tasks', task.id).get()).get('status')).toBe('done');
              const saved = await firestore
                .collection('messages')
                .where('taskId', '==', task.id)
                .get();
              expect(saved.size).toBe(1);
              const [message] = saved.docs;
              if (!message) throw new Error('Missing saved vehicle review');
              return { message, execute };
            };
            await admit('PRIOR', 1, [currentLink], 18);
            await run(firstSunday);
            expect(await counts()).toEqual({ produced: 1, capacityHeld: 0 });

            // Neither last week's cycle nor the withdrawn and ambiguous reminders
            // compete with the current, distinct service cycles.
            await admit('PRIOR', 2, [currentLink], 21);
            const withdrawn = await admit('WITHDRAWN', 1, [currentLink], 22);
            const ingest = await persistence.emailSync?.ingestRecord(withdrawn);
            if (!ingest) throw new Error('Missing vehicle source');
            await firestore.doc('emailIngest', ingest.id).delete();
            await admit('AMBIGUOUS', 1, [currentLink, oldLink], 23);
            const sources = new Map<string, string>();
            const admitCycle = async (cycle: string, revision: number, day: number) => {
              const key = `vehicle-service:${createHash('sha256')
                .update(JSON.stringify([agentId, from, vehicleReplay.vehicleRef, cycle]))
                .digest('hex')}`;
              sources.set(key, await admit(cycle, revision, [currentLink], day));
            };
            for (let index = 0; index < (failSurplus ? 8 : 9); index++) {
              await admitCycle(`SERVICE-${index}`, 1, 24);
            }
            await admitCycle('SERVICE-0', 2, 25);
            const eligible = new Set(sources.keys());
            const secondSunday = () => run(new Date('2026-12-28T02:00:00Z'));
            const attempts: string[][] = [];
            const failEighthRead = async () => {
              // Only the eighth eligible cycle is outside normal publication work.
              // Identify it by its real receipt path in the publisher's read order.
              const paths = new Map(
                [...eligible].map((key) => [
                  firestore.doc('proactiveMoments', vehicleMomentId(agentId, key)).path,
                  key,
                ]),
              );
              const begin = firestore.db.runTransaction.bind(firestore.db);
              const spy = vi
                .spyOn(firestore.db, 'runTransaction')
                .mockImplementation((callback, options) =>
                  begin((tx) => {
                    const checked: string[] = [];
                    return callback(
                      new Proxy(tx, {
                        get(target, property, receiver) {
                          if (property !== 'get') return Reflect.get(target, property, receiver);
                          return async (ref: { path?: string }) => {
                            const key = ref.path && paths.get(ref.path);
                            if (key) {
                              if (!checked.length) attempts.push(checked);
                              checked.push(key);
                              if (checked.length === 8)
                                throw new Error('Optional vehicle read failed');
                            }
                            return Reflect.apply(target.get, target, [ref]);
                          };
                        },
                      }),
                    );
                  }, options),
                );
              try {
                return await secondSunday();
              } finally {
                spy.mockRestore();
              }
            };
            const { message, execute } = await (failSurplus ? failEighthRead() : secondSunday());
            const original = message.data();
            const messageId = original.id as string;
            const parts = original.parts as { type: string; data?: Record<string, unknown> }[];
            const marker = { messageId, produced: 9, selected: 7 };
            const witness = parts.find(
              ({ type }) => type === 'data-weekly-review-publication',
            )?.data;
            expect(witness).toBeDefined();
            expect(witness?.vehicleCandidates).toEqual(failSurplus ? undefined : marker);
            const cards = parts.filter(
              ({ type, data }) => type === 'data-card' && data?.kind === 'status',
            );
            expect(cards).toHaveLength(7);
            const keys = cards.map(({ data }) => data?.id as string);
            expect(new Set(keys).size).toBe(7);
            expect(keys.every((key) => eligible.has(key))).toBe(true);
            const receipts = (
              await firestore.collection('proactiveMoments').where('agentId', '==', agentId).get()
            ).docs.filter(
              (row) => row.get('kind') === 'vehicle-service' && row.get('messageId') === messageId,
            );
            expect(receipts.map((row) => row.get('momentKey')).sort()).toEqual([...keys].sort());
            const expected = failSurplus ? null : { produced: 9, capacityHeld: 2 };
            expect(await counts()).toEqual(expected);
            expect(await execute()).toMatchObject({ outcome: 'not_claimable' });
            expect(await counts()).toEqual(expected);
            expect(await counts(randomUUID())).toBeNull();
            if (failSurplus) {
              expect(attempts.map((checked) => checked.length)).toEqual([8, 7]);
              expect(attempts[0]?.slice(0, 7)).toEqual(keys);
              expect(attempts[1]).toEqual(keys);
              const claims = savedScheduledPublicationClaims(
                await firestoreBriefingCostPublications(firestore)(agentId, new Date(+clock + 1)),
              );
              expect(
                claims
                  .filter(({ kind }) => kind === 'vehicle-service')
                  .map(({ momentKey }) => momentKey)
                  .sort(),
              ).toEqual([...keys].sort());
              expect(notices).not.toHaveBeenCalled();
              return;
            }

            const [receipt] = receipts;
            if (!receipt) throw new Error('Missing saved service receipt');
            const cardId = receipt.get('momentKey') as string;
            const otherId = keys.find((key) => key !== cardId);
            const channel = sources.get(cardId);
            if (!otherId || !channel) throw new Error('Missing vehicle feedback source');
            expect(cards.every(({ data }) => data?.pulseRatingAvailable === true)).toBe(true);
            const chat = new FirestoreApplicationChatPersistence(firestore, agentId);
            const rating = new FirestorePulseCardRatingRepository(firestore);
            const target = { conversationId: original.conversationId as string, messageId, cardId };
            const sibling = { ...target, cardId: otherId };
            const activity = async () => {
              const rows = await pulseCardRatingsView(
                firestorePulseCardRatings(firestore),
                agentId,
                new Date(+clock + 1),
              );
              if (!rows) throw new Error('Missing vehicle feedback report');
              return rows.find(({ label }) => label === 'Vehicle maintenance');
            };
            const summary = { label: 'Vehicle maintenance', eligible: 7, rated: 0, useful: 0 };
            expect(await activity()).toEqual(summary);
            const useful = {
              verdict: 'useful',
              expectedRevision: 0,
              operationId: randomUUID(),
            } as const;
            const vote = await pulseCardRating(chat, rating, target, useful);
            expect(vote).toMatchObject({ receipt: { verdict: 'useful', revision: 1 } });
            expect(await pulseCardRating(chat, rating, target, useful)).toEqual(vote);
            expect(await activity()).toEqual({ ...summary, rated: 1, useful: 1 });
            const changed = {
              verdict: 'not_useful',
              reason: 'already_knew',
              expectedRevision: 1,
              operationId: randomUUID(),
            } as const;
            const revised = await pulseCardRating(chat, rating, target, changed);
            expect(revised).toMatchObject({
              receipt: { verdict: 'not_useful', revision: 2 },
              feedback: { reason: changed.reason, operationId: changed.operationId },
            });
            expect(await pulseCardRating(chat, rating, target, changed)).toEqual(revised);
            expect(await activity()).toEqual({ ...summary, rated: 1 });
            const operationId = randomUUID();
            const dismissal = await dismissPulseCard(chat, rating, target, operationId);
            expect(dismissal).toMatchObject({ operationId });
            expect(await dismissPulseCard(chat, rating, target, operationId)).toEqual(dismissal);
            const reopened = new FirestorePulseCardRatingRepository(firestore);
            expect(await pulseCardRating(chat, reopened, target)).toEqual({
              ...revised,
              dismissal,
            });
            const unrated = { conflict: false, receipt: { verdict: null, revision: 0 } };
            expect(await pulseCardRating(chat, reopened, sibling)).toEqual(unrated);
            const rated = { ...summary, rated: 1, dismissed: 1 };
            expect(await activity()).toEqual(rated);
            expect((await message.ref.get()).get('parts')).toEqual(parts);
            const binding = firestore.doc('pulseCardRatings', messageId);
            const saved = (await binding.get()).get('cards');
            expect(saved).toHaveLength(7);
            for (const row of saved) expect(row.weeklyVehicleProof).toMatch(/^[a-f0-9]{64}$/);
            for (const secret of [currentLink, from, channel, 'IONIQ', 'SYN-VEHICLE'])
              expect(JSON.stringify(saved)).not.toContain(secret);

            try {
              await binding.update({
                cards: saved.map((row: { cardId: string }) =>
                  row.cardId === cardId ? { ...row, weeklyVehicleProof: '0'.repeat(64) } : row,
                ),
              });
              expect(await pulseCardRating(chat, reopened, target)).toBeNull();
              expect(await pulseCardRating(chat, reopened, sibling)).toEqual(unrated);
              expect(await activity()).toEqual({ ...summary, eligible: 6 });
            } finally {
              await binding.update({ cards: saved });
            }
            const expectDenied = async () => {
              expect(await pulseCardRating(chat, reopened, target)).toBeNull();
              expect(
                await pulseCardRating(chat, reopened, target, {
                  ...useful,
                  expectedRevision: 2,
                  operationId: randomUUID(),
                }),
              ).toBeNull();
              expect(await dismissPulseCard(chat, reopened, target, randomUUID())).toBeNull();
              expect((await binding.get()).get('cards')).toEqual(saved);
            };
            vi.stubEnv('PROACTIVE_VEHICLE_SERVICE_PREVIEW_ENABLED', 'false');
            resetConfigForTest();
            try {
              await expectDenied();
              expect(await activity()).toBeUndefined();
            } finally {
              vi.stubEnv('PROACTIVE_VEHICLE_SERVICE_PREVIEW_ENABLED', 'true');
              resetConfigForTest();
            }
            const email = await persistence.emailSync?.ingestRecord(channel);
            if (!email) throw new Error('Missing active vehicle email');
            const emailRef = firestore.doc('emailIngest', email.id);
            const source = (await emailRef.get()).data();
            if (!source) throw new Error('Missing saved vehicle email');
            try {
              await emailRef.delete();
              await expectDenied();
              expect(await pulseCardRating(chat, reopened, sibling)).toEqual(unrated);
              expect(await activity()).toEqual({ ...summary, eligible: 6 });
            } finally {
              await emailRef.set(source);
            }
            try {
              await message.ref.update({
                parts: parts.map((part) =>
                  part.data?.id === cardId
                    ? {
                        ...part,
                        data: {
                          ...part.data,
                          link: { label: 'Book dealer service', url: oldLink },
                        },
                      }
                    : part,
                ),
              });
              await expectDenied();
            } finally {
              await message.ref.set(original);
            }
            try {
              await receipt.ref.update({ messageId: randomUUID() });
              await expectDenied();
              expect(await counts()).toBeNull();
              await receipt.ref.delete();
              expect(await counts()).toBeNull();
            } finally {
              await receipt.ref.set(receipt.data());
            }
            expect(await counts()).toEqual(expected);
            const copyId = randomUUID();
            const copy = firestore.doc('messages', copyId);
            try {
              await copy.create({ ...original, id: copyId });
              expect(await counts()).toBeNull();
              expect(
                await pulseCardRating(chat, reopened, { ...target, messageId: copyId }),
              ).toBeNull();
              await message.ref.update({ hiddenAt: clock });
              await expectDenied();
              expect(await counts()).toBeNull();
            } finally {
              await copy.delete();
              await message.ref.set(original);
            }
            const withMarker = (replacement?: Record<string, unknown>) =>
              parts.map((part) => {
                if (part.type !== 'data-weekly-review-publication') return part;
                const data = { ...part.data };
                delete data.vehicleCandidates;
                if (replacement) data.vehicleCandidates = replacement;
                return { ...part, data };
              });
            try {
              for (const changed of [
                withMarker(),
                withMarker({ ...marker, messageId: randomUUID() }),
                withMarker({ ...marker, produced: 6 }),
                withMarker({ ...marker, selected: 6 }),
                withMarker({ ...marker, produced: 9.5 }),
                [
                  ...parts,
                  {
                    type: 'data-card',
                    data: { kind: 'status', id: 'unrelated', title: 'Other status' },
                  },
                ],
              ]) {
                await message.ref.update({ parts: changed });
                expect(await counts()).toBeNull();
              }
            } finally {
              await message.ref.set(original);
            }
            expect(await counts()).toEqual(expected);
            expect(await activity()).toEqual(rated);
            expect(await pulseCardRating(chat, reopened, target)).toEqual({
              ...revised,
              dismissal,
            });
            expect(notices).not.toHaveBeenCalled();
            return;
          }

          const reminders: string[] = [];
          for (let index = 0; index < 6; index++) {
            const latest = index === 4;
            reminders.push(
              await admit(
                vehicleReplay.cycle,
                latest ? 2 : 1,
                [latest ? currentLink : oldLink],
                11 + index,
              ),
            );
          }
          await admit('AMBIGUOUS', 1, [currentLink, oldLink], 17);
          await admit('UNRELATED', 1, ['https://unrelated.example.test/book'], 18);

          const withdraw = async (id: string) => {
            const ingest = await persistence.emailSync?.ingestRecord(id);
            if (!ingest) throw new Error('Missing withdrawn intake');
            const withdrawnId = store
              ? (await store.doc('emailIngest', ingest.id).get()).get('admittedSourceId')
              : (await db.select().from(emailIngest).where(eq(emailIngest.id, ingest.id)))[0]
                  ?.admittedSourceId;
            if (typeof withdrawnId !== 'string')
              throw new Error('Missing withdrawn canonical message');
            if (store) await store.doc('messages', withdrawnId).delete();
            else await db.delete(messages).where(eq(messages.id, withdrawnId));
          };

          let booked: string | undefined;
          let missed: string | undefined;
          if (scenario !== 'maintenance-due') {
            booked = await admit(vehicleReplay.cycle, 3, [], 17, 'booked');
            missed = await admit(
              vehicleReplay.cycle,
              4,
              scenario === 'missed-recovery' ? [currentLink] : [],
              18,
              'missed',
            );
            await admit('SYN-CYCLE', 1, [], 19, 'rebooked', rebooking);

            await admit('PAST-ONLY', 1, [currentLink], 17, 'booked');

            await admit('REBOOKED', 1, [], 17, 'booked');
            await admit('REBOOKED', 2, [currentLink], 18, 'missed');
            await admit('REBOOKED', 3, [], 19, 'rebooked', rebooking);

            await admit('WRONG-OCCURRENCE', 1, [], 17, 'booked');
            await admit('WRONG-OCCURRENCE', 2, [], 17, 'rebooked', rebooking);
            await admit('WRONG-OCCURRENCE', 3, [currentLink], 18, 'missed');

            await admit('WITHDRAWN', 1, [], 17, 'booked');
            await withdraw(await admit('WITHDRAWN', 2, [currentLink], 18, 'missed'));
          }
          if (scenario === 'missed-with-reminder-link') {
            await admit('SUPERSEDED-LINK', 1, [oldLink], 13);
            await admit('SUPERSEDED-LINK', 2, [], 14);
            await admit('SUPERSEDED-LINK', 3, [], 17, 'booked');
            await admit('SUPERSEDED-LINK', 4, [], 18, 'missed');

            await admit('LINK-CHANGED-AT-BOOKING', 1, [currentLink], 14);
            await admit('LINK-CHANGED-AT-BOOKING', 2, [oldLink], 17, 'booked');
            await admit('LINK-CHANGED-AT-BOOKING', 3, [], 18, 'missed');

            await admit('AMBIGUOUS-MISSED-LINK', 1, [currentLink], 14);
            await admit('AMBIGUOUS-MISSED-LINK', 2, [], 17, 'booked');
            await admit('AMBIGUOUS-MISSED-LINK', 3, [currentLink, oldLink], 18, 'missed');

            await withdraw(await admit('WITHDRAWN-REMINDER-LINK', 1, [currentLink], 14));
            await admit('WITHDRAWN-REMINDER-LINK', 2, [], 17, 'booked');
            await admit('WITHDRAWN-REMINDER-LINK', 3, [], 18, 'missed');
          }

          const repo = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          const receipt = async () => {
            const key = `weekly-review-v1:${agentId}`;
            const cursor = store
              ? (await store.doc('maintenanceCursors', key).get()).get('cursor')
              : (
                  await db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, key))
                )[0]?.cursor;
            if (typeof cursor !== 'string') throw new Error('Missing weekly decision');
            return JSON.parse(cursor) as { messageId: string | null };
          };
          const runReview = async (now: Date, concurrent: boolean) => {
            clock = now;
            const fired = await runDueSchedules(repo, owner.timezone, {
              now,
              isJobEnabled: (job) => job === 'weekly-review.compose',
            });
            const tasks = await Promise.all(
              fired
                .filter(({ schedule }) => schedule === 'weekly-review')
                .map(({ taskId }) => persistence.executionContext.getTask(agentId, taskId)),
            );
            const task = tasks.find((candidate) => Boolean(candidate));
            if (!task) throw new Error('Missing scheduled Sunday task');
            const run = () =>
              weeklyReviewJob(
                { config, db, firestoreStore: store },
                task,
                () => clock,
                async () => ({ events: [], complete: true }),
              );
            if (concurrent) {
              expect(await Promise.all([run(), run()])).toEqual([
                { done: true, summary: 'Weekly review saved' },
                { done: true, summary: 'Weekly review saved' },
              ]);
              expect(await run()).toEqual({ done: true, summary: 'Weekly review saved' });
            } else expect(await run()).toEqual({ done: true, summary: 'Weekly review quiet' });
            const saved = store
              ? (await store.collection('messages').where('taskId', '==', task.id).get()).size
              : (
                  await db
                    .select({ id: messages.id })
                    .from(messages)
                    .where(eq(messages.taskId, task.id))
                ).length;
            expect(saved).toBe(concurrent ? 1 : 0);
            return receipt();
          };
          const first = await runReview(firstSunday, true);
          if (!first.messageId) throw new Error('Missing maintenance review message');
          const rawParts: unknown = store
            ? (await store.doc('messages', first.messageId).get()).get('parts')
            : (await db.select().from(messages).where(eq(messages.id, first.messageId)))[0]?.parts;
          if (!Array.isArray(rawParts)) throw new Error('Missing saved review card parts');
          const parts = rawParts as { type?: string; data?: { kind?: string; id?: string } }[];
          const cards = parts.filter(
            (part) => part.type === 'data-card' && part.data?.kind === 'status',
          );
          expect(cards).toEqual([
            {
              type: 'data-card',
              data: {
                kind: 'status',
                id: expect.stringMatching(/^vehicle-service:/),
                title: 'IONIQ 5 maintenance due',
                detail:
                  scenario !== 'maintenance-due'
                    ? 'The dealer reported that the service appointment was missed.'
                    : 'A dealer reminder says this service is due.',
                link: { label: 'Book dealer service', url: currentLink },
                ...(store ? { pulseRatingAvailable: true } : {}),
              },
            },
          ]);
          if (store) {
            const firestore = store;
            const messageId = first.messageId;
            const key = cards[0]?.data?.id;
            if (!key) throw new Error('Missing saved vehicle card key');
            const asOf = new Date(+clock + 1);
            async function readReport() {
              const claims = await firestoreSavedPulseDeliveryClaims(firestore)(agentId, asOf);
              const publications = await firestoreBriefingCostPublications(firestore)(
                agentId,
                asOf,
              );
              return {
                delivered: await savedPulseDeliveriesView(
                  async () => [...claims, ...savedScheduledPublicationClaims(publications)],
                  agentId,
                  asOf,
                ),
                costs: proactivePublishingCostsView(claims, publications),
              };
            }
            const report = await readReport();
            expect(report.delivered?.byKind).toContainEqual({
              label: 'Vehicle maintenance',
              delivered: 1,
              recordOnly: 0,
            });
            expect(report.costs.byKind).toContainEqual({
              label: 'Vehicle maintenance',
              saved: 1,
              shared: 1,
              unknown: 0,
            });
            if (scenario === 'maintenance-due') {
              const [vehicle] = (
                await firestore
                  .collection('proactiveMoments')
                  .where('agentId', '==', agentId)
                  .where('momentKey', '==', key)
                  .get()
              ).docs;
              if (!vehicle) throw new Error('Missing vehicle receipt');
              const original = vehicle.data();
              expect(original.messageId).toBe(messageId);
              const message = firestore.doc('messages', messageId);
              const recordOnly = async () =>
                expect((await readReport()).delivered?.byKind).toContainEqual({
                  label: 'Vehicle maintenance',
                  delivered: 0,
                  recordOnly: 1,
                });
              await vehicle.ref.update({ messageId: randomUUID() });
              try {
                await recordOnly();
              } finally {
                await vehicle.ref.set(original);
              }
              await message.update({
                parts: parts.map((part) =>
                  part.data?.id === key
                    ? { ...part, data: { ...part.data, kind: 'proactive-alert' } }
                    : part,
                ),
              });
              try {
                await recordOnly();
              } finally {
                await message.update({ parts: rawParts });
              }
              const legacy = { ...original };
              delete legacy.messageId;
              const cursor = firestore.doc('maintenanceCursors', `weekly-review-v1:${agentId}`);
              const current = (await cursor.get()).data();
              if (!current) throw new Error('Missing current Weekly Review decision');
              await vehicle.ref.set(legacy);
              try {
                expect((await readReport()).delivered?.byKind).toContainEqual({
                  label: 'Vehicle maintenance',
                  delivered: 1,
                  recordOnly: 0,
                });
                await cursor.update({
                  cursor: JSON.stringify({
                    ...JSON.parse(current.cursor),
                    messageId: randomUUID(),
                  }),
                });
                await recordOnly();
              } finally {
                await cursor.set(current);
                await vehicle.ref.set(original);
              }
              await message.update({ hiddenAt: clock });
              try {
                await recordOnly();
              } finally {
                await message.update({ hiddenAt: null });
              }
              expect(await readReport()).toEqual(report);
            }
          }
          if (scenario === 'maintenance-due') {
            const later = 'Service appointment: SYN-LATER at 2026-12-24T16:00:00Z.';
            await admit('SYN-CYCLE', 3, [], 23, 'booked', later);
            await admit('SYN-CYCLE', 4, [currentLink], 24, 'missed', later);
          }
          expect((await runReview(new Date('2026-12-28T02:00:00Z'), false)).messageId).toBeNull();
          const ledger = store
            ? (
                await store.collection('proactiveMoments').where('agentId', '==', agentId).get()
              ).docs.map((doc) => decodeRecord<Records['proactiveMoments']>(doc.data()))
            : await db.select().from(proactiveMoments).where(eq(proactiveMoments.agentId, agentId));
          expect(ledger).toEqual([
            expect.objectContaining({
              kind: 'vehicle-service',
              momentKey: cards[0]?.data?.id,
              pinged: false,
            }),
          ]);
          expect(notices).not.toHaveBeenCalled();
          if (scenario === 'missed-recovery' && booked && missed) {
            const [booking, missedAppointment] = await Promise.all(
              [booked, missed].map((id) => persistence.emailSync?.ingestRecord(id)),
            );
            const expectedId = `vehicle-service:${createHash('sha256')
              .update(
                JSON.stringify([agentId, from, vehicleReplay.vehicleRef, vehicleReplay.cycle]),
              )
              .digest('hex')}`;
            const card = cards[0]?.data as
              | { id?: string; detail?: string; link?: { url?: string } }
              | undefined;
            const loadTime = new Date(ledger[0]?.deliveredAt ?? 0);
            const quiet = (name: string): ReplayTick => ({
              name,
              reason: 'already recorded',
              selected: null,
              elapsedMinutes: 0,
              candidates: null,
              moments: [],
              ownerNotices: 0,
              pushSinkCalls: 0,
              pushAcknowledged: false,
            });
            const sample = scoreReplayCase(
              vehicleServiceReplay,
              [
                {
                  name: 'Sunday service review',
                  elapsedMinutes: (+loadTime - +firstSunday) / 60_000,
                  candidates: 1,
                  selected: 'vehicle-service',
                  reason: null,
                  ownerNotices: 1,
                  pushSinkCalls: 0,
                  pushAcknowledged: false,
                  moments: [
                    {
                      kind: 'vehicle-service',
                      exactSource:
                        card?.id === expectedId && Boolean(missedAppointment?.admittedSourceId),
                      elapsedMinutes: (+loadTime - +firstSunday) / 60_000,
                      durableCard: Boolean(first.messageId && card),
                      durablePushAcknowledged: false,
                      groundedCard:
                        card?.link?.url === vehicleReplay.link &&
                        Boolean(card.detail?.includes('missed')),
                    },
                  ],
                },
                quiet('same Sunday occurrence'),
                quiet('following Sunday'),
              ],
              {
                reminders: reminders.length,
                confirmedBooking: Boolean(booking?.admittedSourceId),
                explicitMissedStatus: Boolean(missedAppointment?.admittedSourceId),
                linkReadBack: card?.link?.url === vehicleReplay.link,
              },
            );
            const directory = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
            if (directory)
              writeFileSync(
                join(directory, `${driver}-vehicle.json`),
                JSON.stringify([sample], null, 2),
              );
            expect(sample.findings).toEqual([]);
          }
        } finally {
          if (store) {
            vi.unstubAllEnvs();
            resetConfigForTest();
            await disposeStore(store);
          }
          if (sql) await sql.close();
        }
      },
      90_000,
    );
  }
});
