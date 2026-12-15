import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dismissPulseCard, pulseCardRating } from '@assistant/application/chat';
import {
  listClosedCommitmentOverview,
  listCommitmentOverview,
} from '@assistant/application/commitments';
import { pulseCardRatingsView } from '@assistant/application/proactive-health';
import { createSettingsFacade } from '@assistant/application/settings';
import { proactivePublishingCostsView } from '@assistant/application/tasks';
import { loadConfig } from '@assistant/config';
import { getAgent } from '@assistant/core/chat';
import {
  commitmentDigestMentions,
  commitments,
  contacts,
  createDb,
  createPostgresApplicationChatPersistence,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresSignalRepository,
  emailBookingOccurrences,
  messages,
  postgresSavedPulseDeliveryClaims,
  readPostgresGiftArrivalSource,
} from '@assistant/db';
import { exportWorkspaceSnapshot } from '@assistant/db/workspace-migration';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSettingsPersistence,
  createFirestoreSignalRepository,
  FirestoreApplicationChatPersistence,
  FirestorePulseCardRatingRepository,
  firestoreCommitmentClosureCosts,
  firestoreCommitmentClosurePublicationEvidence,
  firestorePulseCardRatings,
  firestoreSavedPulseDeliveryClaims,
  getFirestoreClosedCommitmentOverview,
  getFirestoreCommitmentOverview,
  readFirestoreGiftArrivalSource,
} from '@assistant/firestore';
import { importWorkspaceBundle } from '@assistant/firestore/workspace-migration';
import { noopOwnerNotifier, watchesModule } from '@assistant/modules';
import {
  type GiftArrivalSignal,
  momentReceiptId,
  type Records,
  type WatchCreateInput,
} from '@assistant/persistence';
import { ToolRegistry } from '@assistant/tools/registry';
import { Firestore } from '@google-cloud/firestore';
import { and, eq, like } from 'drizzle-orm';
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

