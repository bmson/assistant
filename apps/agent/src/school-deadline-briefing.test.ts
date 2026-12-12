import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { executeTask, runDueSchedules } from '@assistant/core';
import {
  agents,
  assertPostgresInstallationOwner,
  createDb,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresSignalRepository,
  emailIngest,
  maintenanceCursors,
  messages,
  proactiveMoments,
  readPostgresRenewalSource,
  readPostgresSavedBriefing,
  readPostgresSchoolDeadlinePreference,
  reconcilePostgresSchoolDeadlines,
  schedules,
  setPostgresSchoolDeadlinePreference,
  signals,
  tasks,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSignalRepository,
  createFirestoreWeeklySignalCollection,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
  InstallationStore,
  readFirestoreRenewalSource,
  readFirestoreSavedBriefing,
  readFirestoreSchoolDeadlinePreference,
  reconcileFirestoreSchoolDeadlines,
  setFirestoreSchoolDeadlinePreference,
} from '@assistant/firestore';
import { calendarModule } from '@assistant/modules';
import {
  briefingCursorName,
  collectSchoolDeadlineEvidence,
  DAILY_BRIEFING,
  extractSchoolFormDeadline,
  notificationLeg,
  parseSignal,
  type Records,
  readBriefingWatchdogRecord,
  SCHOOL_DEADLINE_DAY_LIMIT,
  schoolDeadlineMomentKey,
  schoolDeadlineReconciliationKey,
  schoolDeadlineSignalFromCandidate,
  WEEKLY_OWNER_SCHOOL_SOURCE,
  weeklyAuditHash,
  weeklyCollectorDefinition,
} from '@assistant/persistence';
import { Firestore } from '@google-cloud/firestore';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { observeOwnerSchoolAuditSource } from '../../../packages/firestore/src/owner-school-audit-source.js';
import { decodeRecord, proactiveMomentDocumentId } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { buildDeps, composeFirestoreAgent } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const schoolArtReplay = {
  at: '2026-12-08T15:45:00.000Z',
  receivedAt: '2026-12-07T22:00:00.000Z',
  announcement: 'The school art show is December 15.',
  deadlineSentence: 'Please submit the art order form by 2026-12-10.',
};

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

type BriefingItem = { title: string; detail?: string; date?: string; source?: unknown };
function briefingItems(parts: unknown) {
  if (!Array.isArray(parts)) return [];
  return (
    parts as Array<{
      type: string;
      data?: { kind?: string; sections?: Array<{ items?: BriefingItem[] }> };
    }>
  ).flatMap(({ type, data }) =>
    type === 'data-card' && data?.kind === 'briefing'
      ? (data.sections ?? []).flatMap(({ items }) => items ?? [])
      : [],
  );
}

