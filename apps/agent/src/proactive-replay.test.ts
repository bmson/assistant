import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, writeFileSync } from 'node:fs';
import type { ClientHttp2Session } from 'node:http2';
import { join } from 'node:path';
import {
  dismissPulseCard,
  getChatConversationView,
  pulseCardRating,
} from '@assistant/application/chat';
import { proactivePublishingCostsView } from '@assistant/application/tasks';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { runBriefing, runDueSchedules } from '@assistant/core';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  commitments,
  conversations,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresSignalRepository,
  type Db,
  emailIngest,
  maintenanceCursors,
  messages,
  postgresDeliveryNotice,
  proactiveMoments,
  readPostgresRenewalSource,
  schedules,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSignalRepository,
  FirestoreApplicationChatPersistence,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  firestoreBillNotice,
  firestoreBriefingPublicationEvidence,
  firestoreDeliveryNotice,
  firestorePulseCardRatings,
  firestoreSavedPulseDeliveryClaims,
  firestoreSavedRankedMorningClaims,
  readFirestoreRenewalSource,
} from '@assistant/firestore';
import {
  admittedBillEmailEvidence,
  type BriefingRunOutcome,
  commitmentDueMomentKey,
  commitmentReminderOperationId,
  commitmentSnoozeOperationId,
  DAILY_BRIEFING,
  DEFAULT_CHAT_MESSAGE_LIMIT,
  type DeliveryNoticeTarget,
  deliveryNoticeSignalIds,
  type ExecutionPersistence,
  emailIngestReadable,
  matchesCommitmentDueOccurrence,
  morningBriefingNotificationKey,
  notificationDeliveryKey,
  notificationLeg,
  notificationOutboxDeliveryKey,
  notificationOutboxLegId,
  practiceChangeFromMail,
  prepareRenewalSignal,
  type Records,
  type SavedMessageNotificationTarget,
  savedMorningStackActivity,
  savedMorningStackParts,
  WEEKLY_REVIEW_SCHEDULE,
  WEEKLY_REVIEW_TEMPLATE_KEY,
} from '@assistant/persistence';
import { ApnsClient } from '@assistant/tools/modules/push';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import type { ProactiveNotifier } from '../../../packages/core/src/proactive/notify.js';
import { postgresPulseRepository, runPulse } from '../../../packages/core/src/proactive/pulse.js';
import { readRatingPreferences } from '../../../packages/core/src/proactive/rating-preferences.js';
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
import { notifyOwnerByPush } from '../../../packages/modules/src/push/channel.js';
import { ensureWeeklyReviewSchedule } from './awareness-schedule.js';
import { replayAmbientSleepAdmission } from './capture-push.fixture.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { replayAnniversary } from './proactive-replay-anniversary.fixture.js';
import {
  anniversaryCalendar,
  anniversaryCheck,
  deliveryMail,
  replayCardGrounded,
  replayCases,
  teacherMessages,
  vehicleReplay,
} from './proactive-replay-cases.js';
import {
  type ReplayTick,
  scoreReplayCase,
  scoreReplayKinds,
  writeReplayEvidence,
} from './proactive-replay-score.js';

import { weeklyReviewJob } from './weekly-review-job.js';

const RECEIVED = new Date('2026-11-18T23:01:00Z');
const at = (minutes: number) => new Date(RECEIVED.getTime() + minutes * 60_000);
const BODY =
  'Thursday, November 19 practice has moved from 4:30 PM at South Field to 5:30 PM at North Field.';
const SENDER = 'coach@example.test';
const SUBJECT = 'Thursday practice update';
const SPACE = { provider: 'synthetic', model: 'proactive-replay', dimensions: 1536, revision: '1' };

function forbidden<T>(name: string): T {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(`Replay attempted ${name}`);
      },
    },
  ) as T;
}

function capturePush(payloads: string[]): ApnsClient {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
  const session = Object.assign(new EventEmitter(), {
    closed: false,
    destroyed: false,
    unref() {},
    request() {
      const stream = new EventEmitter();
      return Object.assign(stream, {
        end(payload: string) {
          payloads.push(payload);
          queueMicrotask(() => {
            stream.emit('response', { ':status': 200, 'apns-id': 'fictional-briefing' });
            stream.emit('end');
          });
        },
      });
    },
  }) as unknown as ClientHttp2Session;
  return new ApnsClient('fixture', 'fixture', key, 'com.baldvinsmarason.assistant', {
    connect: () => session,
  });
}

function serializeFirestoreFixture(data: unknown) {
  return JSON.stringify(data, function (key, value) {
    const original: unknown = this[key];
    return original instanceof Date ? { fixtureDate: original.toISOString() } : value;
  });
}

async function writeRankedShipmentFixture(
  directory: string,
  store: InstallationStore,
  target: DeliveryNoticeTarget,
  taskId: string,
  source: Records['emailIngest'] & { sourceText?: string },
  now: Date,
) {
  if (!source.admittedSourceId || !source.conversationId || !source.sourceText)
    throw new Error('Missing shipment source fixture');
  const refs = [
    store.doc('agents', target.agentId),
    store.doc('conversations', target.conversationId),
    store.doc('messages', target.messageId),
    store.doc('tasks', taskId),
    store.doc('emailIngest', source.id),
    store.doc('messages', source.admittedSourceId),
    store.doc('conversations', source.conversationId),
    store.doc('proactiveMoments', proactiveMomentDocumentId(target.agentId, target.cardId)),
    ...deliveryNoticeSignalIds(source, source.sourceText).map((id) => store.doc('signals', id)),
  ];
  const snapshots = await store.db.getAll(...refs);
  writeFileSync(
    join(directory, 'firestore-ranked-shipment-fixture.json'),
    serializeFirestoreFixture({
      now,
      target,
      records: snapshots.flatMap((snapshot) =>
        snapshot.exists
          ? [
              {
                collection: snapshot.ref.parent.id,
                key: snapshot.id,
                data: decodeRecord(snapshot.data()),
              },
            ]
          : [],
      ),
    }),
  );
}

// Costs reads only the Morning supplement. Activity separately checks all Pulse deliveries.
async function checkShipmentReporting(
  store: InstallationStore,
  agentId: string,
  clock: Date,
  messageId: string,
  issued: string[],
  expected = issued,
) {
  const asOf = new Date(+clock + 1);
  const [activity, morning, evidence] = await Promise.all([
    firestoreSavedPulseDeliveryClaims(store)(agentId, asOf),
    firestoreSavedRankedMorningClaims(store)(agentId, asOf),
    firestoreBriefingPublicationEvidence(store)(agentId, asOf),
  ]);
  const verified = [...expected].sort();
  for (const claims of [activity, morning]) {
    expect(
      claims
        .filter(({ momentKey, hasSavedNotice }) => issued.includes(momentKey) && hasSavedNotice)
        .map(({ kind, momentKey }) => {
          expect(kind).toBe('delivery-today');
          return momentKey;
        })
        .sort(),
    ).toEqual(verified);
  }
  const publications = evidence.publications.filter((row) => row.messageId === messageId);
  expect(
    evidence.publications
      .flatMap((row) =>
        row.kind === 'morning-briefing'
          ? (row.verifiedMorningKeys ?? []).filter((key) => issued.includes(key))
          : [],
      )
      .sort(),
  ).toEqual(verified);
  if (!verified.length) return;
  expect(publications).toHaveLength(1);
  const claims = morning.filter(({ momentKey }) => issued.includes(momentKey));
  const costs = proactivePublishingCostsView(claims, publications);
  expect(costs.briefing.saved).toBe(1);
  expect(costs.byKind).toContainEqual({
    label: 'Delivery expected today',
    saved: verified.length,
    shared: verified.length,
    unknown: 0,
  });
}