async function installation(driver: 'postgres' | 'firestore', withWatches = false, clock = now) {
  const now = clock;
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
    await originalStore.doc('agents', owner.id).set(
      encodeRecord({
        ...owner,
        locale: 'en-US',
        signature: '',
        createdAt: now(),
        updatedAt: now(),
      }),
    );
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
          ...(headers.some(({ name }) => name.toLowerCase() === 'to')
            ? []
            : [{ name: 'To', value: owner.email }]),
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
  async function worker(
    mode: 'direct' | 'forwarded' = 'direct',
    options: {
      legacySecurity?: boolean;
      extendedMailSignals?: boolean;
      momentFramework?: boolean;
    } = {},
  ) {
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
    if (options.legacySecurity && persistence.emailSync) {
      const sync = persistence.emailSync;
      const prepare = sync.prepareIngestScore.bind(sync);
      // Exercise admission of a previously scored record without rewriting any historical mail.
      vi.spyOn(sync, 'prepareIngestScore').mockImplementation(
        (id, ingestId, token, score, generation, lease) =>
          prepare(
            id,
            ingestId,
            token,
            { ...score, category: 'security', importance: 5 },
            generation,
            lease,
          ),
      );
    }

    const service = {
      config: {
        ...loadConfig(),
        PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED: options.momentFramework === true,
        ...(options.extendedMailSignals === undefined
          ? {}
          : { GMAIL_EXTENDED_SIGNAL_READERS_CONFIRMED: options.extendedMailSignals }),
        ...(withWatches ? { OWNER_EMAIL: giftAuthor } : {}),
        ASSISTANT_MODULES: ['google'],
        EMAIL_INGEST_MODE: mode,
        SCHOOL_FORM_ISSUERS: ['school@example.test'],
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
          const security = prompt.includes('Subject: Synthetic security\n');
          return {
            ok: true,
            object: {
              category: security ? 'security' : 'appointment',
              actionable: important || security,
              importance: security ? 5 : important ? 4 : 3,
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
      async verifyClosureFeedback(message: Records['messages'], cardId: string, memberId: string) {
        if (!store) throw new Error('Requires Firestore');
        const chat = new FirestoreApplicationChatPersistence(store, owner.id);
        const repository = new FirestorePulseCardRatingRepository(store);
        const target = { conversationId: message.conversationId, messageId: message.id, cardId };
        const read = () => pulseCardRating(chat, repository, target);
        const readActivity = async (asOf: Date) =>
          (await pulseCardRatingsView(firestorePulseCardRatings(store), owner.id, asOf))?.find(
            ({ label }) => label === 'Tracked email work closed',
          );
        const choice = {
          operationId: randomUUID(),
          expectedRevision: 0,
          verdict: 'useful' as const,
        };
        const dismissId = randomUUID();
        expect(await read()).toMatchObject({ receipt: { verdict: null, revision: 0 } });
        expect(
          await pulseCardRating(chat, repository, { ...target, cardId: memberId }, choice),
        ).toBeNull();
        expect(
          await repository.dismiss({ ...target, agentId: randomUUID() }, dismissId),
        ).toBeNull();
        expect(
          await pulseCardRating(
            chat,
            repository,
            { ...target, conversationId: randomUUID() },
            choice,
          ),
        ).toBeNull();
        const rated = await pulseCardRating(chat, repository, target, choice);
        expect(rated).toMatchObject({ receipt: { verdict: 'useful', revision: 1 } });
        expect(await pulseCardRating(chat, repository, target, choice)).toEqual(rated);
        const dismissal = await dismissPulseCard(chat, repository, target, dismissId);
        expect(dismissal).toEqual({ operationId: dismissId, dismissedAt: now() });
        expect(await dismissPulseCard(chat, repository, target, dismissId)).toEqual(dismissal);
        expect(await read()).toEqual({ ...rated, dismissal });

        const cutoff = now();
        const asOf = new Date(+cutoff + 1);
        expect(await readActivity(cutoff)).toMatchObject({ eligible: 1, rated: 0, useful: 0 });
        expect(await readActivity(asOf)).toMatchObject({
          eligible: 1,
          rated: 1,
          useful: 1,
          dismissed: 1,
        });

        const binding = store.doc('pulseCardRatings', message.id);
        const stored = await binding.get();
        const group = store.doc('commitmentDigestMentions', momentReceiptId(owner.id, cardId));
        const receipt = await group.get();
        const savedMessage = store.doc('messages', message.id);
        const storedBinding = stored.data();
        const groupReceipt = receipt.data();
        if (!storedBinding || !groupReceipt) throw new Error('Missing closure binding');
        const copyId = randomUUID();
        const copy = store.doc('messages', copyId);
        const copiedBinding = store.doc('pulseCardRatings', copyId);
        try {
          await binding.delete();
          expect(await read()).toBeNull();
          expect(await readActivity(asOf)).toBeUndefined();
          await binding.set(storedBinding);

          await copy.set(encodeRecord({ ...message, id: copyId }));
          await copiedBinding.set({ ...storedBinding, messageId: copyId });
          expect(
            await pulseCardRating(chat, repository, { ...target, messageId: copyId }),
          ).toBeNull();
          expect(await readActivity(asOf)).toMatchObject({ eligible: 1, useful: 1, dismissed: 1 });

          await group.update({ deliveredAt: new Date(+message.createdAt - 1) });
          expect(await read()).toBeNull();
          expect(await readActivity(asOf)).toBeUndefined();
          await group.set(groupReceipt);

          await group.update({ closureActivityGeneration: 'revoked-generation' });
          expect(await read()).toBeNull();
          expect(await readActivity(asOf)).toBeUndefined();
          await group.set(groupReceipt);

          await savedMessage.update({ hiddenAt: now() });
          expect(await dismissPulseCard(chat, repository, target, randomUUID())).toBeNull();
          expect(await readActivity(asOf)).toBeUndefined();
        } finally {
          await copy.delete();
          await copiedBinding.delete();
          await group.set(groupReceipt);
          await savedMessage.update({ hiddenAt: message.hiddenAt ?? null });
          await binding.set(storedBinding);
        }
      },
      async closureCandidates(asOf: Date, agentId = owner.id) {
        if (!store) throw new Error('Requires a Firestore installation');
        return (await firestoreCommitmentClosurePublicationEvidence(store, true)(agentId, asOf))
          .candidates;
      },
      async checkDamagedClosureHold(asOf: Date) {
        if (!store) throw new Error('Requires Firestore');
        const records = await store
          .collection('commitments')
          .where('closureActivityHold.observedAt', '<', asOf)
          .get();
        expect(records.size).toBe(2);
        const doc = records.docs[0];
        if (!doc) throw new Error('Missing held group');
        const { ref } = doc;
        await ref.update({ 'closureActivityHold.groupKey': 'invalid' });
        try {
          const view = await firestoreCommitmentClosurePublicationEvidence(store, true)(
            owner.id,
            asOf,
          );
          expect(view.candidates).toBeNull();
          expect(view.publications).toHaveLength(1);
        } finally {
          await ref.update({ closureActivityHold: doc.get('closureActivityHold') });
        }
      },
      async disableClosureNotice() {
        if (!store) throw new Error('Requires a Firestore installation');
        await createSettingsFacade(
          createFirestoreSettingsPersistence(store, owner.id),
        ).updatePulseKindSettings(owner.id, { 'commitment-closed': false });
      },
      async verifyClosureCosts(messageId: string, asOf: Date) {
        if (!store) throw new Error('Requires a Firestore installation');
        const read = firestoreCommitmentClosureCosts(store);
        const view = async () =>
          proactivePublishingCostsView(
            await firestoreSavedPulseDeliveryClaims(store)(owner.id, asOf),
            await read(owner.id, asOf),
          );
        expect(await read(randomUUID(), asOf)).toEqual([]);
        expect(await read(owner.id, new Date(+asOf - 1))).toEqual([]);
        const original = await view();
        expect(original.commitmentClosed).toMatchObject({
          saved: 1,
          known: 1,
          provenZero: 1,
          unknown: 0,
        });
        expect(original.byKind).not.toContainEqual(
          expect.objectContaining({ label: 'Tracked email work closed' }),
        );
        const ref = store.doc('messages', messageId);
        const parts = (await ref.get()).get('parts') as {
          type: string;
          data?: { momentKey: string };
        }[];
        const plain = parts.filter((p) => p.type !== 'data-closure-no-model-dispatch');
        const witness = parts.find((p) => p.type === 'data-closure-no-model-dispatch');
        if (!witness) throw new Error('No cost witness');
        try {
          for (const altered of [
            plain,
            [...parts, witness],
            [...plain, { ...witness, data: { ...witness.data, momentKey: 'wrong' } }],
          ]) {
            await ref.update({ parts: altered });
            expect((await view()).commitmentClosed).toMatchObject({
              saved: 1,
              known: 0,
              provenZero: 0,
              unknown: 1,
            });
          }
          await ref.update({ parts, hiddenAt: asOf });
          expect(await read(owner.id, asOf)).toEqual([]);
          const activity = await firestoreCommitmentClosurePublicationEvidence(store, true)(
            owner.id,
            asOf,
          );
          expect(activity.candidates).toEqual({
            produced: null,
            held: null,
            unresolved: 1,
          });
        } finally {
          await ref.update({ parts, hiddenAt: null });
        }
        expect((await view()).commitmentClosed).toEqual(original.commitmentClosed);
      },
      async closureActivity(asOf: Date) {
        const read = db
          ? postgresSavedPulseDeliveryClaims(db)
          : firestoreSavedPulseDeliveryClaims(store!);
        return (await read(owner.id, asOf)).filter(({ kind }) => kind === 'commitment-closed');
      },
      async closureNotices() {
        const receipts = db
          ? await db
              .select()
              .from(commitmentDigestMentions)
              .where(
                and(
                  eq(commitmentDigestMentions.agentId, owner.id),
                  like(commitmentDigestMentions.momentKey, 'commitment-closed:%'),
                ),
              )
          : (
              await store!
                .collection('commitmentDigestMentions')
                .where('agentId', '==', owner.id)
                .get()
            ).docs
              .map((doc) => decodeRecord<Records['commitmentDigestMentions']>(doc.data()))
              .filter((r) => r.momentKey.startsWith('commitment-closed:'));
        receipts.sort((a, b) => a.momentKey.localeCompare(b.momentKey));
        const saved = await Promise.all(
          [...new Set(receipts.map((r) => r.messageId))].map(async (id) =>
            db
              ? (await db.select().from(messages).where(eq(messages.id, id)))[0]
              : decodeRecord<Records['messages']>((await store!.doc('messages', id).get()).data()),
          ),
        );
        return { receipts, saved };
      },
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
      signals: (asOf = new Date('2026-11-19T00:00:00Z')) =>
        (db ? createPostgresSignalRepository(db) : createFirestoreSignalRepository(store!)).list({
          agentId: owner.id,
          asOf,
          from: new Date('2026-11-01'),
          to: new Date('2027-02-01'),
        }),
      security: (key: string) => persistence.emailSync?.securityIncidentForMessage(owner.id, key),
    };
  }
  return {
    stage,
    worker,
    email: owner.email,
    ownerId: owner.id,
    databaseUrl: local?.databaseUrl,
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
        let observedAt = Date.now() - 120_000;
        const home = await installation(driver, false, () => new Date(observedAt));
        try {
          let worker = await home.worker('direct', { momentFramework: true });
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
          observedAt = Date.now() - 1_000;
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          await home.stop();
          worker = await home.worker('direct', { momentFramework: true });
          const notices = await worker.closureNotices();
          expect(notices.saved).toHaveLength(1);
          expect(notices.receipts).toHaveLength(3);
          const group = notices.receipts.find((row) =>
            /^commitment-closed:[a-f0-9]{64}$/.test(row.momentKey),
          );
          if (!group) throw new Error('Missing grouped closure receipt');
          expect(await worker.closureActivity(new Date(+group.deliveredAt + 1))).toEqual([
            { kind: 'commitment-closed', momentKey: group.momentKey, hasSavedNotice: true },
          ]);
          expect(notices.saved[0]?.parts).toContainEqual({
            type: 'data-closure-no-model-dispatch',
            data: { momentKey: group.momentKey, publishedAtMs: +group.deliveredAt },
          });
          if (driver === 'firestore')
            await worker.verifyClosureCosts(group.messageId, new Date(+group.deliveredAt + 1));
          expect(notices.receipts.map((row) => row.momentKey).sort()).toEqual(
            [
              group.momentKey,
              `${group.momentKey}:${earlierId}`,
              `${group.momentKey}:${parentId}`,
            ].sort(),
          );
          expect(notices.receipts.every((row) => row.messageId === notices.saved[0]?.id)).toBe(
            true,
          );
          expect(notices.saved[0]?.parts).toContainEqual(
            expect.objectContaining({
              type: 'data-card',
              data: expect.objectContaining({ id: group.momentKey, category: 'commitment' }),
            }),
          );
          if (driver === 'firestore') {
            const saved = notices.saved[0];
            if (!saved) throw new Error('Missing saved grouped closure');
            observedAt = +group.deliveredAt + 1_000;
            await worker.verifyClosureFeedback(
              saved,
              group.momentKey,
              `${group.momentKey}:${earlierId}`,
            );
          } else {
            expect(JSON.stringify(notices.saved[0]?.parts)).not.toContain('pulseRatingAvailable');
          }
          expect(JSON.stringify(notices.saved[0]?.parts)).not.toMatch(
            /SYN-314|Tuesday|receipt number|clinic@example/,
          );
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
          expect(await worker.closureNotices()).toEqual(notices);
          if (driver === 'firestore') {
            const asOf = new Date(+group.deliveredAt + 1);
            expect(await worker.closureCandidates(asOf, randomUUID())).toBeNull();
            expect(await worker.closureCandidates(group.deliveredAt)).toBeNull();
            expect(await worker.closureCandidates(asOf)).toEqual({
              produced: 1,
              held: 0,
              unresolved: 0,
            });
            const quietThread = 'fixture-explicitly-disabled';
            const quietEarlier = home.stage(body, quietThread, 'Earlier quiet request');
            const quietParent = home.stage(body, quietThread, 'Latest quiet request');
            expect(await worker.sweep()).toMatchObject({ status: 200, json: { processed: 2 } });
            await worker.disableClosureNotice();
            send(quietThread, quietParent, [quietEarlier, quietParent]);
            observedAt += 60_000;
            const quietAsOf = new Date(observedAt + 1);
            expect(await worker.sweep()).toMatchObject({ status: 200 });
            expect(await worker.closed()).toHaveLength(4);
            await worker.checkDamagedClosureHold(quietAsOf);
            expect(await worker.closureCandidates(quietAsOf)).toEqual({
              produced: 2,
              held: 1,
              unresolved: 0,
            });
            expect(await worker.closureNotices()).toEqual(notices);
            await home.stop();
            worker = await home.worker('direct', { momentFramework: true });
            expect(await worker.sweep()).toMatchObject({ status: 200 });
            expect(await worker.closureCandidates(quietAsOf)).toEqual({
              produced: 2,
              held: 1,
              unresolved: 0,
            });
            expect(await worker.closureNotices()).toEqual(notices);
          }
          retain(`${driver}-referenced-appointment.json`, {
            notices,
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
          // Both messages start with the same scripted actionable Security score.
          // Only the authenticated sender's affirmative event may reach the watch.
          const routineLogin = home.stage(
            'Practice is next Monday. Log in to view the flyer.',
            'routine-login',
            'Synthetic security',
            [],
            ['INBOX'],
            sender,
            new Date(),
          );
          const newSignIn = home.stage(
            'We detected a new sign-in to owner@example.test.',
            'affirmative-sign-in',
            'Synthetic security',
            [],
            ['INBOX'],
            sender,
            new Date(),
          );
          expect(await worker.sweep()).toMatchObject({ status: 200, json: { processed: 2 } });
          await worker.drain();
          await home.stop();
          worker = await home.worker();
          const routineReadback = await worker.ingest(routineLogin);
          const signInReadback = await worker.ingest(newSignIn);
          expect(routineReadback).toMatchObject({
            category: 'other',
            actionable: false,
            securityEvidence: null,
          });
          expect(await worker.security(routineLogin)).toBeNull();
          expect(signInReadback).toMatchObject({
            category: 'security',
            importance: 5,
            actionable: true,
            securityEvidence: { eventType: 'sign_in' },
            admittedSourceId: expect.any(String),
          });
          const signInIncident = await worker.security(newSignIn);
          expect(signInIncident).toBeTruthy();
          const signInNotices = await worker.notices(important.conversationId);
          expect(signInNotices).toHaveLength(importantNotices.length + 1);
          expect(signInNotices).toEqual(
            expect.arrayContaining([
              ...importantNotices,
              expect.objectContaining({
                channelMessageId: `watch-fire:${important.id}:${signInReadback?.admittedSourceId}`,
              }),
            ]),
          );
          expect(await worker.notices(topic.conversationId)).toEqual(topicNotices);
          await worker.sweep();
          await worker.drain();
          expect(await worker.notices(important.conversationId)).toEqual(signInNotices);
          const securityWatch = { routineReadback, signInReadback, signInIncident, signInNotices };
          retain(`${driver}-inbox-commitments-delivery.json`, {
            securityWatch,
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

describe('C2 remaining supported taxonomy through scheduled Gmail intake', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `keeps legacy delivery dates and holds all extended shapes until readers are confirmed on ${driver}`,
      async () => {
        const home = await installation(driver);
        try {
          let worker = await home.worker();
          await worker.sweep();
          const body = [
            'Statement L-100 dated 2026-11-16 has a balance of USD 40.25.',
            'Dental appointment L-101 is confirmed for 2026-12-03T17:00:00Z.',
            'Delivery L-102 is scheduled from 2026-11-20T09:00:00-08:00 to 2026-11-20T12:00:00-08:00.',
          ];
          const sources = body.map((text, i) => home.stage(text, `closed-mail-${i}`));
          sources.push(
            home.stage(
              'School notice L-103: school is closed on 2026-11-24.',
              'closed-school',
              'Synthetic school notice',
              [],
              ['INBOX'],
              'school@example.test',
              undefined,
              'mx.google.com; dkim=pass header.d=example.test',
            ),
          );
          const legacy = home.stage(
            'Store delivery L-104 is scheduled for 2026-11-20.',
            'legacy-date',
          );
          await worker.sweep();
          await home.stop();
          worker = await home.worker();
          for (const source of sources)
            expect((await worker.ingest(source))?.admittedSourceId).toEqual(expect.any(String));
          const saved = await worker.signals();
          expect(saved).toMatchObject([
            {
              kind: 'delivery',
              deliveryDate: '2026-11-20',
              sourceRefs: [{ kind: 'email', id: (await worker.ingest(legacy))?.admittedSourceId }],
            },
          ]);
          expect(saved[0]).not.toHaveProperty('window');
          retain(`${driver}-default-mail-signals.json`, { saved, withheld: sources });
        } finally {
          await home.close();
        }
      },
      90_000,
    );
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `reopens statements, delivery windows, appointments, school notices and security on ${driver}`,
      async () => {
        const home = await installation(driver);
        const school = 'school@example.test';
        const dkim = 'mx.google.com; dkim=pass header.d=example.test';
        const stageSchool = (
          body: string,
          thread: string,
          headers: { name: string; value: string }[] = [],
        ) =>
          home.stage(
            body,
            thread,
            'Synthetic school notice',
            headers,
            ['INBOX'],
            school,
            undefined,
            dkim,
          );
        const replyTo = (key: string) => [
          { name: 'In-Reply-To', value: `<${key.slice(6)}@example.test>` },
        ];
        try {
          let worker = await home.worker('direct', { extendedMailSignals: true });
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          const statement = home.stage(
            'Statement ST-123 dated 2026-11-16 has a balance of USD 40.25.',
            'statement',
          );
          home.stage(
            [
              'Subscription ID: SYN-123.',
              'Statement date: 2026-11-15.',
              'Effective date: 2027-01-01.',
              'Your subscription will renew on January 15, 2027.',
              'Your annual renewal price will increase from USD 12.00 to USD 15.00.',
            ].join('\n'),
            'renewal',
          );
          home.stage(
            [
              'Delivery DX-987 is scheduled from 2026-11-20T09:00:00-08:00 to 2026-11-20T12:00:00-08:00.',
              'Carrier for delivery DX-987: Fixture Courier.',
              'A signature is required for delivery DX-987.',
            ].join('\n'),
            'delivery',
          );
          const dental = home.stage(
            'Dental appointment DE-123 is confirmed for 2026-12-03T17:00:00Z.',
            'dental',
          );
          home.stage(
            'Medical appointment MD-123 is confirmed for 2026-12-04T09:00:00-08:00.',
            'medical',
          );
          home.stage(
            'Vehicle appointment VH-123 is confirmed for 2026-12-05T10:00:00-08:00.',
            'vehicle',
          );
          stageSchool(
            'School notice SC-123: early dismissal on 2026-11-23 at 2026-11-23T13:00:00-05:00.',
            'pickup',
          );
          const closure = stageSchool(
            'School notice SC-124: school is closed on 2026-11-24.',
            'closure',
          );
          stageSchool(
            'School notice SC-125: school break from 2026-11-25 through 2026-11-27.',
            'break',
          );
          stageSchool(
            'The school art show is next week.\nThe art order form is due on 2026-11-25.',
            'form',
          );
          home.stage('School notice SC-126: school is closed on 2026-11-24.', 'not-school');
          home.stage('> Statement ST-999 dated 2026-11-16 has a balance of USD 82.25.', 'quote');
          home.stage(
            [
              'Statement ST-888 dated 2026-11-16 has a balance of USD 12.25.',
              'Statement ST-888 dated 2026-11-16 has a balance of USD 13.25.',
            ].join('\n'),
            'conflict',
          );
          home.stage(
            'Delivery BAD-11 is scheduled from 2026-11-20T13:00:00-08:00 to 2026-11-20T12:00:00-08:00.',
            'inverted-window',
          );
          const falseSecurity = home.stage(
            'Practice is next Monday. Log in to view the flyer.',
            'login-footer',
            'Synthetic security',
          );
          const quotedSecurity = home.stage(
            '> We detected a new sign-in to owner@example.test.',
            'quoted-alert',
            'Synthetic security',
          );
          const trueSecurity = home.stage(
            'We detected a new sign-in to owner@example.test.',
            'security-event',
            'Synthetic security',
          );
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          await home.stop();
          worker = await home.worker('direct', { extendedMailSignals: true });
          const first = await worker.signals();
          expect(first.filter((fact) => fact.kind === 'statement')).toMatchObject([
            {
              reference: 'ST-123',
              status: 'active',
              notice: { balanceMinor: 4025, currency: 'USD', statementDate: '2026-11-16' },
              sourceRefs: [
                { kind: 'email', id: (await worker.ingest(statement))?.admittedSourceId },
              ],
            },
          ]);
          expect(first.filter((fact) => fact.kind === 'delivery')).toMatchObject([
            {
              deliveryDate: '2026-11-20',
              carrier: 'Fixture Courier',
              signatureRequired: true,
              window: {
                startsAt: '2026-11-20T09:00:00-08:00',
                endsAt: '2026-11-20T12:00:00-08:00',
              },
            },
          ]);
          expect(first.filter((fact) => fact.kind === 'renewal')).toMatchObject([
            {
              statementDate: '2026-11-15',
              effectiveDate: '2027-01-01',
              renewalDate: '2027-01-15',
              previousAmountMinor: 1200,
              newAmountMinor: 1500,
              amountChangeMinor: 300,
            },
          ]);
          const typed = first.filter((fact) => 'noticeIdentity' in fact);
          const appointments = typed.filter((fact) => fact.kind === 'appointment');
          expect(appointments.map(({ notice }) => notice)).toEqual(
            expect.arrayContaining([
              { type: 'appointment', subtype: 'medical', startsAt: '2026-12-04T09:00:00-08:00' },
              { type: 'appointment', subtype: 'dental', startsAt: '2026-12-03T17:00:00Z' },
              { type: 'appointment', subtype: 'vehicle', startsAt: '2026-12-05T10:00:00-08:00' },
            ]),
          );
          expect(appointments).toHaveLength(3);
          expect(
            typed.filter((fact) => fact.kind === 'school-notice').map(({ notice }) => notice),
          ).toEqual(
            expect.arrayContaining([
              {
                type: 'school-notice',
                subtype: 'early-dismissal',
                startDate: '2026-11-23',
                endDate: '2026-11-23',
                pickupAt: '2026-11-23T13:00:00-05:00',
              },
              {
                type: 'school-notice',
                subtype: 'closure',
                startDate: '2026-11-24',
                endDate: '2026-11-24',
                pickupAt: null,
              },
              {
                type: 'school-notice',
                subtype: 'break',
                startDate: '2026-11-25',
                endDate: '2026-11-27',
                pickupAt: null,
              },
            ]),
          );
          expect(first.filter((fact) => fact.kind === 'school-notice')).toHaveLength(3);
          expect(first.filter((fact) => fact.kind === 'school-form-deadline')).toMatchObject([
            { cutoffDate: '2026-11-25' },
          ]);
          for (const source of [falseSecurity, quotedSecurity]) {
            expect(await worker.ingest(source)).toMatchObject({
              category: 'other',
              securityEvidence: null,
            });
            expect(await worker.security(source)).toBeNull();
          }
          expect(await worker.ingest(trueSecurity)).toMatchObject({
            category: 'security',
            securityEvidence: {
              eventType: 'sign_in',
              evidenceQuote: 'We detected a new sign-in to owner@example.test.',
            },
          });
          expect(await worker.security(trueSecurity)).toBeTruthy();

          const corrected = home.stage(
            'Statement ST-123 dated 2026-11-17 has a balance of USD 39.40.\n> Earlier quoted notice.',
            'statement',
            'Synthetic correction',
            replyTo(statement),
          );
          home.stage(
            'Statement ST-123 has been withdrawn.\n> Earlier quoted notice.',
            'statement',
            'Stale link',
            replyTo(statement),
          );
          const change = home.stage(
            'Dental appointment update:\nWe moved your appointment from December 3 at 9 AM to December 4 at 11 AM. Both times are Pacific. Booking reference: DE-123.\n> Earlier quoted notice.',
            'dental',
            'Synthetic change',
            replyTo(dental),
          );
          const retracted = stageSchool(
            'School notice SC-124 has been withdrawn.\n> Earlier quoted notice.',
            'closure',
            replyTo(closure),
          );
          stageSchool(
            'School notice SC-124: school is closed on 2026-11-24.\n> Earlier quoted notice.',
            'closure',
            replyTo(closure),
          );
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          await home.stop();
          worker = await home.worker('direct', { legacySecurity: true });
          const previousScore = home.stage('Log in to see the school schedule.', 'previous-score');
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          expect(await worker.ingest(previousScore)).toMatchObject({
            category: 'other',
            securityEvidence: null,
          });
          expect(await worker.security(previousScore)).toBeNull();
          await home.stop();
          worker = await home.worker('forwarded', { extendedMailSignals: true });
          const forwarded = home.stage(
            'We detected a new sign-in to owner@example.test.',
            'forwarded-alert',
            'Synthetic security',
          );
          home.stage(
            'Statement ST-222 dated 2026-11-16 has a balance of USD 82.25.',
            'forwarded-statement',
          );
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          expect(await worker.ingest(forwarded)).toMatchObject({
            category: 'other',
            securityEvidence: null,
          });
          expect(await worker.security(forwarded)).toBeNull();
          await home.stop();
          worker = await home.worker();
          const current = await worker.signals();
          expect(current).toHaveLength(first.length);
          expect(
            current.find((fact) => 'reference' in fact && fact.reference === 'ST-123'),
          ).toMatchObject({
            status: 'active',
            notice: { balanceMinor: 3940 },
            sourceRefs: [{ kind: 'email', id: (await worker.ingest(corrected))?.admittedSourceId }],
          });
          expect(
            current.find((fact) => 'reference' in fact && fact.reference === 'SC-124'),
          ).toMatchObject({
            status: 'withdrawn',
            sourceRefs: [{ kind: 'email', id: (await worker.ingest(retracted))?.admittedSourceId }],
          });
          expect(
            current.find((fact) => 'reference' in fact && fact.reference === 'DE-123'),
          ).toMatchObject({
            notice: { startsAt: '2026-12-04T19:00:00.000Z' },
            sourceRefs: [{ kind: 'email', id: (await worker.ingest(change))?.admittedSourceId }],
          });
          const old = await worker.signals(new Date('2026-11-18T23:00:17Z'));
          expect(
            old.find((fact) => 'reference' in fact && fact.reference === 'ST-123'),
          ).toMatchObject({
            status: 'active',
            notice: { balanceMinor: 4025 },
          });
          expect(await worker.sweep()).toMatchObject({ status: 200 });
          expect(await worker.signals()).toEqual(current);
          if (home.databaseUrl && process.env.FIRESTORE_EMULATOR_HOST) {
            const destination = emulatorStore(now);
            try {
              const target = {
                projectId: 'demo-assistant-test',
                databaseId: '(default)',
                installationId: destination.installationId,
              };
              const bundle = await exportWorkspaceSnapshot({
                agentId: home.ownerId,
                databaseUrl: home.databaseUrl,
                target,
              });
              const options = { sourceAgentId: home.ownerId, target, mode: 'write' as const };
              await expect(importWorkspaceBundle(destination, bundle, options)).rejects.toThrow(
                'Extended mail signal writes require compatible readers',
              );
              expect((await destination.doc('coordination', 'migration').get()).exists).toBe(false);
              const imported = await importWorkspaceBundle(destination, bundle, {
                ...options,
                allowExtendedMailSignals: true,
              });
              expect(imported.verified).toBe(true);
              const signals = createFirestoreSignalRepository(destination);
              const query = {
                agentId: home.ownerId,
                from: new Date('2026-11-01'),
                to: new Date('2027-02-01'),
              };
              expect(
                await signals.list({ ...query, asOf: new Date('2026-11-19T00:00:00Z') }),
              ).toEqual(current);
              expect(
                await signals.list({ ...query, asOf: new Date('2026-11-18T23:00:17Z') }),
              ).toEqual(old);
              retain('portable-c2-mail-signals.json', {
                verified: imported.verified,
                current: current.map((fact) => fact.id),
                old: old.map((fact) => fact.id),
              });
            } finally {
              await disposeStore(destination);
            }
          }
          retain(`${driver}-c2-supported-taxonomy.json`, {
            current,
            old,
            security: await worker.security(trueSecurity),
          });
        } finally {
          await home.close();
        }
      },
      90_000,
    );
  }
});
