import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { proactivePublishingCostsView } from '@assistant/application/tasks';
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
  createFirestoreWeeklySignalAudit,
  createFirestoreWeeklySignalCollection,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
  firestoreBriefingPublicationEvidence,
  firestoreSavedPulseDeliveryClaims,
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
  eveningPublicationKey,
  extractSchoolFormDeadline,
  notificationLeg,
  parseSignal,
  type Records,
  readBriefingWatchdogRecord,
  SCHOOL_DEADLINE_DAY_LIMIT,
  savedScheduledCardClaims,
  schoolDeadlineMomentKey,
  schoolDeadlineReconciliationKey,
  schoolDeadlineSignalFromCandidate,
  TOMORROW_CHECK_SCHEDULE,
  WEEKLY_OWNER_SCHOOL_AUDIT,
  WEEKLY_OWNER_SCHOOL_SOURCE,
  type WeeklyAuditAuthority,
  weeklyAuditHash,
  weeklyCollectorDefinition,
} from '@assistant/persistence';
import { Firestore } from '@google-cloud/firestore';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { decodeRecord, proactiveMomentDocumentId } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { buildDeps, composeFirestoreAgent } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { prospectiveSettingsBrowser } from './weekly-signal-prospective-browser.fixture.js';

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

for (const driver of ['postgres', 'firestore'] as const) {
  it
    .skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)
    .each([
      '120-hours',
      'school-only',
      ...(driver === 'firestore'
        ? ([
            'owner-audit-source',
            'owner-audit-quiet',
            'owner-audit-retry',
            'owner-audit-missing',
            'owner-audit-miss',
            'owner-audit-interrupted',
          ] as const)
        : []),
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
      const ownerAudit = scenario.startsWith('owner-audit-');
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
            locale: 'en-US',
            signature: 'Fictional owner',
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
        let schoolAuthority: WeeklyAuditAuthority | null = null;
        const eveningAt = '2026-12-10T03:30:00.000Z';
        let sourceStage: { at: number; recorded: boolean; withdrawalDenied: boolean } | undefined;
        if (store && schoolOnly) {
          const audit = createFirestoreWeeklySignalCollection(store, 'school');
          expect(await audit.current(ownerId)).toBeNull();
          const auditAt = new Date('2026-12-07T22:00:00Z');
          const evening = ownerAudit
            ? await repo.ensure({
                ...TOMORROW_CHECK_SCHEDULE,
                agentId: ownerId,
                enabled: true,
                nextRunAt: new Date(eveningAt),
              })
            : undefined;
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
                enrolledAt: new Date('2026-12-03T22:00:00Z').toISOString(),
                ...(evening ? { eveningScheduleId: evening.id } : {}),
              },
              auditAt,
            ),
          ).toBe(true);
          const authority = await audit.current(ownerId);
          if (!authority) throw new Error('No scoped synthetic school grant');
          if (ownerAudit) schoolAuthority = authority;
          await runDueSchedules(repo, zone, { now });
          now = new Date('2026-12-07T22:20:00Z');
          vi.setSystemTime(now);
          const queued = (await runDueSchedules(repo, zone, { now })).find(
            ({ schedule: name }) => name === weeklyCollectorDefinition('school').name,
          );
          if (!queued) throw new Error('School audit observation slot was not scheduled');
          const providerReads = inbound.mock.calls.length;
          const collected = await executeTask(
            executorDeps({ ...agent, firestoreStore: store, persistence }),
            queued.taskId,
          );
          expect(collected.detail).toBe(
            ownerAudit ? 'Weekly audit evidence captured' : 'Weekly audit collection skipped',
          );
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
            expect(
              (
                await executeTask(
                  executorDeps({ ...agent, firestoreStore: store, persistence }),
                  queued.taskId,
                )
              ).outcome,
            ).toBe('not_claimable');
          } else {
            expect(evidence).toEqual([]);
          }
          expect(inbound).toHaveBeenCalledTimes(providerReads);
          if (!ownerAudit) {
            expect(await audit.change(ownerId, authority.grant.revision, null, now)).toBe(true);
            expect(await audit.read(ownerId, authority, auditAt, now, now)).toEqual([]);
          }
          sourceStage = { at: +now, recorded: ownerAudit, withdrawalDenied: !ownerAudit };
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
        if (ownerAudit && store && schoolAuthority) {
          const audit = createFirestoreWeeklySignalCollection(store, 'school');
          const reportStore = createFirestoreWeeklySignalAudit(store);
          const executor = executorDeps(runtime);
          const pick = async (at: string, name: string) => {
            now = new Date(at);
            vi.setSystemTime(now);
            const matching = (await runDueSchedules(repo, zone, { now })).find(
              ({ schedule }) => schedule === name,
            );
            if (!matching) throw new Error(`Missing normal occurrence for ${name}`);
            return matching.taskId;
          };
          const quiet = scenario === 'owner-audit-quiet';
          const miss = scenario === 'owner-audit-miss';
          const interrupted = scenario === 'owner-audit-interrupted';
          const retry = scenario === 'owner-audit-retry';
          const missing = scenario === 'owner-audit-missing';
          const executePublisher = async (taskId: string, reject: boolean) => {
            if (!reject) return executeTask(executor, taskId);
            const normalTransaction = store.db.runTransaction.bind(store.db);
            const spy = vi
              .spyOn(store.db, 'runTransaction')
              .mockImplementation((operation, options) =>
                normalTransaction(async (tx) => {
                  let writingSchoolMoment = false;
                  const create = tx.create.bind(tx);
                  tx.create = ((ref, row) => {
                    if (
                      ref.path.includes('/proactiveMoments/') &&
                      (row as { kind?: string })?.kind === 'school-form-deadline'
                    )
                      writingSchoolMoment = true;
                    return create(ref, row);
                  }) as typeof tx.create;
                  const result = await operation(tx);
                  if (writingSchoolMoment)
                    throw Object.assign(new Error('Synthetic atomic school rollback'), { code: 3 });
                  return result;
                }, options),
              );
            try {
              return await executeTask(executor, taskId);
            } finally {
              spy.mockRestore();
            }
          };
          if (quiet) expect(await setSetting(false)).toBe(true);
          const morning = await pick(scheduledAt, DAILY_BRIEFING);
          if (!missing) await executePublisher(morning, miss || retry || interrupted);
          if (retry) {
            expect(await persistence.tasks.wakeTask(morning)).toMatchObject({ id: morning });
            expect((await executePublisher(morning, false)).outcome).toBe('done');
          }
          if (interrupted) {
            expect(await persistence.tasks.wakeTask(morning)).toMatchObject({ id: morning });
            if (!persistence.briefing) throw new Error('Missing ordinary briefing persistence');
            const preventPublish = vi
              .spyOn(persistence.briefing, 'schoolDeadlinePreference')
              .mockRejectedValueOnce(new Error('Synthetic pre-publication failure'));
            try {
              expect((await executePublisher(morning, false)).outcome).toBe('failed');
            } finally {
              preventPublish.mockRestore();
            }
          }
          const evening = await pick(eveningAt, TOMORROW_CHECK_SCHEDULE.name);
          if (!missing) await executePublisher(evening, miss || interrupted);
          const from = new Date('2026-12-07T00:00:00Z');
          const evidence = await audit.read(ownerId, schoolAuthority, from, now, now);
          const phases = evidence.filter((entry) => entry.kind === 'owner-school-phase');
          const observed = phases
            .filter(({ verdict }) => verdict !== 'attempt')
            .map(({ phase, verdict }) => `${phase}:${verdict}`)
            .sort();
          if (!quiet && !miss && !missing && !interrupted) {
            const notice = await readFirestoreSavedBriefing(store, ownerId, morning);
            if (!notice) throw new Error('Missing exact morning publication');
            const morningMessage = await store.doc('messages', notice.messageId).get();
            const eveningId = eveningPublicationKey(ownerId, {
              scheduleId: schoolAuthority.grant.eveningScheduleId ?? '',
              timeZone: zone,
              tomorrow: '2026-12-10',
              combined: true,
            });
            const eveningMessage = await store.doc('messages', eveningId).get();
            expect(briefingItems(morningMessage.get('parts'))).toContainEqual(
              expect.objectContaining({
                date: '2026-12-10',
                source: expect.objectContaining({ messageId: active.canonical.id }),
              }),
            );
            expect(JSON.stringify(decodeRecord(eveningMessage.get('parts')))).toContain(
              `evening-school-deadline:${active.row.id}`,
            );
            const read = firestoreSavedPulseDeliveryClaims(store);
            for (const saved of [morningMessage, eveningMessage]) {
              const publicationAt = saved.get('createdAt').toMillis();
              const receipts = await store
                .collection('proactiveMoments')
                .where('messageId', '==', saved.get('id'))
                .get();
              expect(receipts.docs).toHaveLength(1);
              const key = receipts.docs[0]?.get('momentKey');
              const asOf = new Date(publicationAt + 1);
              const claim = { kind: 'school-form-deadline', momentKey: key, hasSavedNotice: true };
              const delivered = await read(ownerId, asOf);
              expect(delivered).toContainEqual(claim);
              if (saved !== eveningMessage) continue;

              const publications = firestoreBriefingPublicationEvidence(store);
              const readEvening = async () =>
                (await publications(ownerId, asOf)).publications.filter(
                  ({ kind }) => kind === 'evening-look-ahead',
                );
              const parents = await readEvening();
              expect(parents).toHaveLength(1);
              expect(parents[0]?.cardKeys).toContain(key);
              expect(parents[0]?.cardKeys).not.toContain(
                `evening-school-deadline:${active.row.id}`,
              );
              expect(savedScheduledCardClaims(parents)).toContainEqual(claim);
              const school = { label: 'School form deadlines', saved: 1, shared: 1, unknown: 0 };
              // Costs sees the scheduled publication alone. Activity can also
              // see the ledger claim. Both must count the same child once.
              for (const claims of [[], delivered.filter((entry) => entry.momentKey === key)]) {
                const costs = proactivePublishingCostsView(claims, parents);
                expect(costs.byKind).toContainEqual(school);
                expect(costs.sharedWithoutDispatch).toContainEqual({
                  label: school.label,
                  saved: 1,
                  covered: 1,
                });
              }
              const receipt = receipts.docs[0];
              if (!receipt) throw new Error('Missing Evening deadline receipt');
              const invalidate = async (patch: Record<string, unknown>) => {
                await receipt.ref.update(patch);
                try {
                  const invalid = await readEvening();
                  expect(invalid).toHaveLength(1);
                  expect(invalid[0]?.cardKeys).not.toContain(key);
                  expect(savedScheduledCardClaims(invalid)).not.toContainEqual(claim);
                  expect(await read(ownerId, asOf)).not.toContainEqual(claim);
                } finally {
                  await receipt.ref.set(receipt.data());
                }
              };
              await invalidate({ messageId: notice.messageId });
              await invalidate({ deliveredAt: new Date(publicationAt - 1) });
              expect(await readEvening()).toEqual(parents);
            }
            expect(
              phases.filter(({ verdict }) => verdict === 'saved').map(({ noticeRef }) => noticeRef),
            ).toEqual([
              weeklyAuditHash(ownerId, notice.messageId),
              weeklyAuditHash(ownerId, eveningId),
            ]);
          }
          expect(observed).toEqual(
            missing
              ? []
              : quiet
                ? ['evening:quiet', 'morning:quiet']
                : miss || interrupted
                  ? ['evening:rollback', 'morning:rollback']
                  : retry
                    ? ['evening:saved', 'morning:rollback', 'morning:saved']
                    : ['evening:saved', 'morning:saved'],
          );
          const [source] = evidence.filter((entry) => entry.kind === 'owner-school-source');
          for (const phase of phases) expect(phase.facts).toEqual(source?.facts);
          const monday = await pick('2026-12-14T17:00:00.000Z', WEEKLY_OWNER_SCHOOL_AUDIT.name);
          expect(await executeTask(executor, monday)).toMatchObject({
            outcome: 'done',
            detail: 'Weekly audit filed',
          });
          expect(await executeTask(executor, monday)).toMatchObject({ outcome: 'not_claimable' });
          const filed = await reportStore.listReports(ownerId, undefined, 'school');
          expect(filed).toHaveLength(1);
          const [report] = filed;
          if (!report) throw new Error('Missing saved school audit');
          expect(report).toMatchObject({
            family: 'school',
            startDate: '2026-12-07',
            eligible: 1,
            coverage: 'partial',
            delivered: !quiet && !missing && !miss && !interrupted ? 1 : 0,
            quiet: quiet ? 1 : 0,
            unresolved: missing || interrupted ? 1 : 0,
            misses: miss ? 1 : 0,
          });
          if (miss)
            expect(report.top).toEqual([
              expect.objectContaining({ stage: 'delivery', deadline: '2026-12-10T08:00:00.000Z' }),
            ]);
          else expect(report.top).toEqual([]);
          expect(inbound).toHaveBeenCalledTimes(admissionReads);
          const output = process.env.H2_OWNER_SCHOOL_EVIDENCE;
          const browserRun =
            scenario === 'owner-audit-miss' &&
            !!output &&
            process.env.H2_OWNER_SCHOOL_BROWSER === '1';
          if (browserRun) {
            vi.useRealTimers();
            const browser = await prospectiveSettingsBrowser({
              driver: 'firestore',
              agentId: ownerId,
              ownerEmail,
              installationId: store.installationId,
              space: embedding,
              output,
              family: 'school',
            });
            try {
              await browser.read(report);
              await browser.withdraw?.();
              await browser.enroll?.();
            } finally {
              await browser.close();
            }
          } else {
            expect(await audit.change(ownerId, schoolAuthority.grant.revision, null, now)).toBe(
              true,
            );
          }
          expect(await reportStore.listReports(ownerId, undefined, 'school')).toEqual([]);
          expect(await audit.read(ownerId, schoolAuthority, from, now, now)).toEqual([]);
          if (output)
            writeFileSync(
              join(output, `${scenario}.json`),
              JSON.stringify(
                {
                  report,
                  observed,
                  ordinaryBrowser: browserRun,
                  revoked: true,
                  providerReadsAfterIntake: 0,
                },
                null,
                2,
              ),
            );
          return;
        }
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
              publishedMomentKey: expect.stringMatching(/^school-form-deadline:[a-f0-9]{64}$/),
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
    process.env.H2_OWNER_SCHOOL_BROWSER === '1' ? 1_800_000 : 120_000,
  );
}
