import { randomUUID } from 'node:crypto';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { executeTask, getAgent } from '@assistant/core';
import {
  agents,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresSignalRepository,
  type Db,
  emailIngest,
  maintenanceCursors,
  proactiveMoments,
  schedules,
  tasks,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSignalRepository,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import { googleModule, installModules, type OwnerNotifier } from '@assistant/modules';
import {
  embeddingModelId,
  PROACTIVE_AWARENESS_SCHEDULE,
  RENEWAL_DIGEST_SCHEDULE,
} from '@assistant/persistence';
import { ToolRegistry } from '@assistant/tools/registry';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  disposeStore,
  emulatorStore,
  seedBudget,
} from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import type { AgentDeps } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { runFirestoreSweep } from './firestore-sweep.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { runPostgresSweep } from './postgres-sweep.js';

const space = { provider: 'synthetic', model: 'renewal-sweep', dimensions: 1536, revision: '1' };
const timeZone = 'America/Los_Angeles';
const issuer = 'subscriptions@example.test';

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

describe('monthly renewal digest through the scheduler', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `sweeps due slots and respects stored opt-in on ${driver}`,
      async () => {
        let now = new Date('2025-12-31T17:00:00Z');
        const clock = () => now;
        const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : undefined;
        const store = driver === 'firestore' ? emulatorStore(clock) : undefined;
        const db = sql?.db ?? forbidden<Db>('PostgreSQL');
        try {
          const agentId = sql ? (await getAgent(db)).id : randomUUID();
          const ownerEmail = 'synthetic-owner@example.test';
          if (store) {
            await store.doc('agents', agentId).set({
              id: agentId,
              name: 'Synthetic owner',
              email: ownerEmail,
              timezone: timeZone,
            });
            await seedBudget(store);
            await store
              .doc('modelRoles', 'embed')
              .set({ role: 'embed', primaryModel: embeddingModelId(space) });
          } else {
            await db.update(agents).set({ timezone: timeZone }).where(eq(agents.id, agentId));
            await db.update(schedules).set({ enabled: false });
          }

          resetConfigForTest();
          const config = loadConfig({
            PERSISTENCE_DRIVER: driver,
            FIRESTORE_AGENT_ID: agentId,
            FIRESTORE_EMBEDDING_SPACE: JSON.stringify(space),
            ASSISTANT_MODULES: 'google',
            GMAIL_SYNC_ENABLED: 'true',
            EMAIL_INGEST_MODE: 'direct',
            GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client',
            GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
            BOT_GOOGLE_REFRESH_TOKEN: 'synthetic-disabled-egress',
          });
          const scheduleRepo = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          const persistence = store
            ? createFirestoreExecutionPersistence(store, agentId, space)
            : {
                ...createPostgresExecutionPersistence(db),
                emailSync: createPostgresEmailSyncRepository(db, agentId),
              };
          const registry = new ToolRegistry();
          const embed = vi.fn(async (texts: string[]) =>
            texts.map(() => Array.from({ length: 1536 }, () => 1)),
          );
          const router = {
            embed,
            embeddingSpace: async () => space,
          } as unknown as AgentDeps['router'];
          const workspace = forbidden<AgentDeps['workspace']>('workspace');
          const notify = vi.fn(async () => {
            throw new Error('Unexpected outward notification');
          });
          const outOfBandNotifier: OwnerNotifier = { notifyOwner: notify, notifyApprovals: notify };
          const modules = installModules([googleModule], {
            config,
            db,
            registry,
            router,
            workspace,
            persistence,
            workspacePrefix: 'test',
            workspaceRoot: '/tmp/test',
            repoRoot: '/tmp/test',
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
            // Only the platform sweep runs. Mail ingress is driven explicitly by the fixture.
            modules: { ...modules, sweepSteps: [] },
            outOfBandNotifier,
          };
          async function sweep() {
            const report = store
              ? await runFirestoreSweep(deps, { clock })
              : await runPostgresSweep(deps, { clock });
            if ('ready' in report) {
              if (!report.ready) throw new Error(report.error);
              return report.report.schedulesFired;
            }
            expect(report.failedSteps).toEqual([]);
            return report.schedulesFired;
          }

          async function admit(reference: string, statement: string) {
            const id = randomUUID();
            const body = `Subscription ID: ${reference}.\n${statement}`;
            const fixtureClient = {
              configured: () => true,
              api: async (path: string) => {
                expect(path).toContain(`/messages/${id}?`);
                return {
                  id,
                  threadId: id,
                  internalDate: String(now.getTime()),
                  labelIds: ['INBOX'],
                  payload: {
                    headers: [
                      { name: 'From', value: issuer },
                      { name: 'Subject', value: 'Subscription update' },
                      {
                        name: 'Authentication-Results',
                        value: 'mx.google.com; dmarc=pass header.from=example.test',
                      },
                    ],
                    mimeType: 'text/plain',
                    body: { data: Buffer.from(body).toString('base64url') },
                  },
                };
              },
            };
            const scoring = async () => ({
              ok: true,
              object: {
                category: 'other',
                importance: 3,
                actionable: false,
                dates: [],
                reason: 'Synthetic classification',
              },
            });
            const emailDeps = {
              config,
              persistence,
              googleClient: fixtureClient,
              durableEmailObservers: [
                {
                  identity: {
                    key: 'google.direct-email-routing',
                    version: 1,
                    workClass: 'idempotent_db',
                  },
                },
              ],
              router: { object: scoring },
              workspace,
              notifyOwner: notify,
              observeInboundEmail: notify,
              operationalReady: async () => true,
            } as unknown as EmailSyncDeps;
            expect(
              await processMessage(
                emailDeps,
                agentId,
                ownerEmail,
                new Map([[issuer, 'known']]),
                id,
              ),
            ).toBe('triaged');
            return id;
          }

          expect(await sweep()).toBe(0);
          const awareness = await scheduleRepo.getByName(
            agentId,
            PROACTIVE_AWARENESS_SCHEDULE.name,
          );
          if (awareness)
            expect(await scheduleRepo.setOwnerEnabled(agentId, awareness.id, false)).toBe(true);
          const optIn = await scheduleRepo.getByName(agentId, RENEWAL_DIGEST_SCHEDULE.name);
          expect(optIn).toMatchObject({ enabled: false, nextRunAt: null });
          if (!optIn) throw new Error('Renewal opt-in missing');
          const enable = (enabled: boolean) =>
            scheduleRepo.setOwnerEnabled(agentId, optIn.id, enabled);
          expect(await enable(true)).toBe(true);
          expect(await sweep()).toBe(0);
          const nextRun = async () =>
            (await scheduleRepo.getByName(agentId, optIn.name))?.nextRunAt?.toISOString();
          expect(await nextRun()).toBe('2026-01-01T17:00:00.000Z');

          async function setClockWithoutOutage(date: string) {
            now = new Date(date);
            // Fixture time jumps omit routine sweeps. Clear their heartbeat so
            // this run does not simulate an unrelated scheduler outage.
            const heartbeat = 'scheduler-sweep-heartbeat-v1';
            if (store) await store.doc('maintenanceCursors', heartbeat).delete();
            else await db.delete(maintenanceCursors).where(eq(maintenanceCursors.name, heartbeat));
          }
          async function runSlot(date: string) {
            await setClockWithoutOutage(date);
            expect(await sweep()).toBe(1);
            const externalEventId = `schedule:${optIn?.id}:${now.toISOString()}`;
            const matches = store
              ? (
                  await store
                    .collection('tasks')
                    .where('externalEventId', '==', externalEventId)
                    .get()
                ).docs.map((doc) => ({ id: doc.get('id') }))
              : await db.select().from(tasks).where(eq(tasks.externalEventId, externalEventId));
            expect(matches).toHaveLength(1);
            const id = matches[0]?.id;
            if (typeof id !== 'string') throw new Error('Scheduled task missing');
            return id;
          }

          async function readDigest() {
            const chat = store
              ? new FirestoreApplicationChatPersistence(store, agentId)
              : createPostgresApplicationChatPersistence(db);
            const list = await chat.listConversations(agentId, { archived: false });
            const notifications = list.conversations.find(({ title }) => title === 'Notifications');
            if (!notifications) return [];
            const page = await chat.listMessages(agentId, notifications.id);
            return (
              page?.messages.filter(
                ({ text }) =>
                  text?.startsWith('**Upcoming renewal**') || text?.startsWith('**Price change**'),
              ) ?? []
            );
          }

          const signalReader = store
            ? createFirestoreSignalRepository(store)
            : createPostgresSignalRepository(db);
          const receipts = async () =>
            store
              ? (
                  await store.collection('proactiveMoments').where('kind', '==', 'renewal').get()
                ).docs.map((doc) => ({ key: doc.get('momentKey'), pinged: doc.get('pinged') }))
              : (
                  await db
                    .select()
                    .from(proactiveMoments)
                    .where(eq(proactiveMoments.kind, 'renewal'))
                ).map(({ momentKey, pinged }) => ({ key: momentKey, pinged }));

          const priceTerms = 'Your annual renewal price will increase from USD 12.00 to USD 15.00.';
          const firstMail = await admit('SYN-DOMAIN-01', priceTerms);
          const storageMail = await admit('SYN-STORAGE-01', 'Renewal date: 2026-01-30.');
          const unchanged = await admit(
            'SYN-EQUAL-01',
            'Price changes from USD 18.00 to USD 18.00.',
          );
          const noChange = await admit('SYN-RATE-01', 'Annual renewal price: USD 18.00.');
          const unrelated = await admit(
            'SYN-STATEMENT-01',
            'Statement date: 2025-12-31.\nBalance: USD 18.00.',
          );
          const quoted = await admit('SYN-QUOTED-01', `> ${priceTerms}`);
          const conflicting = await admit(
            'SYN-CONFLICT-01',
            `${priceTerms}\nPrice changes from USD 12.00 to USD 16.00.`,
          );
          const firstIngest = await persistence.emailSync?.ingestRecord(`gmail:${firstMail}`);
          const storageIngest = await persistence.emailSync?.ingestRecord(`gmail:${storageMail}`);
          expect(firstIngest?.admittedSourceId).toBeTruthy();
          expect(storageIngest?.admittedSourceId).toBeTruthy();
          const projected = await signalReader.list({ agentId, kind: 'renewal', asOf: now });
          expect(projected).toHaveLength(2);
          expect(projected).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                sourceRefs: [{ kind: 'email', id: firstIngest?.admittedSourceId }],
                renewalDate: null,
                effectiveDate: null,
                at: now.toISOString(),
              }),
              expect.objectContaining({
                sourceRefs: [{ kind: 'email', id: storageIngest?.admittedSourceId }],
                renewalDate: '2026-01-30',
              }),
            ]),
          );

          const first = await runSlot('2026-01-01T17:00:00Z');
          expect(await executeTask(executorDeps(deps, clock), first)).toMatchObject({
            outcome: 'sleeping',
            detail: 'Renewal digest: 1 saved, remaining items paused by notice pacing',
          });
          const parked = await persistence.tasks.getTask(first);
          expect(parked).toMatchObject({
            id: first,
            status: 'sleeping',
            runAfter: new Date('2026-01-01T18:00:01Z'),
          });
          expect(await readDigest()).toHaveLength(1);
          expect(await receipts()).toHaveLength(1);

          if (!parked?.runAfter) throw new Error('Scheduled retry is missing');
          await setClockWithoutOutage(parked.runAfter.toISOString());
          expect(await sweep()).toBe(0);
          expect(
            await executeTask(executorDeps(deps, clock), first, parked.queueGeneration),
          ).toMatchObject({ outcome: 'done', detail: 'Renewal digest: 1 saved' });
          const januaryDigest = await readDigest();
          expect(januaryDigest).toHaveLength(2);
          expect(januaryDigest.every(({ taskId }) => taskId === first)).toBe(true);
          const januaryTexts = januaryDigest.map(({ text }) => text);
          expect(januaryTexts).toEqual(
            expect.arrayContaining([
              [
                '**Price change**',
                `${issuer} says SYN-DOMAIN-01 has a price change.`,
                'Stated price change: $12.00 USD to $15.00 USD per year',
                'Effective date not stated.',
                `[Open price change email](https://mail.google.com/mail/u/0/#all/${firstMail})`,
              ].join('\n\n'),
              [
                '**Upcoming renewal**',
                `${issuer} says SYN-STORAGE-01 renews on January 30, 2026.`,
                `[Open renewal email](https://mail.google.com/mail/u/0/#all/${storageMail})`,
              ].join('\n\n'),
            ]),
          );
          for (const control of [unchanged, noChange, unrelated, quoted, conflicting]) {
            expect(januaryTexts.some((text) => text?.includes(control))).toBe(false);
          }
          const januaryReceipts = await receipts();
          expect(januaryReceipts).toHaveLength(2);
          expect(januaryReceipts.every(({ pinged }) => pinged === false)).toBe(true);
          expect(await sweep()).toBe(0);
          expect(await executeTask(executorDeps(deps, clock), first)).toMatchObject({
            outcome: 'not_claimable',
          });
          expect(await readDigest()).toEqual(januaryDigest);
          expect(await receipts()).toEqual(januaryReceipts);
          expect(await nextRun()).toBe('2026-02-01T17:00:00.000Z');

          const duplicate = await admit('SYN-DOMAIN-01', priceTerms);
          const effectiveLine = 'Effective date: 2026-03-12.';
          const oldPriceLine = 'Price changes from USD 20.00 to USD 23.00.';
          const correctedPriceLine = 'Price changes from USD 20.00 to USD 24.00.';
          const oldMail = await admit('SYN-FEB-01', `${oldPriceLine}\n${effectiveLine}`);
          const nextMail = await admit('SYN-FEB-01', `${correctedPriceLine}\n${effectiveLine}`);
          const oldIngest = await persistence.emailSync?.ingestRecord(`gmail:${oldMail}`);
          const nextIngest = await persistence.emailSync?.ingestRecord(`gmail:${nextMail}`);
          if (!oldIngest?.admittedSourceId || !nextIngest?.admittedSourceId)
            throw new Error('Both price notices must have admitted sources');

          const conflicts = await Promise.all([
            admit(
              'SYN-AMBIGUOUS-01',
              `Price changes from USD 30.00 to USD 31.00.\n${effectiveLine}`,
            ),
            admit(
              'SYN-AMBIGUOUS-01',
              `Price changes from USD 30.00 to USD 32.00.\n${effectiveLine}`,
            ),
          ]);
          const next = await runSlot('2026-02-01T17:00:00Z');
          const priceFacts = await signalReader.list({ agentId, kind: 'renewal', asOf: now });
          for (const [sourceId, amount, priceLine] of [
            [oldIngest.admittedSourceId, 2300, oldPriceLine],
            [nextIngest.admittedSourceId, 2400, correctedPriceLine],
          ] as const) {
            expect(
              priceFacts.find(({ sourceRefs }) => sourceRefs[0].id === sourceId),
            ).toMatchObject({
              agentId,
              kind: 'renewal',
              renewalDate: null,
              effectiveDate: '2026-03-12',
              previousAmountMinor: 2000,
              newAmountMinor: amount,
              currency: 'USD',
              evidence: { priceChange: priceLine, effectiveDate: effectiveLine, renewalDate: null },
              sourceRefs: [{ kind: 'email', id: sourceId }],
            });
          }
          // Change the old canonical source's trust after the job has already queued.
          if (store) {
            await store.doc('emailIngest', oldIngest.id).update({ authenticated: false });
          } else {
            await db
              .update(emailIngest)
              .set({ authenticated: false })
              .where(eq(emailIngest.id, oldIngest.id));
          }
          expect(await executeTask(executorDeps(deps, clock), next)).toMatchObject({
            outcome: 'done',
            detail: 'Renewal digest: 1 saved',
          });
          const februaryDigest = await readDigest();
          expect(februaryDigest).toHaveLength(3);
          for (const withheld of [duplicate, oldMail, ...conflicts]) {
            expect(februaryDigest.some(({ text }) => text?.includes(withheld))).toBe(false);
          }
          expect(februaryDigest.find(({ taskId }) => taskId === next)?.text).toBe(
            [
              '**Price change**',
              `${issuer} says SYN-FEB-01 has a price change.`,
              'Stated price change: $20.00 USD to $24.00 USD',
              'Effective on March 12, 2026.',
              `[Open price change email](https://mail.google.com/mail/u/0/#all/${nextMail})`,
            ].join('\n\n'),
          );
          const februaryReceipts = await receipts();
          expect(februaryReceipts).toHaveLength(3);

          const revokedMail = await admit('SYN-MAR-01', priceTerms);
          const revoked = await runSlot('2026-03-01T17:00:00Z');
          const revokedIngest = await persistence.emailSync?.ingestRecord(`gmail:${revokedMail}`);
          expect(revokedIngest?.admittedSourceId).toBeTruthy();
          expect(await signalReader.list({ agentId, kind: 'renewal', asOf: now })).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                subscriptionReference: 'SYN-MAR-01',
                sourceRefs: [{ kind: 'email', id: revokedIngest?.admittedSourceId }],
              }),
            ]),
          );
          expect(await nextRun()).toBe('2026-04-01T16:00:00.000Z');
          expect(await enable(false)).toBe(true);
          expect(await scheduleRepo.getByName(agentId, optIn.name)).toMatchObject({
            enabled: false,
          });
          expect(await executeTask(executorDeps(deps, clock), revoked)).toMatchObject({
            outcome: 'done',
            detail: 'Renewal digest quiet (permission unavailable)',
          });
          const afterRevocation = await readDigest();
          expect(afterRevocation).toEqual(februaryDigest);
          expect(await receipts()).toEqual(februaryReceipts);
          expect(afterRevocation.find(({ text }) => text?.includes(revokedMail))).toBeUndefined();
          expect(notify).not.toHaveBeenCalled();
          expect(
            embed.mock.calls
              .flatMap(([texts]) => texts)
              .some(
                (text) =>
                  text.startsWith('**Upcoming renewal**') || text.startsWith('**Price change**'),
              ),
          ).toBe(false);
        } finally {
          resetConfigForTest();
          await Promise.all([sql?.close(), store && disposeStore(store)]);
        }
      },
      120_000,
    );
  }
});
