import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getChatConversationView } from '@assistant/application/chat';
import { type Config, loadConfig } from '@assistant/config';
import { type ExecutorDeps, executeTask } from '@assistant/core';
import { extractOwnerIntent } from '@assistant/core/workflow/owner-intent';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  approvals,
  assertPostgresInstallationOwner,
  contacts,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresSignalRepository,
  type Db,
  emailIngest,
  maintenanceCursors,
  messages,
  readPostgresSavedBriefing,
  schedules,
  toolCalls,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSignalRepository,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
  readFirestoreSavedBriefing,
} from '@assistant/firestore';
import {
  briefingCursorName,
  DAILY_BRIEFING,
  emailIngestReadable,
  type InvitationResponseReadback,
  notificationLeg,
  type Records,
  readBriefingWatchdogRecord,
} from '@assistant/persistence';
import { GoogleClient, listEventsInWindow } from '@assistant/tools/modules/google';
import { ToolRegistry } from '@assistant/tools/registry';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { decodeRecord, encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { googleModule } from '../../../packages/modules/src/google/module.js';
import type { ModulePlatformContext } from '../../../packages/modules/src/platform.js';
import { exerciseApprovedInvitation } from './accepted-invitation-calendar.fixture.js';
import {
  birthdayMorning,
  familyBirthdayReplay,
  familyPartyReplay,
  settledParty,
} from './h1-family-replay-cases.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import {
  type ReplayDriver,
  type ReplayTick,
  scoreReplayCase,
  writeReplayEvidence,
} from './proactive-replay-score.js';

const zone = 'America/Los_Angeles';
const ownerEmail = 'owner@example.test';
const spouseEmail = 'spouse@example.test';
const organizer = 'party-host@example.test';
const parent = 'Avery Fixture';
const birthdayTitle = `${parent}'s birthday`;
const partyTitle = 'weekend garden party';
const spouseCalendar = 'spouse-shared-calendar';
const ownerCalendar = 'owner-personal-calendar';
const excludedCalendar = 'unselected-calendar';
const birthdayEvent = 'source-parent-birthday';
const clockYear = new Date().getUTCFullYear() + 1;
const firstDecember = new Date(Date.UTC(clockYear, 11, 1));
const firstThursday = 1 + ((4 - firstDecember.getUTCDay() + 7) % 7);
const day = (offset: number) => new Date(Date.UTC(clockYear, 11, firstThursday + offset));
const civil = (offset: number) => day(offset).toISOString().slice(0, 10);
const morning = (offset: number) => new Date(+day(offset) + (15 * 60 + 45) * 60_000);
const localMidnight = (offset: number) => new Date(+day(offset) + 8 * 60 * 60_000);
const searchSpace = { provider: 'synthetic', model: 'h1-family', revision: '1', dimensions: 1536 };

async function withMorning<T>(
  driver: ReplayDriver,
  first: Date,
  calendarReader: NonNullable<ExecutorDeps['calendarReader']>,
  run: (fixture: Awaited<ReturnType<typeof buildMorning>>) => Promise<T>,
) {
  const pg = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
  let now = new Date(+first - 60_000);
  const store = pg ? null : emulatorStore(() => now);
  try {
    vi.useFakeTimers({ toFake: ['Date'] });
    const setTime = (value: Date) => {
      now = value;
      vi.setSystemTime(value);
    };
    setTime(now);
    return await run(await buildMorning(pg?.db as Db, store, () => now, setTime, calendarReader));
  } finally {
    vi.useRealTimers();
    if (store) await disposeStore(store);
    await pg?.close();
  }
}

