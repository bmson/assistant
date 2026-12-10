import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getChatConversationView } from '@assistant/application/chat';
import { reloadConfig } from '@assistant/config';
import { type ExecutorDeps, executeTask } from '@assistant/core';
import { runScheduleBatch } from '@assistant/core/workflow/schedules';
import {
  agents,
  assertPostgresInstallationOwner,
  contacts,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  type Db,
  emailIngest,
  maintenanceCursors,
  messages,
  readPostgresSavedBriefing,
  schedules,
  signals,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
  readFirestoreSavedBriefing,
} from '@assistant/firestore';
import {
  briefingCursorName,
  DAILY_BRIEFING,
  giftThankYouPartType,
  giftThankYouReceiptKeys,
  notificationLeg,
  parseGiftThankYouReference,
  parseSignal,
  type Records,
  readBriefingWatchdogRecord,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { decodeRecord, encodeRecord } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { type ReplayTick, scoreReplayCase } from './proactive-replay-score.js';
import { giftArrivalTick, giftThankYouReplay } from './s20-replay-case.js';

const zone = 'America/Los_Angeles';
const mailbox = 'assistant@example.test';
const ownerEmail = 'owner@home.example.test';
const relative = 'relative@example.test';
const personName = 'Fictional Relative';
// PostgreSQL uses the database clock for task creation. The replayed completion
// must follow creation so the ordinary worker can persist a valid checkpoint.
const year = new Date().getUTCFullYear() + 1;
const arrivalAt = new Date(Date.UTC(year, 11, 7, 19));
const arrived = `I received a gift from <relative@example.test> on ${year}-12-07.`;
const morning = (day: number) => new Date(Date.UTC(year, 11, day, 15, 45));
const space = { provider: 'synthetic', model: 's20-gift-replay', revision: '1', dimensions: 1536 };

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `scores the ordinary S20 private thank-you on ${driver}`,
    async () => {
      const beforeFirstMorning = new Date(+morning(6) - 60_000);
      let now = beforeFirstMorning;
      const pg = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
      const store = pg ? null : emulatorStore(() => now);
      const db = pg?.db as Db;
      const ownerId = pg ? await assertPostgresInstallationOwner(db) : randomUUID();
      const contact = {
        id: randomUUID(),
        name: personName,
        emails: [relative],
        identityAuthority: 'owner' as const,
        trust: 'known' as const,
      };
      const setTime = (at: Date) => {
        now = at;
        vi.setSystemTime(at);
      };
      try {
        vi.useFakeTimers({ toFake: ['Date'] });
        setTime(beforeFirstMorning);
        if (store) {
          await store.doc('agents', ownerId).set(
            encodeRecord({
              id: ownerId,
              email: mailbox,
              name: 'Synthetic owner',
              timezone: zone,
              workspacePrefix: 's20',
              createdAt: now,
              updatedAt: now,
            }),
          );
          await store.doc('contacts', contact.id).set(encodeRecord(contact));
        } else {
          await db
            .update(agents)
            .set({ email: mailbox, timezone: zone })
            .where(eq(agents.id, ownerId));
          await db.insert(contacts).values(contact);
          await db.update(schedules).set({ enabled: false });
        }
        const runtime = () =>
          store
            ? createFirestoreExecutionPersistence(store, ownerId, space)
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
        if (!store) {
          await db
            .update(schedules)
            .set({ nextRunAt: null, lastRunAt: null })
            .where(eq(schedules.id, schedule.id));
        }
        expect(await runScheduleBatch(scheduler, zone, { now })).toEqual([]);
        const phone = vi.fn(async () => notificationLeg('out-of-band', 'skipped', 'synthetic'));
        const providerWrites: string[] = [];
        const fixtures = new Map<string, { body: string; receivedAt: Date }>();
        const provider = async (url: string, init?: RequestInit) => {
          if (init?.method && init.method !== 'GET') {
            providerWrites.push(init.method);
            throw new Error('The synthetic mailbox is read-only');
          }
          const id = /\/messages\/([^?]+)/u.exec(url)?.[1];
          const item = id && fixtures.get(id);
          if (!item) throw new Error('Unexpected synthetic Gmail request');
          return {
            id,
            threadId: id,
            internalDate: String(+item.receivedAt),
            labelIds: ['INBOX'],
            payload: {
              mimeType: 'text/plain',
              body: { data: Buffer.from(item.body).toString('base64url') },
              headers: [
                { name: 'From', value: ownerEmail },
                { name: 'To', value: mailbox },
                { name: 'Subject', value: 'Synthetic gift card update' },
                { name: 'Message-ID', value: `<${id}@fixture.example.test>` },
                {
                  name: 'Authentication-Results',
                  value: 'mx.google.com; dkim=pass header.d=home.example.test',
                },
              ],
            },
          };
        };
        const config = reloadConfig({
          ...process.env,
          OWNER_EMAIL: ownerEmail,
          GMAIL_SYNC_ENABLED: 'true',
          EMAIL_INGEST_MODE: 'direct',
          ASSISTANT_MODULES: 'google',
        });
        const mailDeps = () =>
          ({
            config,
            persistence: runtime(),
            googleClient: { configured: () => true, api: provider },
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
                  reason: 'Synthetic gift mail',
                },
              }),
            },
            workspace: {},
            notifyOwner: phone,
            observeInboundEmail: async () => {},
            operationalReady: async () => true,
          }) as unknown as EmailSyncDeps;
        const known = new Map([
          [ownerEmail, 'owner'],
          [relative, 'known'],
        ] as const);
        const runMail = (id: string) => processMessage(mailDeps(), ownerId, mailbox, known, id);
        async function admit(body: string, at: Date) {
          setTime(at);
          const id = randomUUID();
          fixtures.set(id, { body, receivedAt: at });
          const route = await runMail(id);
          const key = `gmail:${id}`;
          const ingest = store
            ? decodeRecord<Records['emailIngest']>(
                (
                  await store.collection('emailIngest').where('channelMessageId', '==', key).get()
                ).docs[0]?.data(),
              )
            : (await db.select().from(emailIngest).where(eq(emailIngest.channelMessageId, key)))[0];
          const sourceId = ingest?.admittedSourceId;
          const canonical = sourceId
            ? store
              ? (await store.doc('messages', sourceId).get()).data()
              : (await db.select().from(messages).where(eq(messages.id, sourceId)))[0]
            : null;
          return { id, key, route, ingest, canonical, sourceId };
        }
        const giftSignals = async () => {
          const rows = store
            ? (await store.collection('signals').where('agentId', '==', ownerId).get()).docs.map(
                (doc) => doc.data(),
              )
            : await db.select().from(signals).where(eq(signals.agentId, ownerId));
          return rows.filter((row) => row.kind === 'gift-arrival');
        };
        const cursorName = briefingCursorName(ownerId, schedule.id);
        const draft = vi.fn(async () => ({
          ok: true,
          object: { lead: 'Synthetic morning briefing.' },
        }));
        const execute = (task: Records['tasks']) =>
          executeTask(
            {
              db,
              persistence: runtime(),
              notifyOwner: phone,
              router: { object: draft } as unknown as ExecutorDeps['router'],
              dispatcher: { toolDefs: () => [] } as unknown as ExecutorDeps['dispatcher'],
              calendarReader: async () => ({ complete: true, events: [] }),
            },
            task.id,
            task.queueGeneration,
          );
        const read = async (taskId: string) => {
          const raw = store
            ? (await store.doc('maintenanceCursors', cursorName).get()).get('cursor')
            : (
                await db
                  .select()
                  .from(maintenanceCursors)
                  .where(eq(maintenanceCursors.name, cursorName))
              )[0]?.cursor;
          const checkpoint = readBriefingWatchdogRecord(raw);
          const publication = store
            ? await readFirestoreSavedBriefing(store, ownerId, taskId)
            : await readPostgresSavedBriefing(db, ownerId, taskId);
          const saved = publication
            ? (
                await chat.listMessagesByIds(ownerId, publication.conversationId, [
                  publication.messageId,
                ])
              )?.[0]
            : null;
          const view = publication
            ? await getChatConversationView(chat, publication.conversationId, { now })
            : null;
          return { checkpoint, publication, saved, view };
        };
        const fire = async (day: number) => {
          setTime(morning(day));
          const due = await runScheduleBatch(scheduler, zone, { now });
          expect(due).toEqual([{ schedule: DAILY_BRIEFING, taskId: expect.any(String) }]);
          const taskId = due[0]?.taskId;
          const task = taskId ? await runtime().executionContext.getTask(ownerId, taskId) : null;
          if (!task) throw new Error('Missing ordinary scheduled briefing');
          expect(task.externalEventId).toBe(`schedule:${schedule.id}:${now.toISOString()}`);
          const before = phone.mock.calls.length;
          const status = await execute(task);
          const stored = await read(task.id);
          expect(status.outcome).toBe('done');
          expect(stored.checkpoint).toMatchObject({ taskId: task.id, recordedAtMs: +now });
          return {
            taskId: task.id,
            at: now.toISOString(),
            task,
            status,
            phone: phone.mock.calls.length - before,
            ...stored,
          };
        };
        const quiet = (
          name: string,
          reason: string,
          notices: number,
          calls: number,
        ): ReplayTick => ({
          name,
          reason,
          elapsedMinutes: 0,
          candidates: null,
          selected: null,
          moments: [],
          ownerNotices: notices,
          pushSinkCalls: calls,
          pushAcknowledged: false,
        });

        const noSource = await fire(6);
        const transit = await admit(
          'A gift card from <relative@example.test> is still in transit.',
          new Date(Date.UTC(year, 11, 6, 19)),
        );
        const transitSignals = await giftSignals();
        const inTransit = await fire(7);
        const arrival = await admit(arrived, arrivalAt);
        const admittedSignals = await giftSignals();
        const original =
          arrival.ingest?.authenticated === true &&
          arrival.ingest.ingestMode === 'direct' &&
          arrival.canonical?.channelMessageId === arrival.key &&
          JSON.stringify(arrival.canonical?.parts).includes(arrived);
        const observed: Awaited<ReturnType<typeof fire>>[] = [];
        const repeats = [];
        let extraNotices = 0;
        let extraPushes = 0;
        for (const day of [8, 9, 10]) {
          const observedMorning = await fire(day);
          observed.push(observedMorning);
          const before = phone.mock.calls.length;
          const duplicateDue = await runScheduleBatch(scheduler, zone, { now });
          expect(duplicateDue).toEqual([]);
          const repeated = await execute(observedMorning.task);
          expect(repeated.outcome).toBe('not_claimable');
          const stored = await read(observedMorning.taskId);
          if (
            stored.publication &&
            stored.publication.messageId !== observedMorning.publication?.messageId
          )
            extraNotices++;
          extraPushes += phone.mock.calls.length - before;
          repeats.push({ taskId: observedMorning.taskId, duplicateDue, repeated, ...stored });
        }
        const signal = admittedSignals
          .map((row) => parseSignal('record' in row ? row.record : row))
          .find(
            (row) =>
              row.kind === 'gift-arrival' &&
              row.providerMessageId === arrival.id &&
              row.sourceRefs.some(({ kind, id }) => kind === 'email' && id === arrival.sourceId),
          );
        const readReceipt = async (name: string) =>
          store
            ? (await store.doc('maintenanceCursors', name).get()).get('cursor')
            : (
                await db.select().from(maintenanceCursors).where(eq(maintenanceCursors.name, name))
              )[0]?.cursor;
        const retainedReferences = [];
        const moments = [];
        for (const morning of observed) {
          const parts = Array.isArray(morning.saved?.parts)
            ? (morning.saved.parts as Array<{ type?: string; data?: unknown }>)
            : [];
          for (const part of parts) {
            if (part.type !== giftThankYouPartType) continue;
            const reference = parseGiftThankYouReference(part.data);
            const receipts = reference
              ? await Promise.all(giftThankYouReceiptKeys(ownerId, reference).map(readReceipt))
              : [];
            retainedReferences.push({ reference, receipts, publication: morning.publication });
            moments.push({
              kind: 'thank-you',
              exactSource:
                original &&
                reference !== null &&
                'emailSignalId' in reference &&
                reference.emailSignalId === signal?.id &&
                reference.contactId === contact.id &&
                reference.arrival === arrivalAt.toISOString().slice(0, 10),
              elapsedMinutes:
                ((morning.checkpoint?.recordedAtMs ?? Date.parse(morning.at)) - +arrivalAt) /
                60_000,
              durableCard:
                morning.checkpoint?.outcome.kind === 'delivered' &&
                morning.checkpoint.outcome.messageId === morning.publication?.messageId &&
                morning.saved?.id === morning.publication?.messageId &&
                receipts.length === 2 &&
                receipts.every((receipt) => receipt === morning.publication?.messageId),
              groundedCard: JSON.stringify(morning.view?.messages).includes(
                `Thank ${personName} for the gift`,
              ),
              durablePushAcknowledged: false,
            });
          }
        }
        const result = scoreReplayCase(
          giftThankYouReplay,
          [
            quiet(
              'no eligible gift',
              'no gift arrival',
              Number(!!noSource.publication),
              noSource.phone,
            ),
            quiet(
              'gift in transit',
              'arrival unconfirmed',
              Number(!!inTransit.publication),
              inTransit.phone,
            ),
            {
              name: giftArrivalTick,
              elapsedMinutes: 0,
              candidates: admittedSignals.length,
              selected: moments.length ? 'thank-you' : null,
              reason: null,
              briefing: {
                outcome: observed.some((m) => m.publication) ? 'delivered' : 'quiet',
                mailScanned: 0,
              },
              moments,
              ownerNotices: observed.filter((m) => m.publication).length,
              pushSinkCalls: observed.reduce((total, m) => total + m.phone, 0),
              pushAcknowledged: false,
            },
            quiet('same occurrence retry', 'same occurrence', extraNotices, extraPushes),
          ],
          {
            arrivalMailAdmitted: original,
            outwardCalls: providerWrites.length + phone.mock.calls.length,
            arrival: JSON.stringify({ ...arrival, at: arrivalAt, admittedSignals }),
            mornings: JSON.stringify(observed),
            retainedReferences: JSON.stringify(retainedReferences),
            noSource: JSON.stringify(noSource),
            transit: JSON.stringify({ ...transit, signals: transitSignals, morning: inTransit }),
            repeats: JSON.stringify(repeats),
          },
        );
        const out = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
        if (out)
          writeFileSync(
            join(out, `${driver}-gift.json`),
            `${JSON.stringify([result], null, 2)}\n`,
            { flag: 'wx' },
          );
      } finally {
        vi.useRealTimers();
        reloadConfig();
        if (store) await disposeStore(store);
        else await pg?.close();
      }
    },
    90_000,
  );
}
