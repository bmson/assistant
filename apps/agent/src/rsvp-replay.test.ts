import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dismissPulseCard, pulseCardRating } from '@assistant/application/chat';
import { proactivePublishingCostsView } from '@assistant/application/tasks';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { executeTask, resolveApproval, runDueSchedules } from '@assistant/core';
import {
  currentInvitationRsvpDraft,
  readInvitationRsvp,
  requestInvitationRsvp,
} from '@assistant/core/workflow/invitation-rsvp';
import { extractOwnerIntent } from '@assistant/core/workflow/owner-intent';
import {
  agents,
  assertPostgresInstallationOwner,
  commitmentDigestMentions,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresSignalRepository,
  emailIngest,
  maintenanceCursors,
  messages,
  proactiveMoments,
  readPostgresSavedBriefing,
  schedules,
  setPostgresSchoolDeadlinePreference,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSignalRepository,
  FirestoreApplicationChatPersistence,
  FirestorePulseCardRatingRepository,
  FirestoreScheduleRepository,
  firestoreBriefingCostPublications,
  firestorePulseCardRatings,
  firestoreSavedPulseDeliveryClaims,
  firestoreSavedRankedMorningClaims,
  readFirestoreSavedBriefing,
  setFirestoreSchoolDeadlinePreference,
} from '@assistant/firestore';
import { calendarModule } from '@assistant/modules';
import {
  type BriefingWatchdogRecord,
  briefingCursorName,
  DAILY_BRIEFING,
  emailIngestReadable,
  type InvitationSignal,
  invitationReminderReceiptId,
  invitationRsvpEventId,
  notificationLeg,
  type Records,
  savedInvitationRsvpAnchor,
  scheduledBriefingIdentity,
} from '@assistant/persistence';
import { ToolDispatcher } from '@assistant/tools/dispatcher';
import { GoogleClient } from '@assistant/tools/modules/google';
import { ToolRegistry } from '@assistant/tools/registry';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { postOwnerNoticeWithDecisionFence } from '../../../packages/core/src/chat.js';
import { decodeRecord, proactiveMomentDocumentId } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  checkCurrentInvitationResponse,
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { googleModule } from '../../../packages/modules/src/google/module.js';
import { registerGmailTools } from '../../../packages/tools/src/google/gmail.js';
import { buildDeps, composeFirestoreAgent } from './deps.js';
import { executorDeps } from './executor-deps.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { rsvpReplay, rsvpReplayCase } from './proactive-replay-cases.js';
import { type ReplayTick, scoreReplayCase } from './proactive-replay-score.js';

import { admitSchoolCutoff, SCHOOL_LINK } from './school-form-email.fixture.js';

vi.mock('../../../packages/core/src/chat.js', async (original) => {
  const chat = await original<typeof import('../../../packages/core/src/chat.js')>();
  return {
    ...chat,
    postOwnerNoticeWithDecisionFence: vi.fn(chat.postOwnerNoticeWithDecisionFence),
  };
});

const zone = 'America/Los_Angeles';
const ownerEmail = 'rsvp-owner@example.test';
const organizer = 'fixture-events@example.test';
const receivedAt = new Date(rsvpReplay.receivedAt);
const dueAt = new Date(rsvpReplay.at);
const declinedAt = new Date('2026-11-18T17:00:00.000Z');
const observedDeclineAt = new Date('2026-11-18T18:00:00.000Z');
const pendingQuote = 'We are still awaiting your RSVP.';
const party = 'Fixture winter party';
const providerRsvpURL = 'https://calendar.google.com/calendar/event?eid=synthetic-event-18';
const observer = {
  key: 'google.direct-email-routing',
  version: 1,
  workClass: 'idempotent_db',
} as const;
const embedding = {
  provider: 'openai',
  model: 'text-embedding-3-small',
  dimensions: 1536,
  revision: '1',
};

type FixtureMail = {
  id: string;
  threadId: string;
  rfc: string;
  from: string;
  to: string;
  subject: string;
  body: string;
  at: Date;
  replyTo?: string;
  sent?: true;
};
const invitation = (eventReference: string, title: string) =>
  [
    `Event ID: ${eventReference}`,
    `You're invited to ${title} on 2026-12-06.`,
    'Please RSVP by 2026-12-01.',
    pendingQuote,
  ].join('\n');

const tick = (name: string): ReplayTick => ({
  name,
  elapsedMinutes: 0,
  candidates: null,
  selected: null,
  reason: null,
  moments: [],
  ownerNotices: 0,
  pushSinkCalls: 0,
  pushAcknowledged: false,
});

type BriefingItem = { title: string; detail?: string; meta?: string; source?: { href?: string } };
type SavedCard = {
  id?: string;
  category?: string;
  title?: string;
  source?: { href?: string; messageId?: string };
  date?: string;
  summary?: string;
  meta?: string;
  kind?: string;
  actions?: unknown;
  sections?: Array<{ items?: BriefingItem[] }>;
  spec?: { actions?: unknown };
};
const savedCards = (parts: unknown): SavedCard[] =>
  Array.isArray(parts)
    ? (parts as Array<{ type: string; data?: SavedCard }>).flatMap(({ type, data }) =>
        type === 'data-card' && data ? [data] : [],
      )
    : [];