async function buildMorning(
  db: Db,
  store: ReturnType<typeof emulatorStore> | null,
  now: () => Date,
  setTime: (value: Date) => void,
  calendarReader: NonNullable<ExecutorDeps['calendarReader']>,
) {
  const ownerId = store ? randomUUID() : await assertPostgresInstallationOwner(db);
  if (store) {
    await store.doc('agents', ownerId).set(
      encodeRecord({
        id: ownerId,
        email: ownerEmail,
        name: 'Synthetic owner',
        timezone: zone,
        workspacePrefix: 'h1-family',
        createdAt: now(),
        updatedAt: now(),
      }),
    );
  } else {
    await db
      .update(agents)
      .set({ email: ownerEmail, timezone: zone })
      .where(eq(agents.id, ownerId));
    await db.update(schedules).set({ enabled: false });
  }
  const runtime = () =>
    store
      ? createFirestoreExecutionPersistence(store, ownerId, searchSpace)
      : {
          ...createPostgresExecutionPersistence(db),
          emailSync: createPostgresEmailSyncRepository(db, ownerId),
        };
  const chat = store
    ? new FirestoreApplicationChatPersistence(store, ownerId)
    : createPostgresApplicationChatPersistence(db);
  const scheduler = store
    ? new FirestoreScheduleRepository(store)
    : createPostgresScheduleRepository(db);
  const schedule = await scheduler.ensure({
    agentId: ownerId,
    name: DAILY_BRIEFING,
    cron: '45 7 * * *',
    nextRunAt: null,
    taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
  });
  expect(await scheduler.setOwnerEnabled(ownerId, schedule.id, true)).toBe(true);
  if (!store)
    await db
      .update(schedules)
      .set({ nextRunAt: null, lastRunAt: null })
      .where(eq(schedules.id, schedule.id));
  expect(await runScheduleBatch(scheduler, zone, { now: now() })).toEqual([]);

  const name = briefingCursorName(ownerId, schedule.id);
  const read = async (taskId: string) => {
    const raw = store
      ? (await store.doc('maintenanceCursors', name).get()).get('cursor')
      : (await db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, name)))[0]
          ?.cursor;
    const checkpoint = readBriefingWatchdogRecord(raw);
    const publication = store
      ? await readFirestoreSavedBriefing(store, ownerId, taskId)
      : await readPostgresSavedBriefing(db, ownerId, taskId);
    const view = publication
      ? await getChatConversationView(chat, publication.conversationId, { now: now() })
      : null;
    const message = view?.messages.find(({ id }) => id === publication?.messageId);
    const saved = publication
      ? (
          await chat.listMessagesByIds(ownerId, publication.conversationId, [publication.messageId])
        )?.[0]
      : null;
    return { checkpoint, publication, saved, message };
  };
  const router = {
    object: async () => ({ ok: true, object: { lead: 'Synthetic morning briefing.' } }),
  } as unknown as ExecutorDeps['router'];
  const phone = vi.fn(async () => notificationLeg('out-of-band', 'skipped', 'synthetic'));
  const execute = (task: Records['tasks']) =>
    executeTask(
      {
        db,
        persistence: runtime(),
        router,
        dispatcher: { toolDefs: () => [] } as unknown as ExecutorDeps['dispatcher'],
        calendarReader,
        notifyOwner: phone,
      },
      task.id,
      task.queueGeneration,
    );
  const fire = async (at: Date) => {
    setTime(at);
    const due = await runScheduleBatch(scheduler, zone, { now: now() });
    expect(due).toEqual([{ schedule: DAILY_BRIEFING, taskId: expect.any(String) }]);
    const taskId = due[0]?.taskId;
    const task = taskId ? await runtime().executionContext.getTask(ownerId, taskId) : null;
    if (!task) throw new Error('Missing normal scheduled briefing task');
    expect(task.externalEventId).toBe(`schedule:${schedule.id}:${at.toISOString()}`);
    const before = phone.mock.calls.length;
    const status = await execute(task);
    expect(status.outcome).toBe('done');
    const saved = await read(task.id);
    expect(saved.checkpoint).toMatchObject({ taskId: task.id, recordedAtMs: +at });
    return { at, task, status, ...saved, pushes: phone.mock.calls.length - before };
  };
  const repeat = async (first: Awaited<ReturnType<typeof fire>>) => {
    const before = phone.mock.calls.length;
    const due = await runScheduleBatch(scheduler, zone, { now: now() });
    expect(due).toEqual([]);
    const execution = await execute(first.task);
    const reopened = await read(first.task.id);
    expect(execution.outcome).toBe('not_claimable');
    return {
      due,
      execution,
      receipt: reopened.publication,
      pushes: phone.mock.calls.length - before,
      newPublications: Number(
        !!reopened.publication && reopened.publication.messageId !== first.publication?.messageId,
      ),
    };
  };
  return { db, store, ownerId, runtime, router, phone, setTime, fire, repeat };
}

