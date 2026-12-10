import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  listClosedCommitmentOverview,
  listCommitmentOverview,
} from '@assistant/application/commitments';
import { loadConfig } from '@assistant/config';
import { getAgent } from '@assistant/core/chat';
import {
  commitments,
  contacts,
  createDb,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresSignalRepository,
  emailBookingOccurrences,
  messages,
  readPostgresGiftArrivalSource,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSignalRepository,
  FirestoreApplicationChatPersistence,
  getFirestoreClosedCommitmentOverview,
  getFirestoreCommitmentOverview,
  readFirestoreGiftArrivalSource,
} from '@assistant/firestore';
import { noopOwnerNotifier, watchesModule } from '@assistant/modules';
import type { GiftArrivalSignal, Records, WatchCreateInput } from '@assistant/persistence';
import { ToolRegistry } from '@assistant/tools/registry';
import { Firestore } from '@google-cloud/firestore';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  decodeRecord,
  encodeRecord,
  InstallationStore,
} from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { drainEmailObservers } from '../../../packages/modules/src/email-observers.js';
import { googleModule } from '../../../packages/modules/src/google/module.js';
import type { ModuleServices } from '../../../packages/modules/src/platform.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const sender = 'clinic@example.test';
const giftAuthor = 'planner@home.example.test';
const giverEmail = 'gift-giver@example.test';
const urgentSubject = 'Clinic action needed today';
const now = () => new Date('2026-11-18T23:00:00Z');
const space = {
  provider: 'synthetic',
  model: 'c3-scheduled-intake',
  dimensions: 1536,
  revision: '1',
};

