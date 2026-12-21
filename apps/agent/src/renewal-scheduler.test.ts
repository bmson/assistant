import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pulseCardRating } from '@assistant/application/chat';
import { pulseCardRatingsView } from '@assistant/application/proactive-health';
import {
  proactivePublishingCostsView,
  savedPulseDeliveriesView,
} from '@assistant/application/tasks';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { executeTask, getAgent } from '@assistant/core';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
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
  messages,
  postgresSavedPulseDeliveryClaims,
  proactiveMoments,
  schedules,
  tasks,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSignalRepository,
  createFirestoreWeeklySignalAudit,
  createFirestoreWeeklySignalCollection,
  FirestoreApplicationChatPersistence,
  FirestoreModelRoutingRepository,
  FirestorePulseCardRatingRepository,
  FirestorePulseRepository,
  FirestoreScheduleRepository,
  FirestoreWorkspaceImprovementRepository,
  firestoreBriefingCostPublications,
  firestoreBriefingPublicationEvidence,
  firestorePulseCardRatings,
  firestoreSavedPulseDeliveryClaims,
  firestoreWeeklyRenewalSettings,
  readFirestoreMonthlyRenewalActivity,
} from '@assistant/firestore';
import { firestorePulseCostPublications } from '@assistant/firestore/pulse-cost-publications';
import { googleModule, installModules, type OwnerNotifier } from '@assistant/modules';
import {
  DAILY_BRIEFING,
  embeddingModelId,
  isMonthlyRenewalRatingCardId,
  PROACTIVE_AWARENESS_SCHEDULE,
  RENEWAL_DIGEST_MESSAGE_PART,
  RENEWAL_DIGEST_SCHEDULE,
  type Records,
  savedScheduledPublicationClaims,
  savedWeeklyReviewEvidence,
  WEATHER_IMPACT_EVENING_SCHEDULE,
  WEEKLY_RECONNECT_SCHEDULE,
  WEEKLY_RENEWAL_AUDIT,
  WEEKLY_RENEWAL_AUDIT_SOURCE,
  WEEKLY_RENEWAL_LEAD_SCHEDULE,
  WEEKLY_REVIEW_SCHEDULE,
  weeklyCollectorDefinition,
  weeklyRenewalGrantKey,
  weeklyRenewalGrantRevision,
  weeklyRenewalReceiptName,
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
import { ensureWeeklyRenewalLeadSchedule } from './awareness-schedule.js';
import type { AgentDeps } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { runFirestoreSweep } from './firestore-sweep.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { runPostgresSweep } from './postgres-sweep.js';
import * as renewalAudit from './weekly-renewal-audit.js';
import { firestoreWeeklyRenewals, postgresWeeklyRenewals } from './weekly-renewal-reminders.js';
import { weeklyReviewJob } from './weekly-review-job.js';
import { prospectiveSettingsBrowser } from './weekly-signal-prospective-browser.fixture.js';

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

describe('monthly and weekly renewals through the scheduler', () => {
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
              locale: 'en-US',
              signature: '',
              createdAt: now,
              updatedAt: now,
            });
            const primaryId = randomUUID();
            await store.doc('conversations', primaryId).set({
              id: primaryId,
              agentId,
              channel: 'chat',
              trust: 'owner',
              title: 'Owner chat',
              isPrimary: true,
              archived: false,
              archivedAt: null,
              createdAt: now,
              updatedAt: now,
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
            GOOGLE_OUTDOOR_EVENT_FORECASTS_ENABLED: 'true',
            PROACTIVE_WEATHER_IMPACT_ENABLED: 'true',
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
            const terms = /^\d{4}-\d{2}-\d{2}$/u.test(statement)
              ? `Renewal date: ${statement}.`
              : statement;
            const body = `Subscription ID: ${reference}.\n${terms}`;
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
          const weather = await scheduleRepo.getByName(
            agentId,
            WEATHER_IMPACT_EVENING_SCHEDULE.name,
          );
          expect(weather).toMatchObject(WEATHER_IMPACT_EVENING_SCHEDULE);
          if (!weather) throw new Error('Evening weather schedule missing');
          expect(await scheduleRepo.setOwnerEnabled(agentId, weather.id, false)).toBe(true);
          for (const name of [PROACTIVE_AWARENESS_SCHEDULE.name, WEEKLY_RECONNECT_SCHEDULE.name]) {
            const unrelated = await scheduleRepo.getByName(agentId, name);
            if (unrelated)
              expect(await scheduleRepo.setOwnerEnabled(agentId, unrelated.id, false)).toBe(true);
          }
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

          async function sweepAt(date: string) {
            now = new Date(date);
            // Fixture time jumps omit routine sweeps. Clear their heartbeat so
            // this run does not simulate an unrelated scheduler outage.
            const heartbeat = 'scheduler-sweep-heartbeat-v1';
            if (store) await store.doc('maintenanceCursors', heartbeat).delete();
            else await db.delete(maintenanceCursors).where(eq(maintenanceCursors.name, heartbeat));
            return sweep();
          }

          async function runSlot(date: string) {
            expect(await sweepAt(date)).toBe(1);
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

          const signalReader = store
            ? createFirestoreSignalRepository(store)
            : createPostgresSignalRepository(db);
          const openChat = () =>
            store
              ? new FirestoreApplicationChatPersistence(store, agentId)
              : createPostgresApplicationChatPersistence(db);
          async function readDigest() {
            const chat = openChat();
            const list = await chat.listConversations(agentId, { archived: false });
            const notifications = list.conversations.find(({ title }) => title === 'Notifications');
            if (!notifications) return [];
            const page = await chat.listMessages(agentId, notifications.id);
            // Read the entire Notifications history so a stray entry cannot
            // escape the count by using a different title.
            const saved = page?.messages ?? [];
            if (!saved.length) return [];
            const freshChat = openChat();
            const reopened = await freshChat.listMessagesByIds(
              agentId,
              notifications.id,
              saved.map(({ id }) => id),
            );
            expect(reopened).toHaveLength(saved.length);
            const savedFields = ({
              id,
              conversationId,
              taskId,
              text,
              parts,
              createdAt,
            }: (typeof saved)[number]) => ({ id, conversationId, taskId, text, parts, createdAt });
            expect(reopened?.map(savedFields)).toEqual(
              expect.arrayContaining(saved.map(savedFields)),
            );
            expect(
              await freshChat.listMessagesByIds(
                randomUUID(),
                notifications.id,
                saved.map(({ id }) => id),
              ),
            ).toBeNull();
            return saved;
          }

          const ledger = async () =>
            store
              ? (
                  await store.collection('proactiveMoments').where('kind', '==', 'renewal').get()
                ).docs
                  .map((doc) => doc.get('momentKey') as string)
                  .sort()
              : (
                  await db
                    .select()
                    .from(proactiveMoments)
                    .where(eq(proactiveMoments.kind, 'renewal'))
                )
                  .map(({ momentKey }) => momentKey)
                  .sort();
          async function withdraw(mail: string) {
            const ingest = await persistence.emailSync?.ingestRecord(`gmail:${mail}`);
            if (!ingest?.admittedSourceId) throw new Error('Missing projected withdrawal source');
            if (store) await store.doc('emailIngest', ingest.id).update({ authenticated: false });
            else
              await db
                .update(emailIngest)
                .set({ authenticated: false })
                .where(eq(emailIngest.id, ingest.id));
          }
          async function item(
            mail: string,
            renewalDate: string | null,
            effectiveDate: string | null = null,
          ) {
            const ingest = await persistence.emailSync?.ingestRecord(`gmail:${mail}`);
            const current = await signalReader.list({ agentId, kind: 'renewal', asOf: now });
            const fact = current.find(
              ({ sourceRefs }) => sourceRefs[0].id === ingest?.admittedSourceId,
            );
            if (!fact) throw new Error('Missing projected item');
            return {
              signalId: fact.id,
              sourceId: fact.sourceRefs[0].id,
              renewalDate,
              ...(renewalDate === null ? { effectiveDate } : {}),
              revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
            };
          }

          const priceTerms = 'Your annual renewal price will increase from USD 12.00 to USD 15.00.';
          const priceMail = await admit('SYN-PRICE-01', priceTerms);
          const controls = [
            await admit('SYN-QUOTE-01', `> ${priceTerms}`),
            await admit('SYN-RATE-01', 'Annual renewal price: USD 18.00.'),
            await admit('SYN-EQUAL-01', 'Price changes from USD 18.00 to USD 18.00.'),
          ];
          const firstMail = await admit('SYN-JAN-01', '2026-01-21');
          const secondMail = await admit('SYN-JAN-02', '2026-01-29');
          const first = await runSlot('2026-01-01T17:00:00Z');
          const queued = await persistence.tasks.getTask(first);
          if (!queued) throw new Error('Missing queued digest');
          expect(queued).toMatchObject({ agentId, status: 'pending' });
          const outcomes = await Promise.all([
            executeTask(executorDeps(deps, clock), first, queued.queueGeneration),
            executeTask(executorDeps(deps, clock), first, queued.queueGeneration),
          ]);
          expect(outcomes).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ outcome: 'done', detail: 'Renewal digest: 1 saved' }),
              expect.objectContaining({ outcome: 'not_claimable' }),
            ]),
          );
          const januaryDigest = await readDigest();
          const monthlyActivity = async () =>
            store ? readFirestoreMonthlyRenewalActivity(store, agentId, new Date(+now + 1)) : null;
          const noMonthlyHolds = { sourceChanged: 0, permission: 0, dailyCap: 0, minGap: 0 };
          const januaryCounts = {
            produced: 3,
            saved: 3,
            held: noMonthlyHolds,
            previouslyReported: 0,
          };
          const readActivityClaims = store
            ? firestoreSavedPulseDeliveryClaims(store)
            : postgresSavedPulseDeliveryClaims(db);
          expect(
            (await readActivityClaims(agentId, new Date(+now + 1))).filter(
              ({ kind }) => kind === 'renewal',
            ),
          ).toEqual([
            { kind: 'renewal', momentKey: 'renewal:digest:2026-01', hasSavedNotice: true },
          ]);
          expect(januaryDigest).toHaveLength(1);
          const [january] = januaryDigest;
          async function checkMonthlyCards(expected: number | null) {
            if (!store) throw new Error('Missing Firestore test store');
            const at = new Date(+now + 1);
            const { claims, publications } = await firestorePulseCostPublications(
              store,
              agentId,
              at,
            );
            const scheduled = savedScheduledPublicationClaims(publications);
            const deliveries = await savedPulseDeliveriesView(readActivityClaims, agentId, at, [
              ...scheduled,
              ...scheduled,
            ]);
            const costs = proactivePublishingCostsView(claims, publications);
            if (expected === null) {
              expect(publications).toEqual([]);
              expect(deliveries.delivered).toBe(0);
              expect(costs.renewals.saved).toBe(0);
              return;
            }
            expect(deliveries.byKind).toEqual([
              { label: 'Monthly renewals', delivered: 1, recordOnly: 0 },
              ...(expected
                ? [{ label: 'Monthly renewal cards', delivered: expected, recordOnly: 0 }]
                : []),
            ]);
            expect(costs.renewals).toMatchObject({ saved: 1, known: 1, provenZero: 1 });
            expect(costs.sharedWithoutDispatch).toEqual(
              expected
                ? [{ label: 'Monthly renewal cards', saved: expected, covered: expected }]
                : [],
            );
            expect(costs.publishingJobsByKind).toEqual(
              expected
                ? [
                    {
                      label: 'Monthly renewal cards',
                      saved: expected,
                      covered: expected,
                      jobs: 1,
                      reportedMicros: 0,
                      estimatedMicros: 0,
                    },
                  ]
                : [],
            );
          }
          if (store) {
            await checkMonthlyCards(3);
            expect(await monthlyActivity()).toEqual(januaryCounts);
            expect(
              await readFirestoreMonthlyRenewalActivity(store, randomUUID(), new Date(+now + 1)),
            ).toBeNull();
            const ref = store.doc('tasks', first);
            const receipt = (await ref.get()).get('monthlyRenewalActivity');
            await ref.update({ monthlyRenewalActivity: null });
            try {
              expect(await monthlyActivity()).toBeNull();
              await checkMonthlyCards(0);
              // Older receipts prove the new candidate totals only.
              const { previouslyReported: _omitted, ...legacy } = receipt;
              await ref.update({ monthlyRenewalActivity: legacy });
              expect(await monthlyActivity()).toEqual({
                ...januaryCounts,
                previouslyReported: null,
              });
              await ref.update({ monthlyRenewalActivity: { ...receipt, produced: 2 } });
              expect(await monthlyActivity()).toBeNull();
              expect(await readDigest()).toEqual(januaryDigest);
            } finally {
              await ref.update({ monthlyRenewalActivity: receipt });
            }
            const { claims, publications } = await firestorePulseCostPublications(
              store,
              agentId,
              new Date(+now + 1),
            );
            expect(publications).toEqual([
              expect.objectContaining({
                kind: 'renewal',
                taskId: first,
                messageId: january?.id,
                noModelDispatch: true,
                taskDone: true,
                events: [],
                attempts: [],
              }),
            ]);
            expect(proactivePublishingCostsView(claims, publications).renewals).toMatchObject({
              saved: 1,
              known: 1,
              provenZero: 1,
            });
            const call = await new FirestoreModelRoutingRepository(store, agentId).recordCall({
              taskId: first,
              model: 'synthetic-contradiction',
              role: 'draft',
              inputTokens: 0,
              outputTokens: 0,
              costUsd: '0.000000',
            });
            try {
              const conflicting = await firestorePulseCostPublications(
                store,
                agentId,
                new Date(+now + 1),
              );
              expect(
                proactivePublishingCostsView(conflicting.claims, conflicting.publications),
              ).toMatchObject({
                renewals: { saved: 1, known: 0, unknown: 1, provenZero: 0 },
                byKind: [{ label: 'Monthly renewal cards', saved: 3, shared: 3 }],
                sharedWithoutDispatch: [],
                publishingJobsByKind: [],
              });
            } finally {
              await store.doc('modelCalls', call).delete();
            }
          }
          expect(january).toMatchObject({
            taskId: first,
            createdAt: new Date('2026-01-01T17:00:00Z'),
            parts: expect.arrayContaining([
              {
                type: RENEWAL_DIGEST_MESSAGE_PART,
                data: {
                  items: [
                    await item(priceMail, null),
                    await item(firstMail, '2026-01-21'),
                    await item(secondMail, '2026-01-29'),
                  ],
                },
              },
            ]),
          });
          expect(january?.text).toContain(
            `January 21, 2026.\n\n[Open renewal email](https://mail.google.com/mail/u/0/#all/${firstMail})`,
          );
          expect(january?.text).toContain(
            `January 29, 2026.\n\n[Open renewal email](https://mail.google.com/mail/u/0/#all/${secondMail})`,
          );
          expect(january?.text).toContain(
            `Stated price change: $12.00 USD to $15.00 USD per year\n\nEffective date not stated.\n\n[Open price change email](https://mail.google.com/mail/u/0/#all/${priceMail})`,
          );
          if (store && january) {
            const cards = Array.isArray(january.parts)
              ? january.parts.filter((part) => part?.type === 'data-card').map(({ data }) => data)
              : [];
            expect(cards).toHaveLength(3);
            expect(cards.every((card) => isMonthlyRenewalRatingCardId(card.id))).toBe(true);
            expect(cards.map(({ source }) => source.href)).toEqual(
              [priceMail, firstMail, secondMail].map(
                (id) => `https://mail.google.com/mail/u/0/#all/${id}`,
              ),
            );
            const rate = new FirestorePulseCardRatingRepository(store);
            const chat = new FirestoreApplicationChatPersistence(store, agentId);
            const target = (cardId: string) => ({
              agentId,
              conversationId: january.conversationId,
              messageId: january.id,
              cardId,
            });
            const firstTarget = target(cards[1].id);
            const neighbor = target(cards[2].id);
            const unrated = { receipt: { revision: 0, verdict: null }, conflict: false };
            const choice = {
              verdict: 'not_useful',
              reason: 'already_knew',
              operationId: randomUUID(),
              expectedRevision: 0,
            } as const;
            expect(await pulseCardRating(chat, rate, firstTarget)).toEqual(unrated);
            expect(
              await pulseCardRating(chat, rate, firstTarget, { ...choice, reason: undefined }),
            ).toBeNull();
            expect(await rate.rating({ ...firstTarget, agentId: randomUUID() }, choice)).toBeNull();
            expect(
              await pulseCardRating(
                chat,
                rate,
                target(`renewal:weekly-t3:${'a'.repeat(64)}`),
                choice,
              ),
            ).toBeNull();
            const saved = await pulseCardRating(chat, rate, firstTarget, choice);
            expect(saved).toMatchObject({
              receipt: { revision: 1, verdict: 'not_useful' },
              feedback: { operationId: choice.operationId, reason: 'already_knew' },
            });
            expect(await pulseCardRating(chat, rate, firstTarget, choice)).toEqual(saved);
            expect(await pulseCardRating(chat, rate, firstTarget)).toEqual(saved);
            expect(await pulseCardRating(chat, rate, neighbor)).toEqual(unrated);
            expect(await readDigest()).toEqual(januaryDigest);

            const source = await item(firstMail, '2026-01-21');
            const sourceRef = store.doc('messages', source.sourceId);
            await sourceRef.update({ hiddenAt: now });
            try {
              expect(await pulseCardRating(chat, rate, firstTarget, choice)).toBeNull();
              expect(await pulseCardRating(chat, rate, neighbor)).toEqual(unrated);
              await checkMonthlyCards(2);
            } finally {
              await sourceRef.update({ hiddenAt: null });
            }
            const neighboringSource = await item(secondMail, '2026-01-29');
            const neighboringRef = store.doc('messages', neighboringSource.sourceId);
            await neighboringRef.update({ hiddenAt: now });
            try {
              expect(await pulseCardRating(chat, rate, firstTarget)).toEqual(saved);
              expect(await pulseCardRating(chat, rate, neighbor)).toBeNull();
            } finally {
              await neighboringRef.update({ hiddenAt: null });
            }
            const originalParts = january.parts;
            if (!Array.isArray(originalParts)) throw new Error('Missing saved monthly parts');
            const notice = store.doc('messages', january.id);
            await notice.update({ hiddenAt: now });
            try {
              await checkMonthlyCards(null);
            } finally {
              await notice.update({ hiddenAt: null });
            }
            await notice.update({
              parts: originalParts.map((part) =>
                part?.type === 'data-renewal-digest'
                  ? { ...part, data: { ...part.data, items: [...part.data.items].reverse() } }
                  : part,
              ),
            });
            try {
              expect(await monthlyActivity()).toBeNull();
              await checkMonthlyCards(0);
            } finally {
              await notice.update({ parts: originalParts });
            }
            expect(await monthlyActivity()).toEqual(januaryCounts);
            await notice.update({
              parts: originalParts.map((part) =>
                part?.type === 'data-card' && part.data?.id === neighbor.cardId
                  ? { ...part, data: { ...part.data, id: firstTarget.cardId } }
                  : part,
              ),
            });
            try {
              expect(await pulseCardRating(chat, rate, firstTarget)).toBeNull();
              await checkMonthlyCards(0);
            } finally {
              await notice.update({ parts: originalParts });
            }
            const monthly = await scheduleRepo.getByName(agentId, RENEWAL_DIGEST_SCHEDULE.name);
            if (!monthly) throw new Error('Missing monthly rating schedule');
            const consent = store.doc('schedules', monthly.id);
            await consent.update({ enabled: false });
            try {
              expect(await pulseCardRating(chat, rate, firstTarget)).toBeNull();
              expect(await pulseCardRating(chat, rate, neighbor)).toBeNull();
              await checkMonthlyCards(0);
            } finally {
              await consent.update({ enabled: true });
            }
            expect(await pulseCardRating(chat, rate, firstTarget)).toEqual(saved);
            const activity = await firestorePulseCardRatings(store)({
              agentId,
              since: new Date(+now - 1),
              until: new Date(+now + 1),
              limit: 20,
            });
            expect(activity).toContainEqual({ kind: 'monthly-renewal', verdict: 'not_useful' });
          }
          for (const control of controls) expect(january?.text).not.toContain(control);
          expect(await sweep()).toBe(0);
          // The former producer resumed here and wrote a second message.
          expect(await sweepAt('2026-01-01T18:00:01.000Z')).toBe(0);
          expect((await persistence.tasks.findDueTasks(50)).some(({ id }) => id === first)).toBe(
            false,
          );
          expect(await executeTask(executorDeps(deps, clock), first)).toMatchObject({
            outcome: 'not_claimable',
          });
          expect(await readDigest()).toEqual(januaryDigest);
          if (store) {
            expect(await monthlyActivity()).toEqual(januaryCounts);
            await checkMonthlyCards(3);
          }
          expect(await ledger()).toEqual(['renewal:digest:2026-01']);
          expect(await nextRun()).toBe('2026-02-01T17:00:00.000Z');

          const weekly = await scheduleRepo.getByName(agentId, WEEKLY_REVIEW_SCHEDULE.name);
          if (!weekly) throw new Error('Missing managed weekly schedule');
          expect(await scheduleRepo.setOwnerEnabled(agentId, weekly.id, true)).toBe(true);
          await runScheduleBatch(scheduleRepo, timeZone, { now });
          const weeklyTask = async (date: string, name: string = WEEKLY_REVIEW_SCHEDULE.name) => {
            now = new Date(date);
            const tick = (await runScheduleBatch(scheduleRepo, timeZone, { now })).find(
              ({ schedule }) => schedule === name,
            );
            const task = tick && (await persistence.tasks.getTask(tick.taskId));
            if (!task) throw new Error('Missing ordinary weekly occurrence');
            return task;
          };
          const readWeekly = async (taskId: string) =>
            store
              ? (await store.collection('messages').where('taskId', '==', taskId).get()).docs.map(
                  (doc) => doc.data() as Records['messages'],
                )
              : db.select().from(messages).where(eq(messages.taskId, taskId));
          const sectionItems = (parts: unknown, section: string) => {
            type Part = {
              data?: {
                sections?: {
                  title: string;
                  items: { title: string; detail: string; source?: { href?: string } }[];
                }[];
              };
            };
            return (Array.isArray(parts) ? (parts as Part[]) : []).flatMap(({ data }) =>
              (data?.sections ?? [])
                .filter(({ title }) => title === section)
                .flatMap(({ items }) => items),
            );
          };
          const renewalLinks = (parts: unknown) =>
            sectionItems(parts, 'Renewing in three days').map(({ source }) => source?.href);
          const logisticsTitles = (parts: unknown) =>
            sectionItems(parts, 'Week-ahead logistics').map(({ title }) => title);
          const crowdedReview = (weekStart: string, mix: 'mixed' | 'overflow' = 'mixed') => {
            const first = Date.parse(`${weekStart}T15:00:00Z`);
            const events = Array.from({ length: 4 }, (_, index) => {
              const start = first + index * 90 * 60_000;
              return ['Activity', 'Appointment'].map((kind, side) => ({
                summary: `Fixture ${kind} ${index + 1}`,
                start: new Date(start + side * 15 * 60_000).toISOString(),
                end: new Date(start + (45 + side * 15) * 60_000).toISOString(),
                calendar: 'Fixture Calendar',
                eventId: `fixture-${index}-${side}`,
                calendarId: 'fixture-calendar',
                allDay: false,
                blocksTime: true,
                status: 'confirmed',
                calendarPurpose: 'commitments' as const,
              }));
            }).flat();
            const readCare: NonNullable<Parameters<typeof weeklyReviewJob>[4]> = async () => {
              const firstGap = mix === 'mixed' ? 20 : 15;
              const gaps = Array.from({ length: 23 - firstGap }, (_, index) => {
                const hour = firstGap + index;
                return {
                  start: `${weekStart}T${hour}:00:00Z`,
                  end: `${weekStart}T${hour}:30:00Z`,
                };
              });
              return {
                revision: 'fixture-care-revision',
                expiresAt: new Date(`${weekStart}T23:00:00Z`),
                isCurrent: async () => true,
                days: [
                  {
                    childId: 'synthetic-child',
                    date: weekStart,
                    childLabel: 'Fixture child',
                    timeZone,
                    school: 'no-closure',
                    holidays: [],
                    camp: 'none',
                    coverage: 'uncovered',
                    requiredCare: {
                      start: `${weekStart}T${firstGap}:00:00Z`,
                      end: `${weekStart}T22:30:00Z`,
                    },
                    gaps: mix === 'overflow' ? gaps.toReversed() : gaps,
                  },
                ],
              };
            };
            return { events, readCare };
          };
          const runWeekly = (
            task: Awaited<ReturnType<typeof weeklyTask>>,
            change?: () => Promise<void>,
            fixture?: ReturnType<typeof crowdedReview>,
          ) =>
            weeklyReviewJob(
              deps,
              task,
              clock,
              async () => {
                await change?.();
                return { complete: true, events: fixture?.events ?? [] };
              },
              fixture?.readCare,
              undefined,
              undefined,
              () => true,
            );
          const executeCrowdedReview = (
            task: Awaited<ReturnType<typeof weeklyTask>>,
            fixture: ReturnType<typeof crowdedReview>,
            change?: () => Promise<void>,
          ) =>
            executeTask(
              {
                ...executorDeps(deps, clock),
                weeklyReviewJob: (row) => runWeekly(row, change, fixture),
              },
              task.id,
              task.queueGeneration,
            );
          await admit('SYN-NO-GRANT', '2026-01-07');
          const noGrant = await weeklyTask('2026-01-05T02:00:00Z');
          await runWeekly(noGrant);
          expect(await readWeekly(noGrant.id)).toEqual([]);

          const { name: supplementalName, cron, taskTemplate } = WEEKLY_RENEWAL_LEAD_SCHEDULE;
          if (store) await ensureWeeklyRenewalLeadSchedule(store, agentId, now);
          else
            await db.insert(schedules).values({
              agentId,
              name: supplementalName,
              cron,
              taskTemplate,
              enabled: true,
              seedTemplateKey: `assistant.schedule.${supplementalName}`,
              seedTemplateRevision: 1,
              seedDefinition: { cron, taskTemplate },
            });
          const executeWeekly = async (task: Awaited<ReturnType<typeof weeklyTask>>) =>
            executeTask(executorDeps(deps, clock), task.id, task.queueGeneration);
          await admit('SYN-SUPPLEMENT-NO-GRANT', '2026-01-09');
          const ungranted = await weeklyTask('2026-01-07T02:00:00Z', supplementalName);
          expect(await executeWeekly(ungranted)).toMatchObject({ outcome: 'done' });
          expect(await readWeekly(ungranted.id)).toEqual([]);

          const grantKey = weeklyRenewalGrantKey(agentId, weekly.id);
          const setWeeklyOptIn = async (enabled: boolean) => {
            if (store) {
              const settings = firestoreWeeklyRenewalSettings(store, agentId);
              expect(await settings.set(enabled)).toBe(true);
              expect(await settings.read()).toBe(enabled);
            } else if (enabled) {
              await db.insert(maintenanceCursors).values({
                name: grantKey,
                cursor: `weekly-renewals:v1:${randomUUID()}`,
                updatedAt: now,
              });
            } else {
              await db.delete(maintenanceCursors).where(eq(maintenanceCursors.name, grantKey));
            }
          };
          if (store)
            expect(await firestoreWeeklyRenewalSettings(store, agentId).read()).toBe(false);
          await setWeeklyOptIn(true);

          await admit('SYN-WEEKLY-SATURATED-OPT-OUT', '2026-01-14');
          const optedOut = await weeklyTask('2026-01-12T02:00:00Z');
          expect(
            await executeCrowdedReview(optedOut, crowdedReview('2026-01-12'), () =>
              setWeeklyOptIn(false),
            ),
          ).toMatchObject({ outcome: 'done', detail: 'Weekly review saved' });
          const [optedOutNotice] = await readWeekly(optedOut.id);
          expect(renewalLinks(optedOutNotice?.parts)).toEqual([]);
          expect(logisticsTitles(optedOutNotice?.parts)).toHaveLength(7);
          expect(logisticsTitles(optedOutNotice?.parts)).toContain(
            'Fixture child · Care coverage needed',
          );
          await setWeeklyOptIn(true);

          const withdrawal = await admit('SYN-WEEKLY-WITHDRAWN', '2026-01-21');
          const replaced = await admit('SYN-WEEKLY-SUPERSEDED', '2026-01-21');
          const uncertain = await admit(
            'SYN-WEEKLY-UNCERTAIN',
            'Renewal date: 2026-01-21.\nAnnual renewal price: USD 10.00.',
          );
          const conflicting = await admit(
            'SYN-WEEKLY-UNCERTAIN',
            'Renewal date: 2026-01-21.\nAnnual renewal price: USD 11.00.',
          );
          expect((await item(uncertain, '2026-01-21')).signalId).not.toBe(
            (await item(conflicting, '2026-01-21')).signalId,
          );
          const sunday = await weeklyTask('2026-01-19T02:00:00Z');
          const fixtures = crowdedReview('2026-01-19');
          expect(
            await executeCrowdedReview(sunday, fixtures, async () => {
              await withdraw(withdrawal);
              // Renewal facts are immutable. A replacement is a new admission;
              // the old source loses authority instead of mutating its signal.
              await withdraw(replaced);
              await admit('SYN-WEEKLY-SUPERSEDED', '2026-01-22');
            }),
          ).toMatchObject({ outcome: 'done', detail: 'Weekly review saved' });
          const [sundayNotice] = await readWeekly(sunday.id);
          if (!sundayNotice) throw new Error('Missing saturated Sunday review');
          expect(renewalLinks(sundayNotice?.parts)).toEqual([
            `https://mail.google.com/mail/u/0/#all/${firstMail}`,
          ]);
          const sundayLogistics = logisticsTitles(sundayNotice.parts);
          expect(sundayLogistics).toHaveLength(6);
          expect(
            sundayLogistics.filter((title) => title === 'Fixture child · Care coverage needed'),
          ).toHaveLength(3);
          expect(sundayLogistics).not.toContain(
            'Fixture Activity 4 overlaps Fixture Appointment 4',
          );
          expect(
            await openChat().listMessagesByIds(agentId, sundayNotice.conversationId, [
              sundayNotice.id,
            ]),
          ).toMatchObject([{ id: sundayNotice.id, taskId: sunday.id }]);
          for (const denied of [priceMail, withdrawal, replaced, uncertain, conflicting])
            expect(renewalLinks(sundayNotice?.parts).some((href) => href?.endsWith(denied))).toBe(
              false,
            );
          await runWeekly(sunday, undefined, fixtures);
          expect(await readWeekly(sunday.id)).toEqual([sundayNotice]);
          now = new Date('2026-01-19T16:00:00Z');
          await runWeekly(sunday, undefined, fixtures);
          expect(await readWeekly(sunday.id)).toEqual([sundayNotice]);

          const monday = await weeklyTask('2026-01-26T16:00:00Z');
          expect(monday.externalEventId).toMatch(/:2026-01-26T02:00:00.000Z$/u);
          await runWeekly(monday);
          const [recovery] = await readWeekly(monday.id);
          expect(renewalLinks(recovery?.parts)).toEqual([
            `https://mail.google.com/mail/u/0/#all/${secondMail}`,
          ]);
          expect(recovery?.id).not.toBe(sundayNotice?.id);
          const readDecision = async () => {
            const name = `weekly-review-v1:${agentId}`;
            return store
              ? (await store.doc('maintenanceCursors', name).get()).get('cursor')
              : (
                  await db
                    .select()
                    .from(maintenanceCursors)
                    .where(eq(maintenanceCursors.name, name))
                )[0]?.cursor;
          };
          const sundayCursor = await readDecision();
          expect(JSON.parse(sundayCursor).messageId).toBe(recovery?.id);
          const mondayEvening = await weeklyTask('2026-01-27T02:00:00Z', supplementalName);
          expect(await executeWeekly(mondayEvening)).toMatchObject({ outcome: 'done' });
          expect(await readWeekly(mondayEvening.id)).toEqual([]);
          expect(await readDecision()).toBe(sundayCursor);

          const weekdayMail = await admit('SYN-WEEKDAY-T3', '2026-01-31');
          const neighborMail = store ? await admit('SYN-WEEKDAY-NEIGHBOR', '2026-01-31') : null;
          const tuesdayMail: string[] = [];
          if (store)
            for (let index = 0; index < 8; index++)
              tuesdayMail.push(await admit(`SYN-TUESDAY-CAPACITY-${index}`, '2026-01-30'));
          const early = await weeklyTask('2026-01-28T02:00:00Z', supplementalName);
          // Tuesday stays eligible after 18:00 local. A late publication can
          // share the rolling Activity window with Wednesday's on-time one.
          if (store) now = new Date('2026-01-28T03:00:00Z');
          const tuesdayCandidates = store
            ? (
                await firestoreWeeklyRenewals(store, { agentId, timeZone }, grantKey, now)
              ).items.filter(
                ({ fence, day }) =>
                  day === '2026-01-27' && tuesdayMail.includes(fence.providerMessageId),
              )
            : [];
          expect(await executeWeekly(early)).toMatchObject({ outcome: 'done' });
          if (store) {
            const [tuesday] = await readWeekly(early.id);
            if (!tuesday) throw new Error('Missing Tuesday T−3 publication');
            expect(early.externalEventId).toMatch(/:2026-01-28T02:00:00.000Z$/u);
            expect(tuesdayCandidates).toHaveLength(8);
            const selected = tuesdayCandidates.slice(0, 7);
            const keys = selected.map(({ key }) => key);
            expect(savedWeeklyReviewEvidence(tuesday.parts, early)?.renewalKeys).toEqual(keys);
            expect(renewalLinks(tuesday.parts)).toEqual(selected.map(({ source }) => source.href));
            for (const key of keys)
              expect(
                (
                  await store
                    .doc('maintenanceCursors', weeklyRenewalReceiptName(agentId, key))
                    .get()
                ).get('cursor'),
              ).toBe(tuesday.id);
            const held = tuesdayCandidates[7];
            if (!held) throw new Error('Missing held Tuesday candidate');
            expect(
              (
                await store
                  .doc('maintenanceCursors', weeklyRenewalReceiptName(agentId, held.key))
                  .get()
              ).exists,
            ).toBe(false);
            const asOf = new Date(+now + 1);
            const readTuesday = () =>
              firestoreBriefingPublicationEvidence(store, true)(agentId, asOf);
            const counts = { produced: 8, capacityHeld: 1 };
            expect(await readTuesday()).toMatchObject({
              weekdayRenewalCandidates: counts,
              weeklyRenewalCandidates: null,
            });
            expect(await executeWeekly(early)).toMatchObject({ outcome: 'not_claimable' });
            expect(await readWeekly(early.id)).toEqual([tuesday]);
            expect((await readTuesday()).weekdayRenewalCandidates).toEqual(counts);
            expect(await readDecision()).toBe(sundayCursor);

            const ref = store.doc('messages', tuesday.id);
            const parts = tuesday.parts;
            if (!Array.isArray(parts)) throw new Error('Missing saved Tuesday publication parts');
            try {
              for (const produced of [undefined, 6]) {
                await ref.update({
                  parts: parts.map((part) => {
                    if (part?.type !== 'data-weekly-review-publication') return part;
                    const { renewalCandidates: _previous, ...data } = part.data;
                    return {
                      ...part,
                      data:
                        produced === undefined
                          ? data
                          : {
                              ...data,
                              renewalCandidates: { messageId: tuesday.id, produced },
                            },
                    };
                  }),
                });
                const report = await readTuesday();
                expect(report.weekdayRenewalCandidates).toBeNull();
                expect(
                  report.publications.find(({ messageId }) => messageId === tuesday.id),
                ).toMatchObject({
                  kind: 'weekly-renewal-lead',
                  cardKeys: keys,
                });
              }
            } finally {
              await ref.update({ parts });
            }
            expect((await readTuesday()).weekdayRenewalCandidates).toEqual(counts);
            const firstSelected = selected[0];
            if (!firstSelected) throw new Error('Missing saved Tuesday candidate');
            const firstReceipt = store.doc(
              'maintenanceCursors',
              weeklyRenewalReceiptName(agentId, firstSelected.key),
            );
            const receiptData = (await firstReceipt.get()).data();
            if (!receiptData) throw new Error('Missing exact Tuesday receipt');
            await firstReceipt.delete();
            try {
              expect((await readTuesday()).weekdayRenewalCandidates).toBeNull();
            } finally {
              await firstReceipt.create(receiptData);
            }
            expect((await readTuesday()).weekdayRenewalCandidates).toEqual(counts);
            const output = process.env.H3_WEEKDAY_RENEWAL_EVIDENCE;
            if (output)
              writeFileSync(
                join(output, 'tuesday-capacity.json'),
                JSON.stringify(
                  {
                    taskId: early.id,
                    messageId: tuesday.id,
                    ...counts,
                    saved: keys.length,
                  },
                  null,
                  2,
                ),
              );
          } else {
            expect(await readWeekly(early.id)).toEqual([]);
          }
          const exact = await weeklyTask('2026-01-29T02:00:00Z', supplementalName);
          if (store) {
            const read = () =>
              firestoreBriefingPublicationEvidence(store, true)(agentId, new Date(+now + 1));
            const readBeforeCompletion = vi.fn(read);
            const execution = executorDeps(deps, clock);
            const reviewJob = execution.weeklyReviewJob;
            if (!reviewJob) throw new Error('Missing scheduled review job');
            expect(
              await executeTask(
                {
                  ...execution,
                  weeklyReviewJob: async (task) => {
                    const outcome = await reviewJob(task);
                    await readBeforeCompletion();
                    return outcome;
                  },
                },
                exact.id,
                exact.queueGeneration,
              ),
            ).toMatchObject({ outcome: 'done', detail: 'Weekly review saved' });
            expect(readBeforeCompletion).toHaveBeenCalledTimes(1);
            const during = await readBeforeCompletion.mock.results[0]?.value;
            if (!during) throw new Error('Missing Activity read before task completion');
            expect(during.publications).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  taskId: early.id,
                  taskDone: true,
                  cardKeys: expect.arrayContaining(
                    tuesdayCandidates.slice(0, 7).map(({ key }) => key),
                  ),
                }),
                expect.objectContaining({
                  taskId: exact.id,
                  taskDone: false,
                  cardKeys: [expect.any(String), expect.any(String)],
                }),
              ]),
            );
            expect(during.weekdayRenewalCandidates).toBeNull();
            expect((await read()).weekdayRenewalCandidates).toEqual({
              produced: 10,
              capacityHeld: 1,
            });
            const [saved] = await readWeekly(exact.id);
            if (!saved || !Array.isArray(saved.parts)) throw new Error('Missing Wednesday notice');
            const parts = saved.parts;
            const ref = store.doc('messages', saved.id);
            // The pre-capacity publisher wrote the same notice and receipts
            // without this optional witness.
            await ref.update({
              parts: parts.map((part) => {
                if (part?.type !== 'data-weekly-review-publication') return part;
                const { renewalCandidates: _capacity, ...data } = part.data;
                return { ...part, data };
              }),
            });
            try {
              const legacy = await read();
              expect(legacy.weekdayRenewalCandidates).toBeNull();
              expect(
                legacy.publications.find(({ messageId }) => messageId === saved.id),
              ).toMatchObject({
                taskDone: true,
                cardKeys: [expect.any(String), expect.any(String)],
              });
            } finally {
              await ref.update({ parts });
            }
          } else {
            expect(await executeWeekly(exact)).toMatchObject({ outcome: 'done' });
          }
          const [weekday] = await readWeekly(exact.id);
          expect(renewalLinks(weekday?.parts).sort()).toEqual(
            [weekdayMail, ...(neighborMail ? [neighborMail] : [])]
              .map((mail) => `https://mail.google.com/mail/u/0/#all/${mail}`)
              .sort(),
          );
          expect(await executeWeekly(exact)).toMatchObject({ outcome: 'not_claimable' });
          expect(await readWeekly(exact.id)).toEqual([weekday]);
          expect(await readDecision()).toBe(sundayCursor);
          const receipts = store
            ? (await store.collection('maintenanceCursors').get()).docs.map((doc) => doc.data())
            : await db.select().from(maintenanceCursors);
          const weeklyReceipts = receipts.filter(({ name }) =>
            name.startsWith(`weekly-renewal-delivery:${agentId}:`),
          );
          expect(weeklyReceipts).toHaveLength(store ? 11 : 3);
          expect(weeklyReceipts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ cursor: sundayNotice?.id }),
              expect.objectContaining({ cursor: recovery?.id }),
              expect.objectContaining({ cursor: weekday?.id }),
            ]),
          );
          if (store) {
            for (const [task, notice, kind, at] of [
              [sunday, sundayNotice, 'weekly-review', '2026-01-19T02:00:00.001Z'],
              [monday, recovery, 'weekly-review', '2026-01-26T16:00:00.001Z'],
              [exact, weekday, 'weekly-renewal-lead', '2026-01-29T02:00:00.001Z'],
            ] as const) {
              if (!notice) throw new Error('Missing saved weekly reminder');
              const prefix = `weekly-renewal-delivery:${agentId}:`;
              const momentKeys = weeklyReceipts
                .filter(({ cursor }) => cursor === notice.id)
                .map(({ name }) => name.slice(prefix.length))
                .sort();
              expect(momentKeys).toHaveLength(task.id === exact.id ? 2 : 1);
              const witness = savedWeeklyReviewEvidence(notice.parts, task);
              expect(witness?.renewalKeys).toEqual(momentKeys);
              const publications = await firestoreBriefingCostPublications(store)(
                agentId,
                new Date(at),
              );
              const exactPublication = publications.find(({ taskId }) => taskId === task.id);
              expect(exactPublication).toMatchObject({
                kind,
                messageId: notice.id,
                noModelDispatch: true,
                cardKeys: momentKeys,
              });
              if (!exactPublication) throw new Error('Missing verified weekly publication');
              expect(savedScheduledPublicationClaims([exactPublication])).toEqual([
                { kind, momentKey: exactPublication.publicationKey, hasSavedNotice: true },
                ...momentKeys.map((momentKey) => ({
                  kind: 'weekly-renewal-reminder',
                  momentKey,
                  hasSavedNotice: true,
                })),
              ]);
              const costs = proactivePublishingCostsView([], [exactPublication]);
              expect(costs.byKind).toEqual([
                {
                  label: 'Three-day renewal reminders',
                  saved: momentKeys.length,
                  shared: momentKeys.length,
                  unknown: 0,
                },
              ]);
              if (task.id === exact.id) {
                expect(costs.weekdayRenewals).toMatchObject({ saved: 1, known: 1, provenZero: 1 });
                const [momentKey, siblingKey] = momentKeys;
                if (!momentKey || !siblingKey) throw new Error('Missing weekly rating targets');
                const ref = store.doc(
                  'maintenanceCursors',
                  weeklyRenewalReceiptName(agentId, momentKey),
                );
                await ref.update({ cursor: recovery?.id });
                try {
                  const mismatched = await firestoreBriefingCostPublications(store)(
                    agentId,
                    new Date(at),
                  );
                  expect(
                    mismatched.find(({ messageId }) => messageId === notice.id)?.cardKeys,
                  ).toEqual([siblingKey]);
                } finally {
                  await ref.update({ cursor: notice.id });
                }
              }
            }
          }
          if (store) {
            if (!weekday || !sundayNotice || !recovery) throw new Error('Missing weekly notices');
            const rating = new FirestorePulseCardRatingRepository(store);
            const chat = new FirestoreApplicationChatPersistence(store, agentId);
            const target = (notice: Records['messages'], cardId: string) => ({
              agentId,
              conversationId: notice.conversationId,
              messageId: notice.id,
              cardId,
            });
            const readback = { receipt: { revision: 0, verdict: null }, conflict: false };
            for (const [task, notice] of [
              [sunday, sundayNotice],
              [monday, recovery],
            ] as const) {
              const cardId = savedWeeklyReviewEvidence(notice.parts, task)?.renewalKeys[0];
              if (!cardId) throw new Error('Missing saved review rating key');
              expect(await pulseCardRating(chat, rating, target(notice, cardId))).toEqual(readback);
            }
            const proof = savedWeeklyReviewEvidence(weekday.parts, exact);
            const [key, siblingKey] = proof?.renewalKeys ?? [];
            if (!key || !siblingKey) throw new Error('Missing distinct saved renewals');
            const firstTarget = target(weekday, key);
            const sibling = target(weekday, siblingKey);
            expect(await pulseCardRating(chat, rating, firstTarget)).toEqual(readback);
            expect(await pulseCardRating(chat, rating, sibling)).toEqual(readback);

            // The exact delivery is still rateable after the T−3 selection day closes.
            now = new Date('2026-01-29T08:01:00.000Z');
            const choice = {
              operationId: randomUUID(),
              expectedRevision: 0,
              verdict: 'not_useful',
              reason: 'already_knew',
            } as const;
            expect(
              await pulseCardRating(chat, rating, firstTarget, { ...choice, reason: undefined }),
            ).toBeNull();
            expect(
              await rating.rating({ ...firstTarget, agentId: randomUUID() }, choice),
            ).toBeNull();
            expect(
              await pulseCardRating(
                chat,
                rating,
                { ...firstTarget, conversationId: randomUUID() },
                choice,
              ),
            ).toBeNull();
            const savedVote = await pulseCardRating(chat, rating, firstTarget, choice);
            expect(savedVote).toMatchObject({
              receipt: { revision: 1, verdict: 'not_useful' },
              feedback: { operationId: choice.operationId, reason: choice.reason },
              conflict: false,
            });
            expect(await pulseCardRating(chat, rating, firstTarget)).toEqual(savedVote);
            expect(await pulseCardRating(chat, rating, firstTarget, choice)).toEqual(savedVote);
            expect(
              await pulseCardRating(chat, rating, firstTarget, {
                ...choice,
                operationId: randomUUID(),
              }),
            ).toMatchObject({
              receipt: savedVote?.receipt,
              feedback: savedVote?.feedback,
              conflict: true,
            });
            expect(await pulseCardRating(chat, rating, sibling)).toEqual(readback);

            const read = firestorePulseCardRatings(store);
            const activity = await pulseCardRatingsView(read, agentId, new Date(+now + 1));
            expect(activity).toContainEqual({
              label: 'Three-day renewal reminders',
              eligible: 2,
              rated: 1,
              useful: 0,
            });
            expect(JSON.stringify(activity)).not.toContain(choice.reason);
            for (const source of ['morning-stack', 'pulse'] as const) {
              expect(
                (
                  await read({
                    agentId,
                    since: new Date(+now - 864e5),
                    until: new Date(+now + 1),
                    limit: 100,
                    source,
                  })
                ).some(({ kind }) => kind === 'weekly-renewal-reminder'),
              ).toBe(false);
            }
            const receiptRef = store.doc(
              'maintenanceCursors',
              weeklyRenewalReceiptName(agentId, key),
            );
            await receiptRef.update({ cursor: recovery.id });
            expect(await pulseCardRating(chat, rating, firstTarget, choice)).toBeNull();
            expect(await pulseCardRating(chat, rating, sibling)).toEqual(readback);
            await receiptRef.update({ cursor: weekday.id });

            const ratingRef = store.doc('pulseCardRatings', weekday.id);
            const savedRows = (await ratingRef.get()).get('cards');
            const voted = (
              savedRows as { cardId: string; weeklyRenewalSource?: { sourceId: string } }[]
            ).find(({ cardId }) => cardId === key);
            if (!voted?.weeklyRenewalSource) throw new Error('Missing private source proof');
            const mailRef = store.doc('messages', voted.weeklyRenewalSource.sourceId);
            await mailRef.update({ hiddenAt: now });
            expect(await pulseCardRating(chat, rating, firstTarget, choice)).toBeNull();
            expect(await pulseCardRating(chat, rating, sibling)).toEqual(readback);
            await mailRef.update({ hiddenAt: null });

            type RatingPart = {
              type?: string;
              data?: {
                kind?: string;
                sections?: { title?: string; items?: Record<string, unknown>[] }[];
              };
            };
            const parts = weekday.parts as RatingPart[];
            const messageRef = store.doc('messages', weekday.id);
            const changedParts = (value?: string) =>
              parts.map((part) =>
                part.type === 'data-card' && part.data?.kind === 'briefing'
                  ? {
                      ...part,
                      data: {
                        ...part.data,
                        sections: part.data.sections?.map((section) =>
                          section.title === 'Renewing in three days'
                            ? {
                                ...section,
                                items: section.items?.map(
                                  ({ weeklyRenewalRatingId: _removed, ...item }) =>
                                    value ? { ...item, weeklyRenewalRatingId: value } : item,
                                ),
                              }
                            : section,
                        ),
                      },
                    }
                  : part,
              );
            for (const marker of [undefined, key]) {
              await messageRef.update({ parts: changedParts(marker) });
              expect(await pulseCardRating(chat, rating, firstTarget, choice)).toBeNull();
            }
            await messageRef.update({ parts });
            expect(await pulseCardRating(chat, rating, firstTarget)).toEqual(savedVote);
            const settings = firestoreWeeklyRenewalSettings(store, agentId);
            expect(await settings.set(false)).toBe(true);
            expect(await pulseCardRating(chat, rating, firstTarget, choice)).toBeNull();
            expect(await settings.set(true)).toBe(true);
            expect(await pulseCardRating(chat, rating, firstTarget)).toBeNull();
            expect((await ratingRef.get()).get('cards')).toEqual(savedRows);
            console.info(
              'E4_WEEKLY_RENEWAL_RATING_READBACK',
              JSON.stringify({
                owner: agentId,
                task: exact.id,
                target: firstTarget,
                sibling,
                savedVote,
                activity,
              }),
            );
          } else {
            expect(JSON.stringify(weekday?.parts)).not.toContain('weeklyRenewalRatingId');
          }
          expect(await readDigest()).toEqual(januaryDigest);
          expect(await scheduleRepo.setOwnerEnabled(agentId, weekly.id, false)).toBe(true);
          const supplemental = await scheduleRepo.getByName(agentId, supplementalName);
          if (!supplemental) throw new Error('Missing supplemental schedule');
          expect(await scheduleRepo.setOwnerEnabled(agentId, supplemental.id, false)).toBe(true);

          const nextMail = await admit('SYN-FEB-01', '2026-03-02');
          const withdrawnMail = await admit('SYN-FEB-WITHDRAWN', '2026-02-19');
          const duplicate = await admit('SYN-PRICE-01', priceTerms);
          const effectiveLine = 'Effective date: 2026-03-12.';
          const oldPriceLine = 'Price changes from USD 20.00 to USD 23.00.';
          const correctedLine = 'Price changes from USD 20.00 to USD 24.00.';
          const oldPrice = await admit('SYN-PRICE-02', `${oldPriceLine}\n${effectiveLine}`);
          const correctedPrice = await admit('SYN-PRICE-02', `${correctedLine}\n${effectiveLine}`);
          const ambiguous = [
            await admit(
              'SYN-AMBIGUOUS-01',
              `Price changes from USD 30.00 to USD 31.00.\n${effectiveLine}`,
            ),
            await admit(
              'SYN-AMBIGUOUS-01',
              `Price changes from USD 30.00 to USD 32.00.\n${effectiveLine}`,
            ),
          ];
          const next = await runSlot('2026-02-01T17:00:00Z');
          const queuedFebruary = await persistence.tasks.getTask(next);
          if (!queuedFebruary) throw new Error('Missing queued February digest');
          expect(queuedFebruary).toMatchObject({ agentId, status: 'pending' });
          const facts = await signalReader.list({ agentId, kind: 'renewal', asOf: now });
          for (const [mail, amount, priceChange] of [
            [oldPrice, 2300, oldPriceLine],
            [correctedPrice, 2400, correctedLine],
          ] as const) {
            const { signalId, sourceId } = await item(mail, null, '2026-03-12');
            expect(facts.find(({ id }) => id === signalId)).toMatchObject({
              agentId,
              kind: 'renewal',
              renewalDate: null,
              effectiveDate: '2026-03-12',
              previousAmountMinor: 2000,
              newAmountMinor: amount,
              currency: 'USD',
              evidence: { priceChange, effectiveDate: effectiveLine, renewalDate: null },
              sourceRefs: [{ kind: 'email', id: sourceId }],
            });
          }
          await withdraw(oldPrice);
          const originalAdmission = FirestorePulseRepository.prototype.admitNotice;
          const monthlyWithdrawal = store
            ? vi
                .spyOn(FirestorePulseRepository.prototype, 'admitNotice')
                .mockImplementationOnce(async function (this: FirestorePulseRepository, input) {
                  expect(
                    input.renewalDigest?.some(
                      ({ fence }) => fence.providerMessageId === withdrawnMail,
                    ),
                  ).toBe(true);
                  await withdraw(withdrawnMail);
                  return originalAdmission.call(this, input);
                })
            : null;
          if (!store) await withdraw(withdrawnMail);
          try {
            expect(
              await executeTask(executorDeps(deps, clock), next, queuedFebruary.queueGeneration),
            ).toMatchObject({
              outcome: 'done',
              detail: 'Renewal digest: 1 saved',
            });
          } finally {
            monthlyWithdrawal?.mockRestore();
          }
          // January's price change was sent again. It was never a new February candidate.
          const februaryCounts = {
            produced: 3,
            saved: 2,
            held: { ...noMonthlyHolds, sourceChanged: 1 },
            previouslyReported: 1,
          };
          if (store) {
            expect(await monthlyActivity()).toEqual(februaryCounts);
            expect(await executeTask(executorDeps(deps, clock), next)).toMatchObject({
              outcome: 'not_claimable',
            });
            expect(await monthlyActivity()).toEqual(februaryCounts);
          }
          const february = await readDigest();
          expect(february).toHaveLength(2);
          expect(february.find(({ taskId }) => taskId === first)).toEqual(january);
          const nextDigest = february.find(({ taskId }) => taskId === next);
          expect(nextDigest).toMatchObject({
            conversationId: january?.conversationId,
            createdAt: new Date('2026-02-01T17:00:00Z'),
          });
          expect(nextDigest?.parts).toEqual(
            expect.arrayContaining([
              {
                type: RENEWAL_DIGEST_MESSAGE_PART,
                data: {
                  items: [
                    await item(correctedPrice, null, '2026-03-12'),
                    await item(nextMail, '2026-03-02'),
                  ],
                },
              },
            ]),
          );
          expect(nextDigest?.text).toContain(
            `March 2, 2026.\n\n[Open renewal email](https://mail.google.com/mail/u/0/#all/${nextMail})`,
          );
          expect(nextDigest?.text).toContain(
            `Stated price change: $20.00 USD to $24.00 USD\n\nEffective on March 12, 2026.\n\n[Open price change email](https://mail.google.com/mail/u/0/#all/${correctedPrice})`,
          );
          for (const withheld of [withdrawnMail, duplicate, oldPrice, ...ambiguous])
            expect(nextDigest?.text).not.toContain(withheld);
          expect(await ledger()).toEqual(['renewal:digest:2026-01', 'renewal:digest:2026-02']);

          const overflowMail: string[] = [];
          for (const suffix of [
            'ONE',
            'TWO',
            'THREE',
            'FOUR',
            'FIVE',
            'SIX',
            'SEVEN',
            'EIGHT',
            'NINE',
          ]) {
            const renewal = 'Renewal date: 2026-02-04.';
            const terms =
              suffix === 'EIGHT' || suffix === 'NINE'
                ? `${renewal}\n${priceTerms}\nEffective date: 2026-02-04.`
                : suffix === 'SEVEN'
                  ? `${renewal}\n${priceTerms}`
                  : suffix === 'SIX'
                    ? `${renewal}\n${priceTerms}\nEffective date: 2026-02-03.`
                    : renewal;
            overflowMail.push(await admit(`SYN-WEEKLY-CARE-ONLY-${suffix}`, terms));
          }
          expect(await scheduleRepo.setOwnerEnabled(agentId, weekly.id, true)).toBe(true);
          await runScheduleBatch(scheduleRepo, timeZone, { now });
          const careOnly = await weeklyTask('2026-02-02T02:00:00Z');
          const owner = { agentId, timeZone };
          const available = store
            ? await firestoreWeeklyRenewals(store, owner, grantKey, now)
            : await postgresWeeklyRenewals(db, owner, grantKey, now);
          const overflowCandidates = available.items.filter(({ fence }) =>
            overflowMail.includes(fence.providerMessageId),
          );
          // One source is withdrawn during publication. Seven still fit in
          // the renewal section and the eighth must have no delivery receipt.
          expect(overflowCandidates).toHaveLength(9);
          expect(
            overflowCandidates
              .slice(0, 2)
              .map(({ fence }) => fence.providerMessageId)
              .sort(),
          ).toEqual(overflowMail.slice(-2).sort());
          const ordinaryKeys = overflowCandidates.slice(2).map(({ key }) => key);
          expect(ordinaryKeys).toEqual([...ordinaryKeys].sort((a, b) => a.localeCompare(b)));
          const withdrawnOverflow = overflowCandidates[0];
          const selectedOverflow = overflowCandidates.slice(1, 8);
          const heldOverflow = overflowCandidates[8];
          if (!withdrawnOverflow || !heldOverflow)
            throw new Error('Missing eligible Sunday overflow renewals');
          const selectedKeys = selectedOverflow.map(({ key }) => key);
          const protectedCare = crowdedReview('2026-02-02', 'overflow');
          expect(
            await executeCrowdedReview(careOnly, protectedCare, () =>
              withdraw(withdrawnOverflow.fence.providerMessageId),
            ),
          ).toMatchObject({ outcome: 'done', detail: 'Weekly review saved' });
          const savedOverflow = await readWeekly(careOnly.id);
          expect(savedOverflow).toHaveLength(1);
          const [careOnlyNotice] = savedOverflow;
          if (!careOnlyNotice) throw new Error('Missing Sunday overflow notice');
          expect(logisticsTitles(careOnlyNotice.parts)).toEqual(
            Array.from({ length: 7 }, () => 'Fixture child · Care coverage needed'),
          );
          // Eight gaps arrive latest first, after four Calendar conflicts.
          // The seven earliest uncovered periods must survive the section cap.
          const display = new Intl.DateTimeFormat('en-US', {
            timeZone,
            weekday: 'short',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
          });
          expect(
            sectionItems(careOnlyNotice.parts, 'Week-ahead logistics').map(({ detail }) => detail),
          ).toEqual(
            Array.from({ length: 7 }, (_, i) =>
              expect.stringContaining(display.format(new Date(`2026-02-02T${15 + i}:00:00Z`))),
            ),
          );
          expect(renewalLinks(careOnlyNotice.parts)).toEqual(
            selectedOverflow.map(({ source }) => source.href),
          );
          expect(
            await openChat().listMessagesByIds(agentId, careOnlyNotice.conversationId, [
              careOnlyNotice.id,
            ]),
          ).toMatchObject([{ id: careOnlyNotice.id, taskId: careOnly.id }]);

          const readReceipt = async (key: string) => {
            const name = weeklyRenewalReceiptName(agentId, key);
            return store
              ? (await store.doc('maintenanceCursors', name).get()).data()
              : (
                  await db
                    .select()
                    .from(maintenanceCursors)
                    .where(eq(maintenanceCursors.name, name))
                )[0];
          };
          const readWeeklyCandidates = () => {
            if (!store) throw new Error('Requires the Firestore harness');
            return firestoreBriefingPublicationEvidence(store, true)(agentId, new Date(+now + 1));
          };
          const overflowReceipts = await Promise.all(selectedKeys.map(readReceipt));
          for (const receipt of overflowReceipts)
            expect(receipt).toMatchObject({ cursor: careOnlyNotice.id });
          if (store) {
            expect(savedWeeklyReviewEvidence(careOnlyNotice.parts, careOnly)?.renewalKeys).toEqual(
              selectedKeys,
            );
            const { publications, weeklyRenewalCandidates } = await readWeeklyCandidates();
            expect(weeklyRenewalCandidates).toEqual({ produced: 8, capacityHeld: 1 });
            expect(publications.filter(({ taskId }) => taskId === careOnly.id)).toMatchObject([
              {
                kind: 'weekly-review',
                taskId: careOnly.id,
                messageId: careOnlyNotice.id,
                cardKeys: selectedKeys,
              },
            ]);
          }
          const overflowCursor = await readDecision();
          expect(JSON.parse(overflowCursor)).toMatchObject({ messageId: careOnlyNotice.id });
          await runWeekly(careOnly, undefined, protectedCare);
          now = new Date('2026-02-02T16:00:00Z');
          await runWeekly(careOnly, undefined, protectedCare);
          expect(await readWeekly(careOnly.id)).toEqual(savedOverflow);
          expect(await readDecision()).toBe(overflowCursor);
          expect(await Promise.all(selectedKeys.map(readReceipt))).toEqual(overflowReceipts);
          expect(await readReceipt(withdrawnOverflow.key)).toBeUndefined();
          expect(await readReceipt(heldOverflow.key)).toBeUndefined();
          if (store) {
            const { weeklyRenewalCandidates } = await readWeeklyCandidates();
            expect(weeklyRenewalCandidates).toEqual({ produced: 8, capacityHeld: 1 });
            const notice = store.doc('messages', careOnlyNotice.id);
            const original = (await notice.get()).get('parts') as Array<{
              type: string;
              data?: Record<string, unknown>;
            }>;
            try {
              await notice.update({
                parts: original.map((part) =>
                  part.type === 'data-weekly-review-publication'
                    ? {
                        ...part,
                        data: {
                          ...part.data,
                          renewalCandidates: {
                            messageId: careOnlyNotice.id,
                            produced: 6,
                          },
                        },
                      }
                    : part,
                ),
              });
              const malformed = await readWeeklyCandidates();
              expect(malformed.weeklyRenewalCandidates).toBeNull();
              expect(
                malformed.publications.find(({ messageId }) => messageId === careOnlyNotice.id),
              ).toMatchObject({ cardKeys: selectedKeys });
              await notice.update({ parts: original, hiddenAt: now });
              expect((await readWeeklyCandidates()).weeklyRenewalCandidates).toBeNull();
            } finally {
              await notice.update({ parts: original, hiddenAt: null });
            }
            expect((await readWeeklyCandidates()).weeklyRenewalCandidates).toEqual(
              weeklyRenewalCandidates,
            );
            const output = process.env.H3_WEEKLY_RENEWAL_HOLDS_EVIDENCE;
            if (output)
              writeFileSync(
                join(output, 'sunday-overflow.json'),
                JSON.stringify(
                  {
                    taskId: careOnly.id,
                    messageId: careOnlyNotice.id,
                    ...weeklyRenewalCandidates,
                    selected: selectedKeys.length,
                    replayStable: true,
                  },
                  null,
                  2,
                ),
              );
          }

          // A Monday catch-up shares seven slots with logistics. The separate
          // weekday reminder may still use an unclaimed renewal that evening.
          if (store) {
            expect(await scheduleRepo.setOwnerEnabled(agentId, supplemental.id, true)).toBe(true);
            await runScheduleBatch(scheduleRepo, timeZone, { now });
            for (const [day, due, slots, eveningAt] of [
              ['2026-02-09', '2026-02-12', 1, '2026-02-10T02:00:00Z'],
              ['2026-02-16', '2026-02-19', 0, '2026-02-17T02:00:00Z'],
            ] as const) {
              for (const suffix of ['A', 'B']) await admit(`SYN-CATCHUP-${slots}-${suffix}`, due);
              const task = await weeklyTask(`${day}T08:30:00Z`);
              const eligible = (await firestoreWeeklyRenewals(store, owner, grantKey, now)).items;
              expect(eligible).toHaveLength(2);
              const fixture = crowdedReview(day);
              if (slots) fixture.events = fixture.events.slice(0, 6);
              expect(await executeCrowdedReview(task, fixture)).toMatchObject({
                outcome: 'done',
                detail: 'Weekly review saved',
              });
              const [notice] = await readWeekly(task.id);
              if (!notice) throw new Error('Missing Monday catch-up');
              expect(logisticsTitles(notice.parts)).toHaveLength(7 - slots);
              expect(renewalLinks(notice.parts)).toEqual(
                eligible.slice(0, slots).map((item) => item.source.href),
              );
              for (const item of eligible.slice(slots))
                expect(await readReceipt(item.key)).toBeUndefined();
              const counts = async () => (await readWeeklyCandidates()).weeklyRenewalCandidates;
              const expected = { produced: 2, capacityHeld: 2 - slots };
              expect(await counts()).toEqual(expected);
              await runWeekly(task, undefined, fixture);
              expect(await readWeekly(task.id)).toEqual([notice]);
              expect(await counts()).toEqual(expected);
              const publishedAt = now;
              const message = store.doc('messages', notice.id);
              const original = (await message.get()).get('parts') as Array<{
                type: string;
                data?: Record<string, unknown>;
              }>;
              const patch = (candidate: Record<string, unknown>) =>
                original.map((part) =>
                  part.type === 'data-weekly-review-publication'
                    ? { ...part, data: { ...part.data, renewalCandidates: candidate } }
                    : part,
                );
              const witness = { messageId: notice.id, produced: 2, catchUpSlots: slots };
              expect(
                original.find((part) => part.type === 'data-weekly-review-publication')?.data
                  ?.renewalCandidates,
              ).toEqual(witness);
              // No inference from a missing row, a different owner day or a
              // marker that claims more or fewer slots than the saved review.
              for (const invalid of [
                { ...witness, catchUpSlots: 1 - slots },
                { ...witness, produced: 0 },
                { messageId: notice.id, produced: 2 },
              ]) {
                expect(
                  savedWeeklyReviewEvidence(patch(invalid), task, publishedAt)?.renewalCandidates,
                ).toBeUndefined();
              }
              expect(
                savedWeeklyReviewEvidence(original, task, new Date(`${day}T17:00:00Z`))
                  ?.renewalCandidates,
              ).toBeUndefined();
              const cursor = store.doc('maintenanceCursors', `weekly-review-v1:${agentId}`);
              const savedCursor = await readDecision();
              try {
                await message.update({ parts: patch({ ...witness, messageId: randomUUID() }) });
                expect(await counts()).toBeNull();
                await message.update({ parts: original, hiddenAt: now });
                expect(await counts()).toBeNull();
                await message.update({ hiddenAt: null });
                await cursor.update({
                  cursor: JSON.stringify({ week: day, messageId: randomUUID() }),
                });
                expect(await counts()).toBeNull();
              } finally {
                await cursor.update({ cursor: savedCursor });
                await message.update({ parts: original, hiddenAt: null });
              }
              if (slots && eligible[0]) {
                const receipt = store.doc(
                  'maintenanceCursors',
                  weeklyRenewalReceiptName(agentId, eligible[0].key),
                );
                try {
                  await receipt.update({ cursor: randomUUID() });
                  expect(await counts()).toBeNull();
                } finally {
                  await receipt.update({ cursor: notice.id });
                }
              }
              expect(await counts()).toEqual(expected);
              const evening = await weeklyTask(eveningAt, supplementalName);
              expect(await executeWeekly(evening)).toMatchObject({ outcome: 'done' });
              const [later] = await readWeekly(evening.id);
              expect(renewalLinks(later?.parts)).toEqual(
                eligible.slice(slots).map((item) => item.source.href),
              );
              expect(await counts()).toEqual(expected);
            }
            expect(await scheduleRepo.setOwnerEnabled(agentId, supplemental.id, false)).toBe(true);
          }

          expect(await scheduleRepo.setOwnerEnabled(agentId, weekly.id, false)).toBe(true);

          const revokedMail = await admit('SYN-MAR-01', '2026-03-21');
          const march = await runSlot('2026-03-01T17:00:00Z');
          // Both January 29 price changes and the March 2 renewal are still in scope.
          const marchHeld = {
            produced: 1,
            saved: 0,
            held: { ...noMonthlyHolds, dailyCap: 1 },
            previouslyReported: 3,
          };
          if (store) {
            const prefs = store.doc('notificationPrefs', agentId);
            const prior = (await prefs.get()).data();
            await prefs.set({ agentId, ambientDailyCap: 0 }, { merge: true });
            try {
              expect(await executeTask(executorDeps(deps, clock), march)).toMatchObject({
                outcome: 'sleeping',
                detail: 'Renewal digest: 0 saved, paused by notice pacing',
              });
              expect(await monthlyActivity()).toEqual(marchHeld);
              expect(await executeTask(executorDeps(deps, clock), march)).toMatchObject({
                outcome: 'not_claimable',
              });
              expect(await monthlyActivity()).toEqual(marchHeld);
              expect(await readDigest()).toEqual(february);
            } finally {
              if (prior) await prefs.set(prior);
              else await prefs.delete();
            }
            now = new Date('2026-03-02T17:00:02.000Z');
          }
          await withdraw(revokedMail);
          expect(await executeTask(executorDeps(deps, clock), march)).toMatchObject({
            outcome: 'done',
            detail: 'Renewal digest: 0 saved',
          });
          expect(await readDigest()).toEqual(february);
          if (store) {
            // The price-change window has closed. Only February's March 2 renewal remains.
            const repeatOnly = {
              produced: 0,
              saved: 0,
              held: noMonthlyHolds,
              previouslyReported: 1,
            };
            expect(await monthlyActivity()).toEqual(repeatOnly);
            expect(await executeTask(executorDeps(deps, clock), march)).toMatchObject({
              outcome: 'not_claimable',
            });
            expect(await monthlyActivity()).toEqual(repeatOnly);
            expect(await readDigest()).toEqual(february);
            expect(
              (await readActivityClaims(agentId, new Date(+now + 1))).filter(
                ({ kind }) => kind === 'renewal',
              ),
            ).toEqual([]);
            const output = process.env.H3_MONTHLY_RENEWAL_EVIDENCE;
            if (output)
              writeFileSync(
                join(output, 'monthly-counts.json'),
                JSON.stringify(
                  {
                    january: { taskId: first, ...januaryCounts },
                    february: { taskId: next, ...februaryCounts },
                    march: { taskId: march, ...marchHeld },
                    marchRetry: { taskId: march, ...repeatOnly },
                  },
                  null,
                  2,
                ),
              );
          }
          expect(await ledger()).toEqual(['renewal:digest:2026-01', 'renewal:digest:2026-02']);
          expect(await nextRun()).toBe('2026-04-01T16:00:00.000Z');

          await admit('SYN-APR-01', '2026-04-21');
          const paused = await runSlot('2026-04-01T16:00:00Z');
          expect(await enable(false)).toBe(true);
          expect(await scheduleRepo.getByName(agentId, optIn.name)).toMatchObject({
            enabled: false,
          });
          expect(await executeTask(executorDeps(deps, clock), paused)).toMatchObject({
            outcome: 'done',
            detail: 'Renewal digest quiet (permission unavailable)',
          });
          expect(await readDigest()).toEqual(february);
          const morning = store
            ? await scheduleRepo.ensure({
                agentId,
                name: DAILY_BRIEFING,
                cron: '15 8 * * *',
                taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
                enabled: false,
                nextRunAt: null,
              })
            : await scheduleRepo.getByName(agentId, DAILY_BRIEFING);
          if (!morning) throw new Error('Daily Briefing schedule missing');
          const edited = [
            [weather, '45 20 * * *'],
            [morning, '15 8 * * *'],
            [optIn, '30 10 2 * *'],
          ] as const;
          for (const [row, cron] of edited) {
            expect(await scheduleRepo.setOwnerEnabled(agentId, row.id, false)).toBe(true);
            if (store) await store.doc('schedules', row.id).update({ cron });
            else await db.update(schedules).set({ cron }).where(eq(schedules.id, row.id));
          }
          await sql?.reseed();
          expect(await sweep()).toBe(0);
          for (const [row, cron] of edited) {
            expect(await scheduleRepo.getByName(agentId, row.name)).toMatchObject({
              id: row.id,
              cron,
              enabled: false,
              taskTemplate: row.taskTemplate,
            });
          }
          if (store) {
            // One fictional week, independent observation before each ordinary publisher slot.
            now = new Date('2027-01-03T20:00:00Z');
            expect(await scheduleRepo.setOwnerEnabled(agentId, weekly.id, true)).toBe(true);
            expect(await scheduleRepo.setOwnerEnabled(agentId, supplemental.id, true)).toBe(true);
            expect(await firestoreWeeklyRenewalSettings(store, agentId).set(true)).toBe(true);
            const renewalGrantRevision = weeklyRenewalGrantRevision(
              (await store.doc('maintenanceCursors', grantKey).get()).get('cursor'),
            );
            if (!renewalGrantRevision) throw new Error('Missing ordinary renewal opt-in');
            const audit = createFirestoreWeeklySignalCollection(store, 'renewal');
            const auditStore = createFirestoreWeeklySignalAudit(store);
            const output = process.env.H2_RENEWAL_AUDIT_EVIDENCE;
            const browser =
              output && process.env.H2_RENEWAL_AUDIT_BROWSER === '1'
                ? await prospectiveSettingsBrowser({
                    driver,
                    agentId,
                    ownerEmail,
                    installationId: store.installationId,
                    space,
                    output,
                    family: 'renewal',
                  })
                : null;
            try {
              expect(await audit.current(agentId)).toBeNull();
              if (browser) await browser.enroll?.();
              else {
                expect(
                  await audit.change(
                    agentId,
                    null,
                    {
                      family: 'renewal',
                      revision: randomUUID(),
                      timeZone,
                      accountId: WEEKLY_RENEWAL_AUDIT_SOURCE,
                      calendarId: WEEKLY_RENEWAL_AUDIT_SOURCE,
                      enrolledAt: now.toISOString(),
                      renewalGrantRevision,
                      renewalLeadScheduleId: supplemental.id,
                      renewalReviewScheduleId: weekly.id,
                    },
                    now,
                  ),
                ).toBe(true);
              }
              const authority = await audit.current(agentId);
              if (!authority) throw new Error('Missing renewal audit opt-in');
              await runScheduleBatch(scheduleRepo, timeZone, { now });
              const collector = weeklyCollectorDefinition('renewal').name;
              const collect = async (date: string) => {
                const task = await weeklyTask(date, collector);
                expect(await executeWeekly(task)).toMatchObject({
                  outcome: 'done',
                  detail: 'Weekly audit evidence captured',
                });
              };
              const rejectSave = async (task: Awaited<ReturnType<typeof weeklyTask>>) => {
                const normalTransaction = store.db.runTransaction.bind(store.db);
                const spy = vi
                  .spyOn(store.db, 'runTransaction')
                  .mockImplementation((operation, options) =>
                    normalTransaction(async (tx) => {
                      let renewalWrite = false;
                      const create = tx.create.bind(tx);
                      tx.create = ((ref, row) => {
                        const name = (row as { name?: unknown })?.name;
                        if (typeof name === 'string' && name.startsWith('weekly-renewal-delivery:'))
                          renewalWrite = true;
                        return create(ref, row);
                      }) as typeof tx.create;
                      const result = await operation(tx);
                      if (renewalWrite)
                        throw Object.assign(new Error('Synthetic atomic renewal rollback'), {
                          code: 3,
                        });
                      return result;
                    }, options),
                  );
                try {
                  expect((await executeWeekly(task)).outcome).toBe('failed');
                } finally {
                  spy.mockRestore();
                }
                expect(await readWeekly(task.id)).toHaveLength(0);
              };

              for (let i = 0; i < 8; i++) await admit(`SYN-H2-CAPACITY-${i}`, '2027-01-08');
              await collect('2027-01-06T01:40:00Z');
              const held = await weeklyTask('2027-01-06T02:00:00Z', supplementalName);
              expect((await executeWeekly(held)).outcome).toBe('done');
              expect(renewalLinks((await readWeekly(held.id))[0]?.parts)).toHaveLength(7);

              for (let i = 0; i < 6; i++) await admit(`SYN-H2-ROLLBACK-${i}`, '2027-01-09');
              await collect('2027-01-07T01:40:00Z');
              const failed = await weeklyTask('2027-01-07T02:00:00Z', supplementalName);
              await rejectSave(failed);

              const failAuditRead = async (
                task: Awaited<ReturnType<typeof weeklyTask>>,
                afterAbort: () => Promise<unknown>,
              ) => {
                const failure = new Error('Synthetic audit-only context read failure');
                const secondRead = vi
                  .spyOn(renewalAudit, 'renewalAuditContext')
                  .mockRejectedValueOnce(failure);
                const runTransaction = store.db.runTransaction.bind(store.db);
                const boundary = vi
                  .spyOn(store.db, 'runTransaction')
                  .mockImplementation((operation, options) =>
                    runTransaction(operation, options).catch(async (error: unknown) => {
                      if (error === failure) await afterAbort();
                      throw error;
                    }),
                  );
                try {
                  const result = await executeWeekly(task);
                  expect(secondRead).toHaveBeenCalledTimes(1);
                  return result;
                } finally {
                  boundary.mockRestore();
                  secondRead.mockRestore();
                }
              };
              const deliveryReceipt = async (
                task: Awaited<ReturnType<typeof weeklyTask>>,
                mail: string,
              ) => {
                const [notice] = await readWeekly(task.id);
                if (!notice) throw new Error('Missing ordinary notice');
                expect(renewalLinks(notice.parts)).toEqual([
                  `https://mail.google.com/mail/u/0/#all/${mail}`,
                ]);
                const receipts = await store
                  .collection('maintenanceCursors')
                  .where('cursor', '==', notice.id)
                  .get();
                expect(receipts.size).toBe(1);
                const [receipt] = receipts.docs;
                if (!receipt) throw new Error('Missing canonical delivery receipt');
                expect(receipt.get('name')).toMatch(/^weekly-renewal-delivery:/);
                await runWeekly(task);
                expect(await readWeekly(task.id)).toEqual([notice]);
                return { noticeId: notice.id, receiptRef: receipt.id, taskId: task.id };
              };

              const readable = await admit('SYN-H2-AUDIT-READ-ERROR', '2027-01-10');
              const revoked = await admit('SYN-H2-AUDIT-REVOKED-SOURCE', '2027-01-10');
              await collect('2027-01-08T01:40:00Z');
              const auditReadFailure = await weeklyTask('2027-01-08T02:00:00Z', supplementalName);
              expect((await failAuditRead(auditReadFailure, () => withdraw(revoked))).outcome).toBe(
                'done',
              );
              const readFailureReceipt = await deliveryReceipt(auditReadFailure, readable);

              await admit('SYN-H2-RETRY', '2027-01-11');
              await collect('2027-01-09T01:40:00Z');
              const retry = await weeklyTask('2027-01-09T02:00:00Z', supplementalName);
              await rejectSave(retry);
              const resumed = await persistence.tasks.wakeTask(retry.id);
              if (!resumed) throw new Error('Missing ordinary publisher retry');
              expect((await executeTask(executorDeps(deps, clock), resumed.id)).outcome).toBe(
                'done',
              );
              expect(renewalLinks((await readWeekly(retry.id))[0]?.parts)).toHaveLength(1);

              const writable = await admit('SYN-H2-AUDIT-WRITE-ERROR', '2027-01-12');
              await collect('2027-01-10T01:40:00Z');
              const auditWriteFailure = await weeklyTask('2027-01-10T02:00:00Z', supplementalName);
              const failAuditWrite = async (
                task: Awaited<ReturnType<typeof weeklyTask>>,
                outcome: 'rejected' | 'ack-lost',
              ) => {
                const runTransaction = store.db.runTransaction.bind(store.db);
                let failures = 0;
                const fault = vi
                  .spyOn(store.db, 'runTransaction')
                  .mockImplementation((operation, options) => {
                    let writesAuditResult = false;
                    return runTransaction(async (tx) => {
                      writesAuditResult = false;
                      const set = tx.set.bind(tx);
                      tx.set = ((ref, row, ...settings) => {
                        const evidence = (row as { evidence?: { verdict?: string } }).evidence;
                        writesAuditResult ||=
                          ref.path.includes('/weeklySignalEvidence/') &&
                          evidence?.verdict === 'saved';
                        return Reflect.apply(set, tx, [ref, row, ...settings]);
                      }) as typeof tx.set;
                      const result = await operation(tx);
                      if (writesAuditResult && outcome === 'rejected') {
                        failures++;
                        throw Object.assign(new Error('Synthetic rejected audit write'), {
                          code: 7,
                        });
                      }
                      return result;
                    }, options).then((result) => {
                      if (writesAuditResult && outcome === 'ack-lost') {
                        failures++;
                        throw Object.assign(new Error('Synthetic commit acknowledgement loss'), {
                          code: 14,
                        });
                      }
                      return result;
                    });
                  });
                try {
                  const result = await executeWeekly(task);
                  expect(failures).toBe(1);
                  return result;
                } finally {
                  fault.mockRestore();
                }
              };
              expect((await failAuditWrite(auditWriteFailure, 'rejected')).outcome).toBe('done');
              const writeFailureReceipt = await deliveryReceipt(auditWriteFailure, writable);

              const monday = await weeklyTask('2027-01-11T17:00:00Z', WEEKLY_RENEWAL_AUDIT.name);
              expect(await executeWeekly(monday)).toMatchObject({
                outcome: 'done',
                detail: 'Weekly audit filed',
              });
              expect((await executeWeekly(monday)).outcome).toBe('not_claimable');
              const reports = await auditStore.listReports(agentId, undefined, 'renewal');
              expect(reports).toHaveLength(1);
              const report = reports[0];
              if (!report) throw new Error('No renewal audit report');
              expect(report).toMatchObject({
                startDate: '2027-01-04',
                endDate: '2027-01-11',
                eligible: 18,
                delivered: 8,
                quiet: 1,
                misses: 6,
                unresolved: 3,
                coverage: 'partial',
              });
              const evidence = await audit.read(
                agentId,
                authority,
                new Date('2027-01-04T08:00:00Z'),
                now,
                now,
              );
              const failing = evidence.find(
                (entry) => entry.kind === 'renewal-lead-source' && entry.day === '2027-01-06',
              );
              if (failing?.kind !== 'renewal-lead-source')
                throw new Error('No independent rollback cohort');
              const ranked = failing.facts.map(({ key }) => key).sort();
              expect(ranked).toHaveLength(6);
              expect(report.top.map(({ key }) => key)).toEqual(ranked.slice(0, 5));
              for (const row of report.top)
                expect(row).toMatchObject({
                  stage: 'delivery',
                  deadline: '2027-01-07T08:00:00.000Z',
                });
              const isolatedReceipts = [readFailureReceipt, writeFailureReceipt];
              const isolatedDays = ['2027-01-07', '2027-01-09'];
              for (const [index, receipt] of isolatedReceipts.entries()) {
                expect(
                  evidence.flatMap((entry) =>
                    entry.kind === 'renewal-lead-result' && entry.day === isolatedDays[index]
                      ? [entry.verdict]
                      : [],
                  ),
                ).toEqual(['attempt']);
                expect(evidence).toContainEqual(
                  expect.objectContaining({
                    kind: 'renewal-lead-unbound-receipt',
                    receiptRef: receipt.receiptRef,
                  }),
                );
              }
              expect(await auditStore.listReports(randomUUID(), undefined, 'renewal')).toEqual([]);
              const proposals = new FirestoreWorkspaceImprovementRepository(store);
              expect(await proposals.listOpen(agentId)).toEqual([]);
              const saved = await store
                .collection('improvementProposals')
                .where('agentId', '==', agentId)
                .get();
              expect(saved.size).toBe(1);
              await expect(
                proposals.applyAction(agentId, saved.docs[0]?.get('id'), 'apply'),
              ).rejects.toThrow('Weekly audit reports are read-only');
              expect(JSON.stringify(report)).not.toMatch(
                /SYN-H2|subscriptions@example|mail.google.com/,
              );

              if (browser) await browser.read(report);
              // Change the privacy generation between the aborted audit transaction and fallback.
              await admit('SYN-H2-AUDIT-PRIVACY-FENCE', '2027-01-15');
              const privacyTask = await weeklyTask('2027-01-13T02:00:00Z', supplementalName);
              const privacy = store.doc('privacyErasureJobs', agentId);
              try {
                expect(
                  (
                    await failAuditRead(privacyTask, () =>
                      privacy.set({ agentId, status: 'complete' }),
                    )
                  ).outcome,
                ).toBe('done');
                expect(await readWeekly(privacyTask.id)).toEqual([]);
              } finally {
                await privacy.delete();
              }
              // A lost acknowledgement after commit must not cause an inline unaudited retry.
              const ambiguous = await admit('SYN-H2-AUDIT-ACK-LOST', '2027-01-16');
              const ambiguousTask = await weeklyTask('2027-01-14T02:00:00Z', supplementalName);
              expect((await failAuditWrite(ambiguousTask, 'ack-lost')).outcome).toBe('failed');
              const ambiguousReceipt = await deliveryReceipt(ambiguousTask, ambiguous);
              const replayEvidence = await audit.read(
                agentId,
                authority,
                new Date('2027-01-11T08:00:00Z'),
                now,
                now,
              );
              expect(
                replayEvidence
                  .flatMap((entry) =>
                    entry.kind === 'renewal-lead-result' && entry.day === '2027-01-13'
                      ? [entry.verdict]
                      : [],
                  )
                  .sort(),
              ).toEqual(['attempt', 'saved']);
              // Withdrawing the ordinary reminder grant independently fences an existing audit.
              expect(await firestoreWeeklyRenewalSettings(store, agentId).set(false)).toBe(true);
              expect(await auditStore.listReports(agentId, undefined, 'renewal')).toEqual([]);
              expect(
                await audit.read(agentId, authority, new Date('2027-01-04T08:00:00Z'), now, now),
              ).toEqual([]);
              expect(await firestoreWeeklyRenewalSettings(store, agentId).set(true)).toBe(true);
              expect(await auditStore.listReports(agentId, undefined, 'renewal')).toEqual([]);
              if (browser) await browser.withdraw?.();
              else
                expect(await audit.change(agentId, authority.grant.revision, null, now)).toBe(true);
              expect(await audit.current(agentId)).toBeNull();
              if (output) {
                mkdirSync(output, { recursive: true });
                writeFileSync(
                  join(output, 'firestore-renewal-audit.json'),
                  JSON.stringify(
                    {
                      report,
                      evidence,
                      omittedTie: ranked[5],
                      isolatedReceipts,
                      ambiguousReceipt,
                      privacyTaskId: privacyTask.id,
                      sourceWithdrawalRechecked: true,
                      privacyFenceRechecked: true,
                      browser: Boolean(browser),
                      productWithdrawalHidReport: true,
                      auditWithdrawal: true,
                    },
                    null,
                    2,
                  ),
                );
              }
            } finally {
              await browser?.close();
            }
          }
          expect(notify).not.toHaveBeenCalled();
          expect(
            embed.mock.calls
              .flatMap(([texts]) => texts)
              .some((text) => text.startsWith('**Monthly renewals**')),
          ).toBe(false);
        } finally {
          resetConfigForTest();
          await Promise.all([sql?.close(), store && disposeStore(store)]);
        }
      },
      process.env.H2_RENEWAL_AUDIT_BROWSER === '1' ? 720_000 : 120_000,
    );
  }
});