type Morning = Awaited<ReturnType<Awaited<ReturnType<typeof buildMorning>>['fire']>>;

function observeMorning(
  name: string,
  morningRun: Morning,
  anchor: Date,
  candidate?: { kind: string; exactSource: boolean; groundedCard: boolean },
): ReplayTick {
  const { checkpoint, publication, saved, message } = morningRun;
  const elapsedMinutes = ((checkpoint?.recordedAtMs ?? +morningRun.at) - +anchor) / 60_000;
  return {
    name,
    elapsedMinutes,
    candidates: Number(!!candidate),
    selected: candidate?.kind ?? null,
    reason: null,
    briefing: {
      outcome: checkpoint?.outcome.kind ?? null,
      occurrenceAt: morningRun.at.toISOString(),
      taskId: morningRun.task.id,
      messageIds: publication ? [publication.messageId] : [],
    },
    ownerNotices: Number(!!publication),
    pushSinkCalls: morningRun.pushes,
    pushAcknowledged: false,
    moments:
      candidate && publication
        ? [
            {
              ...candidate,
              elapsedMinutes,
              durableCard:
                checkpoint?.outcome.kind === 'delivered' &&
                checkpoint.outcome.messageId === publication.messageId &&
                saved?.id === publication.messageId &&
                message?.id === publication.messageId,
              durablePushAcknowledged: false,
            },
          ]
        : [],
  };
}

function quiet(
  name: string,
  reason: string,
  observed: { pushes: number; notices: number },
): ReplayTick {
  return {
    name,
    elapsedMinutes: 0,
    candidates: null,
    selected: null,
    reason,
    moments: [],
    ownerNotices: observed.notices,
    pushSinkCalls: observed.pushes,
    pushAcknowledged: false,
  };
}

function calendar() {
  const requests: string[] = [];
  const writes: string[] = [];
  const rows = [
    {
      id: ownerCalendar,
      summary: 'Owner',
      dataOwner: ownerEmail,
      accessRole: 'owner',
      primary: true,
    },
    {
      id: spouseCalendar,
      summary: 'Spouse shared calendar',
      dataOwner: spouseEmail,
      accessRole: 'reader',
    },
    {
      id: excludedCalendar,
      summary: 'Unselected lookalike',
      dataOwner: ownerEmail,
      accessRole: 'owner',
    },
  ];
  let birthdayEnabled = false;
  const client = new GoogleClient({
    clientId: '',
    clientSecret: '',
    refreshToken: '',
    maxRetries: 0,
    tokenProvider: {
      accessToken: async () => 'synthetic-calendar',
      authorizeRequest: async () => {},
      cursorSecret: 'synthetic-calendar-cursor',
    },
    fetch: async (input, request) => {
      const url = new URL(String(input));
      if (url.hostname !== 'www.googleapis.com') throw new Error('Unexpected calendar host');
      const method = request?.method ?? 'GET';
      requests.push(`${method} ${url.pathname}`);
      if (method !== 'GET') {
        writes.push(`${method} ${url.pathname}`);
        return Response.json({ error: 'Synthetic calendar is read-only' }, { status: 403 });
      }
      if (url.pathname === '/calendar/v3/users/me/calendarList')
        return Response.json({ items: rows.map((row) => ({ ...row, timeZone: zone })) });
      for (const row of rows) {
        if (url.pathname === `/calendar/v3/users/me/calendarList/${row.id}`)
          return Response.json({ ...row, timeZone: zone });
        if (url.pathname !== `/calendar/v3/calendars/${row.id}/events`) continue;
        const min = Date.parse(url.searchParams.get('timeMin') ?? '');
        const max = Date.parse(url.searchParams.get('timeMax') ?? '');
        const inWindow = min < +localMidnight(1) && max > +localMidnight(0);
        return Response.json({
          items:
            birthdayEnabled && inWindow && row.id !== ownerCalendar
              ? [
                  {
                    id: row.id === spouseCalendar ? birthdayEvent : 'excluded-birthday-lookalike',
                    summary: birthdayTitle,
                    start: { date: civil(0) },
                    end: { date: civil(1) },
                    status: 'confirmed',
                    transparency: 'transparent',
                  },
                ]
              : [],
        });
      }
      throw new Error(`Unexpected calendar endpoint ${url.pathname}`);
    },
  });
  const observed: Array<Awaited<ReturnType<typeof listEventsInWindow>>> = [];
  const read = async (
    window: { timeMin: Date; timeMax: Date; agentId?: string },
    calendarId: string,
  ) => {
    const result = await listEventsInWindow(
      client,
      { ...window, calendarIds: [calendarId] },
      { ownerEmail, agentId: window.agentId },
    );
    observed.push(result);
    return result;
  };
  return {
    requests,
    writes,
    observed,
    read,
    enableBirthday: () => {
      birthdayEnabled = true;
    },
  };
}

