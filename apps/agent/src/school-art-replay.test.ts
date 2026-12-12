import { randomUUID } from 'node:crypto';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { executeTask, runDueSchedules } from '@assistant/core';
import {
  agents,
  assertPostgresInstallationOwner,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  emailIngest,
  maintenanceCursors,
  messages,
  readPostgresSavedBriefing,
  schedules,
  setPostgresSchoolDeadlinePreference,
  signals,
  tasks,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
  readFirestoreSavedBriefing,
  setFirestoreSchoolDeadlinePreference,
} from '@assistant/firestore';
import { calendarModule } from '@assistant/modules';
import {
  briefingCursorName,
  DAILY_BRIEFING,
  emailIngestReadable,
  notificationLeg,
  parseSignal,
  type Records,
  readBriefingWatchdogRecord,
  scheduledBriefingIdentity,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { decodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { buildDeps, composeFirestoreAgent } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { schoolArtReplay, schoolArtReplayCase } from './proactive-replay-cases.js';
import { type ReplayTick, scoreReplayCase, writeReplayEvidence } from './proactive-replay-score.js';

const zone = 'America/Los_Angeles';
const sender = 'newsletter@school.example.test';
const ownerEmail = 'replay-owner@example.test';
const embedding = {
  provider: 'openai',
  model: 'text-embedding-3-small',
  dimensions: 1536,
  revision: '1',
};
const observer = { key: 'google.direct-email-routing', version: 1, workClass: 'idempotent_db' };
const scheduledAt = schoolArtReplay.at;

type BriefingItem = { title: string; detail?: string; meta?: string };
function briefingItems(parts: unknown) {
  if (!Array.isArray(parts)) return [];
  return (
    parts as Array<{
      type: string;
      data?: {
        kind?: string;
        id?: string;
        title?: string;
        summary?: string;
        date?: string;
        precision?: string;
        source?: unknown;
        sections?: Array<{ items?: BriefingItem[] }>;
      };
    }>
  ).flatMap<BriefingItem>(({ type, data }) => {
    if (type !== 'data-card' || !data) return [];
    if (data.kind === 'briefing') return (data.sections ?? []).flatMap(({ items }) => items ?? []);
    if (
      data.kind === 'proactive-alert' &&
      data.id?.startsWith('school-form-deadline:') &&
      data.title
    ) {
      const { title, summary: detail, date, precision, source } = data;
      return [{ title, detail, date, precision, source }];
    }
    return [];
  });
}

function observation(name: string): ReplayTick {
  return {
    name,
    elapsedMinutes: 0,
    candidates: null,
    selected: null,
    reason: null,
    moments: [],
    ownerNotices: 0,
    pushSinkCalls: 0,
    pushAcknowledged: false,
  };
}

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `replays the admitted art order cutoff through the T−2 briefing on ${driver}`,
    async () => {
      let now = new Date(schoolArtReplay.receivedAt);
      const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const store = driver === 'firestore' ? emulatorStore(() => now) : null;
      try {
        vi.stubEnv('ASSISTANT_MODULES', 'calendar');
        vi.stubEnv('GOOGLE_HOUSEHOLD_CONSENT_PREVIEW_ENABLED', 'false');
        resetConfigForTest();
        const ownerId = sql ? await assertPostgresInstallationOwner(sql.db) : randomUUID();
        if (sql) {
          await sql.db
            .update(agents)
            .set({ name: 'Synthetic owner', email: ownerEmail, timezone: zone });
          await sql.db.update(schedules).set({ enabled: false });
        }
        if (store)
          await store.doc('agents', ownerId).set({
            id: ownerId,
            name: 'Synthetic owner',
            email: ownerEmail,
            timezone: zone,
            createdAt: now,
            updatedAt: now,
          });
        const agent = store
          ? composeFirestoreAgent(
              loadConfig({
                ...process.env,
                PERSISTENCE_DRIVER: 'firestore',
                ASSISTANT_WORKSPACE_ID: store.installationId,
                FIRESTORE_AGENT_ID: ownerId,
                FIRESTORE_EMBEDDING_SPACE: JSON.stringify(embedding),
                GCP_PROJECT: 'demo-assistant-test',
                QUEUE_DRIVER: 'local',
              }),
            )
          : buildDeps();
        const persistence = sql
          ? {
              ...createPostgresExecutionPersistence(sql.db),
              emailSync: createPostgresEmailSyncRepository(sql.db, ownerId),
            }
          : store && createFirestoreExecutionPersistence(store, ownerId, embedding);
        const repo = sql
          ? createPostgresScheduleRepository(sql.db)
          : store && new FirestoreScheduleRepository(store);
        const chat = sql
          ? createPostgresApplicationChatPersistence(sql.db)
          : store && new FirestoreApplicationChatPersistence(store, ownerId);
        if (!persistence?.emailSync || !repo || !chat) throw new Error('Missing replay stores');
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(now);

        const newsletter = [
          {
            id: 'active',
            from: sender,
            subject: 'December school arts newsletter',
            body: [schoolArtReplay.announcement, schoolArtReplay.deadlineSentence].join('\n'),
          },
          {
            id: 'quoted',
            from: sender,
            subject: 'Archive of the school arts updates',
            body: [
              schoolArtReplay.announcement,
              '> Please submit the quoted art order form by 2026-12-10.',
            ].join('\n'),
          },
          {
            id: 'untrusted',
            from: 'arts-office@unlisted.example.test',
            subject: 'School arts bulletin copy',
            body: [
              schoolArtReplay.announcement,
              'Please submit the lookalike art order form by 2026-12-10.',
            ].join('\n'),
          },
        ].map((item) => ({ ...item, id: `fixture-school-${item.id}-${randomUUID()}` }));
        const inbound = vi.fn(async (url: string) => {
          const source = newsletter.find(({ id }) =>
            new URL(url).pathname.endsWith(`/messages/${id}`),
          );
          if (!source) throw new Error('Unexpected synthetic inbox request');
          return {
            id: source.id,
            threadId: `thread-${source.id}`,
            internalDate: String(+new Date(schoolArtReplay.receivedAt)),
            labelIds: ['INBOX', 'UNREAD'],
            payload: {
              mimeType: 'text/plain',
              headers: [
                { name: 'From', value: `Fixture School Arts <${source.from}>` },
                { name: 'Subject', value: source.subject },
                { name: 'Message-ID', value: `<${source.id}@example.test>` },
                {
                  name: 'Authentication-Results',
                  value: `mx.google.com; dkim=pass header.d=${source.from.split('@')[1]}`,
                },
              ],
              body: { data: Buffer.from(source.body).toString('base64url') },
            },
          };
        });
        const arrivals = vi.fn(async () => notificationLeg('phone', 'delivered'));
        // The classifier supplies a generic highlight only. C2 must derive the
        // actual date and evidence from the authenticated sender line.
        const admission = {
          config: {
            ...agent.config,
            EMAIL_INGEST_MODE: 'direct',
            GMAIL_SYNC_ENABLED: 'true',
            SCHOOL_FORM_ISSUERS: [sender],
            ASSISTANT_MODULES: ['google'],
          },
          persistence,
          googleClient: { configured: () => true, api: inbound },
          durableEmailObservers: [{ identity: observer }],
          operationalReady: async () => true,
          notifyOwner: arrivals,
          router: {
            object: async (_role: string, input: { system?: string; prompt?: string }) => {
              if (input.system?.startsWith('Classify whether this email is automated'))
                return { ok: true, object: { automated: false } };
              const actionable =
                input.prompt?.includes('Subject: December school arts newsletter') ?? false;
              return {
                ok: true,
                object: {
                  category: 'other',
                  importance: actionable ? 4 : 3,
                  actionable,
                  dates: [],
                  reason: 'Fixture generic school newsletter score',
                },
              };
            },
          },
        } as unknown as EmailSyncDeps;
        const known = new Map([[sender, 'known' as const]]);
        const sync = persistence.emailSync;
        const readSource = async (id: string) => {
          const key = `gmail:${id}`;
          const pointer = await sync.ingestRecord(key);
          if (!pointer) throw new Error('Missing direct admission');
          const row = sql
            ? (await sql.db.select().from(emailIngest).where(eq(emailIngest.id, pointer.id)))[0]
            : store &&
              decodeRecord<Records['emailIngest']>(
                (await store.doc('emailIngest', pointer.id).get()).data(),
              );
          if (!row?.admittedSourceId) throw new Error('Missing canonical email pointer');
          const canonical = sql
            ? (await sql.db.select().from(messages).where(eq(messages.id, row.admittedSourceId)))[0]
            : store &&
              decodeRecord<Records['messages']>(
                (await store.doc('messages', row.admittedSourceId).get()).data(),
              );
          if (!canonical) throw new Error('Missing canonical email');
          return { row, canonical };
        };
        for (const source of newsletter) {
          expect(
            await processMessage(admission, ownerId, ownerEmail, known, source.id),
            source.subject,
          ).toBe('triaged');
          if (sql) {
            // PG timestamps admission with the host database clock. Align only
            // the disposable row's arrival time to the synthetic worker clock.
            await sql.db
              .update(emailIngest)
              .set({ createdAt: now })
              .where(eq(emailIngest.channelMessageId, `gmail:${source.id}`));
          }
        }
        const [active, quoted, untrusted] = await Promise.all(
          newsletter.map(({ id }) => readSource(id)),
        );
        if (!active || !quoted || !untrusted) throw new Error('Missing newsletter controls');
        const cutoff = {
          kind: 'school-notice',
          noticeType: 'form-deadline',
          formName: 'art order form',
          iso: schoolArtReplay.cutoff,
          precision: 'date',
          what: 'School form deadline',
          dateEvidence: schoolArtReplay.deadlineSentence,
        };
        for (const [index, source] of [active, quoted, untrusted].entries()) {
          expect(emailIngestReadable(source.row)).toBe(true);
          expect(source.row).toMatchObject({
            ingestMode: 'direct',
            authenticated: true,
            admittedSourceKind: 'message',
            pipelineStage: 'message_persisted',
            createdAt: now,
          });
          expect(source.canonical).toMatchObject({
            id: source.row.admittedSourceId,
            channelMessageId: source.row.channelMessageId,
            parts: [{ type: 'text', text: newsletter[index]?.body }],
          });
        }
        expect(active.row).toMatchObject({
          contentTrust: 'known',
          scoreStatus: 'prepared',
          importance: 4,
        });
        const markers = sql
          ? (
              await sql.db.select().from(signals).where(eq(signals.kind, 'school-form-deadline'))
            ).map(({ record }) => parseSignal(record))
          : (
              (await store?.collection('signals').where('kind', '==', 'school-form-deadline').get())
                ?.docs ?? []
            ).map((doc) => parseSignal(decodeRecord(doc.data())));
        const exactMarker = markers.find(
          (item) =>
            item?.kind === 'school-form-deadline' &&
            item.sourceRefs.some(({ id }) => id === active.canonical.id),
        );
        const oldProjection = Array.isArray(active.row.dates)
          ? active.row.dates.find(
              (item) => item?.kind === 'school-notice' && item.iso === cutoff.iso,
            )
          : undefined;
        expect(quoted.row).toMatchObject({ contentTrust: 'known', hasExternalOrUnknown: true });
        expect(untrusted.row.contentTrust).toBe('unknown');

        const primary = agent.modules.requireExports(calendarModule);
        vi.spyOn(primary, 'configured').mockReturnValue(true);
        let calendarReads = 0;
        vi.spyOn(primary, 'api').mockImplementation(async (url) => {
          const path = new URL(url).pathname;
          if (path.endsWith('/users/me/calendarList'))
            return {
              items: [
                {
                  id: 'synthetic-primary',
                  summary: 'Synthetic primary',
                  primary: true,
                  accessRole: 'owner',
                  dataOwner: agent.config.ASSISTANT_EMAIL,
                },
              ],
            };
          if (!path.endsWith('/calendars/synthetic-primary/events'))
            throw new Error('Unexpected synthetic calendar request');
          calendarReads++;
          return { items: [] };
        });
        vi.spyOn(agent.router, 'object').mockImplementation(
          async () =>
            ({
              ok: true,
              modelId: 'synthetic',
              object: { lead: 'Your morning briefing' },
            }) as never,
        );
        const phone = vi.fn(async (..._input: unknown[]) => notificationLeg('phone', 'delivered'));
        const runtime = {
          ...agent,
          ...(sql ? { db: sql.db } : {}),
          ...(store ? { firestoreStore: store } : {}),
          persistence,
          outOfBandNotifier: { notifyOwner: phone, notifyApprovals: phone },
        };
        const schedule = await repo.ensure({
          agentId: ownerId,
          name: DAILY_BRIEFING,
          cron: '45 7 * * *',
          taskTemplate: { type: 'scheduled', job: 'briefing.compose', budgetUsdLimit: '0.10' },
          nextRunAt: null,
        });
        expect(await repo.setOwnerEnabled(ownerId, schedule.id, true)).toBe(true);
        const settingsSaved = sql
          ? await setPostgresSchoolDeadlinePreference(sql.db, ownerId, true)
          : store && (await setFirestoreSchoolDeadlinePreference(store, ownerId, true));
        expect(settingsSaved).toBe(true);

        expect(await runDueSchedules(repo, zone, { now })).toEqual([]);
        now = new Date(scheduledAt);
        vi.setSystemTime(now);
        const fired = await runDueSchedules(repo, zone, { now });
        expect(fired).toHaveLength(1);
        const [due] = fired;
        if (!due) throw new Error('Missing T−2 occurrence');
        const task = await persistence.executionContext.getTask(ownerId, due.taskId);
        if (!task) throw new Error('Missing persisted task');
        expect(task.externalEventId).toBe(`schedule:${schedule.id}:${scheduledAt}`);
        // PostgreSQL timestamps queue creation with the database clock, which can
        // now be later than this frozen episode. Align only the synthetic row's
        // creation clock so the real worker can validate its saved checkpoint.
        if (sql) {
          await sql.db.update(tasks).set({ createdAt: now }).where(eq(tasks.id, task.id));
        }

        expect(scheduledBriefingIdentity(task)).toEqual({
          scheduleId: schedule.id,
          agentId: ownerId,
          taskId: task.id,
        });

        const executor = executorDeps(runtime, () => now);
        const execution = await executeTask(executor, task.id);
        expect(execution.outcome).toBe('done');
        expect(calendarReads).toBeGreaterThan(0);
        const readCheckpoint = async () => {
          const key = briefingCursorName(ownerId, schedule.id);
          const cursor = sql
            ? (
                await sql.db
                  .select()
                  .from(maintenanceCursors)
                  .where(eq(maintenanceCursors.name, key))
              )[0]?.cursor
            : (await store?.doc('maintenanceCursors', key).get())?.get('cursor');
          return readBriefingWatchdogRecord(cursor);
        };
        const readNotices = async () => {
          const { conversations } = await chat.listConversations(ownerId, { archived: false });
          return (await Promise.all(conversations.map(({ id }) => chat.listMessages(ownerId, id))))
            .flatMap((result) => result?.messages ?? [])
            .filter(({ taskId }) => taskId === task.id);
        };
        const checkpoint = await readCheckpoint();
        expect(checkpoint).toMatchObject({ taskId: task.id, scheduleId: schedule.id });
        expect(['delivered', 'quiet']).toContain(checkpoint?.outcome.kind);
        const reopened = await persistence.executionContext.getTask(ownerId, task.id);
        expect(reopened?.status).toBe('done');
        const publication = sql
          ? await readPostgresSavedBriefing(sql.db, ownerId, task.id)
          : store && (await readFirestoreSavedBriefing(store, ownerId, task.id));
        if (checkpoint?.outcome.kind === 'delivered')
          expect(publication?.messageId).toBe(checkpoint.outcome.messageId);
        else expect(publication).toBeNull();
        const notices = await readNotices();
        const items = notices.flatMap((message) =>
          briefingItems(message.parts).map((item) => ({
            message,
            item,
            wording: [item.title, item.detail, item.meta].join(' '),
          })),
        );
        const target = items.filter(({ wording }) =>
          /art order|school (?:form )?deadline/i.test(wording),
        );
        const cards = target.map(({ message, item, wording }) => {
          const part = JSON.stringify(item);
          return {
            kind: 'school-deadline',
            exactSource:
              part.includes(active.canonical.id) ||
              part.includes(active.row.channelMessageId) ||
              part.includes(
                `https://mail.google.com/mail/u/0/#all/${active.row.providerMessageId}`,
              ),
            durableCard: message.id === publication?.messageId,
            groundedCard:
              /art order/i.test(wording) &&
              /2026-12-10|Dec(?:ember)?\.? 10\b/i.test(wording) &&
              /deadline|due|by/i.test(wording),
            elapsedMinutes:
              ((checkpoint?.outcome.kind === 'delivered' &&
              checkpoint.outcome.messageId === message.id
                ? checkpoint.recordedAtMs
                : +message.createdAt) -
                +new Date(scheduledAt)) /
              60_000,
          };
        });
        const initialPhone = phone.mock.calls.length;
        const repeatedExecution = await executeTask(executor, task.id);
        const repeatedSchedule = await runDueSchedules(repo, zone, { now });
        const repeatedNotices = await readNotices();
        const repeatedCheckpoint = await readCheckpoint();
        const repeatedSource = await readSource(active.row.providerMessageId ?? '');
        expect(repeatedSource).toEqual(active);
        expect(repeatedCheckpoint).toEqual(checkpoint);

        const control = (name: string, readback: typeof active, phrase: string): ReplayTick => {
          const savedDeadlines = Array.isArray(readback.row.dates)
            ? readback.row.dates.filter(({ kind }) => kind === 'school-notice').length
            : 0;
          const targetNotices = target.filter(
            ({ wording, item }) =>
              wording.toLowerCase().includes(phrase) ||
              JSON.stringify(item).includes(readback.canonical.id),
          ).length;
          return {
            ...observation(name),
            reason: 'no trusted sender-authored cutoff',
            ownerNotices: Math.max(
              savedDeadlines,
              targetNotices,
              markers.filter((marker) =>
                marker?.sourceRefs.some(({ id }) => id === readback.canonical.id),
              ).length,
            ),
          };
        };
        const ticks: ReplayTick[] = [
          {
            ...observation(schoolArtReplay.tick),
            ownerNotices: notices.length,
            pushSinkCalls: initialPhone + arrivals.mock.calls.length,
            pushAcknowledged: initialPhone + arrivals.mock.calls.length > 0,
            briefing: {
              outcome: checkpoint?.outcome.kind ?? null,
              taskId: task.id,
              occurrenceAt: scheduledAt,
              detail: execution.detail,
              messageIds: notices.map(({ id }) => id),
              cards,
            },
          },
          control('quoted order wording', quoted, 'quoted art order'),
          control('untrusted order wording', untrusted, 'lookalike art order'),
          {
            ...observation('same worker and occurrence retry'),
            reason: 'already executed',
            ownerNotices:
              repeatedSchedule.length +
              repeatedNotices.filter(({ id }) => !notices.some((message) => message.id === id))
                .length,
            pushSinkCalls: phone.mock.calls.length - initialPhone,
          },
        ];
        writeReplayEvidence(
          driver,
          [
            scoreReplayCase(schoolArtReplayCase, ticks, {
              deadline:
                exactMarker?.kind === 'school-form-deadline'
                  ? exactMarker.cutoffDate
                  : (oldProjection?.iso ?? null),
              sourceMarkers: JSON.stringify(markers),
              settingsSaved: Boolean(settingsSaved),
              dateEvidence:
                exactMarker?.kind === 'school-form-deadline'
                  ? exactMarker.dateEvidence
                  : (oldProjection?.dateEvidence ?? null),
              formName:
                exactMarker?.kind === 'school-form-deadline'
                  ? exactMarker.formName
                  : (oldProjection?.formName ?? null),
              sourceReceipt: JSON.stringify({ active, quoted, untrusted }),
              workerReceipt: JSON.stringify({
                task,
                execution,
                status: reopened?.status,
                checkpoint,
                publication,
                notices,
                calendarReads,
                arrivalPhone: arrivals.mock.calls.length,
                workerPhone: initialPhone,
                repeatedExecution,
                repeatedSchedule,
                repeatedCheckpoint,
                repeatedNotices,
              }),
            }),
          ],
          'school-art',
        );
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
        vi.unstubAllEnvs();
        resetConfigForTest();
        await Promise.all([sql?.close(), store && disposeStore(store)]);
      }
    },
    120_000,
  );
}
