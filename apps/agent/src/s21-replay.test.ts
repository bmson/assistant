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
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  emailIngest,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  getFirestoreClosedCommitmentOverview,
  getFirestoreCommitmentOverview,
} from '@assistant/firestore';
import type { Records } from '@assistant/persistence';
import { ToolRegistry } from '@assistant/tools/registry';
import { Firestore } from '@google-cloud/firestore';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import {
  decodeRecord,
  encodeRecord,
  InstallationStore,
} from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { googleModule } from '../../../packages/modules/src/google/module.js';
import type { ModuleServices } from '../../../packages/modules/src/platform.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const sender = 'clinic@example.test';

import { type ReplayTick, scoreReplayCase } from './proactive-replay-score.js';
import { dentistReschedulingReplay, s21Targets, s21Unrelated } from './s21-replay-case.js';

const localDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' });
const now = () => new Date();
const space = {
  provider: 'synthetic',
  model: 's21-dentist-replay',
  dimensions: 1536,
  revision: '1',
};

async function installation(driver: 'postgres' | 'firestore') {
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
  if (local) await local.db.insert(contacts).values(contact);
  if (originalStore) {
    await originalStore.doc('agents', owner.id).set(encodeRecord(owner));
    await originalStore.doc('contacts', randomUUID()).set(encodeRecord(contact));
  }

  let historyId = 1;
  const threadReads: string[] = [];
  let notifyCalls = 0;
  const writes: string[] = [];
  const sentReads: Array<{
    profile?: string;
    threadId?: string;
    full?: boolean;
    sent?: Array<{ id: string; headers: { name: string; value: string }[] }>;
  }> = [];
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
  ) {
    const id = randomUUID();
    mail.set(id, {
      id,
      threadId: thread,
      labelIds: labels,
      internalDate: String(
        Date.now() - (labels.includes('SENT') ? 1_000 : 60_000) + ++historyId * 10,
      ),
      payload: {
        mimeType: 'text/plain',
        body: { data: Buffer.from(body).toString('base64url') },
        headers: [
          { name: 'From', value: from },
          { name: 'Subject', value: subject },
          { name: 'Message-ID', value: `<${id}@example.test>` },
          {
            name: 'Authentication-Results',
            value: 'mx.google.com; dmarc=pass header.from=example.test',
          },
          ...headers,
        ],
      },
    });
    if (labels.includes('INBOX')) newIds.set(historyId, id);
    return `gmail:${id}`;
  }
  const provider = async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') {
      writes.push(init.method);
      throw new Error('Synthetic intake is read-only');
    }
    const path = new URL(url);
    if (path.pathname.endsWith('/profile')) {
      sentReads.push({ profile: owner.email });
      return { emailAddress: owner.email, historyId: String(historyId) };
    }
    if (path.pathname.endsWith('/history'))
      return {
        history: [...newIds]
          .filter(([id]) => id > Number(path.searchParams.get('startHistoryId')))
          .map(([id, item]) => ({ id: String(id), messagesAdded: [{ message: { id: item } }] })),
      };
    if (path.pathname.includes('/threads/')) {
      const thread = path.pathname.split('/').at(-1);
      if (thread) threadReads.push(thread);
      const messages = [...mail.values()].filter((row) => row.threadId === thread);
      sentReads.push({
        threadId: thread,
        full: path.searchParams.get('format') === 'full',
        sent: messages
          .filter(
            ({ labelIds }) =>
              labelIds.includes('SENT') &&
              !labelIds.some((label) => ['DRAFT', 'TRASH', 'SPAM'].includes(label)),
          )
          .map(({ id, payload }) => ({ id, headers: payload.headers })),
      });
      return { id: thread, messages };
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
    const requireStore = () => {
      if (!store) throw new Error('Missing disposable Firestore store');
      return store;
    };
    const service = {
      config: {
        ...loadConfig(),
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
        object: async () => ({
          ok: true,
          object: {
            category: 'appointment',
            actionable: false,
            importance: 3,
            dates: [],
            reason: 'Synthetic appointment',
          },
        }),
      },
      workspace: {},
      ownerNotifier: {
        notifyOwner: async () => {
          notifyCalls++;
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
    const runtime = googleModule.create({
      ...service,
      workspacePrefix: 'synthetic-s21',
      workspaceRoot: process.cwd(),
      repoRoot: process.cwd(),
    });
    if (!runtime.exports) throw new Error('Missing Google module client');
    vi.spyOn(runtime.exports, 'configured').mockReturnValue(true);
    vi.spyOn(runtime.exports, 'api').mockImplementation(provider as typeof runtime.exports.api);
    const route = runtime.hooks?.internalRoutes?.find(({ path }) => path === '/gmail/sync');
    if (!route) throw new Error('Missing scheduled Gmail handler');
    return {
      sweep: () => route.handler(service),
      open: () =>
        db
          ? listCommitmentOverview(db)
          : getFirestoreCommitmentOverview(requireStore(), owner.id, now()),
      closed: () =>
        db
          ? listClosedCommitmentOverview(db)
          : getFirestoreClosedCommitmentOverview(requireStore(), owner.id),
      commitment: async (id: string) =>
        db
          ? (await db.select().from(commitments).where(eq(commitments.id, id)))[0]
          : decodeRecord<Records['commitments']>(
              (await requireStore().doc('commitments', id).get()).data(),
            ),
      async seedOpenCommitment(title: string, key: string) {
        const admitted = await persistence.emailSync?.ingestRecord(key);
        if (!admitted?.conversationId || !admitted.admittedSourceId)
          throw new Error('Missing canonical incoming mail before setting up the open commitment');
        const row = {
          id: randomUUID(),
          agentId: owner.id,
          conversationId: admitted.conversationId,
          sourceMessageId: admitted.admittedSourceId,
          sourceOccurrenceKey: `s21-existing:${key}`,
          kind: 'waiting_on' as const,
          title,
          details: 'Synthetic pre-existing open commitment for the appointment.',
          nextAction: 'Email the clinic about the appointment.',
          status: 'open' as const,
          dueAt: null,
          snoozedUntil: null,
          resolvedAt: null,
          resolution: null,
          confidence: '1.00',
          contentHash: `s21-existing:${key}`,
          createdAt: now(),
          updatedAt: now(),
        };
        if (db) await db.insert(commitments).values(row);
        else await requireStore().doc('commitments', row.id).set(encodeRecord(row));
        return row.id;
      },
      ingest: async (key: string) =>
        db
          ? (await db.select().from(emailIngest).where(eq(emailIngest.channelMessageId, key)))[0]
          : decodeRecord<Records['emailIngest']>(
              (
                await requireStore()
                  .collection('emailIngest')
                  .where('channelMessageId', '==', key)
                  .limit(1)
                  .get()
              ).docs[0]?.data(),
            ),
    };
  }
  return {
    stage,
    worker,
    email: owner.email,
    providerSentAt: (key: string) => new Date(Number(mail.get(key.slice(6))?.internalDate)),
    threadReads: () => [...threadReads],
    sentReads: () => [...sentReads],
    notifyCalls: () => notifyCalls,
    writes: () => [...writes],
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

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `scores same-day closure of both S21 commitments on ${driver}`,
    async () => {
      const home = await installation(driver);
      try {
        let worker = await home.worker();
        expect(await worker.sweep()).toMatchObject({ status: 200 });
        const thread = 'synthetic-dentist-reschedule';
        const requests = [...s21Targets, s21Unrelated].map((title, index) => ({
          title,
          key: home.stage(
            index === 2
              ? 'Please reply by email to confirm the receipt number.'
              : 'Please reply by email to move appointment SYN-DENTIST-21 from Tuesday to Thursday.',
            index === 2 ? 'synthetic-unrelated-receipt' : thread,
            title,
          ),
        }));
        const intake = await worker.sweep();
        expect(intake).toMatchObject({ status: 200, json: { processed: 3 } });
        const admitted = await Promise.all(requests.map(({ key }) => worker.ingest(key)));
        for (const row of admitted)
          expect(row).toMatchObject({
            authenticated: true,
            ingestMode: 'direct',
            admittedSourceId: expect.any(String),
          });
        const initial = await worker.open();
        const commitmentsBefore = await Promise.all(
          requests.map(async ({ key, title }) => {
            const existing = initial.find((row) => row.title === `Draft a reply: ${title}`);
            // The frozen setup starts with open commitments. Older source trees do
            // not create the reply-linked rows during intake, so supply only the
            // pre-existing rows on those trees, without inventing C3 bindings.
            const id = existing?.id ?? (await worker.seedOpenCommitment(title, key));
            return {
              key,
              title,
              setup: existing ? 'mail admission' : 'pre-existing fixture',
              row: await worker.commitment(id),
            };
          }),
        );
        const before = await worker.open();
        const beforeClosed = await worker.closed();
        const exactIds = commitmentsBefore.map(({ row }) => row?.id);
        expect(new Set(exactIds).size).toBe(3);
        const originalMessageIds = requests.map(({ key }) => `<${key.slice(6)}@example.test>`);
        const sentBody =
          'Please reschedule appointment SYN-DENTIST-21 from Tuesday to Thursday. Thursday works for me.';
        const sentKey = home.stage(
          sentBody,
          thread,
          'Re: SYN-DENTIST-21 reschedule',
          [
            { name: 'To', value: sender },
            { name: 'In-Reply-To', value: originalMessageIds[1] ?? '' },
            { name: 'References', value: originalMessageIds.slice(0, 2).join(' ') },
          ],
          ['SENT'],
          home.email,
        );
        const sentMessageId = `<${sentKey.slice(6)}@example.test>`;
        const observedSentAt = home.providerSentAt(sentKey);
        const sentEvidence = `Reply sent. Evidence: ${sentKey} ${sentMessageId}`;
        const pollAt = now();
        const beforeNotify = home.notifyCalls();
        const readsBeforePoll = home.sentReads().length;
        const sweep = await worker.sweep();
        expect(sweep).toMatchObject({ status: 200 });
        const pollReadbacks = home.sentReads().slice(readsBeforePoll);
        const matchingThreadRead = pollReadbacks.findIndex(
          ({ threadId, full, sent }) =>
            threadId === thread &&
            full === true &&
            sent?.some(({ id, headers }) => {
              const header = (name: string) => headers.find((entry) => entry.name === name)?.value;
              return (
                id === sentKey.slice(6) &&
                header('Message-ID') === sentMessageId &&
                header('From') === home.email &&
                header('To') === sender &&
                header('In-Reply-To') === originalMessageIds[1] &&
                header('References') === originalMessageIds.slice(0, 2).join(' ')
              );
            }),
        );
        const authenticatedSentRead =
          matchingThreadRead > 0 &&
          pollReadbacks
            .slice(0, matchingThreadRead)
            .some(({ profile }) => profile === home.email) &&
          pollReadbacks.slice(matchingThreadRead + 1).some(({ profile }) => profile === home.email);
        await home.stop();
        worker = await home.worker();
        const closed = await worker.closed();
        const stillOpen = await worker.open();
        const settled = await Promise.all(
          exactIds.map((id) => (id ? worker.commitment(id) : null)),
        );

        const repeatNotify = home.notifyCalls();
        const repeat = await worker.sweep();
        expect(repeat).toMatchObject({ status: 200 });
        const reopened = await Promise.all(
          exactIds.map((id) => (id ? worker.commitment(id) : null)),
        );
        const repeatedClosed = await worker.closed();
        const repeatedOpen = await worker.open();
        const closedIds = new Set(closed.map(({ id }) => id));
        const unrelatedId = exactIds[2];
        const bothOpenBeforeSend = exactIds
          .slice(0, 2)
          .every((id) => before.some((row) => row.id === id));
        const sentReadOnly = home.writes().length === 0;
        const unrelatedPreserved =
          stillOpen.some(({ id }) => id === unrelatedId) &&
          JSON.stringify(settled[2]) === JSON.stringify(commitmentsBefore[2]?.row);
        const repeatStable =
          JSON.stringify(settled) === JSON.stringify(reopened) &&
          JSON.stringify(closed) === JSON.stringify(repeatedClosed) &&
          JSON.stringify(stillOpen) === JSON.stringify(repeatedOpen);
        const quiet = (
          name: string,
          reason: string,
          ownerNotices: number,
          pushSinkCalls: number,
        ): ReplayTick => ({
          name,
          reason,
          elapsedMinutes: 0,
          candidates: null,
          selected: null,
          moments: [],
          ownerNotices,
          pushSinkCalls,
          pushAcknowledged: false,
        });
        const ticks: ReplayTick[] = s21Targets.map((name, index) => {
          const row = settled[index];
          const resolved = row?.status === 'resolved';
          const visible = !!row && closedIds.has(row.id);
          // The saved Recently closed row is the in-app surface for this moment.
          const elapsedMinutes = row?.resolvedAt
            ? Math.floor((+new Date(row.resolvedAt) - +observedSentAt) / 60_000)
            : -1;
          return {
            name,
            elapsedMinutes,
            candidates: 1,
            selected: resolved ? 'commitment-closed' : null,
            reason: null,
            ownerNotices: visible ? 1 : 0,
            pushSinkCalls: index === 0 ? repeatNotify - beforeNotify : 0,
            pushAcknowledged: false,
            moments: resolved
              ? [
                  {
                    kind: 'commitment-closed',
                    exactSource:
                      authenticatedSentRead &&
                      admitted[index]?.authenticated === true &&
                      admitted[index]?.providerThreadId === thread &&
                      admitted[index]?.sourceMessageId === originalMessageIds[index] &&
                      row.sourceMessageId === admitted[index]?.admittedSourceId &&
                      row.resolution === sentEvidence &&
                      row.sourceMessageId === commitmentsBefore[index]?.row?.sourceMessageId,
                    elapsedMinutes,
                    durableCard: visible && row.id === commitmentsBefore[index]?.row?.id,
                    durablePushAcknowledged: false,
                    groundedCard:
                      bothOpenBeforeSend &&
                      sentReadOnly &&
                      unrelatedPreserved &&
                      repeatStable &&
                      row.title === commitmentsBefore[index]?.row?.title &&
                      !!row.resolvedAt &&
                      localDate.format(new Date(row.resolvedAt)) ===
                        localDate.format(observedSentAt),
                  },
                ]
              : [],
          };
        });
        ticks.push(
          quiet('before the owner sends', 'no sent reply', beforeClosed.length, beforeNotify),
          quiet(
            'repeat scheduled intake',
            'same sent reply',
            repeatedClosed.filter(({ id }) => !closedIds.has(id)).length,
            home.notifyCalls() - repeatNotify,
          ),
        );
        const result = scoreReplayCase(dentistReschedulingReplay, ticks, {
          bothOpenBeforeSend,
          sentReadOnly,
          unrelatedPreserved,
          repeatStable,
          authenticatedSentRead,
          sentReadbacks: JSON.stringify(pollReadbacks),
          admits: JSON.stringify(admitted),
          commitmentsBefore: JSON.stringify(commitmentsBefore),
          providerSent: JSON.stringify({
            sentKey,
            sentMessageId,
            sentBody,
            sentAt: observedSentAt,
            parent: originalMessageIds[1],
            references: originalMessageIds.slice(0, 2),
            thread,
          }),
          poll: JSON.stringify({ pollAt, sweep, repeat, threadReads: home.threadReads() }),
          settled: JSON.stringify(settled),
          closed: JSON.stringify(closed),
          stillOpen: JSON.stringify(stillOpen),
          reopenedAfterRepeat: JSON.stringify(reopened),
        });
        const out = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
        if (out)
          writeFileSync(
            join(out, `${driver}-dentist.json`),
            `${JSON.stringify([result], null, 2)}\n`,
            { flag: 'wx' },
          );
      } finally {
        await home.close();
      }
    },
    90_000,
  );
}