async function installation(driver: 'postgres' | 'firestore', withWatches = false) {
  const local = driver === 'postgres' ? await createIsolatedTestDatabase() : null;
  const originalStore = local ? null : emulatorStore(now);
  const owner = local
    ? await getAgent(local.db)
    : {
        id: randomUUID(),
        email: 'synthetic-owner@example.test',
        name: 'Synthetic Owner',
        timezone: 'America/Los_Angeles',
      };
  const contact = { name: 'Synthetic clinic', emails: [sender], trust: 'known' };
  const additionalContacts = withWatches
    ? [
        { id: randomUUID(), name: 'Fixture planner', emails: [giftAuthor], trust: 'owner' },
        {
          id: randomUUID(),
          name: 'Fixture gift giver',
          emails: [giverEmail],
          identityAuthority: 'owner' as const,
          trust: 'known',
        },
      ]
    : [];
  if (local) await local.db.insert(contacts).values([contact, ...additionalContacts]);
  if (originalStore) {
    await originalStore.doc('agents', owner.id).set(encodeRecord(owner));
    await originalStore.doc('contacts', randomUUID()).set(encodeRecord(contact));
    for (const person of additionalContacts)
      await originalStore.doc('contacts', person.id).set(encodeRecord(person));
  }

  let historyId = 1;
  let threadReads = 0;
  let onReadThread: (() => Promise<void>) | undefined;
  const mail = new Map<
    string,
    {
      id: string;
      threadId: string;
      labelIds: string[];
      internalDate: string;
      payload: {
        headers: { name: string; value: string }[];
        body: { data: string };
        mimeType: string;
      };
    }
  >();
  const newIds = new Map<number, string>();
  function stage(
    body: string,
    thread: string,
    subject = 'Synthetic appointment',
    headers: { name: string; value: string }[] = [],
    labels = ['INBOX'],
    from = sender,
    receivedAt?: Date,
    authentication = 'mx.google.com; dmarc=pass header.from=example.test',
  ) {
    const id = randomUUID();
    const stagedAt = ++historyId;
    mail.set(id, {
      id,
      threadId: thread,
      labelIds: labels,
      internalDate: String(receivedAt?.getTime() ?? now().getTime() + stagedAt * 1000),
      payload: {
        mimeType: 'text/plain',
        body: { data: Buffer.from(body).toString('base64url') },
        headers: [
          { name: 'From', value: from },
          { name: 'Subject', value: subject },
          { name: 'Message-ID', value: `<${id}@example.test>` },
          {
            name: 'Authentication-Results',
            value: authentication,
          },
          ...headers,
        ],
      },
    });
    if (labels.includes('INBOX')) newIds.set(historyId, id);
    return `gmail:${id}`;
  }
  const provider = async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') throw new Error('Synthetic intake is read-only');
    const path = new URL(url);
    if (path.pathname.endsWith('/profile'))
      return { emailAddress: owner.email, historyId: String(historyId) };
    if (path.pathname.endsWith('/history'))
      return {
        history: [...newIds]
          .filter(([id]) => id > Number(path.searchParams.get('startHistoryId')))
          .map(([id, item]) => ({ id: String(id), messagesAdded: [{ message: { id: item } }] })),
      };
    if (path.pathname.includes('/threads/')) {
      threadReads++;
      const beforeReturn = onReadThread;
      onReadThread = undefined;
      await beforeReturn?.();
      const thread = path.pathname.split('/').at(-1);
      return { id: thread, messages: [...mail.values()].filter((row) => row.threadId === thread) };
    }
    const message = mail.get(path.pathname.split('/').at(-1) ?? '');
    if (!message) throw new Error('Unexpected synthetic provider read');
    return message;
  };

  const connections: (() => Promise<unknown>)[] = [];
  async function worker() {
    const db = local ? createDb(local.databaseUrl) : null;
    const store = originalStore
      ? new InstallationStore(
          new Firestore({ projectId: 'demo-assistant-test', databaseId: '(default)' }),
          originalStore.installationId,
          now,
        )
      : null;
    if (db) connections.push(() => db.$client.end().catch(() => undefined));
    if (store) connections.push(() => store.db.terminate().catch(() => undefined));
    const persistence = db
      ? {
          ...createPostgresExecutionPersistence(db),
          emailSync: createPostgresEmailSyncRepository(db, owner.id),
        }
      : store && createFirestoreExecutionPersistence(store, owner.id, space);
    if (!persistence) throw new Error('Missing storage adapter');
    const service = {
      config: {
        ...loadConfig(),
        ...(withWatches ? { OWNER_EMAIL: giftAuthor } : {}),
        ASSISTANT_MODULES: ['google'],
        EMAIL_INGEST_MODE: 'direct',
        GMAIL_SYNC_ENABLED: 'true',
        GOOGLE_OAUTH_CLIENT_ID: '',
        GOOGLE_OAUTH_CLIENT_SECRET: '',
        BOT_GOOGLE_REFRESH_TOKEN: '',
      },
      db,
      persistence,
      registry: new ToolRegistry(),
      router: {
        object: async (_kind: string, { prompt }: { prompt: string }) => {
          const important = prompt.includes(`Subject: ${urgentSubject}\n`);
          return {
            ok: true,
            object: {
              category: 'appointment',
              actionable: important,
              importance: important ? 4 : 3,
              dates: [],
              reason: important ? 'Synthetic action due today' : 'Synthetic appointment',
            },
          };
        },
      },
      workspace: {},
      ownerNotifier: withWatches
        ? noopOwnerNotifier
        : {
            notifyOwner: async () => {
              throw new Error('Unexpected outbound notification');
            },
          },
      emailObservers: [],
      durableEmailObservers: [
        {
          identity: { key: 'google.direct-email-routing', version: 1, workClass: 'idempotent_db' },
        },
      ],
      operationalReady: async () => true,
    } as unknown as ModuleServices;
    const context = {
      ...service,
      workspacePrefix: 'synthetic-c3',
      workspaceRoot: process.cwd(),
      repoRoot: process.cwd(),
    };
    const runtime = googleModule.create(context);
    if (withWatches) {
      const routing = runtime.hooks?.durableEmailObservers?.find(
        ({ identity }) => identity.key === 'google.direct-email-routing',
      );
      const watches = watchesModule.create(context).hooks?.durableEmailObservers;
      if (!routing || !watches) throw new Error('Missing durable inbox observers');
      service.durableEmailObservers = [routing, ...watches];
    }
    const chat = db
      ? createPostgresApplicationChatPersistence(db)
      : new FirestoreApplicationChatPersistence(store!, owner.id);
    if (!runtime.exports) throw new Error('Missing Google module client');
    vi.spyOn(runtime.exports, 'configured').mockReturnValue(true);
    vi.spyOn(runtime.exports, 'api').mockImplementation(provider as typeof runtime.exports.api);
    const route = runtime.hooks?.internalRoutes?.find(({ path }) => path === '/gmail/sync');
    if (!route) throw new Error('Missing scheduled Gmail handler');
    return {
      sweep: () => route.handler(service),
      drain: () => drainEmailObservers(service, owner.id),
      createWatch: (name: string, match: WatchCreateInput['match']) =>
        persistence.watches.create({
          agentId: owner.id,
          kind: 'email',
          tier: 'notify',
          name,
          match,
          maxFires: null,
          expiresAt: new Date(Date.now() + 7 * 86_400_000),
        }),
      notices: async (conversationId: string) =>
        (await chat.listMessages(owner.id, conversationId, { limit: 50 }))?.messages.filter(
          ({ channelMessageId }) => channelMessageId?.startsWith('watch-fire:'),
        ) ?? [],

      giftArrivals: () =>
        (db ? createPostgresSignalRepository(db) : createFirestoreSignalRepository(store!)).list({
          agentId: owner.id,
          kind: 'gift-arrival',
          asOf: now(),
        }),
      currentGift: (gift: GiftArrivalSignal, configuredOwnerEmail: string) =>
        db
          ? db.transaction((tx) => readPostgresGiftArrivalSource(tx, gift, configuredOwnerEmail))
          : store!.db.runTransaction((tx) =>
              readFirestoreGiftArrivalSource(store!, tx, gift, configuredOwnerEmail),
            ),
      hideSourceMessage: async (id: string) => {
        if (db) await db.update(messages).set({ hiddenAt: now() }).where(eq(messages.id, id));
        else await store!.doc('messages', id).update(encodeRecord({ hiddenAt: now() }));
      },
      scanPage: () =>
        persistence.emailSync?.listLinkedEmailReplies?.(
          {
            agentId: owner.id,
            mailbox: owner.email.toLowerCase(),
            expectedPrivacyGeneration: null,
          },
          12,
        ),
      open: () =>
        db ? listCommitmentOverview(db) : getFirestoreCommitmentOverview(store!, owner.id, now()),
      closed: () =>
        db
          ? listClosedCommitmentOverview(db)
          : getFirestoreClosedCommitmentOverview(store!, owner.id),
      commitment: async (id: string) =>
        db
          ? (await db.select().from(commitments).where(eq(commitments.id, id)))[0]
          : decodeRecord<Records['commitments']>(
              (await store!.doc('commitments', id).get()).data(),
            ),
      booking: async (id: string) =>
        db
          ? (
              await db
                .select()
                .from(emailBookingOccurrences)
                .where(eq(emailBookingOccurrences.id, id))
            )[0]
          : decodeRecord<Records['emailBookingOccurrences']>(
              (await store!.doc('emailBookingOccurrences', id).get()).data(),
            ),
      ingest: (key: string) => persistence.emailSync?.ingestRecord(key),
    };
  }
  return {
    stage,
    worker,
    email: owner.email,
    threadReads: () => threadReads,
    onNextThreadRead(callback: () => Promise<void>) {
      onReadThread = callback;
    },
    stop: async () => {
      await Promise.all(connections.splice(0).map((close) => close()));
    },
    close: async () => {
      await Promise.all(connections.splice(0).map((close) => close()));
      if (local) await local.close();
      if (originalStore) await disposeStore(originalStore);
    },
  };
}

