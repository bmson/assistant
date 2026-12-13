import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  proactivePublishingCostsView,
  savedPulseDeliveriesView,
} from '@assistant/application/tasks';
import { loadConfig } from '@assistant/config';
import { runDueSchedules } from '@assistant/core';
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
  FirestoreScheduleRepository,
  firestoreBriefingCostPublications,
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

const space = { provider: 'synthetic', model: 'service-review', dimensions: 1536, revision: '1' };
const from = vehicleReplay.from;
const currentLink = vehicleReplay.link;
const oldLink = 'https://dealer.example.test/service/old';
const firstSunday = new Date(vehicleReplay.weeklyAt);

describe('D9 vehicle-service Sunday review', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it
      .skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)
      .each(['maintenance-due', 'missed-recovery', 'missed-with-reminder-link'] as const)(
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
          if (store) await disposeStore(store);
          if (sql) await sql.close();
        }
      },
      90_000,
    );
  }
});