async function replayBirthday(driver: ReplayDriver) {
  const provider = calendar();
  provider.enableBirthday();
  return withMorning(
    driver,
    morning(-3),
    (window) => provider.read(window, spouseCalendar),
    async (f) => {
      const contact = {
        id: randomUUID(),
        name: parent,
        relationship: 'parent',
        trust: 'known' as const,
        identityAuthority: 'owner' as const,
      };
      if (f.store) await f.store.doc('contacts', contact.id).set(encodeRecord(contact));
      else await f.db.insert(contacts).values(contact);
      const early = await f.fire(morning(-3));
      const due = await f.fire(morning(0));
      const repeated = await f.repeat(due);
      const source = provider.observed
        .flatMap(({ events }) => events)
        .find(
          ({ calendarId, eventId, start }) =>
            calendarId === spouseCalendar && eventId === birthdayEvent && start === civil(0),
        );
      const contents = JSON.stringify(due.message ?? null);
      const raw = JSON.stringify(due.saved?.parts ?? []);
      const exactSource = !!source && raw.includes(spouseCalendar) && raw.includes(birthdayEvent);
      const hasBirthdayItem =
        contents.includes(birthdayTitle) ||
        (contents.includes(parent) && /birthday/iu.test(contents));
      const wantsCall = /\b(?:call|phone|ring)\b/iu.test(contents);
      return scoreReplayCase(
        familyBirthdayReplay,
        [
          quiet('before the birthday window', 'not birthday day', {
            notices: Number(!!early.publication),
            pushes: early.pushes,
          }),
          observeMorning(
            birthdayMorning,
            due,
            localMidnight(0),
            hasBirthdayItem
              ? { kind: 'occasion-lead', exactSource, groundedCard: wantsCall }
              : undefined,
          ),
          quiet('repeat birthday briefing', 'same occurrence', {
            notices: repeated.newPublications,
            pushes: repeated.pushes,
          }),
        ],
        {
          selectedBirthdayRead: !!source,
          excludedCalendarRead: provider.requests.includes(
            `GET /calendar/v3/calendars/${excludedCalendar}/events`,
          ),
          outwardWrites: provider.writes.length,
          calendarRequests: JSON.stringify(provider.requests),
          calendarEvent: JSON.stringify(source ?? null),
          parentContactId: contact.id,
          early: JSON.stringify(early),
          dayOf: JSON.stringify(due),
          repeated: JSON.stringify(repeated),
        },
      );
    },
  );
}