function retain(name: string, evidence: unknown) {
  const directory = process.env.C3_DEC2_EVIDENCE_DIR;
  if (directory) writeFileSync(join(directory, name), JSON.stringify(evidence, null, 2) + '\n');
}

describe('C3 through the scheduled Gmail intake handler', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `closes an earlier referenced copy of the same appointment request on ${driver}`,
      async () => {
        const home = await installation(driver);
        try {
          let worker = await home.worker();
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          const body =
            'Please reply by email to move appointment SYN-314 from Tuesday to Thursday.';
          const other = home.stage(
            'Please reply by email to move appointment SYN-315 from Tuesday to Thursday.',
            'clinic',
            'Other booking',
          );
          const differentTime = home.stage(
            'Please reply by email to move appointment SYN-314 from Tuesday to Friday.',
            'clinic',
            'Other change',
          );
          const receiptRequest = home.stage(
            'Please reply by email to confirm the receipt number.',
            'clinic',
            'Receipt number',
          );
          home.stage(body, 'clinic', 'Unreferenced copy');
          const withdrawn = home.stage(body, 'clinic', 'Withdrawn copy');
          const earlier = home.stage(body, 'clinic', 'Prepare the reply');
          const parent = home.stage(body, 'clinic', 'Send the reply');
          const secondThread = 'withdrawn-parent-thread';
          const secondEarlier = home.stage(body, secondThread, 'Other thread earlier request');
          const secondParent = home.stage(body, secondThread, 'Other thread parent request');
          expect(await worker.sweep()).toMatchObject({ status: 200, json: { processed: 9 } });
          const active = await worker.open();
          expect(active).toHaveLength(9);
          const sourceIds = await Promise.all(
            [earlier, parent, withdrawn, secondParent].map(async (key) => {
              const ingest = await worker.ingest(key);
              if (!ingest?.admittedSourceId) throw new Error('Expected admitted reply request');
              return ingest.admittedSourceId;
            }),
          );
          const [earlierId, parentId, withdrawnId, secondParentId] = sourceIds;
          if (!earlierId || !parentId || !withdrawnId || !secondParentId)
            throw new Error('Missing source identities');
          const untouchedIds = active
            .filter(({ id }) => id !== earlierId && id !== parentId)
            .map(({ id }) => id);
          const untouched = await Promise.all(untouchedIds.map((id) => worker.commitment(id)));
          home.onNextThreadRead(async () => {
            await worker.hideSourceMessage(withdrawnId);
            await worker.hideSourceMessage(secondParentId);
          });
          const messageId = (key: string) => `<${key.slice(6)}@example.test>`;
          const send = (thread: string, parentKey: string, references: string[]) =>
            home.stage(
              'Please reschedule appointment SYN-314 from Tuesday to Thursday.',
              thread,
              'Re: appointment',
              [
                { name: 'To', value: sender },
                { name: 'In-Reply-To', value: messageId(parentKey) },
                { name: 'References', value: references.map(messageId).join(' ') },
              ],
              ['SENT'],
              home.email,
            );
          const reply = send('clinic', parent, [
            other,
            differentTime,
            receiptRequest,
            withdrawn,
            earlier,
            parent,
          ]);
          send(secondThread, secondParent, [secondEarlier, secondParent]);
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          await home.stop();
          worker = await home.worker();
          const closed = await worker.closed();
          expect(closed.map(({ id }) => id).sort()).toEqual([earlierId, parentId].sort());
          const settled = await Promise.all(
            [earlierId, parentId].map((id) => worker.commitment(id)),
          );
          for (const [index, id] of [earlierId, parentId].entries()) {
            expect(settled[index]).toMatchObject({
              id,
              sourceMessageId: id,
              status: 'resolved',
              resolution: `Reply sent. Evidence: ${reply} ${messageId(reply)}`,
            });
          }
          expect(await Promise.all(untouchedIds.map((id) => worker.commitment(id)))).toEqual(
            untouched,
          );
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          expect(await worker.closed()).toEqual(closed);
          expect(
            await Promise.all([earlierId, parentId].map((id) => worker.commitment(id))),
          ).toEqual(settled);
          expect(await Promise.all(untouchedIds.map((id) => worker.commitment(id)))).toEqual(
            untouched,
          );
          retain(`${driver}-referenced-appointment.json`, {
            reply,
            earlierId,
            parentId,
            withdrawnId,
            secondParentId,
            settled,
            closed,
            untouched,
          });
        } finally {
          await home.close();
        }
      },
      90_000,
    );
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `settles inbox commitments and keeps watch notices separate from private gift mail on ${driver}`,
      async () => {
        const home = await installation(driver, true);
        try {
          let worker = await home.worker();
          const important = await worker.createWatch('Important inbox', {
            mode: 'importance',
            minImportance: 4,
            actionableOnly: true,
          });
          const topic = await worker.createWatch('Garden invoice', {
            mode: 'topic',
            topic: 'garden invoice',
          });
          if (!important.conversationId || !topic.conversationId)
            throw new Error('Expected both watch conversations');
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          home.stage('Appointment RX-314 is confirmed for 2026-12-03T17:00:00Z.', 'appointment');
          const request = home.stage(
            'Please reply with your preferred time.',
            'reply',
            'Synthetic request',
          );
          home.stage('Please reply with your receipt number.', 'unrelated', 'Unrelated receipt');
          const garden = home.stage(
            'Your garden invoice is available.',
            'garden',
            'Garden invoice',
          );
          expect(await worker.sweep()).toMatchObject({ status: 200, json: { processed: 4 } });
          await worker.drain();
          expect(await worker.notices(important.conversationId)).toEqual([]);
          expect(await worker.notices(topic.conversationId)).toMatchObject([
            {
              channelMessageId: `watch-fire:${topic.id}:${(await worker.ingest(garden))?.admittedSourceId}`,
            },
          ]);
          const before = await worker.open();
          const appointment = before.find(({ title }) => title === 'Appointment RX-314');
          const reply = before.find(({ title }) => title === 'Draft a reply: Synthetic request');
          const unrelated = before.find(
            ({ title }) => title === 'Draft a reply: Unrelated receipt',
          );
          if (!appointment || !reply || !unrelated) throw new Error('Missing original commitments');
          const reschedule = home.stage(
            'We moved your appointment from December 3 at 9 AM to December 4 at 11 AM. Both times are Pacific. Booking reference: RX-314.',
            'appointment',
          );
          const sent = home.stage(
            'Tuesday afternoon works for me.',
            'reply',
            'Re: Synthetic request',
            [
              { name: 'To', value: sender },
              { name: 'In-Reply-To', value: `<${request.slice(6)}@example.test>` },
            ],
            ['SENT'],
            home.email,
          );
          const urgent = home.stage(
            'Your clinic needs you to check in by today.',
            'urgent',
            urgentSubject,
            [],
            ['INBOX'],
            sender,
            new Date(),
          );
          const arrival = `I received a gift from <${giverEmail}> on 2026-11-18.`;
          const addressed = [{ name: 'To', value: home.email }];
          const giftMail = home.stage(
            arrival,
            'owner-gift',
            'Private note',
            addressed,
            ['INBOX'],
            giftAuthor,
            now(),
            'mx.google.com; dkim=pass header.d=home.example.test',
          );
          home.stage(
            arrival,
            'unverified-gift',
            'Unverified note',
            addressed,
            ['INBOX'],
            giftAuthor,
            now(),
            'mx.google.com; dmarc=pass header.from=home.example.test',
          );
          expect(await worker.sweep()).toMatchObject({ status: 200, json: { processed: 4 } });
          await worker.drain();
          await home.stop();
          worker = await home.worker();
          const [gift, ...otherGifts] = await worker.giftArrivals();
          if (gift?.kind !== 'gift-arrival')
            throw new Error('Missing owner-confirmed gift arrival');
          expect(otherGifts).toEqual([]);
          expect(gift).toMatchObject({
            issuer: giftAuthor,
            contactEmail: giverEmail,
            providerMessageId: giftMail.slice(6),
            sourceRefs: [{ kind: 'email', id: (await worker.ingest(giftMail))?.admittedSourceId }],
          });
          expect(await worker.currentGift(gift, giftAuthor)).toMatchObject({ id: gift.contactId });
          expect(await worker.currentGift(gift, sender)).toBeNull();
          const active = await worker.open();
          const closed = await worker.closed();
          const importantNotices = await worker.notices(important.conversationId);
          const topicNotices = await worker.notices(topic.conversationId);
          expect(active).toHaveLength(2);
          expect(active).toContainEqual(unrelated);
          expect(active).toContainEqual(
            expect.objectContaining({
              title: appointment.title,
              dueAt: new Date('2026-12-04T19:00:00Z'),
            }),
          );
          expect(closed.map(({ id }) => id).sort()).toEqual([appointment.id, reply.id].sort());
          expect((await worker.commitment(appointment.id))?.resolution).toContain(reschedule);
          expect((await worker.commitment(reply.id))?.resolution).toBe(
            `Reply sent. Evidence: ${sent} <${sent.slice(6)}@example.test>`,
          );
          expect(importantNotices).toMatchObject([
            {
              channelMessageId: `watch-fire:${important.id}:${(await worker.ingest(urgent))?.admittedSourceId}`,
            },
          ]);
          expect(topicNotices).toHaveLength(1);
          expect(JSON.stringify([importantNotices, topicNotices, active, closed])).not.toContain(
            giverEmail,
          );
          await worker.hideSourceMessage(gift.sourceRefs[0].id);
          expect(await worker.currentGift(gift, giftAuthor)).toBeNull();
          await worker.sweep();
          await worker.drain();
          expect(await worker.open()).toEqual(active);
          expect(await worker.closed()).toEqual(closed);
          expect(await worker.notices(important.conversationId)).toEqual(importantNotices);
          expect(await worker.notices(topic.conversationId)).toEqual(topicNotices);
          expect(await worker.currentGift(gift, giftAuthor)).toBeNull();
          retain(`${driver}-inbox-commitments-delivery.json`, {
            giftSignalId: gift.id,
            withdrawnSourceId: gift.sourceRefs[0].id,
            active,
            closed,
            importantNotices,
            topicNotices,
          });
        } finally {
          await home.close();
        }
      },
      90_000,
    );
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `preserves exact appointment obligations and their history across restart on ${driver}`,
      async () => {
        const home = await installation(driver);
        try {
          let worker = await home.worker();
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          home.stage('Appointment RX-312 is confirmed for 2026-12-03T13:00:00Z.', 'historical');
          home.stage('Appointment RX-312 is cancelled for 2026-12-03T13:00:00Z.', 'historical');
          const original = home.stage(
            'Appointment RX-314 is confirmed for 2026-12-03T17:00:00Z.',
            'clinic',
          );
          home.stage('Appointment RX-315 is confirmed for 2026-12-03T16:45:00Z.', 'camp');
          const cancelledOriginal = home.stage(
            'Appointment RX-316 is confirmed for 2026-12-03T19:00:00Z.',
            'clinic-cancel',
          );
          expect(await worker.sweep()).toMatchObject({ status: 200, json: { processed: 5 } });
          const before = await worker.open();
          const earlierHistory = await worker.closed();
          expect(earlierHistory).toMatchObject([
            { title: 'Appointment RX-312', status: 'resolved' },
          ]);
          const target = before.find(({ title }) => title === 'Appointment RX-314');
          const camp = before.find(({ title }) => title === 'Appointment RX-315');
          const cancelled = before.find(({ title }) => title === 'Appointment RX-316');
          if (!target || !camp || !cancelled) throw new Error('Missing admitted commitments');
          expect((await worker.commitment(target.id))?.sourceMessageId).toBe(
            (await worker.ingest(original))?.admittedSourceId,
          );
          expect((await worker.commitment(cancelled.id))?.sourceMessageId).toBe(
            (await worker.ingest(cancelledOriginal))?.admittedSourceId,
          );
          await home.stop();
          worker = await home.worker();
          const change = home.stage(
            'We moved your appointment from December 3 at 9 AM to December 4 at 11 AM. Both times are Pacific. Booking reference: RX-314.',
            'clinic',
          );
          const cancellation = home.stage(
            'Appointment RX-316 is cancelled for 2026-12-03T19:00:00Z.',
            'clinic-cancel',
          );
          expect(await worker.sweep()).toMatchObject({ status: 200, json: { processed: 2 } });
          await home.stop();
          worker = await home.worker();
          const active = await worker.open();
          const closed = await worker.closed();
          expect(active).toHaveLength(2);
          expect(active).toContainEqual(camp);
          const replacement = active.find(({ title }) => title === target.title);
          expect(replacement).toMatchObject({ dueAt: new Date('2026-12-04T19:00:00Z') });
          expect(replacement?.id).not.toBe(target.id);
          expect(closed).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                id: target.id,
                dueAt: target.dueAt,
                status: 'resolved',
                rescheduled: true,
              }),
              expect.objectContaining({
                id: cancelled.id,
                dueAt: cancelled.dueAt,
                status: 'resolved',
              }),
            ]),
          );
          expect(closed).toHaveLength(3);
          expect(closed).toContainEqual(earlierHistory[0]);
          const rescheduledRow = await worker.commitment(target.id);
          const cancelledRow = await worker.commitment(cancelled.id);
          expect(rescheduledRow?.resolution).toContain(change);
          expect(cancelledRow?.resolution).toContain(cancellation);
          const booking = await worker.booking(target.id);
          const cancelledBooking = await worker.booking(cancelled.id);
          expect(booking).toMatchObject({
            version: 2,
            lifecycle: 'rescheduled',
            sourceChannelMessageId: change,
          });
          expect(cancelledBooking).toMatchObject({
            version: 2,
            lifecycle: 'cancelled',
            sourceChannelMessageId: cancellation,
          });
          await worker.sweep();
          expect(await worker.closed()).toEqual(closed);
          expect(await worker.open()).toEqual(active);
          retain(`${driver}-scheduled-appointments.json`, {
            before,
            active,
            closed,
            rescheduledRow,
            cancelledRow,
            booking,
            cancelledBooking,
          });
        } finally {
          await home.close();
        }
      },
      90_000,
    );
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `resumes the scheduled sent-reply scan and preserves the same obligation on ${driver}`,
      async () => {
        const home = await installation(driver);
        try {
          let worker = await home.worker();
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          for (let batch = 0; batch < 3; batch++) {
            for (let slot = 0; slot < 9; slot++) {
              const index = batch * 9 + slot;
              home.stage(
                'Please reply with your preferred time.',
                `request-${index}`,
                `Synthetic request ${index}`,
              );
            }
            expect(await worker.sweep()).toMatchObject({ status: 200, json: { processed: 9 } });
          }
          const before = await worker.open();
          expect(before).toHaveLength(27);
          const rows = await Promise.all(before.map(({ id }) => worker.commitment(id)));
          const sorted = rows
            .flatMap((row) => (row?.sourceOccurrenceKey ? [row] : []))
            .sort((a, b) =>
              (a.sourceOccurrenceKey ?? '').localeCompare(b.sourceOccurrenceKey ?? ''),
            );
          expect(sorted).toHaveLength(27);
          const target = sorted.at(-1);
          if (!target) throw new Error('Missing last tracked request');

          // Finish any partial pass made while incoming requests were being admitted.
          for (let attempt = 0; attempt < 3 && (await worker.scanPage())?.after; attempt++)
            expect(await worker.sweep()).toMatchObject({ status: 200 });
          const first = await worker.scanPage();
          expect(first?.after).toBeNull();
          expect(first?.bindings).toHaveLength(12);
          const thread = `request-${target.title.split(' ').at(-1)}`;
          const boundInbox = (await worker.scanPage())?.bindings;
          expect(boundInbox?.map(({ commitmentId }) => commitmentId)).not.toContain(target.id);
          const inbound = [...before].find(({ id }) => id === target.id);
          expect(inbound).toBeDefined();

          const polls = [];
          for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
            await home.stop();
            worker = await home.worker();
            const page = await worker.scanPage();
            const late = page?.bindings.find(({ commitmentId }) => commitmentId === target.id);
            if (pageIndex < 2) {
              expect(late).toBeUndefined();
            } else {
              if (!late) throw new Error('Scheduled scan never reached the last request');
              expect(late.threadId).toBe(thread);
              const sentKey = home.stage(
                'Tuesday afternoon works for me.',
                thread,
                'Re: Synthetic request',
                [
                  { name: 'To', value: sender },
                  { name: 'In-Reply-To', value: late.originalMessageId },
                ],
                ['SENT'],
                home.email,
              );
              polls.push({ sentKey });
            }
            const count = home.threadReads();
            expect(await worker.sweep()).toMatchObject({ status: 200 });
            polls.push({ threads: home.threadReads() - count });
            if (pageIndex < 2) expect(await worker.closed()).toEqual([]);
          }
          expect(polls.filter((entry) => 'threads' in entry).map(({ threads }) => threads)).toEqual(
            [12, 12, 3],
          );
          const sentKey = polls.find((entry) => 'sentKey' in entry)?.sentKey;
          if (!sentKey) throw new Error('Missing sent evidence');
          await home.stop();
          worker = await home.worker();
          const closed = await worker.closed();
          const active = await worker.open();
          expect(closed).toMatchObject([{ id: target.id, status: 'resolved' }]);
          expect(active.map(({ id }) => id).sort()).toEqual(
            before
              .filter(({ id }) => id !== target.id)
              .map(({ id }) => id)
              .sort(),
          );
          const settled = await worker.commitment(target.id);
          expect(settled).toMatchObject({
            id: target.id,
            sourceMessageId: target.sourceMessageId,
            status: 'resolved',
            resolution: `Reply sent. Evidence: ${sentKey} <${sentKey.slice(6)}@example.test>`,
          });
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          expect(await worker.commitment(target.id)).toEqual(settled);
          retain(`${driver}-scheduled-sent-reply.json`, { target, settled, active, closed, polls });
        } finally {
          await home.close();
        }
      },
      90_000,
    );
  }
});