describe('frozen proactive replay', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `replays calendar, mail, and bill signals on ${driver}`,
      async () => {
        if (!process.env.ASSISTANT_TEST_TARGET_TOKEN || process.env.NODE_ENV === 'production')
          throw new Error('Use pnpm test with an isolated target');
        const agentId = randomUUID();
        const mailId = randomUUID();
        const owner = {
          id: agentId,
          name: 'Replay Owner',
          email: `replay-${agentId}@example.test`,
          timezone: 'America/Los_Angeles',
          workspacePrefix: `replay/${agentId}`,
        };
        let clock = RECEIVED;
        let store: InstallationStore | undefined;
        let db = forbidden<Db>('SQL on Firestore');
        let closeSql: (() => Promise<void>) | undefined;
        let persistence: ExecutionPersistence;
        const evidence: Record<string, Record<string, string | number | boolean | null>> = {};
        const ticks = new Map<string, ReplayTick[]>();
        const scores = () =>
          Object.values(replayCases)
            .filter(
              ({ id }) =>
                (id !== replayCases.delivery.id &&
                  id !== replayCases.anniversary.id &&
                  id !== replayCases.vehicleService.id) ||
                evidence[id],
            )
            .map((definition) =>
              scoreReplayCase(
                definition,
                ticks.get(definition.id) ?? [],
                evidence[definition.id] ?? {},
              ),
            );
        try {
          if (driver === 'postgres') {
            const isolated = await createIsolatedTestDatabase();
            db = isolated.db;
            closeSql = isolated.close;
            await db.insert(agents).values(owner);
            persistence = {
              ...createPostgresExecutionPersistence(db),
              emailSync: createPostgresEmailSyncRepository(db, agentId),
            };
          } else {
            store = emulatorStore(() => clock);
            await store.doc('agents', agentId).set(encodeRecord(owner));
            persistence = createFirestoreExecutionPersistence(store, agentId, SPACE);
          }
          const pushChannel = (apns: ApnsClient, deviceCount = 1) => ({
            apns,
            owner: async () => owner,
            devices: {
              listActive: async () =>
                ['fictional-device', 'fictional-device-two'].slice(0, deviceCount).map((token) => ({
                  token,
                  environment: 'sandbox' as const,
                })),
              invalidate: async () => {},
            },
            notificationOutbox: persistence.notificationOutbox,
            admitAmbientSleepWindow: replayAmbientSleepAdmission(
              persistence.nudgePolicy,
              owner,
              () => clock,
            ),
          });
          const sendReplayPush = async (
            apns: ApnsClient,
            input: Parameters<typeof notifyOwnerByPush>[1],
            deviceCount = 1,
          ) => {
            // Firestore compares the enqueue time to the replay store's lease clock.
            // Freeze Date for the fake delivery so both clocks use this scenario tick.
            vi.setSystemTime(clock);
            try {
              return await notifyOwnerByPush(pushChannel(apns, deviceCount), input);
            } finally {
              vi.useRealTimers();
            }
          };
          const route = {
            key: 'google.direct-email-routing',
            version: 1,
            workClass: 'idempotent_db',
          } as const;
          const fixtureMail = new Map<
            string,
            {
              threadId: string;
              from: string;
              subject: string;
              body: string;
              at: Date;
              unread?: true;
            }
          >([
            [
              mailId,
              {
                threadId: 'practice-thread',
                from: SENDER,
                subject: SUBJECT,
                body: BODY,
                at: RECEIVED,
              },
            ],
          ]);
          const threadHeads = new Map<string, string>([['practice-thread', mailId]]);
          const provider = vi.fn(async (path: string) => {
            const id = /\/messages\/([^?]+)\?/.exec(path)?.[1];
            const fixture = id && fixtureMail.get(id);
            if (!fixture) throw new Error('Unexpected provider message');
            const { threadId, from, subject, body, at, unread } = fixture;
            return {
              id,
              threadId,
              internalDate: String(at.getTime()),
              labelIds: unread ? ['INBOX', 'UNREAD'] : ['INBOX'],
              payload: {
                headers: [
                  { name: 'From', value: `Fixture Sender <${from}>` },
                  { name: 'Subject', value: subject },
                  {
                    name: 'Authentication-Results',
                    value: `mx.google.com; dmarc=pass header.from=${from.split('@')[1]}`,
                  },
                ],
                mimeType: 'text/plain',
                body: { data: Buffer.from(body).toString('base64url') },
              },
            };
          });
          const deps = {
            persistence,
            config: {
              ...loadConfig(),
              EMAIL_INGEST_MODE: 'direct',
              GMAIL_SYNC_ENABLED: 'true',
              ASSISTANT_MODULES: ['google'],
            },
            durableEmailObservers: [{ identity: route }],
            googleClient: { configured: () => true, api: provider },
            router: forbidden('model calls'),
            workspace: forbidden('attachment writes'),
            notifyOwner: async () => {
              throw new Error('Unexpected arrival notification');
            },
            observeInboundEmail: async () => {
              throw new Error('Unexpected legacy observer');
            },
            operationalReady: async () => true,
          } as unknown as EmailSyncDeps;
          const sourceKey = `gmail:${mailId}`;
          const issuer = 'billing@example.test';
          const known = new Map<string, 'known'>([
            [SENDER, 'known'],
            [issuer, 'known'],
          ] as const);
          const acceptMail = (id: string) => processMessage(deps, agentId, owner.email, known, id);
          const replayMail = () => acceptMail(mailId);
          const readIngest = async (key: string) => {
            const pointer = await persistence.emailSync?.ingestRecord(key);
            if (!pointer) throw new Error('No canonical ingest row');
            const row = store
              ? decodeRecord<Records['emailIngest']>(
                  (await store.doc('emailIngest', pointer.id).get()).data(),
                )
              : (await db.select().from(emailIngest).where(eq(emailIngest.id, pointer.id)))[0];
            if (!row) throw new Error('Missing native source fact');
            return row;
          };
          const setIngestClock = async (id: string, time: Date) => {
            if (store) await store.doc('emailIngest', id).update(encodeRecord({ createdAt: time }));
            else
              await db.update(emailIngest).set({ createdAt: time }).where(eq(emailIngest.id, id));
          };
          expect(await replayMail()).toBe('triaged');
          const ingest = await readIngest(sourceKey);
          expect(ingest).toMatchObject({
            authenticated: true,
            ingestMode: 'direct',
            pipelineStage: 'message_persisted',
            scoreStatus: 'prepared',
            messagePersisted: true,
            providerMessageId: mailId,
          });
          expect(emailIngestReadable(ingest ?? {})).toBe(true);
          expect(practiceChangeFromMail(ingest ?? {})).toMatchObject({
            previousIso: '2026-11-20T00:30:00.000Z',
            iso: '2026-11-20T01:30:00.000Z',
            practiceField: 'North Field',
            previousField: 'South Field',
            dateEvidence: BODY,
          });
          expect(emailIngestReadable({ ...ingest, ingestMode: 'forwarded' })).toBe(false);
          expect(emailIngestReadable({ pipelineStage: undefined })).toBe(true);
          expect(
            practiceChangeFromMail({
              ...ingest,
              ingestMode: 'forwarded',
              pipelineStage: 'complete',
            }),
          ).toBeNull();
          expect(practiceChangeFromMail({ ...ingest, pipelineStage: 'score_prepared' })).toBeNull();

          // Align the SQL server's write timestamp with the replay clock. The
          // provider receipt and every subsequent tick are frozen independently.
          await setIngestClock(ingest.id, RECEIVED);

          const notifyOwner = vi.fn<ProactiveNotifier>(async () =>
            notificationLeg('push', 'delivered'),
          );
          const pulseDeps = {
            db,
            ...(driver === 'firestore' ? { persistence } : {}),
            notifyOwner,
            emailThreadReader: async ({ threadId }: { threadId: string }) => {
              const latestMessageId = threadHeads.get(threadId);
              const fixture = latestMessageId && fixtureMail.get(latestMessageId);
              return fixture && latestMessageId
                ? { threadId, latestMessageId, latestReceivedAt: fixture.at }
                : null;
            },
          };
          const readParts = async () => {
            const conversationId = notifyOwner.mock.calls.at(-1)?.[0].conversationId;
            if (!conversationId) return [];
            return store
              ? (
                  await store
                    .collection('messages')
                    .where('conversationId', '==', conversationId)
                    .get()
                ).docs.map((doc) => doc.get('parts'))
              : (
                  await db
                    .select({ parts: messages.parts })
                    .from(messages)
                    .where(eq(messages.conversationId, conversationId))
                ).map((row) => row.parts);
          };
          const readMessageParts = async (id: string): Promise<unknown[]> => {
            if (store) return (await store.doc('messages', id).get()).get('parts') ?? [];
            const [row] = await db
              .select({ parts: messages.parts })
              .from(messages)
              .where(eq(messages.id, id));
            return Array.isArray(row?.parts) ? row.parts : [];
          };
          const readLedger = async () =>
            store
              ? (
                  await store.collection('proactiveMoments').where('agentId', '==', agentId).get()
                ).docs.map((doc) => decodeRecord<Records['proactiveMoments']>(doc.data()))
              : await db
                  .select()
                  .from(proactiveMoments)
                  .where(eq(proactiveMoments.agentId, agentId));
          const countOwnerNotices = async () => {
            const firestore = store;
            if (firestore) {
              const threads = await firestore
                .collection('conversations')
                .where('agentId', '==', agentId)
                .get();
              const counts = await Promise.all(
                threads.docs.map((thread) =>
                  firestore
                    .collection('messages')
                    .where('conversationId', '==', thread.get('id'))
                    .where('role', '==', 'assistant')
                    .count()
                    .get(),
                ),
              );
              return counts.reduce((total, count) => total + count.data().count, 0);
            }
            return (
              await db
                .select({ id: messages.id })
                .from(messages)
                .innerJoin(conversations, eq(messages.conversationId, conversations.id))
                .where(and(eq(conversations.agentId, agentId), eq(messages.role, 'assistant')))
            ).length;
          };
          const observe = async <
            T extends {
              delivered: string | null | boolean;
              pinged: boolean;
              outcome?: BriefingRunOutcome;
              mailScanned?: number;
            },
          >(
            caseId: string,
            name: string,
            sourceAt: Date,
            sourceMomentKey: string | null,
            producer: () => Promise<T>,
          ) => {
            const before = new Set((await readLedger()).map((moment) => moment.momentKey));
            const callCount = notifyOwner.mock.calls.length;
            const noticeCount = await countOwnerNotices();
            const result = await producer();
            const savedGroups =
              result.mailScanned === undefined
                ? await readParts()
                : result.outcome?.kind === 'delivered'
                  ? [await readMessageParts(result.outcome.messageId)]
                  : [];
            const parts = savedGroups.flat() as Array<{
              type?: string;
              data?: Parameters<typeof replayCardGrounded>[1];
            }>;
            const savedMoments = (await readLedger()).filter(
              (moment) => !before.has(moment.momentKey),
            );
            const evidenceDirectory = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
            if (evidenceDirectory) {
              for (const moment of savedMoments) {
                const saved = savedGroups.find(
                  (group) =>
                    Array.isArray(group) &&
                    group.some(
                      (part) => part?.type === 'data-card' && part.data?.id === moment.momentKey,
                    ),
                );
                if (saved)
                  appendFileSync(
                    join(evidenceDirectory, `${driver}-saved-card-inventory.jsonl`),
                    JSON.stringify({
                      caseId,
                      tick: name,
                      kind: moment.kind,
                      cardId: moment.momentKey,
                      parts: saved,
                    }) + '\n',
                  );
              }
            }
            const elapsed = (at: Date) => (at.getTime() - sourceAt.getTime()) / 60_000;
            const observations = ticks.get(caseId) ?? [];
            observations.push({
              name,
              elapsedMinutes: elapsed(clock),
              ...(result.mailScanned !== undefined && {
                briefing: {
                  outcome: result.outcome?.kind ?? null,
                  mailScanned: result.mailScanned,
                },
              }),
              candidates:
                'candidates' in result && typeof result.candidates === 'number'
                  ? result.candidates
                  : null,
              selected:
                typeof result.delivered === 'string'
                  ? result.delivered
                  : result.delivered
                    ? 'briefing'
                    : null,
              reason:
                'heldBy' in result && typeof result.heldBy === 'string'
                  ? result.heldBy
                  : result.delivered === false
                    ? 'quiet-briefing'
                    : null,
              moments: savedMoments
                .map((moment) => {
                  const card = parts.find(
                    (part) =>
                      part.type === 'data-card' &&
                      part.data?.kind === 'proactive-alert' &&
                      part.data.id === moment.momentKey,
                  )?.data;
                  return {
                    kind: moment.kind,
                    exactSource: moment.momentKey === sourceMomentKey,
                    elapsedMinutes: elapsed(moment.deliveredAt),
                    durableCard: card !== undefined,
                    durablePushAcknowledged: moment.pinged,
                    groundedCard: card !== undefined && replayCardGrounded(caseId, card, name),
                  };
                })
                .sort(
                  (a, b) => a.kind.localeCompare(b.kind) || a.elapsedMinutes - b.elapsedMinutes,
                ),
              ownerNotices: (await countOwnerNotices()) - noticeCount,
              pushSinkCalls: notifyOwner.mock.calls.length - callCount,
              pushAcknowledged: result.pinged,
            });
            ticks.set(caseId, observations);
            return result;
          };
          const practiceId = replayCases.practice.id;
          const cancellationId = replayCases.cancellation.id;
          const billId = replayCases.bill.id;
          const controlId = replayCases.control.id;
          const practice = practiceChangeFromMail(ingest);
          evidence[practiceId] = {
            eligible: emailIngestReadable(ingest),
            pipelineStage: ingest.pipelineStage,
            projectedStart: practice?.iso ?? null,
            projectedPreviousStart: practice?.previousIso ?? null,
            field: practice?.practiceField ?? null,
          };
          clock = at(19);
          expect(
            await observe(practiceId, 'change received', RECEIVED, `mail-action:${sourceKey}`, () =>
              runPulse(pulseDeps, { agentId, now: clock }),
            ),
          ).toMatchObject({
            candidates: 1,
            delivered: 'practice-change',
            pinged: true,
          });
          expect(clock.getTime() - RECEIVED.getTime()).toBeLessThanOrEqual(60 * 60_000);
          const parts = await readParts();
          expect(parts).toHaveLength(1);
          expect(parts[0]).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: 'data-card',
                data: expect.objectContaining({
                  kind: 'proactive-alert',
                  startsAt: '2026-11-20T01:30:00.000Z',
                  practiceSourceURL: `https://mail.google.com/mail/u/0/#all/${mailId}`,
                  summary:
                    'Was Tomorrow 4:30 PM at South Field, now Tomorrow 5:30 PM at North Field.',
                  details: [
                    { label: 'Field', value: 'North Field' },
                    { label: 'Source', value: `${SENDER} · ${SUBJECT}` },
                    { label: 'Next step', value: 'Use the updated time and field for your trip.' },
                  ],
                }),
              }),
            ]),
          );
          const replayAdmission = await replayMail();
          evidence[practiceId].replayAdmission = replayAdmission;
          expect(replayAdmission).toBe('skipped');
          expect(provider).toHaveBeenCalledOnce();
          let calendarEvent = {
            calendarId: 'synthetic-calendar',
            eventId: 'separate-cancelled-practice',
            calendar: 'Team Calendar',
            summary: 'Thursday skills session',
            allDay: false,
            start: '2026-11-19T22:00:00Z',
            end: '2026-11-19T23:00:00Z',
            status: 'confirmed',
          };
          const calendarReader = async () => ({ complete: true, events: [calendarEvent] });
          clock = at(90);
          expect(
            await observe(practiceId, 'source replay', RECEIVED, null, () =>
              runPulse({ ...pulseDeps, calendarReader }, { agentId, now: clock }),
            ),
          ).toMatchObject({
            delivered: null,
            heldBy: 'no-candidates',
          });
          clock = at(16 * 60);
          const briefing = await observe(practiceId, 'morning briefing', RECEIVED, null, () =>
            runBriefing(
              {
                db,
                ...(driver === 'firestore' ? { persistence } : {}),
                router: forbidden('briefing model calls'),
                notifyOwner,
              },
              { agentId, now: clock },
            ),
          );
          expect(briefing).toMatchObject({ delivered: false, highlights: 0, upcoming: 0 });
          expect(notifyOwner).toHaveBeenCalledOnce();
          expect(await readParts()).toEqual(parts);

          const cancelledAt = at(16 * 60 + 1);
          calendarEvent = { ...calendarEvent, status: 'cancelled' };
          evidence[cancellationId] = { providerStatus: calendarEvent.status };
          clock = at(16 * 60 + 20);
          expect(
            await observe(
              cancellationId,
              'explicit calendar cancellation',
              cancelledAt,
              `calendar-cancelled:${calendarEvent.calendarId}:${calendarEvent.eventId}`,
              () => runPulse({ ...pulseDeps, calendarReader }, { agentId, now: clock }),
            ),
          ).toMatchObject({
            candidates: 1,
            delivered: 'calendar-cancelled',
            pinged: true,
          });
          expect(clock.getTime() - cancelledAt.getTime()).toBeLessThanOrEqual(20 * 60_000);
          expect(notifyOwner).toHaveBeenCalledTimes(2);
          expect(await readParts()).toEqual(
            expect.arrayContaining([
              expect.arrayContaining([
                expect.objectContaining({
                  type: 'data-card',
                  data: expect.objectContaining({
                    urgencyLabel: 'Cancelled',
                    title: 'Thursday skills session',
                  }),
                }),
              ]),
            ]),
          );
          const addBillMail = async (
            body: string,
            receivedAt: Date,
            subject = 'Fixture utility account',
          ) => {
            const id = randomUUID();
            const threadId = `billing-${id}`;
            fixtureMail.set(id, {
              threadId,
              from: issuer,
              subject,
              body,
              at: receivedAt,
            });
            threadHeads.set(threadId, id);
            expect(await acceptMail(id)).toBe('triaged');
            const key = `gmail:${id}`;
            const row = await readIngest(key);
            await setIngestClock(row.id, receivedAt);
            expect(row).toMatchObject({
              channelMessageId: key,
              providerMessageId: id,
              providerThreadId: threadId,
              providerReceivedAt: receivedAt,
            });
            return { id, key, fact: admittedBillEmailEvidence(row) };
          };
          const activePulse = store ? persistence.pulse : postgresPulseRepository(db);
          const billStatus = activePulse?.billStatus?.bind(activePulse);
          if (!billStatus) throw new Error('Missing native bill-state readback');

          const invoice = await addBillMail(
            'Invoice SYN-104: USD 42.15 is due on November 20, 2026.',
            at(18 * 60),
          );
          if (invoice.fact?.kind !== 'invoice') throw new Error('Invoice source evidence missing');
          expect(invoice.fact).toMatchObject({
            invoiceId: 'SYN-104',
            issuer,
            amountMinor: 4215,
            dueDate: '2026-11-20',
          });
          clock = at(22 * 60);
          const billPushes: string[] = [];
          const billPush = capturePush(billPushes);
          notifyOwner.mockImplementationOnce(async (input) => {
            const receipt = await sendReplayPush(billPush, input);
            expect(receipt.legs).toMatchObject([notificationLeg('push', 'delivered').legs[0]]);
            return receipt;
          });
          const due = await billStatus(agentId, invoice.fact, clock);
          evidence[billId] = {
            beforePayment: due.kind,
            invoiceId: invoice.fact.invoiceId,
            amountMinor: invoice.fact.amountMinor,
          };
          expect(due).toEqual({ kind: 'due' });
          expect(
            await observe(
              billId,
              'bill due',
              at(18 * 60),
              `bill-due:${invoice.fact.identity}`,
              () => runPulse(pulseDeps, { agentId, now: clock }),
            ),
          ).toMatchObject({
            candidates: 1,
            delivered: 'bill-due',
          });
          expect(billPushes).toHaveLength(1);
          const [billPayload] = billPushes;
          const billTarget = notifyOwner.mock.calls.at(-1)?.[0].savedMessageTarget;
          if (!billTarget || !billPayload) throw new Error('Missing committed bill review target');
          const billChat = store
            ? new FirestoreApplicationChatPersistence(store, agentId)
            : createPostgresApplicationChatPersistence(db);
          if (!store) {
            const [savedOwner] = await db.select().from(agents).where(eq(agents.id, agentId));
            if (!savedOwner) throw new Error('Missing replay owner');
            vi.spyOn(billChat, 'resolveAgent').mockResolvedValue(savedOwner);
          }
          const billConversation = billTarget.conversationId;
          const openBill = (savedMessageTarget = billTarget, conversationId = billConversation) =>
            getChatConversationView(billChat, conversationId, { now: clock, savedMessageTarget });
          const billNotification = JSON.parse(billPayload);
          const invoiceCardId = `bill-due:${invoice.fact.identity}`;
          expect(billNotification).toMatchObject({
            aps: { category: store ? 'ASSISTANT_INVOICE_SNOOZE' : 'ASSISTANT_PULSE_REVIEW' },
            route: 'chat',
            agentId,
            conversationId: billConversation,
            messageId: billTarget.messageId,
            messageKind: 'pulse-review',
          });
          if (store) {
            expect(billNotification).toMatchObject({
              invoiceSnoozeCardId: invoiceCardId,
              invoiceSnoozeOperationId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
            });
          } else {
            expect(billNotification).not.toHaveProperty('invoiceSnoozeOperationId');
          }
          const openedBill = await openBill();
          expect(openedBill?.notificationMessageId).toBe(billTarget.messageId);
          const reopenedBill = await openBill();
          expect(reopenedBill?.notificationMessageId).toBe(billTarget.messageId);
          expect(reopenedBill?.messages).toEqual(openedBill?.messages);
          const savedBillParts = await readMessageParts(billTarget.messageId);
          expect(savedBillParts).toContainEqual(
            expect.objectContaining({
              type: 'data-card',
              data: expect.objectContaining({
                title: 'Invoice SYN-104',
                billSourceURL: `https://mail.google.com/mail/u/0/#all/${invoice.id}`,
              }),
            }),
          );
          expect(await openBill({ ...billTarget, agentId: randomUUID() })).toBeNull();
          expect(await openBill({ ...billTarget, messageId: randomUUID() })).toBeNull();
          expect(await openBill({ ...billTarget, kind: 'reminder' })).toBeNull();
          const otherChat = {
            id: randomUUID(),
            agentId,
            channel: 'chat' as const,
            trust: 'owner' as const,
            isPrimary: false,
          };
          if (store) await store.doc('conversations', otherChat.id).set(encodeRecord(otherChat));
          else await db.insert(conversations).values(otherChat);
          expect(
            await openBill({ ...billTarget, conversationId: otherChat.id }, otherChat.id),
          ).toBeNull();
          const evidenceDirectory = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
          if (evidenceDirectory) {
            writeFileSync(join(evidenceDirectory, `${driver}-bill-review.apns`), billPayload);
            writeFileSync(
              join(evidenceDirectory, `${driver}-bill-review-parts.json`),
              JSON.stringify(savedBillParts, null, 2),
            );
            const fixtureStore = store;
            if (fixtureStore) {
              const records = await Promise.all(
                (
                  [
                    ['agents', agentId],
                    ['conversations', billConversation],
                    ['messages', billTarget.messageId],
                  ] as const
                ).map(async ([collection, key]) => ({
                  collection,
                  key,
                  data: decodeRecord((await fixtureStore.doc(collection, key).get()).data()),
                })),
              );
              writeFileSync(
                join(evidenceDirectory, 'firestore-bill-review-fixture.json'),
                serializeFirestoreFixture({ now: clock, target: billTarget, records }),
              );
            }
          }
          expect(await readParts()).toEqual(
            expect.arrayContaining([
              expect.arrayContaining([
                expect.objectContaining({
                  type: 'data-card',
                  data: expect.objectContaining({
                    title: 'Invoice SYN-104',
                    summary: '$42.15 due on November 20, 2026.',
                  }),
                }),
              ]),
            ]),
          );

          if (store) {
            clock = at(22 * 60 + 1);
            const scope = {
              conversationId: billConversation,
              messageId: billTarget.messageId,
              cardId: invoiceCardId,
            };
            const choice = {
              operationId: billNotification.invoiceSnoozeOperationId,
              expectedVersion: 0,
            };
            const saved = await firestoreBillNotice(store, agentId, scope, choice);
            expect(saved).toMatchObject({ status: 'snoozed', version: 1, receipt: choice });
            expect(await firestoreBillNotice(store, agentId, scope, choice)).toEqual(saved);
            const cutoff = new Date(+clock + 1);
            const read = activePulse?.readCardRatings;
            expect(
              (await readRatingPreferences(read, agentId, clock, 'pulse')).has('bill-due'),
            ).toBe(false);
            expect(
              (await readRatingPreferences(read, agentId, cutoff, 'pulse')).get('bill-due'),
            ).toBeCloseTo(1 - 0.2 / 3);
            expect(
              (await readRatingPreferences(read, agentId, cutoff, 'morning-stack')).has('bill-due'),
            ).toBe(false);
            console.log(
              'D1_PULSE_INVOICE_SNOOZE_RANK',
              JSON.stringify({
                messageId: scope.messageId,
                operationId: choice.operationId,
              }),
            );
          }
          clock = at(22 * 60 + 5);
          await addBillMail(
            'Payment received in full for invoice SYN-105: USD 42.15. Balance due: USD 0.00.',
            clock,
          );
          const afterWrongReceipt = await billStatus(agentId, invoice.fact, clock);
          evidence[billId].afterWrongReceipt = afterWrongReceipt.kind;
          expect(afterWrongReceipt).toEqual({ kind: 'due' });
          const receipt = await addBillMail(
            'Payment received in full for invoice SYN-104: USD 42.15. Balance due: USD 0.00.',
            clock,
          );
          expect(receipt.fact).toMatchObject({
            kind: 'paid-in-full',
            identity: invoice.fact.identity,
          });
          expect(await acceptMail(receipt.id)).toBe('skipped');
          const afterPayment = await billStatus(agentId, invoice.fact, clock);
          evidence[billId].afterPayment = afterPayment.kind;
          evidence[billId].exactReceipt =
            afterPayment.kind === 'paid' && afterPayment.sourceKey === receipt.key;
          expect(afterPayment).toEqual({
            kind: 'paid',
            sourceKey: receipt.key,
          });

          clock = at(23 * 60 + 20);
          expect(
            await observe(billId, 'paid pulse', at(22 * 60 + 5), null, () =>
              runPulse(pulseDeps, { agentId, now: clock }),
            ),
          ).toMatchObject({
            candidates: 0,
            delivered: null,
            heldBy: 'no-candidates',
          });
          expect(notifyOwner).toHaveBeenCalledTimes(3);

          // The receipt is admitted first even though its source time is later.
          const earlyReceipt = await addBillMail(
            'Payment received in full for invoice SYN-106: USD 12.50. Balance due: USD 0.00.',
            at(24 * 60 + 10),
          );
          const lateInvoice = await addBillMail(
            'Invoice SYN-106: USD 12.50 is due on November 21, 2026.',
            at(24 * 60),
          );
          if (lateInvoice.fact?.kind !== 'invoice') throw new Error('Late invoice fact missing');
          clock = at(28 * 60 + 10);
          expect(await billStatus(agentId, lateInvoice.fact, clock)).toEqual({
            kind: 'paid',
            sourceKey: earlyReceipt.key,
          });
          expect(
            await observe(billId, 'out-of-order paid pulse', at(24 * 60 + 10), null, () =>
              runPulse(pulseDeps, { agentId, now: clock }),
            ),
          ).toMatchObject({
            candidates: 0,
            delivered: null,
          });
          expect(notifyOwner).toHaveBeenCalledTimes(3);

          const morningAfterPayment = await observe(
            billId,
            'paid morning briefing',
            at(22 * 60 + 5),
            null,
            () =>
              runBriefing(
                {
                  db,
                  ...(driver === 'firestore' ? { persistence } : {}),
                  router: forbidden('post-payment model calls'),
                  notifyOwner,
                },
                { agentId, now: clock },
              ),
          );
          expect(morningAfterPayment).toMatchObject({
            delivered: false,
            highlights: 0,
            upcoming: 0,
          });
          expect(notifyOwner).toHaveBeenCalledTimes(3);

          const racingInvoice = await addBillMail(
            'Invoice SYN-108: USD 24.50 is due on November 21, 2026.',
            at(29 * 60),
          );
          if (racingInvoice.fact?.kind !== 'invoice') throw new Error('Race invoice fact missing');
          clock = at(33 * 60);
          const race = await observe(billId, 'payment wins admission race', at(29 * 60), null, () =>
            runPulse(
              {
                ...pulseDeps,
                emailThreadReader: async (input) => {
                  const head = await pulseDeps.emailThreadReader(input);
                  if (head?.latestMessageId === racingInvoice.id) {
                    await addBillMail(
                      'Payment received in full for invoice SYN-108: USD 24.50. Balance due: USD 0.00.',
                      clock,
                    );
                  }
                  return head;
                },
              },
              { agentId, now: clock },
            ),
          );
          expect(race).toMatchObject({ candidates: 1, delivered: null, heldBy: 'stale-source' });
          expect(await billStatus(agentId, racingInvoice.fact, clock)).toMatchObject({
            kind: 'paid',
          });
          expect(notifyOwner).toHaveBeenCalledTimes(3);

          const genericId = randomUUID();
          const genericThread = 'generic-control-thread';
          const genericAt = at(33 * 60 + 1);
          fixtureMail.set(genericId, {
            threadId: genericThread,
            from: SENDER,
            subject: 'Confirm volunteer roster',
            body: 'Please confirm that you can staff the front desk this weekend.',
            at: genericAt,
          });
          threadHeads.set(genericThread, genericId);
          const scriptedScore = vi.fn(async () => ({
            ok: true,
            object: {
              category: 'personal',
              actionable: true,
              importance: 4,
              dates: [],
              reason: 'Synthetic control',
            },
          }));
          const genericDeps = {
            ...deps,
            router: { object: scriptedScore } as unknown as EmailSyncDeps['router'],
          };
          const ingestGeneric = () =>
            processMessage(genericDeps, agentId, owner.email, known, genericId);
          expect(await ingestGeneric()).toBe('triaged');
          const genericKey = `gmail:${genericId}`;
          const genericRow = await readIngest(genericKey);
          await setIngestClock(genericRow.id, genericAt);
          evidence[controlId] = {
            eligible: emailIngestReadable(genericRow),
            scriptedScores: scriptedScore.mock.calls.length,
          };
          clock = at(35 * 60);
          await observe(controlId, 'before minimum source age', genericAt, null, () =>
            runPulse(pulseDeps, { agentId, now: clock }),
          );
          clock = at(37 * 60);
          let wrongHeadReads = 0;
          await observe(controlId, 'wrong thread head', genericAt, null, () =>
            runPulse(
              {
                ...pulseDeps,
                emailThreadReader: async ({ threadId }) => {
                  if (threadId !== genericThread) return pulseDeps.emailThreadReader({ threadId });
                  wrongHeadReads++;
                  return {
                    threadId: 'unrelated-thread',
                    latestMessageId: genericId,
                    latestReceivedAt: genericAt,
                  };
                },
              },
              { agentId, now: clock },
            ),
          );
          evidence[controlId].wrongHeadReads = wrongHeadReads;
          await observe(
            controlId,
            'matching thread head',
            genericAt,
            `mail-action:${genericKey}`,
            () => runPulse(pulseDeps, { agentId, now: clock }),
          );
          expect(await ingestGeneric()).toBe('skipped');
          clock = at(39 * 60);
          await observe(controlId, 'generic source replay', genericAt, null, () =>
            runPulse(pulseDeps, { agentId, now: clock }),
          );

          // Existing paid sources must not block a different open invoice.
          const next = await addBillMail(
            'Invoice SYN-109: USD 17.00 is due on November 21, 2026.',
            at(32 * 60),
          );
          if (next.fact?.kind !== 'invoice') throw new Error('Missing open invoice');
          const openInvoiceKey = `bill-due:${next.fact.identity}`;
          expect(await runPulse(pulseDeps, { agentId, now: clock })).toMatchObject({
            delivered: 'bill-due',
            pinged: true,
          });
          expect(await readLedger()).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: 'bill-due',
                momentKey: openInvoiceKey,
                pinged: true,
              }),
            ]),
          );
          expect((await readParts()).flat()).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: 'data-card',
                data: expect.objectContaining({
                  id: openInvoiceKey,
                  title: 'Invoice SYN-109',
                  summary: '$17.00 due on November 21, 2026.',
                }),
              }),
            ]),
          );

          const teacherCase = replayCases.teachers.id;
          const teacherAt = at(55 * 60);
          clock = teacherAt;
          scriptedScore.mockClear();
          const teacherSources = [];
          for (const [index, teacher] of teacherMessages.entries()) {
            const id = `teacher-${index}-${randomUUID()}`;
            const threadId = `thread-${id}`;
            const from = `teacher-${index}@example.test`;
            known.set(from, 'known');
            fixtureMail.set(id, {
              threadId,
              from,
              subject: teacher.subject,
              body: `Please complete this school request: ${teacher.subject}.`,
              at: teacherAt,
              unread: true,
            });
            threadHeads.set(threadId, id);
            expect(await processMessage(genericDeps, agentId, owner.email, known, id)).toBe(
              'triaged',
            );
            const key = `gmail:${id}`;
            const row = await readIngest(key);
            expect(row).toMatchObject({
              providerMessageId: id,
              providerThreadId: threadId,
              providerReceivedAt: teacherAt,
              channelMessageId: key,
              subject: teacher.subject,
            });
            expect(emailIngestReadable(row)).toBe(true);
            await setIngestClock(row.id, teacherAt);
            teacherSources.push({ id, key, tick: teacher.tick });
          }
          evidence[teacherCase] = {
            unreadSourceCount: teacherSources.filter(({ id }) => fixtureMail.get(id)?.unread)
              .length,
            scriptedScores: scriptedScore.mock.calls.length,
          };
          clock = at(57 * 60);
          await observe(teacherCase, 'before the next morning', teacherAt, null, () =>
            runPulse(pulseDeps, { agentId, now: clock }),
          );
          for (const [index, source] of teacherSources.entries()) {
            clock = at(63 * 60 + 65 * index);
            await observe(teacherCase, source.tick, teacherAt, `mail-action:${source.key}`, () =>
              runPulse(pulseDeps, { agentId, now: clock }),
            );
            expect(await processMessage(genericDeps, agentId, owner.email, known, source.id)).toBe(
              'skipped',
            );
          }
          // The last source is younger than 12 hours and the 60-minute pulse gap has elapsed.
          clock = at(66 * 60 + 15);
          await observe(teacherCase, 'teacher mail replay', teacherAt, null, () =>
            runPulse(pulseDeps, { agentId, now: clock }),
          );

          const billLeadCase = replayCases.billLeadTime.id;
          const phoneAt = at(90 * 60);
          const tollAt = at(114 * 60);
          clock = phoneAt;
          const phone = await addBillMail(
            'Invoice SYN-PHONE: USD 39.00 is due on December 6, 2026.',
            phoneAt,
            'Phone bill ready',
          );
          if (phone.fact?.kind !== 'invoice') throw new Error('Missing phone bill source');
          clock = at(94 * 60);
          await observe(
            billLeadCase,
            'phone bill before the reminder day',
            phoneAt,
            `bill-due:${phone.fact.identity}`,
            () => runPulse(pulseDeps, { agentId, now: clock }),
          );
          clock = tollAt;
          const toll = await addBillMail(
            'Invoice SYN-TOLL: USD 11.00 is due on December 7, 2026.',
            tollAt,
            'Electronic toll statement',
          );
          if (toll.fact?.kind !== 'invoice') throw new Error('Missing toll statement source');
          clock = at(118 * 60);
          await observe(
            billLeadCase,
            'toll bill before the reminder day',
            tollAt,
            `bill-due:${toll.fact.identity}`,
            () => runPulse(pulseDeps, { agentId, now: clock }),
          );
          const observedBillFacts = {
            phoneInvoiceSource:
              phone.fact.invoiceId === 'SYN-PHONE' && phone.fact.dueDate === '2026-12-06',
            tollInvoiceSource:
              toll.fact.invoiceId === 'SYN-TOLL' && toll.fact.dueDate === '2026-12-07',
            phoneDueAtWindow: false,
            tollDueAtWindow: false,
            sameDayInvoiceSource: false,
          };
          const elevenDays = 11 * 24 * 60;
          clock = at(90 * 60 + elevenDays);
          observedBillFacts.phoneDueAtWindow =
            (await billStatus(agentId, phone.fact, clock)).kind === 'due';
          await observe(
            billLeadCase,
            'phone bill reminder at T-3',
            phoneAt,
            `bill-due:${phone.fact.identity}`,
            () => runPulse(pulseDeps, { agentId, now: clock }),
          );
          clock = at(114 * 60 + elevenDays);
          observedBillFacts.tollDueAtWindow =
            (await billStatus(agentId, toll.fact, clock)).kind === 'due';
          await observe(
            billLeadCase,
            'toll bill reminder at T-3',
            tollAt,
            `bill-due:${toll.fact.identity}`,
            () => runPulse(pulseDeps, { agentId, now: clock }),
          );
          const dueTodayAt = at(90 * 60 + 14 * 24 * 60);
          clock = dueTodayAt;
          const dueToday = await addBillMail(
            'Invoice SYN-TODAY: USD 28.00 is due on December 6, 2026.',
            dueTodayAt,
            'Bill due today',
          );
          if (dueToday.fact?.kind !== 'invoice') throw new Error('Missing same-day bill source');
          observedBillFacts.sameDayInvoiceSource =
            dueToday.fact.invoiceId === 'SYN-TODAY' && dueToday.fact.dueDate === '2026-12-06';
          evidence[billLeadCase] = observedBillFacts;
          expect(observedBillFacts).toEqual(replayCases.billLeadTime.facts);
          clock = new Date(dueTodayAt.getTime() + 4 * 60 * 60_000);
          await observe(
            billLeadCase,
            'late-arriving bill due today',
            dueTodayAt,
            `bill-due:${dueToday.fact.identity}`,
            () => runPulse(pulseDeps, { agentId, now: clock }),
          );
          // The same-day control must still work. S13's catalog-level lead-time outcome
          // remains a measurement so a fix can turn a recorded miss into a pass.
          const sameDay = scores().find(({ id }) => id === billLeadCase);
          expect(sameDay).toMatchObject({ setupExpected: 1, setupMatches: 1, setupDeliveries: 1 });
          expect(
            sameDay?.findings.filter((finding) => finding.startsWith('late-arriving bill')),
          ).toEqual([]);

          if (driver === 'postgres') {
            const ledger = await db
              .select()
              .from(proactiveMoments)
              .where(eq(proactiveMoments.agentId, agentId));
            expect(ledger).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  kind: 'practice-change',
                  momentKey: `mail-action:${sourceKey}`,
                  deliveredAt: at(19),
                }),
              ]),
            );
          }
          const deliveryId = replayCases.delivery.id;
          const deliveryScore = vi.fn(async () => ({
            ok: true,
            object: {
              category: 'transactional',
              actionable: false,
              importance: 3,
              dates: [],
              reason: 'Synthetic store delivery status',
            },
          }));
          const deliveryDeps = {
            ...deps,
            router: { object: deliveryScore } as unknown as EmailSyncDeps['router'],
          };
          known.set(deliveryMail.from, 'known');
          const admitDeliveryMail = async (
            mail: typeof deliveryMail.original,
            threadId = deliveryMail.threadId,
          ) => {
            const id = randomUUID();
            const receivedAt = new Date(mail.receivedAt);
            clock = receivedAt;
            fixtureMail.set(id, {
              threadId,
              from: deliveryMail.from,
              subject: mail.subject,
              body: mail.body,
              at: receivedAt,
            });
            threadHeads.set(threadId, id);
            expect(await processMessage(deliveryDeps, agentId, owner.email, known, id)).toBe(
              'triaged',
            );
            const key = `gmail:${id}`;
            const row = await readIngest(key);
            expect(row).toMatchObject({
              agentId,
              channelMessageId: key,
              providerMessageId: id,
              providerThreadId: threadId,
              providerReceivedAt: receivedAt,
              fromEmail: deliveryMail.from,
              subject: mail.subject,
              authenticated: true,
              ingestMode: 'direct',
              pipelineStage: 'message_persisted',
              scoreOutcome: 'model_prepared',
              messagePersisted: true,
              admittedSourceKind: 'message',
            });
            expect(emailIngestReadable(row)).toBe(true);
            if (!row.admittedSourceId) throw new Error('Missing canonical delivery mail message');
            const [part] = await readMessageParts(row.admittedSourceId);
            const sourceText = (part as { type?: string; text?: string } | undefined)?.text;
            expect(part).toEqual({ type: 'text', text: mail.body });
            await setIngestClock(row.id, receivedAt);
            return { ...row, sourceText };
          };
          const originalMail = await admitDeliveryMail(deliveryMail.original);
          const updatedMail = await admitDeliveryMail(deliveryMail.replacement);
          expect(originalMail.conversationId).toBeTruthy();
          expect(updatedMail.conversationId).toBe(originalMail.conversationId);
          expect(updatedMail.admittedSourceId).not.toBe(originalMail.admittedSourceId);
          expect(deliveryScore).toHaveBeenCalledTimes(2);
          const replacementReceivedAt = updatedMail.providerReceivedAt;
          if (!replacementReceivedAt || !originalMail.providerReceivedAt)
            throw new Error('Missing delivery mail receipt timestamp');
          expect(replacementReceivedAt.getTime()).toBeGreaterThan(
            originalMail.providerReceivedAt.getTime(),
          );
          expect(
            await pulseDeps.emailThreadReader({ threadId: deliveryMail.threadId }),
          ).toMatchObject({
            latestMessageId: updatedMail.providerMessageId,
            latestReceivedAt: replacementReceivedAt,
          });
          const deliverySignals = store
            ? createFirestoreSignalRepository(store)
            : createPostgresSignalRepository(db);
          const readActiveDelivery = async (asOf: Date) => {
            const rows = await deliverySignals.list({ agentId, kind: 'delivery', asOf });
            expect(rows).toHaveLength(1);
            const signal = rows[0];
            if (signal?.kind !== 'delivery') throw new Error('Expected one active delivery');
            return signal;
          };
          const initialSignal = await readActiveDelivery(originalMail.providerReceivedAt);
          const revisedSignal = await readActiveDelivery(replacementReceivedAt);
          expect(initialSignal).toMatchObject({
            deliveryDate: deliveryMail.original.date,
            carrier: null,
            sourceRefs: [{ kind: 'email', id: originalMail.admittedSourceId }],
          });
          expect(revisedSignal).toMatchObject({
            deliveryDate: deliveryMail.replacement.date,
            carrier: null,
            replaces: initialSignal.id,
            sourceRefs: [{ kind: 'email', id: updatedMail.admittedSourceId }],
          });
          expect(await deliverySignals.get(agentId, initialSignal.id)).toMatchObject({
            supersededBy: revisedSignal.id,
            validTo: replacementReceivedAt.toISOString(),
          });

          const shipmentPushes: string[] = [];
          const apns = capturePush(shipmentPushes);
          const notifyBriefing: NonNullable<
            Parameters<typeof runBriefing>[0]['notifyOwner']
          > = async (input) => {
            await notifyOwner(input);
            return sendReplayPush(apns, input);
          };
          const deliveryBriefing = (
            options: { taskId?: string; trigger?: unknown } = {},
            withPhoneNews = false,
            rankedCalendar = false,
          ) =>
            runBriefing(
              {
                db,
                persistence,
                ...(withPhoneNews
                  ? {
                      calendarReader: async () => ({
                        complete: true,
                        events: (rankedCalendar
                          ? Array.from({ length: 7 }, (_, index) => ({
                              eventId: 'occupied-' + index,
                              summary: 'Fictional on-site appointment ' + index,
                              offset: 90 + index * 20,
                              calendarId: 'fictional-calendar',
                              status: 'confirmed' as const,
                              location: 'Fictional civic center',
                              organizer: 'appointments@fictional-venue.example',
                            }))
                          : [
                              {
                                eventId: 'class',
                                summary: 'Fictional ceramics class',
                                offset: 120,
                              },
                              { eventId: 'visit', summary: 'Fictional library visit', offset: 150 },
                            ]
                        ).map(({ offset, ...event }) => ({
                          ...event,
                          start: new Date(clock.getTime() + offset * 60_000).toISOString(),
                          end: new Date(clock.getTime() + (offset + 60) * 60_000).toISOString(),
                          calendar: 'Fictional calendar',
                          allDay: false,
                          blocksTime: true,
                          calendarPurpose: 'commitments' as const,
                        })),
                      }),
                    }
                  : {}),
                router: withPhoneNews
                  ? ({
                      object: async () => ({
                        ok: true,
                        object: { lead: 'There is a conflict on your calendar.' },
                      }),
                    } as unknown as Parameters<typeof runBriefing>[0]['router'])
                  : forbidden('delivery-only briefing model calls'),
                notifyOwner: notifyBriefing,
              },
              { agentId, now: clock, ...options },
            );
          const sweepDeliveryMorning = (tick: string, sourceMomentKey: string | null) =>
            observe(deliveryId, tick, replacementReceivedAt, sourceMomentKey, async () => {
              if (!sourceMomentKey) return deliveryBriefing();
              const reports = await Promise.all([deliveryBriefing(), deliveryBriefing()]);
              const winner = reports.find(({ outcome }) => outcome?.kind === 'delivered');
              expect(reports.map(({ outcome }) => outcome?.kind).sort()).toEqual([
                'delivered',
                'quiet',
              ]);
              if (!winner) throw new Error('No briefing published the delivery');
              return winner;
            });
          clock = new Date(deliveryMail.original.sweepAt);
          const originalSweepAt = clock.toISOString();
          const originalSweep = await sweepDeliveryMorning('original delivery date morning', null);
          clock = new Date(deliveryMail.replacement.sweepAt);
          const revisedSweepAt = clock.toISOString();
          const revisedSweep = await sweepDeliveryMorning(
            'revised delivery date morning',
            `delivery-today:${updatedMail.channelMessageId}`,
          );
          const ownerLocalTime = new Intl.DateTimeFormat('sv-SE', {
            timeZone: owner.timezone,
            dateStyle: 'short',
            timeStyle: 'short',
          });
          expect(ownerLocalTime.format(new Date(originalSweepAt))).toBe(
            `${deliveryMail.original.date} 08:05`,
          );
          expect(ownerLocalTime.format(new Date(revisedSweepAt))).toBe(
            `${deliveryMail.replacement.date} 08:05`,
          );
          expect(originalSweep.outcome).toEqual({ kind: 'quiet' });
          expect(revisedSweep.outcome).toMatchObject({ kind: 'delivered' });
          const deliveryFacts = {
            originalReceivedAt: originalMail.providerReceivedAt.toISOString(),
            replacementReceivedAt: replacementReceivedAt.toISOString(),
            originalSweepAt,
            revisedSweepAt,
            originalMailScanned: originalSweep.mailScanned,
            revisedMailScanned: revisedSweep.mailScanned,
            authenticatedReplacement: updatedMail.authenticated,
            shipmentThread: updatedMail.providerThreadId,
            originalSourceText: originalMail.sourceText ?? null,
            replacementSourceText: updatedMail.sourceText ?? null,
          };
          expect(deliveryFacts).toEqual(replayCases.delivery.facts);
          evidence[deliveryId] = deliveryFacts;
          const deliveryMoments = async () =>
            (await readLedger()).filter(({ kind }) => kind === 'delivery-today');
          const [revisedMoment] = await deliveryMoments();
          expect(revisedMoment).toMatchObject({
            momentKey: `delivery-today:${updatedMail.channelMessageId}`,
            deliveredAt: new Date(revisedSweepAt),
            pinged: false,
          });
          const noticesAfterRevisedDate = await countOwnerNotices();
          const pushesAfterRevisedDate = notifyOwner.mock.calls.length;
          expect((await deliveryBriefing()).outcome).toEqual({ kind: 'quiet' });
          expect(await deliveryMoments()).toEqual([revisedMoment]);

          // Keep these additional product controls outside the frozen S08 score.
          const reschedule = (from: string, to: string, receivedAt: string) =>
            admitDeliveryMail({
              ...deliveryMail.replacement,
              date: to,
              receivedAt,
              body: deliveryMail.replacement.body
                .replace(`moved from ${deliveryMail.original.date}`, `moved from ${from}`)
                .replace(`date is ${deliveryMail.replacement.date}`, `date is ${to}`),
            });
          await reschedule(deliveryMail.replacement.date, '2026-12-11', '2026-12-10T16:06:00.000Z');
          const currentMail = await reschedule(
            '2026-12-11',
            '2026-12-12',
            '2026-12-10T16:07:00.000Z',
          );
          clock = new Date('2026-12-11T16:05:00.000Z');
          expect((await deliveryBriefing()).outcome).toEqual({ kind: 'quiet' });
          expect(await countOwnerNotices()).toBe(noticesAfterRevisedDate);

          clock = new Date('2026-12-12T15:45:00.000Z');
          expect(ownerLocalTime.format(clock)).toBe('2026-12-12 07:45');
          const scheduler = store
            ? new FirestoreScheduleRepository(store)
            : createPostgresScheduleRepository(db);
          await scheduler.ensure({
            agentId,
            name: DAILY_BRIEFING,
            enabled: true,
            cron: '45 7 * * *',
            nextRunAt: clock,
            taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
          });
          const [occurrence] = await runScheduleBatch(scheduler, owner.timezone, { now: clock });
          if (!occurrence) throw new Error('The default 07:45 briefing was not scheduled');
          const scheduledTask = await persistence.tasks.getTask(occurrence.taskId);
          if (!scheduledTask) throw new Error('Missing scheduled briefing task');
          const invocation = { taskId: scheduledTask.id, trigger: scheduledTask.trigger };
          const scheduledBriefing = await deliveryBriefing(invocation, true);
          const morningPushCounts = async () =>
            store &&
            (await firestoreBriefingPublicationEvidence(store, true)(agentId, new Date(+clock + 1)))
              .morningPhoneOutcomes;
          expect(scheduledBriefing).toMatchObject({
            outcome: { kind: 'delivered' },
            pinged: true,
            calendarConflicts: 1,
            morningStackCount: 1,
          });
          expect((await deliveryBriefing(invocation, true)).outcome).toEqual(
            scheduledBriefing.outcome,
          );
          expect(await countOwnerNotices()).toBe(noticesAfterRevisedDate + 1);
          expect(await deliveryMoments()).toHaveLength(2);

          {
            // Actions use the ordinary scheduled publication above. They stay outside
            // the frozen S08 score and use the same saved read on either client.
            if (scheduledBriefing.outcome?.kind !== 'delivered')
              throw new Error('Expected a saved scheduled briefing');
            const messageId = scheduledBriefing.outcome.messageId;
            const conversationId = store
              ? (await store.doc('messages', messageId).get()).get('conversationId')
              : (await db.select().from(messages).where(eq(messages.id, messageId)))[0]
                  ?.conversationId;
            if (typeof conversationId !== 'string') throw new Error('Saved briefing lost its chat');
            const cardId = `delivery-today:${currentMail.channelMessageId}`;
            const target = { agentId, conversationId, messageId, cardId };
            if (store) await checkShipmentReporting(store, agentId, clock, messageId, [cardId]);
            expect(notifyOwner).toHaveBeenLastCalledWith(
              expect.objectContaining({
                conversationId,
                deliveryKey: morningBriefingNotificationKey(scheduledTask.id, messageId),
                shipmentTarget: { agentId, messageId, cardId },
              }),
            );
            const readOrDecide = (input: DeliveryNoticeTarget) =>
              store
                ? firestoreDeliveryNotice(store, input)
                : postgresDeliveryNotice(db, input, () => clock);
            // Exercise the same owner-scoped saved-row adapter on both stores,
            // with the briefing deliberately outside the returned latest page.
            const chat = store
              ? new FirestoreApplicationChatPersistence(store, agentId)
              : createPostgresApplicationChatPersistence(db);
            if (!store) {
              const [savedOwner] = await db.select().from(agents).where(eq(agents.id, agentId));
              if (!savedOwner) throw new Error('Expected a saved replay owner');
              // The isolated SQL harness contains its seed owner too.
              vi.spyOn(chat, 'resolveAgent').mockResolvedValue(savedOwner);
            }
            const latestPage = chat.listMessages.bind(chat);
            vi.spyOn(chat, 'listMessages').mockImplementation(async (...args) => {
              const page = await latestPage(...args);
              return (
                page && { ...page, messages: page.messages.filter((row) => row.id !== messageId) }
              );
            });
            const ordinaryOpen = await getChatConversationView(chat, conversationId, {
              now: clock,
            });
            expect(ordinaryOpen?.messages.some(({ id }) => id === messageId)).toBe(false);
            const anchoredOpen = await getChatConversationView(chat, conversationId, {
              messageId,
              shipmentCardId: cardId,
              now: clock,
            });
            expect(anchoredOpen?.messages[0]?.id).toBe(messageId);
            expect(anchoredOpen?.notificationMessageOutsideWindow).toBe(true);
            expect(anchoredOpen?.cursor).toBe(ordinaryOpen?.cursor);
            expect(JSON.stringify(anchoredOpen?.messages[0]?.parts)).toContain(
              'Fictional ceramics class',
            );
            const messageBefore = await readMessageParts(messageId);
            expect(shipmentPushes).toHaveLength(1);
            const [mixedPayload] = shipmentPushes;
            if (!mixedPayload) throw new Error('Expected one mixed briefing push');
            const mixedPush = JSON.parse(mixedPayload);
            expect(mixedPush).toMatchObject({
              aps: {
                alert: {
                  title: owner.name,
                  body: 'Delivery today. Briefing: 1 calendar conflict.',
                },
                category: 'ASSISTANT_SHIPMENT',
              },
              route: 'chat',
              agentId,
              conversationId,
              shipmentMessageId: messageId,
              shipmentCardId: cardId,
              snoozeOperationId: expect.any(String),
              doneOperationId: expect.any(String),
            });
            if (store)
              expect(await morningPushCounts()).toEqual({
                saved: 1,
                acknowledged: 1,
                skipped: 0,
                failed: 0,
                unknown: 0,
              });
            expect(JSON.stringify(messageBefore)).toContain('Fictional ceramics class');
            expect(JSON.stringify(messageBefore)).toContain('Fictional library visit');
            const evidenceDirectory = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
            if (evidenceDirectory) {
              writeFileSync(join(evidenceDirectory, `${driver}-mixed-shipment.apns`), mixedPayload);
              writeFileSync(
                join(evidenceDirectory, `${driver}-mixed-shipment-parts.json`),
                JSON.stringify(messageBefore),
              );
              if (store)
                await writeRankedShipmentFixture(
                  evidenceDirectory,
                  store,
                  target,
                  scheduledTask.id,
                  currentMail,
                  clock,
                );
            }
            const currentSourceId = currentMail.admittedSourceId;
            if (!currentSourceId) throw new Error('Expected an admitted shipment source');
            const mailBefore = await readMessageParts(currentSourceId);
            const ledgerBefore = await deliveryMoments();
            expect(await readOrDecide(target)).toMatchObject({ status: 'active', version: 0 });
            const snooze = {
              operationId: mixedPush.snoozeOperationId,
              decision: 'snooze',
              expectedVersion: 0,
            } as const;
            const doneFromOldView = {
              operationId: mixedPush.doneOperationId,
              decision: 'done',
              expectedVersion: 0,
            } as const;
            const [sleeping, repeated] = await Promise.all([
              readOrDecide({ ...target, choice: snooze }),
              readOrDecide({ ...target, choice: snooze }),
            ]);
            expect(sleeping).toMatchObject({
              status: 'snoozed',
              version: 1,
              operationId: snooze.operationId,
              snoozedUntil: '2026-12-12T16:15:00.000Z',
              timeZone: owner.timezone,
            });
            expect(repeated).toEqual(sleeping);
            expect(await readOrDecide(target)).toEqual(sleeping);
            expect(await readOrDecide({ ...target, choice: doneFromOldView })).toEqual(sleeping);
            expect(
              await readOrDecide({
                ...target,
                cardId: `delivery-today:${updatedMail.channelMessageId}`,
              }),
            ).toBeNull();
            expect(await readOrDecide({ ...target, conversationId: randomUUID() })).toBeNull();
            clock = new Date('2026-12-12T16:15:00.000Z');
            const expired = await readOrDecide(target);
            expect(expired).toMatchObject({
              status: 'active',
              version: 1,
              operationId: snooze.operationId,
              snoozedUntil: '2026-12-12T16:15:00.000Z',
            });
            expect(await readOrDecide({ ...target, choice: snooze })).toEqual(expired);
            const done = {
              operationId: randomUUID(),
              decision: 'done',
              expectedVersion: 1,
            } as const;
            const doneReceipt = await readOrDecide({ ...target, choice: done });
            expect(doneReceipt).toMatchObject({
              status: 'done',
              version: 2,
              operationId: done.operationId,
            });
            expect(await readOrDecide(target)).toEqual(doneReceipt);
            expect(await readOrDecide({ ...target, choice: done })).toEqual(doneReceipt);
            const savedDecision = {
              deliveryDecision: { ...done, snoozedUntil: null },
              lastDeliverySnooze: { ...snooze, snoozedUntil: '2026-12-12T16:15:00.000Z' },
            };
            if (store) {
              const cutoff = new Date(+clock + 1);
              const read = persistence.pulse?.readCardRatings;
              expect(
                (await readRatingPreferences(read, agentId, cutoff, 'morning-stack')).get(
                  'delivery-today',
                ),
              ).toBeCloseTo(1 - 0.2 / 3);
              expect(
                (await readRatingPreferences(read, agentId, cutoff, 'pulse')).has('delivery-today'),
              ).toBe(false);
            }
            const persisted = await readMessageParts(messageId);
            expect(persisted).toContainEqual(
              expect.objectContaining({
                type: 'data-card',
                data: expect.objectContaining({
                  id: cardId,
                  ...savedDecision,
                }),
              }),
            );
            expect(persisted).toEqual(
              messageBefore.map((part) => {
                const stored = part as { data?: { id?: string } };
                return stored.data?.id === cardId
                  ? {
                      ...stored,
                      data: { ...stored.data, ...savedDecision },
                    }
                  : part;
              }),
            );
            expect(await readMessageParts(currentSourceId)).toEqual(mailBefore);
            expect(await deliveryMoments()).toEqual(ledgerBefore);

            const withdrawn = await reschedule(
              '2026-12-12',
              '2026-12-13',
              '2026-12-12T15:46:00.000Z',
            );
            expect(
              await readOrDecide({
                ...target,
                choice: { ...done, operationId: randomUUID(), expectedVersion: 2 },
              }),
            ).toBeNull();
            expect(await readOrDecide(target)).toBeNull();
            expect(await readMessageParts(messageId)).toEqual(persisted);
            const sourceId = withdrawn.admittedSourceId;
            if (!sourceId) throw new Error('Missing withdrawal source');
            clock = new Date('2026-12-13T16:05:00.000Z');
            expect((await readActiveDelivery(clock)).sourceRefs[0].id).toBe(sourceId);
            // The source disappears after discovery but before the publication transaction.
            let withdrawal: { mockRestore(): void };
            if (store) {
              const firestore = store;
              const notices = persistence.ownerNotices;
              if (!notices?.postWithDecisionFence) throw new Error('Missing notice fence');
              const post = notices.postWithDecisionFence.bind(notices);
              withdrawal = vi
                .spyOn(notices, 'postWithDecisionFence')
                .mockImplementationOnce(async (input) => {
                  expect(input.deliveries).toHaveLength(1);
                  await firestore.doc('messages', sourceId).delete();
                  return post(input);
                });
            } else {
              // The SQL job reads security candidates after delivery discovery.
              const emailSync = persistence.emailSync;
              if (!emailSync) throw new Error('Missing email source repository');
              const readSecurity = emailSync.listSecurityAttentionCandidates.bind(emailSync);
              withdrawal = vi
                .spyOn(emailSync, 'listSecurityAttentionCandidates')
                .mockImplementationOnce(async (...args) => {
                  await db.delete(messages).where(eq(messages.id, sourceId));
                  return readSecurity(...args);
                });
            }
            try {
              expect((await deliveryBriefing()).outcome).toEqual({ kind: 'quiet' });
              expect(withdrawal).toHaveBeenCalledTimes(1);
            } finally {
              withdrawal.mockRestore();
            }
            expect(await countOwnerNotices()).toBe(noticesAfterRevisedDate + 1);
            expect(await deliveryMoments()).toHaveLength(2);
            expect(notifyOwner).toHaveBeenCalledTimes(pushesAfterRevisedDate + 1);

            // Done on a different fresh delivered card also uses the initial version
            // carried by a notification, with independent receipt recovery.
            const laterMail = await reschedule(
              '2026-12-13',
              '2026-12-14',
              '2026-12-13T16:06:00.000Z',
            );
            clock = new Date('2026-12-14T15:45:00.000Z');
            const laterOccurrences = await runScheduleBatch(scheduler, owner.timezone, {
              now: clock,
            });
            const laterTasks = await Promise.all(
              laterOccurrences
                .filter(({ schedule }) => schedule === DAILY_BRIEFING)
                .map(({ taskId }) => persistence.tasks.getTask(taskId)),
            );
            const laterTask = laterTasks.find((task) => task?.agentId === agentId);
            if (!laterTask) throw new Error('Expected another saved briefing task');
            const sourceConversationId = randomUUID();
            const sourceMessageId = randomUUID();
            const competitor = {
              id: randomUUID(),
              agentId,
              conversationId: sourceConversationId,
              sourceMessageId,
              sourceOccurrenceKey: `v1:${agentId}:${sourceConversationId}:promise:${sourceMessageId}`,
              title: 'Return the fictional tournament supplies',
              kind: 'promise',
              nextAction: 'Return the labeled kit',
              details: '',
              confidence: '1.00',
              contentHash: randomUUID(),
              status: 'open',
              dueAt: new Date('2026-12-19T15:45:00.000Z'),
              createdAt: clock,
              updatedAt: clock,
              resolvedAt: null,
              snoozedUntil: null,
            };
            const rankFlag = 'PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED';
            const previousRanking = process.env[rankFlag];
            if (store) {
              await store.doc('conversations', sourceConversationId).set(
                encodeRecord({
                  id: sourceConversationId,
                  agentId,
                  channel: 'chat',
                  trust: 'owner',
                  isPrimary: false,
                  createdAt: clock,
                  updatedAt: clock,
                }),
              );
              await store.doc('messages', sourceMessageId).set(
                encodeRecord({
                  id: sourceMessageId,
                  conversationId: sourceConversationId,
                  role: 'user',
                  origin: 'owner',
                  text: 'I will return the labeled kit after the fictional tournament.',
                  parts: [],
                  hiddenAt: null,
                  createdAt: clock,
                }),
              );
              await store.doc('commitments', competitor.id).set(encodeRecord(competitor));
              vi.stubEnv(rankFlag, 'true');
              resetConfigForTest();
            }
            let laterBriefing: Awaited<ReturnType<typeof deliveryBriefing>>;
            try {
              laterBriefing = await deliveryBriefing(
                { taskId: laterTask.id, trigger: laterTask.trigger },
                true,
              );
            } finally {
              if (store) {
                vi.stubEnv(rankFlag, previousRanking);
                resetConfigForTest();
                await store.doc('commitments', competitor.id).delete();
              }
            }
            if (laterBriefing.outcome?.kind !== 'delivered')
              throw new Error('Expected another saved shipment');
            const laterPush = notifyOwner.mock.lastCall?.[0];
            const laterCardId = `delivery-today:${laterMail.channelMessageId}`;
            if (store) {
              const nextParts = await readMessageParts(laterBriefing.outcome.messageId);
              const cards = savedMorningStackParts(nextParts, laterTask.id)?.cards ?? [];
              const commitmentIndex = cards.findIndex(({ title }) => title === competitor.title);
              expect(commitmentIndex).toBeGreaterThanOrEqual(0);
              expect(cards.findIndex(({ id }) => id === laterCardId)).toBeGreaterThan(
                commitmentIndex,
              );
              await checkShipmentReporting(store, agentId, clock, laterBriefing.outcome.messageId, [
                laterCardId,
              ]);
              console.log(
                'D1_MORNING_SHIPMENT_SNOOZE_RANK',
                JSON.stringify({
                  shipmentMessageId: messageId,
                  operationId: snooze.operationId,
                  rankedMessageId: laterBriefing.outcome.messageId,
                  cardOrder: cards.map(({ id }) => id),
                }),
              );
            }
            expect(laterPush?.shipmentTarget).toEqual({
              agentId,
              messageId: laterBriefing.outcome.messageId,
              cardId: laterCardId,
            });
            if (!laterPush?.conversationId)
              throw new Error('Expected the new saved shipment conversation');
            const laterTarget = {
              agentId,
              conversationId: laterPush.conversationId,
              messageId: laterBriefing.outcome.messageId,
              cardId: laterCardId,
            };
            expect(shipmentPushes).toHaveLength(2);
            const laterPayload = shipmentPushes[1];
            if (!laterPayload) throw new Error('Expected the later shipment push');
            const doneFromPush = {
              operationId: JSON.parse(laterPayload).doneOperationId,
              decision: 'done',
              expectedVersion: 0,
            } as const;
            expect(await readOrDecide(laterTarget)).toMatchObject({ status: 'active', version: 0 });
            const freshDone = await readOrDecide({ ...laterTarget, choice: doneFromPush });
            expect(freshDone).toMatchObject({
              status: 'done',
              version: 1,
              operationId: doneFromPush.operationId,
            });
            expect(await readOrDecide(laterTarget)).toEqual(freshDone);
            expect(await readOrDecide({ ...laterTarget, choice: doneFromPush })).toEqual(freshDone);
            expect(await readMessageParts(laterTarget.messageId)).toContainEqual(
              expect.objectContaining({
                type: 'data-card',
                data: expect.objectContaining({
                  id: laterCardId,
                  deliveryDecision: { ...doneFromPush, snoozedUntil: null },
                }),
              }),
            );
          }

          {
            // Replay a normal Pulse publication into the real push channel.
            clock = new Date('2026-12-20T16:00:00.000Z');
            const dueAt = new Date('2026-12-20T19:30:00.000Z');
            const commitmentConversation = {
              id: randomUUID(),
              agentId,
              channel: 'chat' as const,
              trust: 'owner' as const,
            };
            if (store)
              await store
                .doc('conversations', commitmentConversation.id)
                .set(encodeRecord(commitmentConversation));
            else await db.insert(conversations).values(commitmentConversation);
            const commitment = {
              id: randomUUID(),
              agentId,
              conversationId: commitmentConversation.id,
              title: 'Return the fictional library books',
              kind: 'promise' as const,
              nextAction: 'Walk to the library',
              contentHash: randomUUID(),
              status: 'open' as const,
              dueAt,
              updatedAt: clock,
              resolvedAt: null,
            };
            if (store) await store.doc('commitments', commitment.id).set(encodeRecord(commitment));
            else await db.insert(commitments).values(commitment);
            const payloads: string[] = [];
            const apns = capturePush(payloads);
            const deliveredCommitment = await runPulse(
              {
                ...pulseDeps,
                notifyOwner: (input) => sendReplayPush(apns, input),
              },
              { agentId, now: clock },
            );
            expect(deliveredCommitment).toMatchObject({
              delivered: 'commitment-due',
              pinged: true,
            });
            expect(payloads).toHaveLength(1);
            const [serialized] = payloads;
            if (!serialized) throw new Error('Missing commitment push');
            const push = JSON.parse(serialized);
            expect(push).toMatchObject({
              aps: { category: 'ASSISTANT_COMMITMENT_SNOOZABLE' },
              route: 'chat',
              agentId,
              conversationId: expect.any(String),
              commitmentMessageId: expect.any(String),
              commitmentId: commitment.id,
              commitmentDueAt: dueAt.toISOString(),
              commitmentExpectedUpdatedAt: clock.toISOString(),
              commitmentOperationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
              commitmentSnoozeOperationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
            });
            expect(push.messageId).toBeUndefined();
            const binding = {
              id: commitment.id,
              dueAt: dueAt.toISOString(),
              expectedUpdatedAt: clock.toISOString(),
            };
            expect(push.commitmentOperationId).toBe(
              commitmentReminderOperationId(agentId, binding),
            );
            expect(push.commitmentSnoozeOperationId).toBe(
              commitmentSnoozeOperationId(agentId, binding),
            );
            const commitmentParts = await readMessageParts(push.commitmentMessageId);
            expect(commitmentParts).toContainEqual(
              expect.objectContaining({
                type: 'data-card',
                data: expect.objectContaining({
                  id: commitmentDueMomentKey(commitment.id, dueAt),
                  title: commitment.title,
                  commitmentAction: binding,
                }),
              }),
            );

            const target = { agentId, id: commitment.id, dueAt: dueAt.toISOString() };
            const readCommitment = async () => {
              if (store) {
                const saved = (await store.doc('commitments', commitment.id).get()).data();
                return saved ? decodeRecord<Records['commitments']>(saved) : undefined;
              }
              return (
                await db.select().from(commitments).where(eq(commitments.id, commitment.id))
              )[0];
            };
            expect(matchesCommitmentDueOccurrence(await readCommitment(), target)).toBe(true);
            expect(
              matchesCommitmentDueOccurrence(await readCommitment(), {
                ...target,
                agentId: randomUUID(),
              }),
            ).toBe(false);
            const changedDueAt = new Date('2026-12-20T20:30:00.000Z');
            if (store)
              await store.doc('commitments', commitment.id).update({ dueAt: changedDueAt });
            else
              await db
                .update(commitments)
                .set({ dueAt: changedDueAt })
                .where(eq(commitments.id, commitment.id));
            expect(matchesCommitmentDueOccurrence(await readCommitment(), target)).toBe(false);
            const closed = { dueAt, status: 'resolved' as const, resolvedAt: clock };
            if (store) await store.doc('commitments', commitment.id).update(closed);
            else await db.update(commitments).set(closed).where(eq(commitments.id, commitment.id));
            expect(matchesCommitmentDueOccurrence(await readCommitment(), target)).toBe(false);
            expect(await readMessageParts(push.commitmentMessageId)).toEqual(commitmentParts);

            const evidenceDirectory = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
            if (evidenceDirectory) {
              writeFileSync(join(evidenceDirectory, `${driver}-commitment.apns`), serialized);
              writeFileSync(
                join(evidenceDirectory, `${driver}-commitment-parts.json`),
                JSON.stringify(commitmentParts),
              );
            }
          }

          // Exercise a normal scheduled briefing with multiple delivery cards and an
          // independent conflict. The existing shipment-only cases above keep their no-ping path.
          const mixedMail = [];
          for (const tag of ['21', '22']) {
            mixedMail.push(
              await admitDeliveryMail(
                {
                  ...deliveryMail.original,
                  date: '2026-12-15',
                  receivedAt: '2026-12-15T15:00:00.000Z',
                  body: `Store delivery SYN-DELIVERY-${tag} is scheduled for 2026-12-15.`,
                },
                `ordinary-briefing-delivery-${tag}`,
              ),
            );
          }
          clock = new Date('2026-12-15T15:45:00.000Z');
          const mixedOccurrences = await runScheduleBatch(scheduler, owner.timezone, {
            now: clock,
          });
          const mixedTasks = await Promise.all(
            mixedOccurrences
              .filter(({ schedule }) => schedule === DAILY_BRIEFING)
              .map(({ taskId }) => persistence.tasks.getTask(taskId)),
          );
          const mixedTask = mixedTasks.find((task) => task?.agentId === agentId);
          if (!mixedTask) throw new Error('Missing scheduled mixed briefing task');
          const pushes: string[] = [];
          const briefingApns = capturePush(pushes);
          const chat = store
            ? new FirestoreApplicationChatPersistence(store, agentId)
            : createPostgresApplicationChatPersistence(db);
          if (!store) {
            const [savedOwner] = await db.select().from(agents).where(eq(agents.id, agentId));
            if (!savedOwner) throw new Error('Expected a saved replay owner');
            vi.spyOn(chat, 'resolveAgent').mockResolvedValue(savedOwner);
          }
          const mixedOptions = {
            agentId,
            now: clock,
            taskId: mixedTask.id,
            trigger: mixedTask.trigger,
          };
          const runMixed = () =>
            runBriefing(
              {
                db,
                persistence,
                router: {
                  object: async () => ({
                    ok: true,
                    object: { lead: 'Fictional calendar conflict and two deliveries.' },
                  }),
                } as unknown as Parameters<typeof runBriefing>[0]['router'],
                calendarReader: async () => ({
                  complete: true,
                  events: [
                    { eventId: 'class', summary: 'Fictional ceramics class', offset: 120 },
                    { eventId: 'visit', summary: 'Fictional library visit', offset: 150 },
                  ].map(({ offset, ...event }) => ({
                    ...event,
                    start: new Date(clock.getTime() + offset * 60_000).toISOString(),
                    end: new Date(clock.getTime() + (offset + 60) * 60_000).toISOString(),
                    calendar: 'Fictional calendar',
                    allDay: false,
                    blocksTime: true,
                    calendarPurpose: 'commitments' as const,
                  })),
                }),
                notifyOwner: (input) => sendReplayPush(briefingApns, input, 2),
              },
              mixedOptions,
            );
          const mixed = await runMixed();
          expect(mixed).toMatchObject({ delivered: true, pinged: true, calendarConflicts: 1 });
          if (mixed.outcome?.kind !== 'delivered') throw new Error('Missing briefing receipt');
          const messageId = mixed.outcome.messageId;
          if (store) expect(messageId).toBe(`briefing:${mixedTask.id}`);
          expect((await runMixed()).outcome).toEqual(mixed.outcome);
          expect(pushes).toHaveLength(2);
          const [payload] = pushes;
          if (!payload) throw new Error('Missing generated briefing system payload');
          const briefingPush = JSON.parse(payload);
          expect(briefingPush).toMatchObject({
            aps: { category: 'ASSISTANT_UPDATE', alert: { title: owner.name } },
            route: 'chat',
            agentId,
            conversationId: expect.any(String),
            messageId,
            messageKind: 'briefing',
          });
          const conversationId = briefingPush.conversationId as string;
          const briefingTarget: SavedMessageNotificationTarget = {
            kind: 'briefing',
            agentId,
            conversationId,
            messageId,
          };
          const [saved] =
            (await chat.listMessagesByIds(agentId, conversationId, [messageId])) ?? [];
          if (!saved) throw new Error('Missing committed briefing message');
          if (store) {
            const firestore = store;
            const key = notificationOutboxDeliveryKey(
              agentId,
              morningBriefingNotificationKey(mixedTask.id, messageId),
            );
            const { docs: legs } = await firestore
              .collection('notificationOutbox')
              .where('deliveryKey', '==', key)
              .get();
            expect(legs).toHaveLength(2);
            expect(legs.map((leg) => leg.get('payload.data.messageId'))).toEqual([
              messageId,
              messageId,
            ]);
            expect(await morningPushCounts()).toEqual({
              saved: 1,
              acknowledged: 1,
              skipped: 0,
              failed: 0,
              unknown: 0,
            });
            const legacyKey = notificationOutboxDeliveryKey(
              agentId,
              notificationDeliveryKey(
                'owner-notice',
                mixedTask.id,
                conversationId,
                briefingPush.aps.alert.body,
              ),
            );
            const oldRefs = legs.map((leg) =>
              firestore.doc(
                'notificationOutbox',
                notificationOutboxLegId(agentId, legacyKey, leg.get('legKey')),
              ),
            );
            const state = async (changes: Record<string, unknown>) => {
              const batch = firestore.db.batch();
              for (const leg of legs) batch.update(leg.ref, changes);
              await batch.commit();
            };
            try {
              await state({
                status: 'skipped',
                providerMessageId: null,
                result: { reason: 'sleep-window' },
              });
              expect(await morningPushCounts()).toMatchObject({
                saved: 1,
                skipped: 1,
                acknowledged: 0,
              });
              await state({ status: 'failed', result: { reason: 'provider-rejected' } });
              expect(await morningPushCounts()).toMatchObject({ saved: 1, failed: 1, skipped: 0 });
              await state({ status: 'failed', retryable: true, finishedAt: null });
              expect(await morningPushCounts()).toMatchObject({ saved: 1, unknown: 1, skipped: 0 });

              const batch = firestore.db.batch();
              for (const [index, leg] of legs.entries()) {
                const historical = oldRefs[index];
                if (!historical) throw new Error('Missing historical push fixture');
                batch.set(historical, { ...leg.data(), id: historical.id, deliveryKey: legacyKey });
                batch.delete(leg.ref);
              }
              await batch.commit();
              expect(await morningPushCounts()).toMatchObject({
                saved: 1,
                acknowledged: 0,
                unknown: 1,
              });
            } finally {
              const restore = firestore.db.batch();
              for (const leg of legs) restore.set(leg.ref, leg.data());
              for (const hidden of oldRefs) restore.delete(hidden);
              await restore.commit();
            }
          }
          expect(saved).toMatchObject({ id: messageId, conversationId, taskId: mixedTask.id });
          expect(saved.parts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ data: expect.objectContaining({ kind: 'briefing' }) }),
              ...['21', '22'].map((tag) =>
                expect.objectContaining({
                  data: expect.objectContaining({
                    title: expect.stringContaining(`SYN-DELIVERY-${tag}`),
                  }),
                }),
              ),
            ]),
          );

          const ratingRepository = store ? new FirestorePulseCardRatingRepository(store) : null;
          const [firstDelivery, siblingDelivery] = mixedMail;
          if (!firstDelivery || !siblingDelivery)
            throw new Error('Missing ordinary shipment fixtures');
          const firstTarget = {
            agentId,
            conversationId,
            messageId,
            cardId: `delivery-today:${firstDelivery.channelMessageId}`,
          };
          const siblingTarget = {
            ...firstTarget,
            cardId: `delivery-today:${siblingDelivery.channelMessageId}`,
          };
          const feedback = {
            operationId: randomUUID(),
            expectedRevision: 0,
            verdict: 'not_useful',
            reason: 'already_knew',
          } as const;
          if (store && ratingRepository) {
            const issued = [firstTarget.cardId, siblingTarget.cardId];
            const message = store.doc('messages', messageId);
            const original = (await message.get()).data();
            if (!original) throw new Error('Missing two-shipment briefing');
            const receipt = store.doc(
              'proactiveMoments',
              proactiveMomentDocumentId(agentId, firstTarget.cardId),
            );
            expect((await receipt.get()).get('messageId')).toBe(messageId);
            const decoyId = `briefing:${randomUUID()}`;
            const decoy = store.doc('messages', decoyId);
            const firestore = store;
            const reopenShipment = (target: typeof firstTarget) =>
              pulseCardRating(
                new FirestoreApplicationChatPersistence(firestore, agentId),
                new FirestorePulseCardRatingRepository(firestore),
                target,
              );
            const readRatings = firestorePulseCardRatings(store);
            const shipments = async (source?: 'morning-stack') =>
              (
                await readRatings({
                  agentId,
                  since: clock,
                  until: new Date(+clock + 1),
                  limit: 100,
                  source,
                })
              ).filter(({ kind }) => kind === 'delivery-today');
            await checkShipmentReporting(store, agentId, clock, messageId, issued);
            try {
              await decoy.set({ ...original, id: decoyId });
              await receipt.update({ messageId: decoyId });
              await checkShipmentReporting(store, agentId, clock, messageId, issued, [
                siblingTarget.cardId,
              ]);
              expect(await reopenShipment(firstTarget)).toBeNull();
              expect(
                await pulseCardRating(chat, ratingRepository, firstTarget, feedback),
              ).toBeNull();
              expect(
                await dismissPulseCard(chat, ratingRepository, firstTarget, randomUUID()),
              ).toBeNull();
              expect(await shipments()).toEqual([{ kind: 'delivery-today', verdict: null }]);
              await receipt.update({ messageId });
              await message.update({ hiddenAt: clock });
              await checkShipmentReporting(store, agentId, clock, messageId, issued, []);
            } finally {
              await Promise.all([
                receipt.update({ messageId }),
                message.set(original),
                decoy.delete(),
              ]);
            }
            await checkShipmentReporting(store, agentId, clock, messageId, issued);
            expect(saved.parts).toEqual(
              expect.arrayContaining(
                [firstTarget, siblingTarget].map(({ cardId }) =>
                  expect.objectContaining({
                    data: expect.objectContaining({ id: cardId, pulseRatingAvailable: true }),
                  }),
                ),
              ),
            );
            expect(
              await ratingRepository.rating({ ...firstTarget, agentId: randomUUID() }, feedback),
            ).toBeNull();
            const rated = await pulseCardRating(chat, ratingRepository, firstTarget, feedback);
            expect(rated).toMatchObject({
              receipt: { verdict: 'not_useful', revision: 1 },
              feedback: { operationId: feedback.operationId, reason: feedback.reason },
              conflict: false,
            });
            expect(await pulseCardRating(chat, ratingRepository, firstTarget)).toEqual(rated);
            expect(await pulseCardRating(chat, ratingRepository, firstTarget, feedback)).toEqual(
              rated,
            );
            expect(await pulseCardRating(chat, ratingRepository, siblingTarget)).toMatchObject({
              receipt: { revision: 0, verdict: null },
            });
            await expect(firestoreDeliveryNotice(store, firstTarget)).resolves.toMatchObject({
              status: 'active',
              version: 0,
            });
            const operationId = randomUUID();
            const dismissal = await dismissPulseCard(
              chat,
              ratingRepository,
              firstTarget,
              operationId,
            );
            expect(dismissal).toMatchObject({ operationId });
            expect(await reopenShipment(firstTarget)).toEqual({ ...rated, dismissal });
            const firstVote = { kind: 'delivery-today', verdict: 'not_useful' };
            const siblingVote = { kind: 'delivery-today', verdict: 'useful' };
            expect(await shipments('morning-stack')).toEqual([firstVote]);
            try {
              // A copied briefing cannot carry the vote or dismissal from the original message.
              await decoy.set({ ...original, id: decoyId });
              await receipt.update({ messageId: decoyId });
              expect(await reopenShipment(firstTarget)).toBeNull();
              expect(
                await pulseCardRating(chat, ratingRepository, firstTarget, feedback),
              ).toBeNull();
              expect(
                await dismissPulseCard(chat, ratingRepository, firstTarget, operationId),
              ).toBeNull();
              const useful = await pulseCardRating(chat, ratingRepository, siblingTarget, {
                operationId: randomUUID(),
                expectedRevision: 0,
                verdict: 'useful',
              });
              expect(useful).toMatchObject({ receipt: { revision: 1, verdict: 'useful' } });
              expect(await reopenShipment(siblingTarget)).toEqual(useful);
              expect(await shipments()).toEqual([siblingVote]);
              expect(await shipments('morning-stack')).toEqual([siblingVote]);
            } finally {
              await Promise.all([receipt.update({ messageId }), decoy.delete()]);
            }
            expect(await reopenShipment(firstTarget)).toEqual({ ...rated, dismissal });
            const activity = await shipments();
            expect(activity).toHaveLength(2);
            expect(activity).toEqual(
              expect.arrayContaining([{ ...firstVote, dismissed: true }, siblingVote]),
            );
            const preferences = await shipments('morning-stack');
            expect(preferences).toHaveLength(2);
            expect(preferences).toEqual(expect.arrayContaining([firstVote, siblingVote]));
          }

          clock = new Date(clock.getTime() + 60_000);
          for (let index = 0; index <= DEFAULT_CHAT_MESSAGE_LIMIT; index++) {
            await persistence.messages.append({
              conversationId,
              role: 'assistant',
              origin: 'assistant',
              text: `Newer fictional update ${index}`,
              parts: [{ type: 'text', text: `Newer fictional update ${index}` }],
            });
          }
          const lookup = (
            savedMessageTarget: SavedMessageNotificationTarget = briefingTarget,
            id = conversationId,
          ) => getChatConversationView(chat, id, { now: clock, savedMessageTarget });
          const latest = await getChatConversationView(chat, conversationId, { now: clock });
          const anchored = await lookup();
          expect(latest?.messages.some((message) => message.id === messageId)).toBe(false);
          expect(anchored?.messages[0]?.id).toBe(messageId);
          expect(anchored?.notificationMessageId).toBe(messageId);
          expect(anchored?.notificationMessageOutsideWindow).toBe(true);
          expect(anchored?.cursor).toBe(latest?.cursor);
          expect(await lookup()).toEqual(anchored);
          const foreignId = randomUUID();
          expect(await lookup({ ...briefingTarget, agentId: foreignId })).toBeNull();
          expect(await lookup({ ...briefingTarget, messageId: foreignId })).toBeNull();
          if (!store)
            expect(
              await lookup({ ...briefingTarget, messageId: `briefing:${foreignId}` }),
            ).toBeNull();
          const wrongChat = await chat.createConversation(agentId);
          if (wrongChat.id === conversationId)
            throw new Error('Expected an independent owner chat');
          expect(
            await lookup({ ...briefingTarget, conversationId: wrongChat.id }, wrongChat.id),
          ).toBeNull();
          expect(await chat.setMessageHidden(agentId, conversationId, messageId, true)).toBe(true);
          expect(await lookup()).toBeNull();
          if (store)
            expect(await morningPushCounts()).toEqual({
              saved: 0,
              acknowledged: 0,
              skipped: 0,
              failed: 0,
              unknown: 0,
            });
          if (ratingRepository) {
            expect(await pulseCardRating(chat, ratingRepository, firstTarget)).toBeNull();
            expect(
              await ratingRepository.rating(
                { ...firstTarget, conversationId: wrongChat.id },
                feedback,
              ),
            ).toBeNull();
          }
          const briefingEvidence = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
          if (briefingEvidence) {
            writeFileSync(join(briefingEvidence, `${driver}-ordinary-briefing.apns`), payload);
            writeFileSync(
              join(briefingEvidence, `${driver}-ordinary-briefing.json`),
              JSON.stringify({ target: briefingTarget, owner, saved, latest, anchored, wrongChat }),
            );
          }

          // The seven ranked cards do not limit feedback in Other deliveries today.
          const overflowMail = await admitDeliveryMail(
            {
              ...deliveryMail.original,
              date: '2026-12-16',
              receivedAt: '2026-12-16T15:00:00.000Z',
              body: 'Store delivery SYN-DELIVERY-OVERFLOW is scheduled for 2026-12-16.',
            },
            'briefing-delivery-overflow',
          );
          const overflowIds = [`delivery-today:${overflowMail.channelMessageId}`];
          if (store) {
            for (let index = 1; index <= 7; index++) {
              const sibling = await admitDeliveryMail(
                {
                  ...deliveryMail.original,
                  date: '2026-12-16',
                  receivedAt: `2026-12-16T15:0${index}:00.000Z`,
                  body: `Store delivery SYN-OVERFLOW-${index} is scheduled for 2026-12-16.`,
                },
                `briefing-delivery-overflow-${index}`,
              );
              overflowIds.push(`delivery-today:${sibling.channelMessageId}`);
            }
          }
          clock = new Date('2026-12-16T15:45:00.000Z');
          const overflowOccurrences = await runScheduleBatch(scheduler, owner.timezone, {
            now: clock,
          });
          const overflowTasks = await Promise.all(
            overflowOccurrences
              .filter(({ schedule }) => schedule === DAILY_BRIEFING)
              .map(({ taskId }) => persistence.tasks.getTask(taskId)),
          );
          const overflowTask = overflowTasks.find((task) => task?.agentId === agentId);
          if (!overflowTask) throw new Error('Missing overflow briefing occurrence');
          const overflowOptions = { taskId: overflowTask.id, trigger: overflowTask.trigger };
          const beforeOverflow = shipmentPushes.length;
          const overflow = await deliveryBriefing(overflowOptions, true, true);
          expect(overflow).toMatchObject({ delivered: true, pinged: true, morningStackCount: 7 });
          expect(overflow.calendarConflicts).toBeGreaterThan(0);
          if (overflow.outcome?.kind !== 'delivered')
            throw new Error('Missing overflow briefing receipt');
          const overflowParts = await readMessageParts(overflow.outcome.messageId);
          expect(JSON.stringify(overflowParts)).toContain('Other deliveries today');
          expect(JSON.stringify(overflowParts)).toContain('SYN-DELIVERY-OVERFLOW');
          const overflowCardId = `delivery-today:${overflowMail.channelMessageId}`;
          expect(overflowParts).not.toEqual(
            expect.arrayContaining([
              expect.objectContaining({ data: expect.objectContaining({ id: overflowCardId }) }),
            ]),
          );
          expect(JSON.stringify(overflowParts)).toContain(overflowCardId);
          expect(shipmentPushes).toHaveLength(beforeOverflow + 1);
          const overflowBytes = shipmentPushes[beforeOverflow];
          if (!overflowBytes) throw new Error('Missing generated overflow push');
          const overflowPush = JSON.parse(overflowBytes);
          expect(overflowPush).toMatchObject({
            aps: {
              category: 'ASSISTANT_UPDATE',
              alert: { body: expect.stringContaining('calendar conflict') },
            },
            route: 'chat',
            agentId,
            messageId: overflow.outcome.messageId,
            messageKind: 'briefing',
          });
          if (store) {
            const reportingStore = store;
            const publicationId = overflow.outcome.messageId;
            const asOf = new Date(+clock + 1);
            const report = async () => {
              const publications = (
                await firestoreBriefingPublicationEvidence(reportingStore)(agentId, asOf)
              ).publications.filter(({ messageId }) => messageId === publicationId);
              const claims = (
                await firestoreSavedPulseDeliveryClaims(reportingStore)(agentId, asOf)
              ).filter(({ momentKey }) => momentKey === overflowCardId);
              return {
                publications,
                claims,
                costs: proactivePublishingCostsView(claims, publications),
              };
            };
            const verified = await report();
            await checkShipmentReporting(
              reportingStore,
              agentId,
              clock,
              publicationId,
              overflowIds,
            );
            expect(verified.claims.filter(({ hasSavedNotice }) => hasSavedNotice)).toEqual([
              { kind: 'delivery-today', momentKey: overflowCardId, hasSavedNotice: true },
            ]);
            expect(verified.costs.byKind).toContainEqual({
              label: 'Delivery expected today',
              saved: 1,
              shared: 1,
              unknown: 0,
            });
            const shipmentRef = store.doc(
              'proactiveMoments',
              proactiveMomentDocumentId(agentId, overflowCardId),
            );
            try {
              await shipmentRef.update({ messageId: 'briefing:' + randomUUID() });
              const stale = await report();
              await checkShipmentReporting(
                reportingStore,
                agentId,
                clock,
                publicationId,
                [overflowCardId],
                [],
              );
              expect(stale.claims.some(({ hasSavedNotice }) => hasSavedNotice)).toBe(false);
              expect(
                proactivePublishingCostsView(verified.claims, stale.publications).byKind,
              ).toContainEqual({
                label: 'Delivery expected today',
                saved: 1,
                shared: 0,
                unknown: 1,
              });
            } finally {
              await shipmentRef.update({ messageId: publicationId });
            }
          }
          expect(overflowPush.shipmentCardId).toBeUndefined();
          expect(overflowPush.snoozeOperationId).toBeUndefined();
          const overflowOpen = await getChatConversationView(chat, overflowPush.conversationId, {
            now: clock,
            savedMessageTarget: {
              kind: 'briefing',
              agentId,
              conversationId: overflowPush.conversationId,
              messageId: overflow.outcome.messageId,
            },
          });
          expect(overflowOpen).toMatchObject({ notificationMessageId: overflow.outcome.messageId });
          if (store && ratingRepository) {
            expect(overflowParts).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  data: expect.objectContaining({
                    kind: 'briefing',
                    morningSourceRatingIds: expect.arrayContaining(overflowIds),
                  }),
                }),
              ]),
            );
            const overflowTarget = {
              agentId,
              conversationId: overflowPush.conversationId,
              messageId: overflow.outcome.messageId,
              cardId: overflowCardId,
            };
            const choice = { ...feedback, operationId: randomUUID() };
            const rated = await pulseCardRating(chat, ratingRepository, overflowTarget, choice);
            expect(rated).toMatchObject({
              receipt: { verdict: 'not_useful', revision: 1 },
              feedback: { operationId: choice.operationId, reason: choice.reason },
              conflict: false,
            });
            expect(await pulseCardRating(chat, ratingRepository, overflowTarget)).toEqual(rated);
            expect(await firestoreDeliveryNotice(store, overflowTarget)).toBeNull();
            await store.doc('emailIngest', overflowMail.id).update({ authenticated: false });
            expect(
              await pulseCardRating(chat, ratingRepository, overflowTarget, choice),
            ).toBeNull();
            const siblingId = overflowIds.at(-1);
            if (!siblingId || siblingId === overflowCardId)
              throw new Error('Missing sibling shipment');
            const lastTarget = { ...overflowTarget, cardId: siblingId };
            const useful = {
              verdict: 'useful',
              expectedRevision: 0,
              operationId: randomUUID(),
            } as const;
            const saved = await pulseCardRating(chat, ratingRepository, lastTarget, useful);
            expect(saved).toMatchObject({
              receipt: { verdict: 'useful', revision: 1 },
              conflict: false,
            });
            expect(await pulseCardRating(chat, ratingRepository, lastTarget, useful)).toEqual(
              saved,
            );
            expect(await pulseCardRating(chat, ratingRepository, lastTarget)).toEqual(saved);
            expect(await readMessageParts(overflow.outcome.messageId)).toEqual(overflowParts);
          }
          if (briefingEvidence) {
            writeFileSync(
              join(briefingEvidence, `${driver}-overflow-briefing.apns`),
              overflowBytes,
            );
            writeFileSync(
              join(briefingEvidence, `${driver}-overflow-briefing.json`),
              JSON.stringify({ owner, saved: overflow.outcome, open: overflowOpen }),
            );
            if (store) {
              const saved = await store.doc('messages', overflow.outcome.messageId).get();
              writeFileSync(
                join(briefingEvidence, 'firestore-overflow-row.json'),
                serializeFirestoreFixture(decodeRecord(saved.data())),
              );
            }
          }
          expect((await deliveryBriefing(overflowOptions, true, true)).outcome).toEqual(
            overflow.outcome,
          );
          if (store)
            await checkShipmentReporting(store, agentId, clock, overflow.outcome.messageId, [
              overflowCardId,
            ]);
          expect(shipmentPushes).toHaveLength(beforeOverflow + 1);

          // Test receipt histories outside the frozen S08 score, through the ordinary task
          // and owner-chat readback. The Firestore fixture uses the UUID shape preserved by import.
          {
            const day = '2026-12-27';
            const previousDay = '2026-12-26';
            const shipment = (
              reference: string,
              minute: string,
              date = day,
              body = `Store delivery ${reference} is scheduled for ${date}.`,
            ) =>
              admitDeliveryMail(
                {
                  ...deliveryMail.original,
                  date,
                  receivedAt: `${previousDay}T18:${minute}:00.000Z`,
                  body,
                },
                reference,
              );
            const priorImported = await shipment('SYN-PRIOR-IMPORT', '00');
            const priorNative = await shipment('SYN-PRIOR-NATIVE', '01');
            const racing = await shipment('SYN-RACING-RECEIPT', '02');
            const withdrawn = await shipment('SYN-WITHDRAWN-AUTHORITY', '03');
            const oldDate = await shipment('SYN-REVISED-DATE', '04', previousDay);
            const revised = await shipment(
              'SYN-REVISED-DATE',
              '05',
              day,
              `Store delivery SYN-REVISED-DATE was moved from ${previousDay}. The current delivery date is ${day}.`,
            );
            const key = ({ channelMessageId }: { channelMessageId: string }) =>
              `delivery-today:${channelMessageId}`;
            const seedReceipt = async (
              momentKey: string,
              imported: boolean,
              deliveredAt = clock,
            ) => {
              const id =
                store && !imported ? proactiveMomentDocumentId(agentId, momentKey) : randomUUID();
              const row = {
                id,
                agentId,
                momentKey,
                kind: 'delivery-today',
                deliveredAt,
                summary: 'Delivery expected today',
                pinged: false,
              };
              if (store) await store.doc('proactiveMoments', id).create(encodeRecord(row));
              else await db.insert(proactiveMoments).values(row);
              return id;
            };
            await seedReceipt(key(oldDate), true, new Date(`${previousDay}T19:00:00.000Z`));
            clock = new Date(`${day}T15:44:00.000Z`);
            const importedId = await seedReceipt(key(priorImported), true);
            const nativeId = await seedReceipt(key(priorNative), false);
            expect(key(oldDate)).not.toBe(key(revised));
            if (store) {
              expect(importedId).not.toBe(proactiveMomentDocumentId(agentId, key(priorImported)));
              expect(nativeId).toBe(proactiveMomentDocumentId(agentId, key(priorNative)));
            }

            clock = new Date(`${day}T15:45:00.000Z`);
            const occurrences = await runScheduleBatch(scheduler, owner.timezone, { now: clock });
            const tasks = await Promise.all(
              occurrences
                .filter(({ schedule }) => schedule === DAILY_BRIEFING)
                .map(({ taskId }) => persistence.tasks.getTask(taskId)),
            );
            const task = tasks.find((candidate) => candidate?.agentId === agentId);
            if (!task) throw new Error('Missing mixed morning task');

            const appointment = 'Fictional civic center appointment';
            const draft = vi.fn(async (_role: string, { prompt }: { prompt: string }) => {
              // A receipt imported after discovery must still stop publication of that
              // shipment. Withdraw the admitted authority on an unrelated candidate.
              await seedReceipt(key(racing), true);
              if (store)
                await store.doc('emailIngest', withdrawn.id).update({ authenticated: false });
              else
                await db
                  .update(emailIngest)
                  .set({ authenticated: false })
                  .where(eq(emailIngest.id, withdrawn.id));
              const choices = JSON.parse(prompt) as string[];
              return {
                ok: true,
                object: { lead: choices.find((choice) => choice.includes('SYN-RACING-RECEIPT')) },
              };
            });
            const publish = () =>
              runBriefing(
                {
                  db,
                  persistence,
                  router: { object: draft } as unknown as Parameters<
                    typeof runBriefing
                  >[0]['router'],
                  notifyOwner: notifyBriefing,
                  calendarReader: async () => ({
                    complete: true,
                    events: [
                      {
                        calendar: 'Fictional calendar',
                        calendarId: 'fictional-calendar',
                        eventId: 'shipment-ledger-independent-calendar',
                        summary: appointment,
                        status: 'confirmed',
                        location: 'Fictional civic center',
                        organizer: 'appointments@fictional-venue.example',
                        start: new Date(+clock + 2 * 3600_000).toISOString(),
                        end: new Date(+clock + 3 * 3600_000).toISOString(),
                        allDay: false,
                        blocksTime: true,
                        calendarPurpose: 'commitments',
                      },
                    ],
                  }),
                },
                { agentId, now: clock, taskId: task.id, trigger: task.trigger },
              );
            const pushesBefore = shipmentPushes.length;
            const noticesBefore = await countOwnerNotices();
            const result = await publish();
            const prompt = draft.mock.calls[0]?.[1].prompt;
            expect(prompt).toContain(appointment);
            expect(prompt).toContain('SYN-REVISED-DATE');
            expect(prompt).toContain('SYN-RACING-RECEIPT');
            expect(prompt).toContain('SYN-WITHDRAWN-AUTHORITY');
            expect(prompt).not.toMatch(/SYN-PRIOR-(IMPORT|NATIVE)/);
            expect(result).toMatchObject({
              outcome: { kind: 'delivered' },
              morningStackCount: 2,
              pinged: true,
            });
            if (result.outcome?.kind !== 'delivered') throw new Error('Missing mixed briefing');
            const { messageId } = result.outcome;
            // Only the native and imported receipts existed at selection. The racing
            // receipt and withdrawn mail both lost eligibility at publication.
            expect(
              result.morningStackActivity?.filter(({ kind }) => kind === 'delivery-today'),
            ).toEqual([
              {
                kind: 'delivery-today',
                produced: 5,
                priorReceiptHeld: 2,
                publicationHeld: 2,
                capacityHeld: 0,
                scoreHeld: 0,
              },
            ]);
            const savedActivity = savedMorningStackActivity(
              await readMessageParts(messageId),
              task.id,
            );
            expect(savedActivity).toStrictEqual(result.morningStackActivity);
            const conversationId = store
              ? (await store.doc('messages', messageId).get()).get('conversationId')
              : (await db.select().from(messages).where(eq(messages.id, messageId)))[0]
                  ?.conversationId;
            if (typeof conversationId !== 'string') throw new Error('Missing saved conversation');
            const reopen = async () =>
              (await getChatConversationView(chat, conversationId, { now: clock }))?.messages.find(
                ({ id }) => id === messageId,
              );
            const saved = await reopen();
            if (!saved) throw new Error('Missing owner-chat readback');
            expect(saved.parts).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  data: expect.objectContaining({
                    kind: 'briefing',
                    lead: appointment,
                    morningStackCount: 2,
                  }),
                }),
                expect.objectContaining({
                  data: expect.objectContaining({ kind: 'proactive-alert', title: appointment }),
                }),
                expect.objectContaining({
                  data: expect.objectContaining({
                    kind: 'proactive-alert',
                    id: key(revised),
                    details: expect.arrayContaining([{ label: 'Delivery date', value: day }]),
                  }),
                }),
              ]),
            );
            expect(JSON.stringify(saved)).not.toMatch(
              /SYN-PRIOR-(IMPORT|NATIVE)|SYN-RACING-RECEIPT|SYN-WITHDRAWN-AUTHORITY/,
            );
            const rows = await deliveryMoments();
            for (const seen of [priorImported, priorNative, racing, oldDate, revised])
              expect(rows.filter(({ momentKey }) => momentKey === key(seen))).toHaveLength(1);
            expect(rows.some(({ momentKey }) => momentKey === key(withdrawn))).toBe(false);
            expect(shipmentPushes).toHaveLength(pushesBefore + 1);
            expect(notifyOwner).toHaveBeenLastCalledWith(
              expect.objectContaining({
                shipmentTarget: { agentId, messageId, cardId: key(revised) },
              }),
            );
            const replayed = await publish();
            expect(replayed).toMatchObject({
              outcome: { kind: 'delivered', messageId },
              morningStackCount: 2,
              pinged: false,
            });
            expect(replayed.morningStackActivity).toStrictEqual(savedActivity);
            expect(await reopen()).toEqual(saved);
            expect(await countOwnerNotices()).toBe(noticesBefore + 1);
            expect(shipmentPushes).toHaveLength(pushesBefore + 1);
            expect(draft).toHaveBeenCalledOnce();

            // A separate check of the same morning has no new shipments. The
            // revised delivery and the racing receipt are now prior occurrences.
            const repeatOnly = (
              await persistence.tasks.createTask({
                agentId,
                type: 'scheduled',
                trust: 'assistant',
                trigger: task.trigger,
              })
            ).task;
            const quiet = await deliveryBriefing({
              taskId: repeatOnly.id,
              trigger: repeatOnly.trigger,
            });
            expect(quiet.outcome).toEqual({ kind: 'quiet' });
            expect(quiet.morningStackCount).toBe(0);
            expect(quiet.morningStackActivity).toStrictEqual([
              {
                kind: 'delivery-today',
                produced: 4,
                priorReceiptHeld: 4,
                capacityHeld: 0,
                scoreHeld: 0,
              },
            ]);
            expect(await deliveryMoments()).toEqual(rows);
            expect(await countOwnerNotices()).toBe(noticesBefore + 1);
            expect(shipmentPushes).toHaveLength(pushesBefore + 1);
          }

          const scored = scores();
          expect(scored.filter(({ passed, id }) => !passed && id !== billLeadCase)).toEqual([]);
          expect(scoreReplayKinds(scored.filter(({ id }) => id === cancellationId))).toMatchObject([
            {
              kind: 'calendar-cancelled',
              expected: 1,
              delivered: 1,
              matched: 1,
              recall: 1,
              precision: 1,
              expectations: [{ earliestMinutes: 0, latestMinutes: 20, credit: 1 }],
              observedTiming: [{ elapsedMinutes: 19 }],
            },
          ]);
          const paid = scored.filter(({ id }) => id === billId);
          expect(scoreReplayKinds(paid)).toEqual([]);
          expect(paid).toMatchObject([
            {
              sourceEvidence: {
                beforePayment: 'due',
                afterWrongReceipt: 'due',
                afterPayment: 'paid',
                exactReceipt: true,
              },
              quietViolations: 0,
              quietChecks: [
                'paid pulse',
                'out-of-order paid pulse',
                'paid morning briefing',
                'payment wins admission race',
              ].map((tick) => ({ tick, observations: 1, violations: 0 })),
            },
          ]);
          // Confirm the anniversary before the renewal control adds a second synthetic owner.
          clock = new Date(anniversaryCalendar.now);
          const noticesBeforeAnniversary = await countOwnerNotices();
          const pushesBeforeAnniversary = notifyOwner.mock.calls.length;
          const momentsBeforeAnniversary = (await readLedger()).length;
          evidence[replayCases.anniversary.id] = {
            ...(await replayAnniversary(db, store, agentId, clock)),
            newMomentCount: (await readLedger()).length - momentsBeforeAnniversary,
          };
          ticks.set(replayCases.anniversary.id, [
            {
              name: anniversaryCheck,
              elapsedMinutes: 0,
              candidates: null,
              selected: null,
              reason: 'data check only',
              moments: [],
              ownerNotices: (await countOwnerNotices()) - noticesBeforeAnniversary,
              pushSinkCalls: notifyOwner.mock.calls.length - pushesBeforeAnniversary,
              pushAcknowledged: false,
            },
          ]);

          clock = new Date('2026-12-02T13:00:00Z');
          const renewalIssuer = 'subscriptions@example.test';
          known.set(renewalIssuer, 'known');
          const admitRenewal = async (body: string) => {
            const id = randomUUID();
            fixtureMail.set(id, {
              threadId: `renewal-${id}`,
              from: renewalIssuer,
              subject: 'Subscription update',
              body,
              at: clock,
            });
            expect(await acceptMail(id)).toBe('triaged');
            const row = await readIngest(`gmail:${id}`);
            expect(emailIngestReadable(row)).toBe(true);
            expect(row).toMatchObject({
              authenticated: true,
              ingestMode: 'direct',
              fromEmail: renewalIssuer,
              admittedSourceKind: 'message',
              billEvidence: null,
            });
            if (!row.admittedSourceId) throw new Error('Missing renewal source');
            return { id, sourceId: row.admittedSourceId };
          };

          const subscriptionLine = 'Subscription ID: SYN-DOMAIN-01.';
          const statementLine = 'Statement dated Dec 1, 2026.';
          const effectiveLine = 'The new price takes effect on\n1 January 2027.';
          const renewalLine = 'Your subscription will renew on January 15, 2027.';
          const changeLine =
            'Your annual renewal price will increase\nfrom USD 12.00 to USD 15.00.';
          const changeBody = [
            `${subscriptionLine} ${statementLine}`,
            effectiveLine,
            renewalLine,
            changeLine,
          ].join('\n');
          const changedPrice = await admitRenewal(changeBody);
          expect(await acceptMail(changedPrice.id)).toBe('skipped');
          const currentFixture = fixtureMail.get(changedPrice.id);
          if (!currentFixture) throw new Error('Missing renewal mail fixture');
          const changedBody = changeBody.replace('15.00', '95.00');
          fixtureMail.set(changedPrice.id, { ...currentFixture, body: changedBody });
          expect(await acceptMail(changedPrice.id)).toBe('skipped');
          const renewalIngest = await readIngest(`gmail:${changedPrice.id}`);
          expect(renewalIngest.admittedSourceId).toBe(changedPrice.sourceId);
          expect(
            prepareRenewalSignal(renewalIngest, changedBody, changedPrice.sourceId),
          ).toBeNull();

          const plainReference = 'Subscription reference: SYN-STORAGE-02';
          const plainDate = 'Next renewal: 2027-01-16';
          const plainRenewal = await admitRenewal(`${plainReference}\n${plainDate}`);
          await admitRenewal(
            'Subscription ID: SYN-STATEMENT-03.\nStatement date: 2026-12-01.\nBalance: USD 38.00.',
          );
          await admitRenewal(`Subscription ID: SYN-QUOTED-04.\n> ${renewalLine}`);
          await admitRenewal(
            'Subscription ID: SYN-CONFLICT-05.\nRenewal date: 2027-01-15.\nYour subscription renews on 2027-01-16.',
          );
          const incomparable = await admitRenewal(
            'Subscription ID: SYN-PRICE-06.\nRenewal date: 2027-01-17.\nPrice changes from USD 9.00 to USD 10.50.',
          );

          const onlyPrice = await admitRenewal(
            'Subscription ID: SYN-RATE-07.\nYour subscription renews on 18 Jan 2027.\nAnnual renewal price: US$18.00.',
          );

          // A fresh producer only knows the owner and the requested renewal window.
          const renewalReader = store
            ? createFirestoreSignalRepository(store)
            : createPostgresSignalRepository(db);
          const renewalScope = { agentId, kind: 'renewal' as const, asOf: clock };
          const renewalWindow = {
            from: new Date('2027-01-15T00:00:00Z'),
            to: new Date('2027-01-16T00:00:00Z'),
          };
          const changed = await renewalReader.list({ ...renewalScope, ...renewalWindow });
          expect(changed).toHaveLength(1);
          const [firstRenewal] = changed;
          if (firstRenewal?.kind !== 'renewal') throw new Error('Missing typed renewal');
          expect(firstRenewal).toMatchObject({
            agentId,
            subjectPersonIds: [agentId],
            kind: 'renewal',
            issuer: renewalIssuer,
            subscriptionReference: 'SYN-DOMAIN-01',
            statementDate: '2026-12-01',
            effectiveDate: '2027-01-01',
            renewalDate: '2027-01-15',
            at: renewalWindow.from.toISOString(),
            previousAmountMinor: 1200,
            newAmountMinor: 1500,
            amountChangeMinor: 300,
            currency: 'USD',
            cadence: 'year',
            sourceRefs: [{ kind: 'email', id: changedPrice.sourceId }],
            evidence: {
              subscriptionReference: subscriptionLine,
              statementDate: statementLine,
              effectiveDate: effectiveLine,
              renewalDate: renewalLine,
              priceChange: changeLine,
              renewalPrice: null,
              cadence: changeLine,
            },
          });
          const savedRenewalSource = store
            ? (await store.doc('messages', firstRenewal.sourceRefs[0].id).get()).data()
            : (
                await db
                  .select()
                  .from(messages)
                  .where(eq(messages.id, firstRenewal.sourceRefs[0].id))
              )[0];
          expect(savedRenewalSource).toMatchObject({
            channelMessageId: `gmail:${changedPrice.id}`,
            parts: [{ type: 'text', text: changeBody }],
          });
          expect(
            await renewalReader.list({
              ...renewalScope,
              from: new Date('2026-12-01T00:00:00Z'),
              to: new Date('2026-12-02T00:00:00Z'),
            }),
          ).toEqual([]);
          expect(await renewalReader.list(renewalScope)).toMatchObject([
            { id: firstRenewal.id },
            {
              subscriptionReference: 'SYN-STORAGE-02',
              sourceRefs: [{ kind: 'email', id: plainRenewal.sourceId }],
              renewalDate: '2027-01-16',
              statementDate: null,
              effectiveDate: null,
              previousAmountMinor: null,
              newAmountMinor: null,
              amountChangeMinor: null,
              currency: null,
              cadence: null,
              evidence: {
                subscriptionReference: plainReference,
                renewalDate: plainDate,
                statementDate: null,
                effectiveDate: null,
                priceChange: null,
                renewalPrice: null,
                cadence: null,
              },
            },
            {
              subscriptionReference: 'SYN-PRICE-06',
              sourceRefs: [{ kind: 'email', id: incomparable.sourceId }],
              renewalDate: '2027-01-17',
              previousAmountMinor: 900,
              newAmountMinor: 1050,
              amountChangeMinor: null,
              currency: 'USD',
              cadence: null,
            },
            {
              subscriptionReference: 'SYN-RATE-07',
              sourceRefs: [{ kind: 'email', id: onlyPrice.sourceId }],
              renewalDate: '2027-01-18',
              previousAmountMinor: null,
              newAmountMinor: 1800,
              amountChangeMinor: null,
              currency: 'USD',
              cadence: 'year',
              evidence: { renewalPrice: 'Annual renewal price: US$18.00.' },
            },
          ]);
          const otherOwnerId = randomUUID();
          const otherOwner = {
            ...owner,
            id: otherOwnerId,
            email: `other-renewal-owner-${otherOwnerId}@example.test`,
            workspacePrefix: `replay/${otherOwnerId}`,
          };
          const sourceConversation = savedRenewalSource?.conversationId;
          if (typeof sourceConversation !== 'string')
            throw new Error('Missing source conversation');
          const sourceRead = (id: string) =>
            store
              ? readFirestoreRenewalSource(store, id, changedPrice.sourceId)
              : readPostgresRenewalSource(db, id, changedPrice.sourceId);
          expect(await sourceRead(agentId)).toEqual({
            agentId,
            id: changedPrice.sourceId,
            issuer: renewalIssuer,
            providerMessageId: changedPrice.id,
          });
          if (store) await store.doc('agents', otherOwner.id).set(encodeRecord(otherOwner));
          else await db.insert(agents).values(otherOwner);
          try {
            expect(await renewalReader.list({ ...renewalScope, agentId: otherOwner.id })).toEqual(
              [],
            );
            expect(await renewalReader.get(otherOwner.id, firstRenewal.id)).toBeNull();
            expect(await sourceRead(otherOwner.id)).toBeNull();
          } finally {
            // The subsequent weekly publisher requires a single configured owner.
            if (store) await store.doc('agents', otherOwner.id).delete();
            else await db.delete(agents).where(eq(agents.id, otherOwner.id));
          }
          // Simulate a trust correction on the canonical ingest, retaining the historical fact.
          if (store) {
            await store.doc('emailIngest', renewalIngest.id).update({ authenticated: false });
          } else {
            await db
              .update(emailIngest)
              .set({ authenticated: false })
              .where(eq(emailIngest.id, renewalIngest.id));
          }
          expect(await sourceRead(agentId)).toBeNull();
          expect(await renewalReader.get(agentId, firstRenewal.id)).toEqual(firstRenewal);
          {
            const spec = vehicleReplay;
            const caseId = replayCases.vehicleService.id;
            known.set(spec.from, 'known');
            // Exercise the same opt-in at mail admission and Weekly Review.
            const serviceConfig = {
              ...deps.config,
              PROACTIVE_VEHICLE_SERVICE_PREVIEW_ENABLED: true,
              PERSISTENCE_DRIVER: driver,
              FIRESTORE_AGENT_ID: agentId,
            };
            const readServiceScore = async () => ({
              ok: true,
              object: {
                category: 'transactional',
                actionable: false,
                importance: 3,
                dates: [],
                reason: 'Synthetic dealer notice',
              },
            });
            const serviceDeps = {
              ...deps,
              config: serviceConfig,
              router: { object: readServiceScore } as unknown as EmailSyncDeps['router'],
            };
            const ingestService = async (
              cycle: string,
              status: 'due' | 'booked' | 'missed' | 'rebooked',
              revision: number,
              at: string,
              options: { link?: string; booking?: string; appointment?: string } = {},
            ) => {
              const id = randomUUID();
              const threadId = `synthetic-vehicle-${cycle}`;
              const body = [
                `Vehicle service: ${spec.vehicle}; Vehicle: ${spec.vehicleRef}; Cycle: ${cycle}; Revision: ${revision}; Status: ${status}.`,
                status === 'due'
                  ? ''
                  : `Service appointment: ${options.booking ?? spec.booking} at ${options.appointment ?? spec.appointmentAt}.`,
                ...(options.link ? [`Dealer booking link: ${options.link}`] : []),
              ]
                .filter(Boolean)
                .join('\n');
              clock = new Date(at);
              fixtureMail.set(id, {
                threadId,
                from: spec.from,
                subject: 'Synthetic dealer service update',
                body,
                at: clock,
              });
              threadHeads.set(threadId, id);
              expect(await processMessage(serviceDeps, agentId, owner.email, known, id)).toBe(
                'triaged',
              );
              const admitted = await readIngest(`gmail:${id}`);
              if (!admitted.admittedSourceId) throw new Error('Missing admitted dealer mail');
              expect(admitted.authenticated).toBe(true);
              expect(emailIngestReadable(admitted)).toBe(true);
              const [part] = await readMessageParts(admitted.admittedSourceId);
              expect(part).toEqual({ type: 'text', text: body });
              return admitted;
            };
            for (let day = 11; day <= 16; day++) {
              await ingestService(spec.cycle, 'due', 1, `2026-12-${day}T17:00:00Z`, {
                link: spec.link,
              });
            }
            const confirmed = await ingestService(spec.cycle, 'booked', 2, '2026-12-17T17:00:00Z');
            const missed = await ingestService(spec.cycle, 'missed', 3, '2026-12-18T20:00:00Z');
            await ingestService(spec.cycle, 'rebooked', 2, '2026-12-19T10:00:00Z');

            // Each quiet cycle would compete for the same saved review if its guard failed.
            await ingestService('AMBIGUOUS', 'due', 1, '2026-12-18T16:00:00Z', {
              link: `${spec.link}
Dealer booking link: https://dealer.example.test/other/book`,
            });
            await ingestService('UNRELATED-LINK', 'due', 1, '2026-12-18T16:01:00Z', {
              link: 'https://unrelated.example.test/book',
            });
            const withdrawn = await ingestService('WITHDRAWN', 'due', 1, '2026-12-18T16:02:00Z', {
              link: spec.link,
            });
            const withdrawalId = withdrawn.admittedSourceId;
            if (!withdrawalId) throw new Error('Missing withdrawn fixture source');
            if (store) await store.doc('messages', withdrawalId).delete();
            else await db.delete(messages).where(eq(messages.id, withdrawalId));
            await ingestService('PAST-ONLY', 'booked', 1, '2026-12-17T16:03:00Z', {
              link: spec.link,
            });
            await ingestService('WRONG-APPOINTMENT', 'booked', 1, '2026-12-17T16:05:00Z', {
              link: spec.link,
            });
            await ingestService('WRONG-APPOINTMENT', 'missed', 2, '2026-12-18T20:03:00Z', {
              booking: 'WRONG-REF',
            });
            await ingestService('REBOOKED', 'booked', 1, '2026-12-17T16:06:00Z', {
              link: spec.link,
            });
            await ingestService('REBOOKED', 'missed', 2, '2026-12-18T21:00:00Z');
            await ingestService('REBOOKED', 'rebooked', 3, '2026-12-19T16:09:00Z', {
              booking: 'REBOOKED-REF',
              appointment: '2026-12-30T18:00:00Z',
            });

            const weeklyAt = new Date(spec.weeklyAt);
            if (store)
              await ensureWeeklyReviewSchedule(store, agentId, new Date(+weeklyAt - 60_000));
            else
              await db.insert(schedules).values({
                ...WEEKLY_REVIEW_SCHEDULE,
                agentId,
                seedTemplateKey: WEEKLY_REVIEW_TEMPLATE_KEY,
                nextRunAt: weeklyAt,
              });
            const scheduleRepository = store
              ? new FirestoreScheduleRepository(store)
              : createPostgresScheduleRepository(db);
            const weeklyDeps = {
              config: serviceConfig,
              db,
              firestoreStore: store,
            };
            const weeklyTask = async (at: Date) => {
              clock = at;
              const fired = await runDueSchedules(scheduleRepository, owner.timezone, {
                now: clock,
                isJobEnabled: (job) => job === 'weekly-review.compose',
              });
              for (const event of fired) {
                if (event.schedule !== 'weekly-review') continue;
                const task = await persistence.executionContext.getTask(agentId, event.taskId);
                if (task) return task;
              }
              throw new Error('Weekly scheduler did not create the owner task');
            };
            const readWeekly = async () => {
              const key = `weekly-review-v1:${agentId}`;
              const cursor = store
                ? (await store.doc('maintenanceCursors', key).get()).get('cursor')
                : (
                    await db
                      .select()
                      .from(maintenanceCursors)
                      .where(eq(maintenanceCursors.name, key))
                  )[0]?.cursor;
              return typeof cursor === 'string'
                ? (JSON.parse(cursor) as { messageId: string | null })
                : null;
            };
            const task = await weeklyTask(weeklyAt);
            const expectedKey = `vehicle-service:${createHash('sha256')
              .update(JSON.stringify([agentId, spec.from, spec.vehicleRef, spec.cycle]))
              .digest('hex')}`;
            const runWeekly = (input: typeof task) =>
              weeklyReviewJob(
                weeklyDeps,
                input,
                () => clock,
                async () => ({ complete: true, events: [] }),
              );
            const before = await countOwnerNotices();
            const pushes = notifyOwner.mock.calls.length;
            const result = await runWeekly(task);
            const decision = await readWeekly();
            const cards = decision?.messageId ? await readMessageParts(decision.messageId) : [];
            const status = cards.flatMap((part) => {
              const data = (part as { data?: Parameters<typeof replayCardGrounded>[1] }).data;
              return data?.kind === 'status' ? [data] : [];
            });
            const recorded = (await readLedger()).filter(({ kind }) => kind === 'vehicle-service');
            const items = status.map((card) => {
              const receipt = recorded.find(({ momentKey }) => momentKey === card.id);
              return {
                kind: 'vehicle-service',
                exactSource: card.id === expectedKey && !!missed.admittedSourceId,
                elapsedMinutes: (+new Date(receipt?.deliveredAt ?? weeklyAt) - +weeklyAt) / 60_000,
                durableCard: !!decision?.messageId,
                groundedCard: replayCardGrounded(caseId, card, 'Sunday service review'),
              };
            });
            const initial = await countOwnerNotices();
            const repeated = await runWeekly(task);
            const afterRepeat = await countOwnerNotices();
            const nextTask = await weeklyTask(new Date('2026-12-28T02:00:00.000Z'));
            const next = await runWeekly(nextTask);
            const followup = await readWeekly();
            const quiet = (name: string, count: number): ReplayTick => ({
              name,
              elapsedMinutes: 0,
              candidates: null,
              selected: null,
              reason: 'already recorded',
              moments: [],
              ownerNotices: count,
              pushSinkCalls: 0,
              pushAcknowledged: false,
            });
            ticks.set(caseId, [
              {
                name: 'Sunday service review',
                elapsedMinutes: 0,
                candidates: null,
                selected: items.length ? 'vehicle-service' : null,
                reason: null,
                moments: [],
                briefing: {
                  outcome: decision?.messageId ? 'delivered' : 'quiet',
                  mailScanned: 0,
                  cards: items,
                },
                ownerNotices: initial - before,
                pushSinkCalls: notifyOwner.mock.calls.length - pushes,
                pushAcknowledged: false,
              },
              quiet('same Sunday occurrence', afterRepeat - initial),
              quiet('following Sunday', (await countOwnerNotices()) - afterRepeat),
            ]);
            evidence[caseId] = {
              reminders: 6,
              confirmedBooking: Boolean(confirmed.admittedSourceId),
              explicitMissedStatus: Boolean(missed.admittedSourceId),
              linkReadBack: items.some(({ groundedCard }) => groundedCard),
              bookingSource: confirmed.admittedSourceId,
              missedSource: missed.admittedSourceId,
              weekly: JSON.stringify({
                task: task.externalEventId,
                result,
                decision,
                cards,
                recorded,
              }),
              repeat: JSON.stringify({ repeated, next, followup }),
            };
          }
        } finally {
          try {
            writeReplayEvidence(driver, scores());
          } finally {
            if (store) await disposeStore(store);
            else await closeSql?.();
          }
        }
      },
      90_000,
    );
  }
});