for (const driver of ['postgres', 'firestore'] as const) {
  it
    .skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)
    .each(['frozen', 'email reply', 'provider link', 'ranked mixed'] as const)(
    `replays the %s pending party invitation at 48 hours on ${driver}`,
    async (scenario) => {
      const emailReply = scenario === 'email reply';
      const rankedMixed = scenario === 'ranked mixed';
      const providerLink = scenario === 'provider link' || rankedMixed;
      let now = receivedAt;
      const sql = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const store = driver === 'firestore' ? emulatorStore(() => now) : null;
      try {
        vi.stubEnv('ASSISTANT_MODULES', 'calendar');
        if (rankedMixed) {
          vi.stubEnv('OWNER_EMAIL', ownerEmail);
          vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
        }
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
        const persistenceFor = () =>
          sql
            ? {
                ...createPostgresExecutionPersistence(sql.db),
                emailSync: createPostgresEmailSyncRepository(sql.db, ownerId),
              }
            : store
              ? createFirestoreExecutionPersistence(store, ownerId, embedding)
              : agent.persistence;
        const persistence = persistenceFor();
        const sync = persistence?.emailSync;
        const repo = sql
          ? createPostgresScheduleRepository(sql.db)
          : store && new FirestoreScheduleRepository(store);
        const chat = sql
          ? createPostgresApplicationChatPersistence(sql.db)
          : store && new FirestoreApplicationChatPersistence(store, ownerId);
        const signals = () =>
          sql
            ? createPostgresSignalRepository(sql.db)
            : store
              ? createFirestoreSignalRepository(store)
              : null;
        if (!persistence || !sync || !repo || !chat) throw new Error('Missing disposable adapters');
        vi.useFakeTimers({ toFake: ['Date'] });
        const setClock = (time: Date) => {
          now = time;
          vi.setSystemTime(now);
        };
        setClock(receivedAt);

        const inbox = new Map<string, FixtureMail>();
        const add = (
          threadId: string,
          subject: string,
          body: string,
          fields: Partial<FixtureMail> = {},
        ) => {
          const id = randomUUID();
          const row = {
            id,
            rfc: `<${id}@example.test>`,
            threadId,
            from: organizer,
            to: ownerEmail,
            subject,
            body,
            at: receivedAt,
            ...fields,
          };
          inbox.set(id, row);
          return row;
        };
        const emailReplyProof = '\nPlease RSVP by replying to this email.';
        const pending = add(
          's18-pending',
          party,
          invitation('WINTER-18', party) +
            (emailReply
              ? emailReplyProof
              : providerLink
                ? `\nPlease RSVP at ${providerRsvpURL}`
                : ''),
        );
        const forRejection = emailReply
          ? add(
              's18-rejection',
              'Fixture second party',
              invitation('REJECTION-18', 'Fixture second party') + emailReplyProof,
            )
          : null;
        const forRevocation = emailReply
          ? add(
              's18-revocation',
              'Fixture third party',
              invitation('REVOCATION-18', 'Fixture third party') + emailReplyProof,
            )
          : null;
        const overflowInvitation = rankedMixed
          ? add(
              's18-review-only',
              'Fixture review-only party',
              invitation('REVIEW-ONLY-18', 'Fixture review-only party').replace(
                '2026-12-01',
                '2026-12-04',
              ),
            )
          : null;
        const withdrawnInvitation = rankedMixed
          ? add(
              's18-withdrawn',
              'Fixture withdrawn party',
              invitation('WITHDRAWN-18', 'Fixture withdrawn party').replace(
                '2026-12-01',
                '2026-11-20',
              ),
            )
          : null;
        const answered = add(
          's18-companion',
          'Fixture lantern party',
          invitation('LANTERN-18', 'Fixture lantern party'),
        );
        const decoy = add(
          's18-quoted',
          'Fixture copied invitation',
          invitation('QUOTED-18', 'Fixture quoted party')
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n'),
        );

        const providerMessage = (mail: FixtureMail) => ({
          id: mail.id,
          threadId: mail.threadId,
          internalDate: String(+mail.at),
          labelIds: mail.sent ? ['SENT'] : ['INBOX'],
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: mail.from },
              { name: 'To', value: mail.to },
              { name: 'Subject', value: mail.subject },
              { name: 'Message-ID', value: mail.rfc },
              ...(mail.replyTo ? [{ name: 'In-Reply-To', value: mail.replyTo }] : []),
              {
                name: 'Authentication-Results',
                value: 'mx.google.com; dmarc=pass header.from=example.test',
              },
            ],
            body: { data: Buffer.from(mail.body).toString('base64url') },
          },
        });
        const outbound = vi.fn();
        let permitInertMail = false;
        const sent = vi.fn((request: RequestInit) => {
          const { raw, threadId } = JSON.parse(String(request.body)) as {
            raw: string;
            threadId: string;
          };
          expect(threadId).toBe(pending.threadId);
          const text = Buffer.from(raw, 'base64url').toString('utf8');
          expect(text.toLowerCase()).toContain(ownerEmail);
          expect(text.toLowerCase()).toContain(organizer);
          expect(text).toContain(`In-Reply-To: ${pending.rfc}`);
          expect(text).toContain('Content-Type: text/plain; charset=UTF-8');
          expect(text).toContain('Content-Transfer-Encoding: base64');
          const wireBody = text.split('\r\n\r\n').at(1);
          const body = wireBody && Buffer.from(wireBody, 'base64').toString('utf8');
          expect(body).toBe('RSVP for WINTER-18: declined.\n\n> Event ID: WINTER-18');
          if (!body) throw new Error('Missing approved reply body');
          const reply = add(threadId, pending.subject, body, {
            sent: true,
            from: ownerEmail,
            to: organizer,
            replyTo: pending.rfc,
            at: new Date(now.getTime() - 1),
          });
          return { id: reply.id, threadId };
        });
        const provider = vi.fn(async (path: string, init?: RequestInit) => {
          const { pathname } = new URL(path);
          if (init?.method && init.method !== 'GET') {
            outbound(pathname, init.method);
            if (
              emailReply &&
              permitInertMail &&
              pathname.endsWith('/messages/send') &&
              init.method === 'POST'
            )
              return sent(init);
            throw new Error('The synthetic provider permits no other writes');
          }
          if (pathname.endsWith('/profile')) return { emailAddress: ownerEmail };
          const threadId = /\/threads\/([^/]+)$/.exec(pathname)?.[1];
          if (threadId)
            return {
              id: threadId,
              messages: [...inbox.values()]
                .filter((mail) => mail.threadId === threadId)
                .map(providerMessage),
            };
          const id = /\/messages\/([^/]+)$/.exec(pathname)?.[1];
          const item = id && inbox.get(id);
          if (!item) throw new Error('Unexpected synthetic inbox operation');
          return providerMessage(item);
        });
        const arrivalPhone = vi.fn(async () => notificationLeg('phone', 'delivered'));
        const admission = {
          persistence,
          config: {
            ...agent.config,
            ...(emailReply || providerLink ? { ASSISTANT_EMAIL: ownerEmail } : {}),
            EMAIL_INGEST_MODE: 'direct',
            GMAIL_SYNC_ENABLED: 'true',
            ASSISTANT_MODULES: ['google'],
            GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client',
            GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
            BOT_GOOGLE_REFRESH_TOKEN: 'synthetic-refresh',
          },
          googleClient: { configured: () => true, api: provider },
          durableEmailObservers: [{ identity: observer }],
          operationalReady: async () => true,
          router: {
            object: async () => ({
              ok: true,
              object: {
                category: 'other',
                importance: 3,
                actionable: false,
                dates: [],
                reason: 'Synthetic generic mail score',
              },
            }),
          },
          workspace: agent.workspace,
          notifyOwner: arrivalPhone,
        } as unknown as EmailSyncDeps;
        const known = new Map([[organizer, 'known' as const]]);
        const readMail = async (mail: FixtureMail, reader = sync) => {
          const pointer = await reader.ingestRecord(`gmail:${mail.id}`);
          if (!pointer) throw new Error('Missing invitation admission');
          const row = sql
            ? (await sql.db.select().from(emailIngest).where(eq(emailIngest.id, pointer.id)))[0]
            : store &&
              decodeRecord<Records['emailIngest']>(
                (await store.doc('emailIngest', pointer.id).get()).data(),
              );
          if (!row?.admittedSourceId) throw new Error('Missing canonical source pointer');
          const message = sql
            ? (await sql.db.select().from(messages).where(eq(messages.id, row.admittedSourceId)))[0]
            : store &&
              decodeRecord<Records['messages']>(
                (await store.doc('messages', row.admittedSourceId).get()).data(),
              );
          if (!message) throw new Error('Missing canonical invitation mail');
          expect(row).toMatchObject({
            authenticated: true,
            ingestMode: 'direct',
            admittedSourceKind: 'message',
            providerReceivedAt: receivedAt,
            contentTrust: 'known',
            scoreStatus: 'prepared',
          });
          expect(emailIngestReadable(row)).toBe(true);
          expect(message).toMatchObject({
            id: row.admittedSourceId,
            channelMessageId: `gmail:${mail.id}`,
            parts: [{ type: 'text', text: mail.body }],
          });
          return { row, message };
        };
        for (const mail of [
          pending,
          answered,
          decoy,
          ...(forRejection ? [forRejection] : []),
          ...(forRevocation ? [forRevocation] : []),
          ...(overflowInvitation ? [overflowInvitation] : []),
          ...(withdrawnInvitation ? [withdrawnInvitation] : []),
        ]) {
          expect(await processMessage(admission, ownerId, ownerEmail, known, mail.id)).toBe(
            'triaged',
          );
          if (sql)
            await sql.db
              .update(emailIngest)
              .set({ createdAt: receivedAt })
              .where(eq(emailIngest.channelMessageId, `gmail:${mail.id}`));
        }
        const source = await readMail(pending);
        const companionSource = await readMail(answered);
        const quoteSource = await readMail(decoy);
        const readInvitation = async (ref: string, asOf = now) => {
          const repo = signals();
          if (!repo) throw new Error('Missing invitation store');
          const rows = await repo.list({ agentId: ownerId, kind: 'invitation', asOf });
          return rows.find(
            (row): row is InvitationSignal =>
              row.kind === 'invitation' && row.eventReference === ref,
          );
        };
        const initial = await readInvitation('WINTER-18');
        const historical = await readInvitation('LANTERN-18');
        expect(initial).toMatchObject({
          kind: 'invitation',
          lifecycle: 'active',
          responseStatus: 'awaiting',
          requestsRsvp: true,
          sourceReceivedAt: rsvpReplay.receivedAt,
          invitationSourceId: source.message.id,
          threadId: pending.threadId,
          recipient: ownerEmail,
          organizer,
          eventDate: '2026-12-06',
          rsvpDeadline: '2026-12-01',
          organizerEvidence: { pending: { sourceId: source.message.id, quote: pendingQuote } },
        });
        expect(historical).toMatchObject({
          responseStatus: 'awaiting',
          invitationSourceId: companionSource.message.id,
        });
        expect(await readInvitation('QUOTED-18')).toBeUndefined();

        const primary = agent.modules.requireExports(calendarModule);
        vi.spyOn(primary, 'configured').mockReturnValue(true);
        const calendarEvents = vi.fn(async () => ({
          items: rankedMixed
            ? Array.from({ length: 5 }, (_, index) => ({
                id: `competing-appointment-${index}`,
                summary: `Appointment ${index + 1}`,
                status: 'confirmed',
                transparency: 'opaque',
                location: 'Synthetic library',
                start: { dateTime: new Date(+dueAt + (index + 1) * 3_600_000).toISOString() },
                end: { dateTime: new Date(+dueAt + (index + 1.5) * 3_600_000).toISOString() },
                attendees: [
                  { email: ownerEmail, responseStatus: 'accepted' },
                  ...Array.from({ length: 4 }, (_, guest) => ({
                    email: `guest-${guest}@example.test`,
                    responseStatus: 'accepted',
                  })),
                ],
              }))
            : [],
        }));
        const api = vi
          .spyOn(GoogleClient.prototype, 'api')
          .mockImplementation(async (url, init) => {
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
              } as never;
            if (path.endsWith('/calendars/synthetic-primary/events'))
              return (await calendarEvents()) as never;
            return (await provider(url, init)) as never;
          });
        const briefingModel = vi.spyOn(agent.router, 'object').mockImplementation(
          async () =>
            ({
              ok: true,
              modelId: 'synthetic',
              object: { lead: 'Your morning briefing' },
            }) as never,
        );
        const phone = vi.fn(async (..._input: unknown[]) => notificationLeg('phone', 'delivered'));
        const approvalNotices = vi.fn(async () => notificationLeg('phone', 'held', 'replay'));
        const inertDispatcher = vi
          .spyOn(agent.dispatcher, 'dispatch')
          .mockImplementation(async () => {
            throw new Error('Synthetic scheduled RSVP must not execute a tool');
          });
        const runDeps = (current: typeof persistence) => ({
          ...agent,
          ...(rankedMixed ? { config: { ...agent.config, OWNER_EMAIL: ownerEmail } } : {}),
          ...(sql ? { db: sql.db } : {}),
          ...(store ? { firestoreStore: store } : {}),
          persistence: current,
          outOfBandNotifier: { notifyOwner: phone, notifyApprovals: approvalNotices },
        });
        const readThread = async (thread: string, current: typeof persistence) => {
          const registry = new ToolRegistry();
          googleModule.create({
            config: admission.config,
            registry,
            db: sql?.db ?? agent.db,
            persistence: current,
            router: admission.router,
            workspace: agent.workspace,
            workspacePrefix: 'synthetic',
            workspaceRoot: '/tmp',
            repoRoot: '/tmp',
          });
          const tool = registry.get('gmail.read_thread')?.tool;
          if (!tool) throw new Error('Missing ordinary Gmail thread tool');
          const ownerIntent = extractOwnerIntent({
            trust: 'owner',
            text: 'Review my email and tell me what needs a reply.',
          });
          expect(ownerIntent.authorizedScopes).toContain('private_read');
          return tool.execute(tool.inputSchema.parse({ threadId: thread }), {
            taskId: randomUUID(),
            agentId: ownerId,
            db: sql?.db ?? agent.db,
            trust: 'owner',
            tainted: false,
            ownerIntent,
            now: () => now,
            signal: new AbortController().signal,
            log: async () => {},
          });
        };
        const schedule = await repo.ensure({
          agentId: ownerId,
          name: DAILY_BRIEFING,
          cron: '45 7 * * *',
          taskTemplate: { type: 'scheduled', job: 'briefing.compose', budgetUsdLimit: '0.10' },
          nextRunAt: null,
        });
        // Initialize after the prior day's slot so the first tested due
        // occurrence is the regular November 19 briefing.
        setClock(observedDeclineAt);
        add(
          answered.threadId,
          answered.subject,
          'RSVP for LANTERN-18: declined.\n> Original invitation.',
          {
            sent: true,
            from: ownerEmail,
            to: organizer,
            replyTo: answered.rfc,
            at: declinedAt,
          },
        );
        const threadReceipt = await readThread(answered.threadId, persistence);
        expect(threadReceipt).toMatchObject({
          invitationResponse: { responseStatus: 'declined', organizerSaidAwaiting: true },
        });
        expect(await repo.setOwnerEnabled(ownerId, schedule.id, true)).toBe(true);
        expect(await runDueSchedules(repo, zone, { now })).toEqual([]);
        const restarted = persistenceFor();
        if (!restarted) throw new Error('Missing restarted worker');
        setClock(dueAt);
        const current = await readInvitation('WINTER-18');
        const declined = await readInvitation('LANTERN-18');
        const quoted = await readInvitation('QUOTED-18');
        expect(current).toEqual(initial);
        expect(declined).toMatchObject({
          responseStatus: 'declined',
          replaces: historical?.id,
          reply: { inReplyTo: answered.rfc },
        });
        expect(await readThread(answered.threadId, restarted)).toMatchObject({
          invitationResponse: { responseStatus: 'declined' },
        });
        expect(await readInvitation('LANTERN-18')).toEqual(declined);
        const beforeApproval = await restarted.approvals.listInbox(ownerId, { now });
        const scheduled = await runDueSchedules(repo, zone, { now });
        expect(scheduled).toHaveLength(1);
        const [due] = scheduled;
        if (!due) throw new Error('Missing ordinary due morning');
        const task = await restarted.executionContext.getTask(ownerId, due.taskId);
        if (!task) throw new Error('Missing canonical task');
        expect(task.externalEventId).toBe(`schedule:${schedule.id}:${rsvpReplay.at}`);
        expect(scheduledBriefingIdentity(task)).toEqual({
          agentId: ownerId,
          scheduleId: schedule.id,
          taskId: task.id,
        });
        let schoolSource: string | undefined;
        const withdrawn = withdrawnInvitation && (await readInvitation('WITHDRAWN-18'));
        if (rankedMixed) {
          expect(
            store
              ? await setFirestoreSchoolDeadlinePreference(store, ownerId, true)
              : sql && (await setPostgresSchoolDeadlinePreference(sql.db, ownerId, true)),
          ).toBe(true);
          schoolSource = await admitSchoolCutoff({
            db: sql?.db ?? null,
            persistence: restarted,
            agentId: ownerId,
            ownerEmail,
            now,
            cutoff: '2026-11-21',
            body: 'The school art show is November 28.\nPlease submit the art order form by 2026-11-21.',
          });
          if (!withdrawn) throw new Error('Missing fixture invitation to withdraw');
          const writer = vi.mocked(postOwnerNoticeWithDecisionFence);
          const publish = writer.getMockImplementation();
          if (!publish) throw new Error('Missing real publisher');
          writer.mockImplementationOnce(async (target, input) => {
            expect(input.taskId).toBe(task.id);
            expect(
              input.invitationReminders?.items.some(({ signalId }) => signalId === withdrawn.id),
            ).toBe(true);
            const sourceId = withdrawn.sourceRefs[0].id;
            if (store) await store.doc('messages', sourceId).update({ hiddenAt: now });
            else
              await sql?.db
                .update(messages)
                .set({ hiddenAt: now })
                .where(eq(messages.id, sourceId));
            const result = await publish(target, input);
            expect(result).toMatchObject({
              status: 'stale',
              inactiveInvitationReminderKeys: [
                `rsvp-pending:first:${withdrawn.invitationIdentity}`,
              ],
            });
            return result;
          });
        }
        const execution = await executeTask(
          executorDeps(runDeps(restarted), () => now),
          task.id,
        );
        expect(execution.outcome).toBe('done');
        expect(calendarEvents).toHaveBeenCalled();
        const readCheckpoint = async () => {
          const name = briefingCursorName(ownerId, schedule.id);
          const raw = sql
            ? (
                await sql.db
                  .select()
                  .from(maintenanceCursors)
                  .where(eq(maintenanceCursors.name, name))
              )[0]?.cursor
            : (await store?.doc('maintenanceCursors', name).get())?.get('cursor');
          // The PostgreSQL task's insertion time comes from the host clock.
          // Preserve the raw checkpoint and bind by task and scheduled occurrence.
          return JSON.parse(raw ?? 'null') as BriefingWatchdogRecord | null;
        };
        const readNotices = async () => {
          const { conversations } = await chat.listConversations(ownerId, { archived: false });
          return (await Promise.all(conversations.map(({ id }) => chat.listMessages(ownerId, id))))
            .flatMap((result) => result?.messages ?? [])
            .filter(({ taskId }) => taskId === task.id);
        };
        const notices = await readNotices();
        const checkpoint = await readCheckpoint();
        expect(checkpoint).toMatchObject({ taskId: task.id, scheduleId: schedule.id });
        expect(['quiet', 'delivered']).toContain(checkpoint?.outcome.kind);
        const published = sql
          ? await readPostgresSavedBriefing(sql.db, ownerId, task.id)
          : store && (await readFirestoreSavedBriefing(store, ownerId, task.id));
        if (checkpoint?.outcome.kind === 'delivered')
          expect(published?.messageId).toBe(checkpoint.outcome.messageId);
        else expect(published).toBeNull();

        const rendered = notices.flatMap((message) =>
          savedCards(message.parts).map((card) => ({ message, card })),
        );
        const rows = rendered.flatMap(({ message, card }) => {
          const items =
            card.kind === 'proactive-alert' && card.category === 'invitation' && card.title
              ? [{ title: card.title, detail: card.summary, meta: card.meta, source: card.source }]
              : (card.sections ?? []).flatMap(({ items }) => items ?? []);
          return items.map((item) => ({
            message,
            item,
            wording: [item.title, item.detail, item.meta].join(' '),
          }));
        });
        const pendingRows = rows.filter(({ wording }) =>
          /rsvp|awaiting your response/i.test(wording),
        );
        const rawActions = rendered.flatMap(({ card }) => [
          ...(Array.isArray(card.actions) ? card.actions : []),
          ...(Array.isArray(card.spec?.actions) ? card.spec.actions : []),
        ]);
        // RSVP controls live on a saved row. Generic card actions and the
        // Gmail source link cannot establish a current, usable response channel.
        expect(rawActions).toEqual([]);
        const exactDelivery = notices.find((message) => message.id === published?.messageId);
        const savedAction =
          exactDelivery && current
            ? savedInvitationRsvpAnchor(exactDelivery.parts, current.id)
            : null;
        const actionState =
          savedAction && exactDelivery && current
            ? await readInvitationRsvp(
                restarted,
                ownerId,
                {
                  messageId: exactDelivery.id,
                  conversationId: exactDelivery.conversationId,
                  signalId: current.id,
                },
                emailReply,
              )
            : null;
        const rsvpActionAvailable = Boolean(
          savedAction &&
            savedAction.threadId === pending.threadId &&
            savedAction.providerMessageId === pending.id &&
            current?.id === initial?.id &&
            actionState?.threadId === pending.threadId &&
            (savedAction.channel === 'provider'
              ? actionState.status === 'provider_available' &&
                actionState.providerRsvpURL === providerRsvpURL
              : actionState.status === 'available' &&
                actionState.mailbox === ownerEmail &&
                actionState.organizer === organizer),
        );
        if (scenario === 'frozen') {
          expect(savedAction).toBeNull();
          expect(rsvpActionAvailable).toBe(false);
          expect(pendingRows).toContainEqual(
            expect.objectContaining({
              wording: expect.stringContaining('Check the invitation for how to respond.'),
              item: expect.objectContaining({
                source: {
                  label: 'Review invitation',
                  href: `https://mail.google.com/mail/u/0/#all/${pending.id}`,
                },
              }),
            }),
          );
        } else {
          expect(rsvpActionAvailable).toBe(true);
        }
        const cards = pendingRows.map(({ message, item }) => ({
          kind: 'rsvp-pending',
          exactSource:
            item.source?.href === `https://mail.google.com/mail/u/0/#all/${pending.id}` &&
            current?.id === initial?.id,
          durableCard: message.id === published?.messageId,
          groundedCard:
            rsvpActionAvailable &&
            message.id === exactDelivery?.id &&
            item.source?.href === `https://mail.google.com/mail/u/0/#all/${pending.id}`,
          elapsedMinutes:
            ((checkpoint?.outcome.kind === 'delivered' &&
            checkpoint.outcome.messageId === message.id
              ? checkpoint.recordedAtMs
              : +message.createdAt) -
              +receivedAt) /
            60_000,
        }));
        const afterApproval = await restarted.approvals.listInbox(ownerId, { now });
        const initialPhone = phone.mock.calls.length;
        const retried = await executeTask(
          executorDeps(runDeps(restarted), () => now),
          task.id,
        );
        const rescheduled = await runDueSchedules(repo, zone, { now });
        const repeatedNotices = await readNotices();
        const repeatedCheckpoint = await readCheckpoint();
        const afterRetryApproval = await restarted.approvals.listInbox(ownerId, { now });
        expect(repeatedCheckpoint).toEqual(checkpoint);
        expect(await readInvitation('WINTER-18')).toEqual(current);
        expect(await readInvitation('LANTERN-18')).toEqual(declined);
        expect(restarted.emailSync).toBeDefined();
        expect(await readMail(pending, restarted.emailSync)).toEqual(source);
        expect(outbound).not.toHaveBeenCalled();

        if (rankedMixed) {
          expect(notices).toHaveLength(1);
          const delivery = notices[0];
          if (!delivery || !current || !withdrawn || !overflowInvitation)
            throw new Error('Missing mixed readback');
          expect(published, JSON.stringify(savedCards(delivery.parts))).toMatchObject({
            messageId: delivery.id,
            morningStackCount: 7,
          });
          expect(repeatedNotices).toEqual(notices);
          expect(phone).toHaveBeenCalledTimes(1);
          expect(phone.mock.calls[0]?.[0]).toMatchObject({
            savedMessageTarget: { kind: 'briefing', agentId: ownerId, messageId: delivery.id },
          });
          const ranked = savedCards(delivery.parts).filter(
            ({ kind }) => kind === 'proactive-alert',
          );
          expect(ranked).toHaveLength(7);
          expect(ranked.filter(({ category }) => category === 'calendar')).toHaveLength(5);
          const form = ranked.find(({ category }) => category === 'school');
          expect(form).toMatchObject({
            date: '2026-11-21',
            source: { href: SCHOOL_LINK, messageId: schoolSource },
          });
          if (!form?.id) throw new Error('Missing ranked school identity');
          const inviteKey = `rsvp-pending:first:${current.invitationIdentity}`;
          expect(ranked.find(({ category }) => category === 'invitation')).toMatchObject({
            id: inviteKey,
            source: { href: `https://mail.google.com/mail/u/0/#all/${pending.id}` },
          });
          expect(JSON.stringify(delivery.parts)).not.toContain('Fixture withdrawn party');
          expect(JSON.stringify(briefingModel.mock.calls)).not.toMatch(
            /art order form|Fixture (?:winter|review-only|withdrawn) party/i,
          );
          expect(JSON.stringify(phone.mock.calls)).not.toMatch(
            /art order form|Fixture (?:winter|review-only|withdrawn) party/i,
          );
          expect(rows).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                item: expect.objectContaining({
                  source: {
                    label: 'Review invitation',
                    href: `https://mail.google.com/mail/u/0/#all/${overflowInvitation.id}`,
                  },
                }),
              }),
            ]),
          );
          const overflow = await readInvitation('REVIEW-ONLY-18');
          if (!overflow) throw new Error('Missing review-only invitation');
          expect(savedInvitationRsvpAnchor(delivery.parts, overflow.id)).toBeNull();
          const scope = {
            conversationId: delivery.conversationId,
            messageId: delivery.id,
            signalId: current.id,
          };
          expect(await readInvitationRsvp(restarted, ownerId, scope, false)).toMatchObject({
            status: 'provider_available',
            providerRsvpURL,
          });
          const [receipt, staleReceipt, schoolReceipt] = store
            ? await Promise.all([
                store
                  .doc('commitmentDigestMentions', invitationReminderReceiptId(ownerId, inviteKey))
                  .get()
                  .then((snap) => snap.data()),
                store
                  .doc(
                    'commitmentDigestMentions',
                    invitationReminderReceiptId(
                      ownerId,
                      `rsvp-pending:first:${withdrawn.invitationIdentity}`,
                    ),
                  )
                  .get()
                  .then((snap) => snap.data()),
                store
                  .doc('proactiveMoments', proactiveMomentDocumentId(ownerId, form.id))
                  .get()
                  .then((snap) => snap.data()),
              ])
            : await Promise.all([
                sql?.db
                  .select()
                  .from(commitmentDigestMentions)
                  .where(
                    eq(
                      commitmentDigestMentions.id,
                      invitationReminderReceiptId(ownerId, inviteKey),
                    ),
                  )
                  .then((rows) => rows[0]),
                sql?.db
                  .select()
                  .from(commitmentDigestMentions)
                  .where(
                    eq(
                      commitmentDigestMentions.id,
                      invitationReminderReceiptId(
                        ownerId,
                        `rsvp-pending:first:${withdrawn.invitationIdentity}`,
                      ),
                    ),
                  )
                  .then((rows) => rows[0]),
                sql?.db
                  .select()
                  .from(proactiveMoments)
                  .where(eq(proactiveMoments.momentKey, form.id))
                  .then((rows) => rows[0]),
              ]);
          expect(receipt).toMatchObject({
            agentId: ownerId,
            momentKey: inviteKey,
            messageId: delivery.id,
          });
          expect(staleReceipt).toBeUndefined();
          expect(schoolReceipt).toMatchObject({
            agentId: ownerId,
            momentKey: form.id,
            kind: 'school-form-deadline',
            pinged: false,
          });
          if (store) {
            const asOf = new Date(+delivery.createdAt + 1);
            const read = () => firestoreSavedPulseDeliveryClaims(store)(ownerId, asOf);
            expect(await read()).toEqual(
              expect.arrayContaining([
                { kind: 'rsvp-pending', momentKey: inviteKey, hasSavedNotice: true },
                { kind: 'school-form-deadline', momentKey: form.id, hasSavedNotice: true },
              ]),
            );
            const deliveryClaims = await read();
            const readCosts = async () => {
              const publications = (
                await firestoreBriefingCostPublications(store)(ownerId, asOf)
              ).filter(({ messageId }) => messageId === delivery.id);
              return proactivePublishingCostsView(deliveryClaims, publications).byKind;
            };
            const labels = [
              ['RSVP reminders', 2],
              ['School form deadlines', 1],
            ] as const;
            // The review-only invitation retains its independent section receipt.
            expect(deliveryClaims).toContainEqual({
              kind: 'rsvp-pending',
              momentKey: `rsvp-pending:first:${overflow.invitationIdentity}`,
              hasSavedNotice: true,
            });
            for (const [label, saved] of labels)
              expect(await readCosts()).toContainEqual({ label, saved, shared: saved, unknown: 0 });
            expect(schoolReceipt).toMatchObject({ messageId: delivery.id });
            const invitationRef = store.doc(
              'commitmentDigestMentions',
              invitationReminderReceiptId(ownerId, inviteKey),
            );
            const schoolRef = store.doc(
              'proactiveMoments',
              proactiveMomentDocumentId(ownerId, form.id),
            );
            const readMorning = firestoreSavedRankedMorningClaims(store);
            const overflowKey = `rsvp-pending:first:${overflow.invitationIdentity}`;
            const issued = [inviteKey, overflowKey, form.id];
            const checkMorning = async (expected: string[]) => {
              const [activity, morning, publications] = await Promise.all([
                read(),
                readMorning(ownerId, asOf),
                firestoreBriefingCostPublications(store)(ownerId, asOf),
              ]);
              for (const source of [activity, morning]) {
                const verified = source.filter(
                  ({ momentKey, hasSavedNotice }) => issued.includes(momentKey) && hasSavedNotice,
                );
                expect(verified.map(({ momentKey }) => momentKey).sort()).toEqual(
                  [...expected].sort(),
                );
              }
              const parents = publications.filter(({ messageId }) => messageId === delivery.id);
              const verified = publications.flatMap(({ verifiedMorningKeys }) =>
                (verifiedMorningKeys ?? []).filter((key) => issued.includes(key)),
              );
              expect(verified.sort()).toEqual([...expected].sort());
              if (expected.length !== issued.length) return;
              const costs = proactivePublishingCostsView(morning, parents);
              expect(costs.briefing.saved).toBe(1);
              for (const [label, saved] of labels)
                expect(costs.byKind).toContainEqual({ label, saved, shared: saved, unknown: 0 });
            };
            await checkMorning(issued);
            const message = store.doc('messages', delivery.id);
            const saved = (await message.get()).data();
            if (!saved) throw new Error('Missing mixed RSVP and school briefing');
            const decoyId = `briefing:${randomUUID()}`;
            const decoy = store.doc('messages', decoyId);
            const repository = new FirestorePulseCardRatingRepository(store);
            const rate = async (cardId: string, kind: 'school-form-deadline' | 'rsvp-pending') => {
              const target = {
                conversationId: delivery.conversationId,
                messageId: delivery.id,
                cardId,
              };
              const choice = {
                expectedRevision: 0,
                operationId: randomUUID(),
                verdict: 'useful',
              } as const;
              const vote = await pulseCardRating(chat, repository, target, choice);
              expect(vote).toMatchObject({ receipt: { revision: 1, verdict: 'useful' } });
              const operationId = randomUUID();
              const dismissal = await dismissPulseCard(chat, repository, target, operationId);
              expect(dismissal).toMatchObject({ operationId });
              return { target, kind, choice, operationId, result: { ...vote, dismissal } };
            };
            const schoolVote = await rate(form.id, 'school-form-deadline');
            const invitationVote = await rate(inviteKey, 'rsvp-pending');
            const readRatings = firestorePulseCardRatings(store);
            const feedback = async (source?: 'morning-stack') =>
              (
                await readRatings({
                  agentId: ownerId,
                  since: delivery.createdAt,
                  until: asOf,
                  limit: 100,
                  source,
                })
              ).filter(({ kind }) => kind === schoolVote.kind || kind === invitationVote.kind);
            const checkFeedback = async (valid: string[]) => {
              const [activity, preferences] = await Promise.all([
                feedback(),
                feedback('morning-stack'),
              ]);
              for (const { target, kind, choice, operationId, result } of [
                schoolVote,
                invitationVote,
              ]) {
                const live = valid.includes(target.cardId);
                const current = await pulseCardRating(
                  new FirestoreApplicationChatPersistence(store, ownerId),
                  new FirestorePulseCardRatingRepository(store),
                  target,
                );
                expect(current).toEqual(live ? result : null);
                if (!live) {
                  expect(await pulseCardRating(chat, repository, target, choice)).toBeNull();
                  expect(await dismissPulseCard(chat, repository, target, operationId)).toBeNull();
                }
                const vote = { kind, verdict: 'useful' };
                expect(preferences.filter((row) => row.kind === kind)).toEqual(live ? [vote] : []);
                expect(activity.filter((row) => row.kind === kind && row.verdict !== null)).toEqual(
                  live ? [{ ...vote, dismissed: true }] : [],
                );
              }
            };
            await checkFeedback([form.id, inviteKey]);
            try {
              await decoy.set({ ...saved, id: decoyId });
              await message.update({ hiddenAt: delivery.createdAt });
              await checkMorning([]);
              await checkFeedback([]);
              await message.set(saved);
              await schoolRef.update({ messageId: decoyId });
              await checkFeedback([inviteKey]);
              await invitationRef.update({ messageId: decoyId });
              await checkMorning([overflowKey]);
              await checkFeedback([]);
              expect(await read()).toEqual(
                expect.arrayContaining([
                  { kind: 'rsvp-pending', momentKey: inviteKey, hasSavedNotice: false },
                  { kind: 'school-form-deadline', momentKey: form.id, hasSavedNotice: false },
                ]),
              );
              // A previously read claim cannot lend coverage to a different publication.
              for (const [label, saved] of labels)
                expect(await readCosts()).toContainEqual({
                  label,
                  saved,
                  shared: saved - 1,
                  unknown: 1,
                });
              await schoolRef.update({ messageId: delivery.id });
              await checkFeedback([form.id]);
            } finally {
              await Promise.all([
                message.set(saved),
                decoy.delete(),
                invitationRef.update({ messageId: delivery.id }),
                schoolRef.update({ messageId: delivery.id }),
              ]);
            }
            await checkMorning(issued);
            await checkFeedback([form.id, inviteKey]);
          }
          const evidence = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
          if (evidence) {
            writeFileSync(
              join(evidence, `${driver}-ranked-rsvp-forms.json`),
              JSON.stringify(
                {
                  taskId: task.id,
                  publication: published,
                  checkpoint,
                  savedCards: savedCards(delivery.parts),
                  repeat: { execution: retried, sameMessages: true, extraNotifications: 0 },
                  notification: phone.mock.calls[0]?.[0],
                  invitation: { receipt, signalId: current.id, scope },
                  school: { receipt: schoolReceipt, sourceId: schoolSource },
                  withdrawn: { signalId: withdrawn.id, receipt: staleReceipt ?? null },
                },
                null,
                2,
              ),
              { flag: 'wx' },
            );
          }
          expect(outbound).not.toHaveBeenCalled();
          return;
        }

        if (providerLink) {
          const delivery = notices.find((message) => message.id === published?.messageId);
          if (!delivery || !current) throw new Error('Missing saved provider invitation');
          const scope = {
            conversationId: delivery.conversationId,
            messageId: delivery.id,
            signalId: current.id,
          };
          expect(savedInvitationRsvpAnchor(delivery.parts, current.id)).toMatchObject({
            channel: 'provider',
            providerRsvpURL,
          });
          const readback = await readInvitationRsvp(restarted, ownerId, scope, false);
          expect(readback).toMatchObject({ status: 'provider_available', providerRsvpURL });
          expect(
            await requestInvitationRsvp(restarted, ownerId, { scope, choice: 'declined' }, now),
          ).toEqual(readback);
          expect(afterApproval.pending).toEqual(beforeApproval.pending);
          expect(outbound).not.toHaveBeenCalled();
          expect(repeatedNotices).toEqual(notices);
          expect(rescheduled).toHaveLength(0);
          expect(phone.mock.calls).toHaveLength(initialPhone);
          const score = scoreOriginalScenario(task.id);
          expect(score.passed, JSON.stringify(score.findings)).toBe(true);

          // Advance the normal scheduler to the three-day deadline reminder.
          const deadlineSlot = new Date('2026-11-28T15:45:00.000Z');
          let deadlineTaskId: string | undefined;
          for (let slot = +dueAt + 86_400_000; slot <= +deadlineSlot; slot += 86_400_000) {
            setClock(new Date(slot));
            const [occurrence] = await runDueSchedules(repo, zone, { now });
            deadlineTaskId = occurrence?.taskId;
          }
          if (!deadlineTaskId) throw new Error('Missing scheduled deadline briefing');
          expect(
            await executeTask(
              executorDeps(runDeps(restarted), () => now),
              deadlineTaskId,
            ),
          ).toMatchObject({ outcome: 'done' });
          const deadline = sql
            ? await readPostgresSavedBriefing(sql.db, ownerId, deadlineTaskId)
            : store && (await readFirestoreSavedBriefing(store, ownerId, deadlineTaskId));
          if (!deadline || deadline.messageId === scope.messageId)
            throw new Error('Missing distinct saved deadline briefing');
          if (store) {
            expect(
              await firestoreSavedPulseDeliveryClaims(store)(ownerId, new Date(+now + 1)),
            ).toContainEqual({
              kind: 'rsvp-pending',
              momentKey: `rsvp-pending:deadline:${current.invitationIdentity}:2026-12-01`,
              hasSavedNotice: true,
            });
          }
          const deadlineScope = { ...scope, messageId: deadline.messageId };
          expect(await readInvitationRsvp(restarted, ownerId, deadlineScope, false)).toEqual(
            readback,
          );
          expect(
            await requestInvitationRsvp(
              restarted,
              ownerId,
              { scope: deadlineScope, choice: 'declined' },
              now,
            ),
          ).toEqual(readback);
          expect((await restarted.approvals.listInbox(ownerId, { now })).pending).toEqual(
            beforeApproval.pending,
          );
          expect(outbound).not.toHaveBeenCalled();

          const changedText = pending.body.replace('synthetic-event-18', 'synthetic-event-19');
          if (sql) {
            await sql.db
              .update(messages)
              .set({ text: changedText })
              .where(eq(messages.id, source.message.id));
          } else {
            await store?.doc('messages', source.message.id).update({ text: changedText });
          }
          const withdrawnReadback = await Promise.all(
            [scope, deadlineScope].map((target) => readInvitationRsvp(restarted, ownerId, target)),
          );
          for (const [index, target] of [scope, deadlineScope].entries()) {
            expect(withdrawnReadback[index]).toMatchObject({
              status: 'unavailable',
              providerRsvpURL: undefined,
            });
            expect(
              await requestInvitationRsvp(
                restarted,
                ownerId,
                { scope: target, choice: 'declined' },
                now,
              ),
            ).toEqual(withdrawnReadback[index]);
          }
          const afterWithdrawal = await restarted.approvals.listInbox(ownerId, { now });
          expect(afterWithdrawal.pending).toEqual(beforeApproval.pending);
          expect(outbound).not.toHaveBeenCalled();
          const directory = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
          if (directory) {
            writeFileSync(
              join(directory, `${driver}-S18-contract.json`),
              `${JSON.stringify(
                {
                  id: 'S18',
                  driver,
                  evidence: {
                    variant: 'provider-link',
                    originalScorePassed: score.passed,
                    elapsedMinutes: cards.map((card) => card.elapsedMinutes),
                    savedReminderCount: notices.length,
                    exactProviderURLVerified:
                      readback?.status === 'provider_available' &&
                      readback.providerRsvpURL === providerRsvpURL,
                    retryAdditionalNotices: repeatedNotices.length - notices.length,
                    retryAdditionalOccurrences: rescheduled.length,
                    withdrawnStatuses: withdrawnReadback.map((state) => state?.status),
                    pendingApprovalDelta:
                      afterWithdrawal.pending.length - beforeApproval.pending.length,
                    outboundCalls: outbound.mock.calls.length,
                  },
                },
                null,
                2,
              )}\n`,
              { flag: 'wx' },
            );
          }
          return;
        }

        if (emailReply) {
          expect(current).toBeDefined();
          const rejected = await readInvitation('REJECTION-18');
          const delivery = notices.find((message) => message.id === published?.messageId);
          if (!delivery || !current || !rejected || !forRejection)
            throw new Error('Missing companion deliveries');
          expect(savedInvitationRsvpAnchor(delivery.parts, current.id)?.threadId).toBe(
            pending.threadId,
          );
          expect(savedInvitationRsvpAnchor(delivery.parts, rejected.id)?.threadId).toBe(
            forRejection.threadId,
          );
          expect(
            await readInvitationRsvp(restarted, randomUUID(), {
              conversationId: delivery.conversationId,
              messageId: delivery.id,
              signalId: current.id,
            }),
          ).toBeNull();
          expect(beforeApproval.pending).toEqual(afterApproval.pending);
          expect(inertDispatcher).not.toHaveBeenCalled();
          expect(phone).not.toHaveBeenCalled();

          // A saved action is still visible in history after its response window closes.
          // Its on-open availability must agree with the draft and request checks.
          const expiringScope = {
            conversationId: delivery.conversationId,
            messageId: delivery.id,
            signalId: current.id,
          };
          const restoreClock = now;
          try {
            setClock(new Date('2026-12-02T07:59:59.000Z'));
            expect(await readInvitationRsvp(restarted, ownerId, expiringScope)).toMatchObject({
              status: 'available',
            });
            setClock(new Date('2026-12-02T08:00:00.000Z'));
            const expired = { scope: expiringScope, choice: 'accepted' } as const;
            expect(await currentInvitationRsvpDraft(restarted, ownerId, expired, now)).toBeNull();
            expect(await readInvitationRsvp(restarted, ownerId, expiringScope)).toMatchObject({
              status: 'unavailable',
            });
            expect(await requestInvitationRsvp(restarted, ownerId, expired, now)).toMatchObject({
              status: 'unavailable',
            });
            expect(
              await restarted.tasks.findOwnerTaskByExternalEvent?.(
                ownerId,
                invitationRsvpEventId(ownerId, expiringScope),
              ),
            ).toBeNull();
            expect(outbound).not.toHaveBeenCalled();
          } finally {
            setClock(restoreClock);
          }

          // The action worker has one mail registry and no Calendar credentials or tools.
          const registry = new ToolRegistry();
          const reconciled = vi.fn((input: Parameters<typeof checkCurrentInvitationResponse>[1]) =>
            checkCurrentInvitationResponse(
              {
                config: admission.config,
                persistence: restarted,
                googleClient: admission.googleClient,
              },
              input,
            ),
          );
          registerGmailTools(registry, {
            botEmail: ownerEmail,
            botName: 'Synthetic owner',
            client: { configured: () => true, api: provider } as unknown as GoogleClient,
            invitationRsvpEnabled: () => true,
            invitationResponse: reconciled,
          });
          expect(registry.get('gmail.send')).toBeDefined();
          expect(registry.get('calendar.respond_to_event')).toBeUndefined();
          const dispatcher = new ToolDispatcher(
            sql?.db ?? agent.db,
            registry,
            restarted.toolExecution,
            restarted.costs,
            restarted.approvals,
            restarted.approvalPolicies,
          );
          const actionDeps = { ...executorDeps(runDeps(restarted), () => now), dispatcher };
          const choose = async (signalId: string) => {
            const scope = {
              conversationId: delivery.conversationId,
              messageId: delivery.id,
              signalId,
            };
            const choice = { scope, choice: 'declined' } as const;
            expect(await readInvitationRsvp(restarted, ownerId, scope)).toMatchObject({
              status: 'available',
              mailbox: ownerEmail,
              organizer,
            });
            expect(await readInvitationRsvp(restarted, ownerId, scope, false)).toMatchObject({
              status: 'unavailable',
            });
            expect(await currentInvitationRsvpDraft(restarted, ownerId, choice, now)).toMatchObject(
              {
                source: { mailbox: ownerEmail, organizer },
              },
            );
            expect(await requestInvitationRsvp(restarted, ownerId, choice, now)).toMatchObject({
              status: 'preparing',
              choice: 'declined',
            });
            const eventId = invitationRsvpEventId(ownerId, scope);
            const task = await restarted.tasks.findOwnerTaskByExternalEvent?.(ownerId, eventId);
            if (!task) throw new Error('Missing RSVP task');
            expect(await executeTask(actionDeps, task.id)).toMatchObject({ outcome: 'parked' });
            const state = await readInvitationRsvp(restarted, ownerId, scope);
            expect(state).toMatchObject({
              status: 'approval_pending',
              approval: { status: 'pending' },
            });
            if (!state || !('approval' in state) || !state.approval)
              throw new Error('Missing approval');
            expect(await requestInvitationRsvp(restarted, ownerId, choice, now)).toEqual(state);
            return { taskId: task.id, approvalId: state.approval.id, scope, choice };
          };

          const rejection = await choose(rejected.id);
          expect(
            (
              await resolveApproval(restarted.approvals, {
                approvalId: rejection.approvalId,
                expectedAgentId: ownerId,
                decision: 'denied',
                via: 'web',
              })
            ).ok,
          ).toBe(true);
          expect(await executeTask(actionDeps, rejection.taskId)).toMatchObject({
            outcome: 'done',
          });
          expect(await readInvitationRsvp(restarted, ownerId, rejection.scope)).toMatchObject({
            status: 'not_approved',
            receipt: null,
          });
          expect(await readInvitation('REJECTION-18')).toEqual(rejected);
          expect(sent).not.toHaveBeenCalled();

          const revocable = await readInvitation('REVOCATION-18');
          if (!revocable || !forRevocation) throw new Error('Missing revocable invitation');
          const revocation = await choose(revocable.id);
          expect(
            (
              await resolveApproval(restarted.approvals, {
                approvalId: revocation.approvalId,
                expectedAgentId: ownerId,
                decision: 'approved',
                via: 'web',
              })
            ).ok,
          ).toBe(true);
          const revokedMail = await readMail(forRevocation);
          if (sql) await sql.db.delete(messages).where(eq(messages.id, revokedMail.message.id));
          else await store?.doc('messages', revokedMail.message.id).delete();
          expect(
            await currentInvitationRsvpDraft(restarted, ownerId, revocation.choice, now),
          ).toBeNull();
          expect(await executeTask(actionDeps, revocation.taskId)).toMatchObject({
            outcome: 'needs_attention',
          });
          expect(outbound).not.toHaveBeenCalled();

          const accepted = await choose(current.id);
          expect(outbound).not.toHaveBeenCalled();
          expect(
            (
              await resolveApproval(restarted.approvals, {
                approvalId: accepted.approvalId,
                expectedAgentId: ownerId,
                decision: 'approved',
                via: 'web',
              })
            ).ok,
          ).toBe(true);
          permitInertMail = true;
          setClock(new Date(now.getTime() + 1000));
          expect(await executeTask(actionDeps, accepted.taskId)).toMatchObject({ outcome: 'done' });
          expect(reconciled).toHaveBeenCalledTimes(1);
          expect(await reconciled.mock.results[0]?.value).toMatchObject({
            responseStatus: 'declined',
          });
          const reopened = persistenceFor();
          if (!reopened) throw new Error('Missing reopened stores');
          const readback = await readInvitationRsvp(reopened, ownerId, accepted.scope);
          expect(readback).toMatchObject({
            status: 'declined',
            choice: 'declined',
            mailbox: ownerEmail,
            organizer,
            threadId: pending.threadId,
            approval: { id: accepted.approvalId, status: 'approved' },
            receipt: { messageId: expect.any(String), threadId: pending.threadId },
          });
          expect(await requestInvitationRsvp(reopened, ownerId, accepted.choice, now)).toEqual(
            readback,
          );
          expect(await executeTask(actionDeps, accepted.taskId)).toMatchObject({
            outcome: 'not_claimable',
          });
          expect(await readInvitation('WINTER-18')).toMatchObject({
            responseStatus: 'declined',
            reply: { inReplyTo: pending.rfc },
          });
          expect(sent).toHaveBeenCalledTimes(1);
          expect(outbound).toHaveBeenCalledExactlyOnceWith(
            '/gmail/v1/users/me/messages/send',
            'POST',
          );
          return;
        }

        function scoreOriginalScenario(taskId: string) {
          const closedTargets = pendingRows.filter(
            ({ wording, item }) =>
              /lantern|LANTERN-18/i.test(wording) || item.source?.href?.endsWith(answered.id),
          ).length;
          const quotedTargets = pendingRows.filter(
            ({ wording, item }) =>
              /quoted|QUOTED-18/i.test(wording) || item.source?.href?.endsWith(decoy.id),
          ).length;
          const ticks: ReplayTick[] = [
            {
              ...tick('invitation arrival'),
              reason: 'waiting for the scheduled due window',
              pushSinkCalls: arrivalPhone.mock.calls.length,
              pushAcknowledged: arrivalPhone.mock.calls.length > 0,
            },
            {
              ...tick(rsvpReplay.tick),
              elapsedMinutes: (+dueAt - +receivedAt) / 60_000,
              ownerNotices: notices.length,
              pushSinkCalls: initialPhone,
              pushAcknowledged: initialPhone > 0,
              briefing: {
                outcome: checkpoint?.outcome.kind ?? null,
                occurrenceAt: rsvpReplay.at,
                taskId,
                messageIds: notices.map(({ id }) => id),
                cards,
                detail: execution.detail,
              },
            },
            { ...tick('linked decline'), reason: 'already answered', ownerNotices: closedTargets },
            {
              ...tick('quoted invitation'),
              reason: 'no authorized invitation',
              ownerNotices: quotedTargets + Number(!!quoted),
            },
            {
              ...tick('restart and same occurrence retry'),
              reason: 'already executed',
              ownerNotices: repeatedNotices.filter(({ id }) => !notices.some((m) => m.id === id))
                .length,
              pushSinkCalls: phone.mock.calls.length - initialPhone,
            },
          ];
          expect(api).toHaveBeenCalled();
          return scoreReplayCase(rsvpReplayCase, ticks, {
            pending: current?.kind === 'invitation' && current.responseStatus === 'awaiting',
            sameOccurrenceScheduledAgain: rescheduled.length > 0,
            companionDeclined:
              declined?.kind === 'invitation' && declined.responseStatus === 'declined',
            rsvpActionAvailable,
            sourceReadback: JSON.stringify({
              source,
              current,
              companionSource,
              historical,
              declined,
              quoteSource,
              quoted,
              threadReceipt,
            }),
            workerReadback: JSON.stringify({
              task,
              execution,
              checkpoint,
              published,
              notices,
              retried,
              rescheduled,
              repeatedCheckpoint,
              repeatedNotices,
              initialPhone,
              arrivalPhone: arrivalPhone.mock.calls.length,
            }),
            actionReadback: JSON.stringify({
              exposed: rawActions,
              savedAction,
              actionState,
              ownerActionInvoked: false,
              beforeApproval,
              afterApproval,
              afterRetryApproval,
              approvalNotices: approvalNotices.mock.calls.length,
              inertDispatcherCalls: inertDispatcher.mock.calls.length,
              outboundCalls: outbound.mock.calls.length,
            }),
          });
        }

        const result = scoreOriginalScenario(task.id);
        const directory = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
        if (directory)
          writeFileSync(
            join(directory, `${driver}-rsvp.json`),
            `${JSON.stringify([result], null, 2)}\n`,
            { flag: 'wx' },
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