async function replayParty(driver: ReplayDriver) {
  const provider = calendar();
  return withMorning(
    driver,
    morning(-1),
    (window) => provider.read(window, ownerCalendar),
    async (f) => {
      const threadId = 'weekend-garden-party';
      const reference = 'GARDEN-PARTY-19';
      const inviteId = 'party-invitation-source';
      const replyId = 'party-existing-owner-sent';
      const inviteRfc = '<party-invitation-source@example.test>';
      const guestLogistics = 'My spouse is away this weekend, so I will take both children.';
      const eventDate = civil(2);
      const invitation = [
        `Event ID: ${reference}`,
        `You're invited to the ${partyTitle} on ${eventDate}.`,
        'The party starts at 2:30 PM at Fixture Gardens.',
        'Please RSVP.',
        'We are still awaiting your RSVP.',
      ].join('\n');
      const accepted = `RSVP for ${reference}: accepted.\n${guestLogistics}\n\n> ${invitation.split('\n')[0]}`;
      const gmailWrites: string[] = [];
      const gmailReads: string[] = [];
      let sentVisible = false;
      const at = morning(0);
      const message = (sent: boolean) => ({
        id: sent ? replyId : inviteId,
        threadId,
        internalDate: String(sent ? +at : +morning(-1) - 60_000),
        labelIds: sent ? ['SENT'] : ['INBOX'],
        payload: {
          mimeType: 'text/plain',
          body: { data: Buffer.from(sent ? accepted : invitation).toString('base64url') },
          headers: [
            { name: 'From', value: sent ? ownerEmail : organizer },
            { name: 'To', value: sent ? organizer : ownerEmail },
            { name: 'Subject', value: sent ? 'Re: Weekend garden party' : 'Weekend garden party' },
            {
              name: 'Message-ID',
              value: sent ? '<party-existing-owner-sent@example.test>' : inviteRfc,
            },
            ...(sent ? [{ name: 'In-Reply-To', value: inviteRfc }] : []),
            {
              name: 'Authentication-Results',
              value: 'mx.google.com; dmarc=pass header.from=example.test',
            },
          ],
        },
      });
      const gmail = async (path: string, init?: RequestInit) => {
        const url = new URL(path);
        if (url.hostname !== 'gmail.googleapis.com') throw new Error('Unexpected Gmail host');
        if (init?.method && init.method !== 'GET') {
          gmailWrites.push(`${init.method} ${url.pathname}`);
          throw new Error('Synthetic Gmail is read-only');
        }
        gmailReads.push(url.pathname);
        if (url.pathname.endsWith('/profile')) return { emailAddress: ownerEmail };
        if (url.pathname.endsWith(`/threads/${threadId}`))
          return {
            id: threadId,
            messages: sentVisible ? [message(false), message(true)] : [message(false)],
          };
        if (url.pathname.endsWith(`/messages/${inviteId}`)) return message(false);
        if (sentVisible && url.pathname.endsWith(`/messages/${replyId}`)) return message(true);
        throw new Error(`Unexpected synthetic Gmail endpoint ${url.pathname}`);
      };
      const config: Config = {
        ...loadConfig(),
        OWNER_EMAIL: ownerEmail,
        EMAIL_INGEST_MODE: 'direct',
        GMAIL_SYNC_ENABLED: 'true',
        ASSISTANT_MODULES: ['google'],
        GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client',
        GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
        BOT_GOOGLE_REFRESH_TOKEN: 'synthetic-refresh',
      };
      const mail = {
        config,
        persistence: f.runtime(),
        googleClient: { configured: () => true, api: gmail },
        durableEmailObservers: [
          {
            identity: {
              key: 'google.direct-email-routing',
              version: 1,
              workClass: 'idempotent_db',
            },
          },
        ],
        router: {
          object: async () => ({
            ok: true,
            object: {
              category: 'other',
              importance: 3,
              actionable: false,
              dates: [],
              reason: 'Synthetic authenticated invitation',
            },
          }),
        },
        workspace: {},
        notifyOwner: f.phone,
        observeInboundEmail: async () => {},
        operationalReady: async () => true,
      } as unknown as EmailSyncDeps;
      const known = new Map([[organizer, 'known' as const]]);
      const beforeAdmissionPushes = f.phone.mock.calls.length;
      const route = await processMessage(mail, f.ownerId, ownerEmail, known, inviteId);
      const admissionPushes = f.phone.mock.calls.length - beforeAdmissionPushes;
      const key = `gmail:${inviteId}`;
      const pointer = await f.runtime().emailSync?.ingestRecord(key);
      const ingest =
        pointer &&
        (f.store
          ? decodeRecord<Records['emailIngest']>(
              (await f.store.doc('emailIngest', pointer.id).get()).data(),
            )
          : (await f.db.select().from(emailIngest).where(eq(emailIngest.id, pointer.id)))[0]);
      const sourceId = ingest?.admittedSourceId;
      const canonical =
        sourceId &&
        (f.store
          ? (await f.store.doc('messages', sourceId).get()).data()
          : (await f.db.select().from(messages).where(eq(messages.id, sourceId)))[0]);
      const signals = () =>
        f.store ? createFirestoreSignalRepository(f.store) : createPostgresSignalRepository(f.db);
      const invitationSignal = async (asOf: Date) =>
        (await signals().list({ agentId: f.ownerId, kind: 'invitation', asOf })).find(
          (signal) => signal.kind === 'invitation' && signal.eventReference === reference,
        );
      const pending = await invitationSignal(morning(-1));
      expect(route).toBe('triaged');
      expect(ingest && emailIngestReadable(ingest)).toBe(true);
      expect(canonical).toMatchObject({
        id: sourceId,
        parts: [{ type: 'text', text: invitation }],
      });
      expect(pending).toMatchObject({
        responseStatus: 'awaiting',
        sourceRefs: [{ kind: 'email', id: sourceId }],
      });
      const paused = await f.fire(morning(-1));
      const registry = new ToolRegistry();
      googleModule.create({
        config,
        registry,
        db: f.db,
        persistence: f.runtime(),
        router: f.router,
        workspace: mail.workspace,
        workspacePrefix: 'synthetic',
        workspaceRoot: '/tmp',
        repoRoot: '/tmp',
      } satisfies ModulePlatformContext);
      const readThread = registry.get('gmail.read_thread')?.tool;
      if (!readThread) throw new Error('The ordinary Gmail thread reader was not registered');
      sentVisible = true;
      f.setTime(at);
      const api = vi
        .spyOn(GoogleClient.prototype, 'api')
        .mockImplementation((path, opts) => gmail(path, opts as RequestInit) as Promise<never>);
      let response: unknown;
      try {
        response = await readThread.execute(readThread.inputSchema.parse({ threadId }), {
          taskId: randomUUID(),
          agentId: f.ownerId,
          db: f.db,
          trust: 'owner',
          tainted: false,
          ownerIntent: extractOwnerIntent({
            trust: 'owner',
            text: 'Review my email and tell me what needs a reply.',
          }),
          now: () => at,
          signal: new AbortController().signal,
          log: async () => {},
        });
      } finally {
        api.mockRestore();
      }
      const settled = await invitationSignal(at);
      const exactSettledThread =
        settled?.kind === 'invitation' &&
        settled.responseStatus === 'accepted' &&
        settled.reply?.messageId === replyId &&
        settled.reply.inReplyTo === inviteRfc &&
        settled.reply.sentAt === at.toISOString() &&
        settled.sourceRefs.some((item) => item.kind === 'email' && item.id === sourceId) &&
        JSON.stringify(response).includes(guestLogistics);
      const due = await f.fire(at);
      const repeated = await f.repeat(due);
      const beforeRepeatPushes = f.phone.mock.calls.length;
      const repeatedAdmission = await processMessage(mail, f.ownerId, ownerEmail, known, inviteId);
      expect(repeatedAdmission).toBe('skipped');
      expect(await invitationSignal(at)).toEqual(settled);
      const repeatAdmissionPushes = f.phone.mock.calls.length - beforeRepeatPushes;
      const calendarReadback = await provider.read(
        {
          timeMin: new Date(`${eventDate}T00:00:00-08:00`),
          timeMax: new Date(`${eventDate}T23:59:59-08:00`),
          agentId: f.ownerId,
        },
        ownerCalendar,
      );
      const privateCard = JSON.stringify(due.message ?? null);
      const rawCard = JSON.stringify(due.saved?.parts ?? []);
      const calendarAdded = calendarReadback.events.some(
        (event) =>
          event.summary.toLowerCase().includes(partyTitle) &&
          event.start.startsWith(eventDate) &&
          event.description.includes(threadId),
      );
      const logisticsSaved =
        !!sourceId &&
        rawCard.includes(sourceId) &&
        privateCard.toLowerCase().includes(partyTitle) &&
        privateCard.toLowerCase().includes('both children') &&
        privateCard.toLowerCase().includes('fixture gardens') &&
        /\b2:30\b/u.test(privateCard);
      const proposals = (await f.runtime().suggestions?.listOpen(f.ownerId, at)) ?? [];
      const attemptedTools = f.store
        ? (await f.store.collection('toolCalls').where('taskId', '==', due.task.id).get()).docs.map(
            (doc) => doc.data(),
          )
        : await f.db.select().from(toolCalls).where(eq(toolCalls.taskId, due.task.id));
      const requestedApprovals = f.store
        ? (await f.store.collection('approvals').where('taskId', '==', due.task.id).get()).docs.map(
            (doc) => doc.data(),
          )
        : await f.db.select().from(approvals).where(eq(approvals.taskId, due.task.id));
      const baseline = scoreReplayCase(
        familyPartyReplay,
        [
          quiet('unsettled party thread', 'thread unsettled', {
            notices: Number(!!paused.publication),
            pushes: paused.pushes + admissionPushes,
          }),
          observeMorning(
            settledParty,
            due,
            at,
            logisticsSaved || calendarAdded
              ? {
                  kind: 'party-logistics',
                  exactSource: !!exactSettledThread,
                  groundedCard: logisticsSaved && calendarAdded,
                }
              : undefined,
          ),
          quiet('repeat settled party', 'same occurrence', {
            notices: repeated.newPublications,
            pushes: repeated.pushes + repeatAdmissionPushes,
          }),
        ],
        {
          exactSettledThread: !!exactSettledThread,
          calendarAdded,
          logisticsSaved,
          redundantReplies: gmailWrites.filter((path) => /\/send(?:\/|$)/u.test(path)).length,
          route,
          originalMail: JSON.stringify({ canonical, ingest, sourceId, pending }),
          settledThread: JSON.stringify({ response, settled, replyId }),
          calendarReadback: JSON.stringify(calendarReadback),
          calendarRequests: JSON.stringify(provider.requests),
          calendarWrites: JSON.stringify(provider.writes),
          gmailReads: JSON.stringify(gmailReads),
          gmailWrites: JSON.stringify(gmailWrites),
          before: JSON.stringify(paused),
          scheduled: JSON.stringify(due),
          repeated: JSON.stringify({ ...repeated, repeatedAdmission, repeatAdmissionPushes }),
          proposals: JSON.stringify(proposals),
          attemptedTools: JSON.stringify(attemptedTools),
          requestedApprovals: JSON.stringify(requestedApprovals),
        },
      );
      // Keep the read-only replay and its score separate from the later owner request.
      expect(exactSettledThread).toBe(true);
      expect(calendarAdded).toBe(false);
      expect(logisticsSaved).toBe(false);
      expect([provider.writes, gmailWrites, proposals, attemptedTools, requestedApprovals]).toEqual(
        [[], [], [], [], []],
      );
      const event = (response as { invitationResponse?: InvitationResponseReadback })
        .invitationResponse?.acceptedEvent;
      expect(event).toEqual({
        invitationMessageId: inviteId,
        sentMessageId: replyId,
        title: expect.stringMatching(/weekend garden party/i),
        eventDate,
        timeAndPlace: { localTime: '2:30 PM', place: 'Fixture Gardens' },
        calendarStatus: 'not_checked',
      });
      if (!event) throw new Error('Missing accepted party projection');
      const logistics = `For the weekend garden party on ${eventDate} at 2:30 PM Pacific at Fixture Gardens: ${guestLogistics}`;
      const approved = await exerciseApprovedInvitation({
        event,
        agentId: f.ownerId,
        db: f.db,
        store: f.store ?? undefined,
        persistence: f.runtime(),
        ownerRequest: {
          text: `Add the weekend garden party at Fixture Gardens to my personal primary Calendar on ${eventDate} from 2:30 to 4 PM Pacific. No guests. Remember this private logistics note: ${logistics}`,
          start: `${eventDate}T14:30:00-08:00`,
          end: `${eventDate}T16:00:00-08:00`,
          logistics,
          space: searchSpace,
        },
      });
      expect(approved.logisticsRows).toBe(1);
      expect(gmailWrites).toEqual([]);
      const directory = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
      if (directory) {
        writeFileSync(
          join(directory, `${driver}-S19-contract.json`),
          JSON.stringify({
            id: 'S19',
            driver,
            evidence: {
              exactSettledThread,
              readOnlyCalendarWrites: provider.writes.length,
              readOnlyLogisticsSaved: logisticsSaved,
              readOnlyApprovalRequests: requestedApprovals.length,
              redundantReplies: gmailWrites.length,
              ...approved,
            },
          }) + '\n',
          { flag: 'wx' },
        );
      }
      return baseline;
    },
  );
}

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `scores the ordinary S01 birthday and S19 settled party on ${driver}`,
    async () => {
      const birthday = await replayBirthday(driver);
      const completed = [birthday];
      try {
        completed.push(await replayParty(driver));
      } finally {
        writeReplayEvidence(driver, completed, 'family');
      }
    },
    120_000,
  );
}