for (const driver of ['postgres', 'firestore'] as const) {
  it
    .skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)
    .each([
      '120-hours',
      'school-only',
      ...(driver === 'firestore' ? (['owner-audit-source'] as const) : []),
      'default-off',
      'opt-out',
      'older-than-14-days',
      'corrected',
      'corrected-source',
      'withdrawn',
      'withdrawal-notice',
      'school-and-renewal',
      'renewal-with-withdrawn-school',
      'resolved',
      'snoozed',
      'quoted',
      'ambiguous',
      'capacity',
      'legacy-older',
      'legacy-recent',
      'legacy-reconciled',
      'legacy-reconciled-withdrawn',
      'legacy-reconciled-changed',
      'legacy-reconciled-revised',
    ] as const)(
    `reads the ordinary briefing on ${driver} for %s`,
    async (scenario) => {
      const ownerAudit = scenario === 'owner-audit-source';
      const schoolOnly = ownerAudit || scenario === 'school-only';
      const withRenewal =
        scenario === 'school-and-renewal' || scenario === 'renewal-with-withdrawn-school';
      const withdrawalNotice =
        scenario === 'withdrawal-notice' || scenario === 'renewal-with-withdrawn-school';
      const receivedAt =
        scenario === '120-hours'
          ? '2026-12-03T15:45:00.000Z'
          : scenario === 'legacy-recent' || ownerAudit
            ? schoolArtReplay.receivedAt
            : '2026-11-01T15:45:00.000Z';
      let now = new Date(receivedAt);
      const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const store = driver === 'firestore' ? emulatorStore(() => now) : null;
      let restartedDb: ReturnType<typeof createDb> | null = null;
      let restartedStore: InstallationStore | null = null;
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

        const schedule = await repo.ensure({
          agentId: ownerId,
          name: DAILY_BRIEFING,
          cron: '45 7 * * *',
          taskTemplate: { type: 'scheduled', job: 'briefing.compose', budgetUsdLimit: '0.10' },
          nextRunAt: null,
        });
        expect(await repo.setOwnerEnabled(ownerId, schedule.id, true)).toBe(true);
        const setting = () =>
          sql
            ? readPostgresSchoolDeadlinePreference(sql.db, ownerId)
            : store && readFirestoreSchoolDeadlinePreference(store, ownerId);
        const setSetting = (enabled: boolean) =>
          sql
            ? setPostgresSchoolDeadlinePreference(sql.db, ownerId, enabled)
            : store && setFirestoreSchoolDeadlinePreference(store, ownerId, enabled);
        expect(await setting()).toBeNull();
        if (scenario !== 'default-off' && scenario !== 'legacy-reconciled')
          expect(await setSetting(true)).toBe(true);
        const initialCutoff = scenario === 'corrected-source' ? '2026-12-11' : '2026-12-10';
        const form = {
          id: `form-${randomUUID()}`,
          thread: `school-${randomUUID()}`,
          receivedAt,
          from: ownerAudit ? ownerEmail : sender,
          subject: 'December school arts newsletter',
          body: [
            schoolArtReplay.announcement,
            schoolArtReplay.deadlineSentence.replace('2026-12-10', initialCutoff),
            ...(withRenewal
              ? [
                  'Subscription reference: SYN-ART-MEMBERSHIP.',
                  'Your subscription will renew on January 15, 2027.',
                  'Annual renewal price: USD 18.00.',
                ]
              : []),
          ].join('\n'),
        };
        const urgent = {
          id: `urgent-${randomUUID()}`,
          thread: `utilities-${randomUUID()}`,
          receivedAt: schoolArtReplay.receivedAt,
          from: 'utilities@example.test',
          subject: 'Urgent water shutoff',
          body: 'A burst pipe requires an emergency water shutoff this morning.',
        };
        const newsletter = [form];
        if (
          scenario.startsWith('corrected') ||
          withdrawalNotice ||
          scenario === 'quoted' ||
          scenario === 'ambiguous' ||
          scenario === 'legacy-reconciled-revised'
        ) {
          const body =
            scenario === 'ambiguous'
              ? 'The school asks you to wait for updated instructions.'
              : scenario === 'quoted'
                ? `School archive.\n> ${schoolArtReplay.deadlineSentence}`
                : withdrawalNotice
                  ? 'The art order form deadline has been withdrawn.'
                  : scenario === 'legacy-reconciled-revised'
                    ? 'The school has revised its instructions.\nThe art order form is due on 2026-12-11.'
                    : `The art order form deadline has been corrected to ${scenario === 'corrected-source' ? '2026-12-10' : '2026-12-11'}.`;
          newsletter.push({
            ...form,
            id: `revision-${randomUUID()}`,
            body:
              scenario.startsWith('corrected') || withdrawalNotice
                ? `${body}\n> Earlier quoted notice.`
                : body,
            thread: scenario === 'quoted' ? `archive-${randomUUID()}` : form.thread,
            receivedAt:
              scenario === 'legacy-reconciled-revised'
                ? '2026-12-07T21:00:00.000Z'
                : schoolArtReplay.receivedAt,
            subject: 'School follow-up',
          });
        }
        if (scenario === 'capacity') {
          for (let index = 0; index < SCHOOL_DEADLINE_DAY_LIMIT; index++) {
            newsletter.push({
              ...form,
              id: `overflow-${randomUUID()}`,
              thread: `capacity-${randomUUID()}`,
              subject: 'School capacity fixture',
              body: `School forms. Please read carefully.\nPlease submit the activity ${index} form by 2026-12-10.`,
            });
          }
        }
        if (!schoolOnly) newsletter.push(urgent);
        if (scenario.startsWith('legacy-reconciled'))
          newsletter.push({
            ...urgent,
            id: `routine-${randomUUID()}`,
            thread: `routine-${randomUUID()}`,
            subject: 'Routine notice',
            body: 'A synthetic notice without a cutoff.',
          });
        const legacy = scenario.startsWith('legacy-');
        const inbound = vi.fn(async (url: string) => {
          const source = newsletter.find(({ id }) =>
            new URL(url).pathname.endsWith(`/messages/${id}`),
          );
          if (!source) throw new Error('Unexpected synthetic inbox request');
          return {
            id: source.id,
            threadId: source.thread,
            internalDate: String(+new Date(source.receivedAt)),
            labelIds: ['INBOX', 'UNREAD'],
            payload: {
              mimeType: 'text/plain',
              headers: [
                { name: 'From', value: `Fixture School Arts <${source.from}>` },
                { name: 'Subject', value: source.subject },
                { name: 'Message-ID', value: `<${source.id}@example.test>` },
                ...(source.thread === form.thread && source.id !== form.id && !legacy
                  ? [{ name: 'In-Reply-To', value: `<${form.id}@example.test>` }]
                  : []),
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
            ASSISTANT_MODULES: ['google'],
            SCHOOL_FORM_ISSUERS: legacy ? [] : [sender],
            OWNER_EMAIL: ownerEmail,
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
                input.prompt?.includes('Subject: December school arts newsletter') ||
                input.prompt?.includes('Subject: Urgent water shutoff');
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
        const known = new Map(
          newsletter.map(({ from }) => [
            from,
            from === ownerEmail ? ('owner' as const) : ('known' as const),
          ]),
        );
        const sync = persistence.emailSync;
        // Only legacy fixtures stand in for rows admitted by the previous producer.
        // New-source fixtures use the C2 Gmail-to-admission path without injected dates.
        let currentFixture: (typeof newsletter)[number] | undefined;
        const prepare = sync.prepareIngestScore.bind(sync);
        vi.spyOn(sync, 'prepareIngestScore').mockImplementation(
          (agentId, ingestId, token, score, ...fences) => {
            const cutoff =
              legacy &&
              currentFixture &&
              extractSchoolFormDeadline(currentFixture.body.split('\n'));
            const priorDates: unknown[] = Array.isArray(score.dates) ? score.dates : [];
            const hasCutoff = priorDates.some(
              (item) =>
                item && typeof item === 'object' && 'kind' in item && item.kind === 'school-notice',
            );
            const dates = cutoff && !hasCutoff ? [...priorDates, cutoff] : score.dates;
            return prepare(agentId, ingestId, token, { ...score, dates }, ...fences);
          },
        );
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
          currentFixture = source;
          now = new Date(source.receivedAt);
          vi.setSystemTime(now);
          expect(
            await processMessage(
              admission,
              ownerId,
              admission.config.ASSISTANT_EMAIL,
              known,
              source.id,
            ),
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
        const active = await readSource(form.id);
        expect(active.row.agentId).toBe(ownerId);
        expect(active.row.admittedSourceId).toBe(active.canonical.id);
        expect(active.row.dates).toMatchObject([{ kind: 'school-notice', iso: initialCutoff }]);
        const markers = sql
          ? (
              await sql.db.select().from(signals).where(eq(signals.kind, 'school-form-deadline'))
            ).map(({ record }) => parseSignal(record))
          : (
              (await store?.collection('signals').where('kind', '==', 'school-form-deadline').get())
                ?.docs ?? []
            ).map((doc) => parseSignal(decodeRecord(doc.data())));
        expect(markers).toHaveLength(
          legacy
            ? 0
            : scenario === 'capacity'
              ? SCHOOL_DEADLINE_DAY_LIMIT + 1
              : scenario.startsWith('corrected') || withdrawalNotice
                ? 2
                : 1,
        );
        const legacyCandidate = legacy
          ? collectSchoolDeadlineEvidence([{ row: active.row, message: active.canonical }], ownerId)
              .candidates[0]
          : undefined;
        const marker =
          markers.find(({ sourceRefs }) => sourceRefs[0].id === active.canonical.id) ??
          (legacyCandidate ? schoolDeadlineSignalFromCandidate(ownerId, legacyCandidate) : null);
        if (scenario === 'legacy-reconciled') expect(await setSetting(true)).toBe(true);
        expect(marker).toMatchObject({
          cutoffDate: initialCutoff,
          agentId: ownerId,
          ingestId: active.row.id,
          validFrom: receivedAt,
        });
        if (!marker) throw new Error('Missing admitted signal');
        let sourceStage: { at: number; recorded: boolean; withdrawalDenied: boolean } | undefined;
        if (store && schoolOnly) {
          const audit = createFirestoreWeeklySignalCollection(store, 'school');
          expect(await audit.current(ownerId)).toBeNull();
          const auditAt = new Date('2026-12-07T22:00:00Z');
          now = auditAt;
          vi.setSystemTime(now);
          expect(
            await audit.change(
              ownerId,
              null,
              {
                family: 'school',
                revision: randomUUID(),
                accountId: WEEKLY_OWNER_SCHOOL_SOURCE,
                calendarId: WEEKLY_OWNER_SCHOOL_SOURCE,
                briefingScheduleId: schedule.id,
                timeZone: zone,
                enrolledAt: auditAt.toISOString(),
              },
              auditAt,
            ),
          ).toBe(true);
          const authority = await audit.current(ownerId);
          if (!authority) throw new Error('No scoped synthetic school grant');
          await runDueSchedules(repo, zone, { now });
          now = new Date('2026-12-07T22:20:00Z');
          vi.setSystemTime(now);
          const queued = (await runDueSchedules(repo, zone, { now })).find(
            ({ schedule: name }) => name === weeklyCollectorDefinition('school').name,
          );
          if (!queued) throw new Error('School audit observation slot was not scheduled');
          const claimed = await persistence.tasks.claim(queued.taskId);
          if (!claimed?.leaseToken) throw new Error('Missing school audit task lease');
          const lease = { agentId: ownerId, taskId: queued.taskId, leaseToken: claimed.leaseToken };
          const providerReads = inbound.mock.calls.length;
          expect(await observeOwnerSchoolAuditSource(store, lease, authority)).toBe(ownerAudit);
          const evidence = await audit.read(ownerId, authority, auditAt, now, now);
          if (ownerAudit) {
            if (marker.kind !== 'school-form-deadline')
              throw new Error('Missing C2 school revision');
            expect(evidence).toEqual([
              {
                kind: 'owner-school-source',
                cutoffDate: '2026-12-10',
                at: +now,
                facts: [
                  {
                    key: weeklyAuditHash(ownerId, marker.formIdentity, marker.cutoffDate),
                    revision: weeklyAuditHash(marker.id, active.canonical.id, marker.validFrom),
                    sourceRef: weeklyAuditHash(ownerId, active.canonical.id),
                  },
                ],
              },
            ]);
            expect(await observeOwnerSchoolAuditSource(store, lease, authority)).toBe(false);
          } else {
            expect(evidence).toEqual([]);
          }
          expect(inbound).toHaveBeenCalledTimes(providerReads);
          expect(await audit.change(ownerId, authority.grant.revision, null, now)).toBe(true);
          expect(await observeOwnerSchoolAuditSource(store, lease, authority)).toBe(false);
          expect(await audit.read(ownerId, authority, auditAt, now, now)).toEqual([]);
          sourceStage = { at: +now, recorded: ownerAudit, withdrawalDenied: true };
        }
        if (withdrawalNotice)
          expect(markers).toContainEqual(
            expect.objectContaining({
              status: 'withdrawn',
              action: 'withdrawal',
              replaces: marker.id,
            }),
          );
        const decision =
          scenario === 'resolved' ? 'resolve' : scenario === 'snoozed' ? 'snooze' : 'confirm_open';
        expect(
          await sync.decideEmailObligation({
            channelMessageId: active.row.channelMessageId,
            expectedVersion: active.row.obligationVersion,
            decision,
            now,
            ...(decision === 'snooze' ? { snoozedUntil: new Date('2026-12-09T18:00:00Z') } : {}),
          }),
        ).toBe(
          !scenario.startsWith('corrected') &&
            !withdrawalNotice &&
            scenario !== 'ambiguous' &&
            scenario !== 'legacy-reconciled-revised',
        );
        const corrected =
          scenario === 'corrected-source' && newsletter[1]
            ? await readSource(newsletter[1].id)
            : null;
        const selected = corrected ?? active;
        const providerId = selected.row.providerMessageId;
        if (scenario === 'legacy-older') expect(await setSetting(false)).toBe(true);
        const admissionReads = inbound.mock.calls.length;
        let recovery: unknown;
        if (marker && scenario.startsWith('legacy-reconciled')) {
          const key = schoolDeadlineReconciliationKey(ownerId);
          const readLegacyCursor = async () =>
            sql
              ? (
                  await sql.db
                    .select()
                    .from(maintenanceCursors)
                    .where(eq(maintenanceCursors.name, key))
                )[0]?.cursor
              : (await store?.doc('maintenanceCursors', key).get())?.get('cursor');
          const run = (owner: string) => {
            if (sql) return reconcilePostgresSchoolDeadlines(sql.db, owner, { now, limit: 1 });
            if (!store) throw new Error('Missing reconciliation store');
            return reconcileFirestoreSchoolDeadlines(store, owner, { now, limit: 1 });
          };
          const first = await run(ownerId);
          expect(first).toEqual({ examined: 1, indexed: 0, complete: false });
          const savedCursor = await readLegacyCursor();
          expect(JSON.parse(String(savedCursor))).toMatchObject({
            ownerId,
            generation: expect.any(String),
            complete: false,
            after: { at: expect.any(String), id: expect.any(String) },
          });
          await expect(run(randomUUID())).rejects.toThrow('owner');
          expect(await readLegacyCursor()).toBe(savedCursor);

          if (scenario === 'legacy-reconciled-withdrawn') {
            if (sql)
              await sql.db
                .update(messages)
                .set({ hiddenAt: now })
                .where(eq(messages.id, active.canonical.id));
            else await store?.doc('messages', active.canonical.id).update({ hiddenAt: now });
          }
          if (scenario === 'legacy-reconciled-changed') {
            const text = 'School instructions changed. Disregard the earlier cutoff.';
            if (sql)
              await sql.db
                .update(messages)
                .set({ text })
                .where(eq(messages.id, active.canonical.id));
            else await store?.doc('messages', active.canonical.id).update({ text });
          }

          // Resume on fresh store clients. Every racing call consumes at most one page.
          restartedDb = sql ? createDb(sql.databaseUrl) : null;
          restartedStore = store
            ? new InstallationStore(
                new Firestore({ projectId: 'demo-assistant-test', databaseId: '(default)' }),
                store.installationId,
                () => now,
              )
            : null;
          const resume = () => {
            if (restartedDb)
              return reconcilePostgresSchoolDeadlines(restartedDb, ownerId, { now, limit: 1 });
            if (!restartedStore) throw new Error('Missing restarted reconciliation store');
            return reconcileFirestoreSchoolDeadlines(restartedStore, ownerId, { now, limit: 1 });
          };
          const resumed = await Promise.all(newsletter.map(() => resume()));
          const retry = await resume();
          expect(retry).toEqual({ examined: 0, indexed: 0, complete: true });
          expect(first.examined + resumed.reduce((total, page) => total + page.examined, 0)).toBe(
            newsletter.length,
          );
          expect(resumed.reduce((total, page) => total + page.indexed, 0)).toBe(
            scenario === 'legacy-reconciled' || scenario === 'legacy-reconciled-revised' ? 1 : 0,
          );
          const finalCursor = await readLegacyCursor();
          expect(JSON.parse(String(finalCursor))).toMatchObject({
            ownerId,
            complete: true,
            after: null,
          });
          const restored = sql
            ? (await sql.db.select().from(signals).where(eq(signals.id, marker.id))).length
            : Number((await store?.doc('signals', marker.id).get())?.exists);
          expect(restored).toBe(scenario === 'legacy-reconciled' ? 1 : 0);
          if (scenario === 'legacy-reconciled-revised') {
            const indexedDates = sql
              ? (
                  await sql.db
                    .select()
                    .from(signals)
                    .where(eq(signals.kind, 'legacy-school-form-deadline'))
                ).map(({ record }) => parseSignal(record))
              : (
                  (
                    await store
                      ?.collection('signals')
                      .where('kind', '==', 'legacy-school-form-deadline')
                      .get()
                  )?.docs ?? []
                ).map((doc) => parseSignal(decodeRecord(doc.data())));
            expect(indexedDates).toEqual([expect.objectContaining({ cutoffDate: '2026-12-11' })]);
          }
          expect(inbound).toHaveBeenCalledTimes(admissionReads);
          recovery = { first, savedCursor, resumed, retry, finalCursor, restored };
        }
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
        const model = vi.spyOn(agent.router, 'object').mockImplementation(async () => {
          if (scenario === 'opt-out' && model.mock.calls.length === 1) {
            expect(await setSetting(false)).toBe(true);
            expect(await setting()).toBeNull();
          }
          if (scenario === 'withdrawn' && model.mock.calls.length === 1) {
            if (sql) await sql.db.delete(messages).where(eq(messages.id, active.canonical.id));
            else await store?.doc('messages', active.canonical.id).delete();
          }
          return {
            ok: true,
            modelId: 'synthetic',
            object: { lead: 'Your morning briefing' },
          } as never;
        });
        const phone = vi.fn(async (..._input: unknown[]) => notificationLeg('phone', 'delivered'));
        const runtime = {
          ...agent,
          ...(sql ? { db: sql.db } : {}),
          ...(store ? { firestoreStore: store } : {}),
          persistence,
          outOfBandNotifier: { notifyOwner: phone, notifyApprovals: phone },
        };
        expect(await runDueSchedules(repo, zone, { now })).toEqual([]);
        now = new Date(scheduledAt);
        vi.setSystemTime(now);
        const fired = await runDueSchedules(repo, zone, { now });
        expect(fired).toHaveLength(1);
        const [due] = fired;
        if (!due) throw new Error('Missing T−2 occurrence');
        // PostgreSQL uses its server clock for task creation, while this fixture
        // advances the worker clock through past school dates.
        const alignTaskClock = async (taskId: string) => {
          if (sql) await sql.db.update(tasks).set({ createdAt: now }).where(eq(tasks.id, taskId));
        };
        await alignTaskClock(due.taskId);
        const task = await persistence.executionContext.getTask(ownerId, due.taskId);
        if (!task) throw new Error('Missing persisted task');
        expect(task.externalEventId).toBe(`schedule:${schedule.id}:${scheduledAt}`);

        const executor = executorDeps(runtime);
        const runs = await Promise.all([
          executeTask(executor, task.id),
          executeTask(executor, task.id),
        ]);
        const execution = runs.find(({ outcome }) => outcome === 'done');
        if (!execution) throw new Error('Missing completed synthetic briefing');
        expect(runs.filter(({ outcome }) => outcome === 'done')).toHaveLength(1);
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
        expect(model).toHaveBeenCalledTimes(schoolOnly ? 0 : 1);
        expect(phone).toHaveBeenCalledTimes(schoolOnly ? 0 : 1);
        const checkpoint = await readCheckpoint();

        // Reopen the same database and installation with fresh clients and repositories.
        restartedDb ??= sql ? createDb(sql.databaseUrl) : null;
        restartedStore ??= store
          ? new InstallationStore(
              new Firestore({ projectId: 'demo-assistant-test', databaseId: '(default)' }),
              store.installationId,
              () => now,
            )
          : null;
        const restartedAgent = restartedStore ? composeFirestoreAgent(agent.config) : buildDeps();
        const restarted = {
          ...restartedAgent,
          ...(restartedDb ? { db: restartedDb } : {}),
          ...(restartedStore ? { firestoreStore: restartedStore } : {}),
          persistence: restartedDb
            ? createPostgresExecutionPersistence(restartedDb)
            : restartedStore &&
              createFirestoreExecutionPersistence(restartedStore, ownerId, embedding),
          outOfBandNotifier: runtime.outOfBandNotifier,
        };
        if (!restarted.persistence) throw new Error('Missing restarted persistence');
        const restartedChat = restartedDb
          ? createPostgresApplicationChatPersistence(restartedDb)
          : restartedStore && new FirestoreApplicationChatPersistence(restartedStore, ownerId);
        if (!restartedChat) throw new Error('Missing restarted chat');
        const publication = restartedDb
          ? await readPostgresSavedBriefing(restartedDb, ownerId, task.id)
          : restartedStore && (await readFirestoreSavedBriefing(restartedStore, ownerId, task.id));
        if (!publication) throw new Error('Missing saved publication');
        const readNotice = () =>
          restartedChat.listMessagesByIds(ownerId, publication.conversationId, [
            publication.messageId,
          ]);
        const notice = await readNotice();
        expect(notice).toHaveLength(1);
        const saved = notice?.[0];
        if (!saved) throw new Error('Missing ordinary readback');
        expect(saved.taskId).toBe(task.id);
        expect(checkpoint).toMatchObject({
          agentId: ownerId,
          scheduleId: schedule.id,
          taskId: task.id,
          recordedAtMs: Date.parse(scheduledAt),
          outcome: { kind: 'delivered', messageId: saved.id },
        });
        const items = briefingItems(saved.parts);
        expect(items.filter((item) => item.detail === 'Urgent water shutoff')).toHaveLength(
          schoolOnly ? 0 : 1,
        );
        expect(JSON.stringify(saved.parts)).not.toContain(form.subject);
        expect(saved.text).not.toContain('December 15');
        const formItems = items.filter(({ title }) => title === 'art order form');
        const expectedForm = [
          '120-hours',
          'school-only',
          'owner-audit-source',
          'school-and-renewal',
          'older-than-14-days',
          'corrected-source',
          'quoted',
          'legacy-recent',
          'legacy-reconciled',
        ].includes(scenario);
        if (!expectedForm) {
          expect(formItems).toEqual([]);
          expect(JSON.stringify(saved.parts)).not.toContain(active.canonical.id);
        } else {
          expect(formItems).toEqual([
            {
              title: 'art order form',
              detail: 'Due December 10, 2026',
              date: '2026-12-10',
              precision: 'date',
              source: {
                href: `https://mail.google.com/mail/u/0/#all/${providerId}`,
                messageId: selected.canonical.id,
                channelMessageId: selected.row.channelMessageId,
                providerMessageId: providerId,
              },
            },
          ]);
          expect(saved.text).toContain(
            `[Open source message](https://mail.google.com/mail/u/0/#all/${providerId})`,
          );
        }
        const schoolMoments = sql
          ? (
              await sql.db
                .select()
                .from(proactiveMoments)
                .where(eq(proactiveMoments.kind, 'school-form-deadline'))
            ).length
          : (
              await store
                ?.collection('proactiveMoments')
                .where('kind', '==', 'school-form-deadline')
                .get()
            )?.size;
        expect(schoolMoments).toBe(expectedForm ? 1 : 0);
        if (store && sourceStage && marker.kind === 'school-form-deadline') {
          const [candidate] = collectSchoolDeadlineEvidence(
            [{ row: active.row, message: active.canonical }],
            ownerId,
            new Map([[active.row.id, marker]]),
          ).candidates;
          if (!candidate) throw new Error('Missing exact source revision for producer receipt');
          const key = schoolDeadlineMomentKey(candidate);
          const moment = await store
            .doc('proactiveMoments', proactiveMomentDocumentId(ownerId, key))
            .get();
          expect(moment.get('agentId')).toBe(ownerId);
          expect(moment.get('momentKey')).toBe(key);
          expect(moment.get('deliveredAt')?.toMillis()).toBe(Date.parse(scheduledAt));
          const out = process.env.H2_OWNER_SCHOOL_EVIDENCE;
          if (out)
            writeFileSync(
              join(out, `${scenario}.json`),
              JSON.stringify(
                {
                  sourceStage,
                  exactNormalMorningOutcome: true,
                  ownerAuthored: marker.authority === 'owner',
                  cutoffDate: marker.cutoffDate,
                  scheduledAt,
                  momentKey: key,
                  providerReadsAfterIntake: inbound.mock.calls.length - admissionReads,
                  ranking: 'unresolved until the disposition stage is recorded',
                },
                null,
                2,
              ),
            );
        }
        const latestTask = await restarted.persistence.executionContext.getTask(ownerId, task.id);
        expect(latestTask?.status).toBe('done');
        const restartedRuntime = { ...restarted, persistence: restarted.persistence };
        const retried = await executeTask(executorDeps(restartedRuntime), task.id);
        const repeatedNotice = await readNotice();
        expect(retried.outcome).toBe('not_claimable');
        expect(repeatedNotice).toEqual(notice);
        expect(await readCheckpoint()).toEqual(checkpoint);
        expect(phone).toHaveBeenCalledTimes(schoolOnly ? 0 : 1);
        const followup: { taskId: string; scheduledAt: Date; saved: boolean }[] = [];
        if (scenario === 'older-than-14-days') {
          for (let day = 9; day <= 15; day++) {
            now = new Date(Date.UTC(2026, 11, day, 15, 45));
            vi.setSystemTime(now);
            const [run] = await runDueSchedules(repo, zone, { now });
            if (!run) throw new Error('Missing follow-up occurrence');
            await alignTaskClock(run.taskId);
            expect((await executeTask(executor, run.taskId)).outcome).toBe('done');
            const after = sql
              ? await readPostgresSavedBriefing(sql.db, ownerId, run.taskId)
              : store && (await readFirestoreSavedBriefing(store, ownerId, run.taskId));
            expect(after).toBeNull();
            followup.push({ taskId: run.taskId, scheduledAt: now, saved: Boolean(after) });
          }
        }
        expect(phone).toHaveBeenCalledTimes(schoolOnly ? 0 : 1);
        expect(inbound).toHaveBeenCalledTimes(admissionReads);
        let renewalReadback: unknown;
        if (withRenewal) {
          const repository = restartedDb
            ? createPostgresSignalRepository(restartedDb)
            : restartedStore && createFirestoreSignalRepository(restartedStore);
          if (!repository) throw new Error('Missing restarted renewal repository');
          const [renewal, duplicate] = await repository.list({
            agentId: ownerId,
            kind: 'renewal',
            asOf: now,
          });
          expect(duplicate).toBeUndefined();
          expect(renewal).toMatchObject({
            kind: 'renewal',
            subscriptionReference: 'SYN-ART-MEMBERSHIP',
            renewalDate: '2027-01-15',
            newAmountMinor: 1800,
            sourceRefs: [{ kind: 'email', id: active.canonical.id }],
          });
          const source = restartedDb
            ? await readPostgresRenewalSource(restartedDb, ownerId, active.canonical.id)
            : restartedStore &&
              (await readFirestoreRenewalSource(restartedStore, ownerId, active.canonical.id));
          expect(source).toEqual({
            agentId: ownerId,
            id: active.canonical.id,
            issuer: sender,
            providerMessageId: active.row.providerMessageId,
          });
          renewalReadback = { renewal, source };
        }
        const evidenceDir = process.env.D8_ART_FOCUSED_EVIDENCE;
        if (evidenceDir)
          writeFileSync(
            join(evidenceDir, `${driver}-${scenario}.json`),
            JSON.stringify(
              {
                scenario,
                receivedAt,
                scheduledAt,
                ageHours: (+new Date(scheduledAt) - +new Date(receivedAt)) / 3_600_000,
                active,
                corrected,
                followup,
                recovery,
                marker,
                admittedHistory: markers,
                renewalReadback,
                admissionReads,
                schoolMoments,
                providerReadsDuringBriefing: inbound.mock.calls.length - admissionReads,
                notice,
                checkpoint,
                task: latestTask,
                execution,
                retried,
                phoneCalls: phone.mock.calls.length,
                calendarReads,
                modelCalls: model.mock.calls.length,
              },
              null,
              2,
            ),
          );
      } finally {
        vi.restoreAllMocks();
        vi.useRealTimers();
        vi.unstubAllEnvs();
        resetConfigForTest();
        await Promise.all([restartedDb?.$client.end(), restartedStore?.db.terminate()]);
        await Promise.all([sql?.close(), store && disposeStore(store)]);
      }
    },
    120_000,
  );
}
