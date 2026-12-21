import { randomUUID } from 'node:crypto';
import type { Config } from '@assistant/config';
import { createFirestoreExecutionPersistence } from '@assistant/firestore';
import type { EmailSyncDeps } from '@assistant/modules';
import type {
  EmailSyncLease,
  EmailSyncRepository,
  ExecutionPersistence,
} from '@assistant/persistence';
import type { GoogleClient } from '@assistant/tools/modules/google';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { firestoreEmailIngestId } from '../../../packages/firestore/src/email-ingest-id.js';
import type { InstallationStore } from '../../../packages/firestore/src/store.js';
import { suggestionIdFor } from '../../../packages/firestore/src/suggestions.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { drainEmailObservers } from '../../../packages/modules/src/email-observers.js';
import { googleDurableEmailObservers } from '../../../packages/modules/src/google/durable-email-observers.js';
import {
  renewWatch,
  syncMailboxWithDistributedLock,
} from '../../../packages/modules/src/google/email-sync.js';

const SPACE = { provider: 'synthetic', model: 'mail-fixture', dimensions: 1536, revision: '1' };
const BOT = 'bot@assistant.test';
const OWNER = 'ada@owner.test';
const FRIEND = 'grace@friend.test';

function vector(): number[] {
  const values = new Array(1536).fill(0);
  values[0] = 1;
  return values;
}

interface FakeMessage {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  body: string;
  authenticated?: boolean;
  automated?: boolean;
  labelIds?: string[];
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'Firestore Gmail sync',
  { timeout: 30_000 },
  () => {
    const agentId = randomUUID();
    let store: InstallationStore;
    let persistence: ExecutionPersistence;
    let historyId: number;
    let history: string[];
    let messages: Map<string, FakeMessage>;
    let scored: string[];

    beforeEach(async () => {
      store = emulatorStore();
      persistence = createFirestoreExecutionPersistence(store, agentId, SPACE);
      historyId = 100;
      history = [];
      messages = new Map();
      scored = [];
      await store
        .doc('agents', agentId)
        .set({ id: agentId, name: 'Bot', email: BOT, timezone: 'UTC' });
      for (const [email, trust] of [
        [OWNER, 'owner'],
        [FRIEND, 'known'],
      ] as const) {
        const id = randomUUID();
        await store
          .doc('contacts', id)
          .set({ id, name: email, trust, emails: [email], aliases: [] });
      }
      await store.doc('rateLimits', 'task').set({
        scope: 'task',
        maxPerHour: null,
        maxPerDay: null,
        updatedAt: new Date(),
      });
    });

    afterEach(async () => {
      await disposeStore(store);
    });

    interface FakeMailbox {
      address?: string;
      historyId: () => number;
      history: string[];
      messages: Map<string, FakeMessage>;
    }

    function gmail(
      mailbox: FakeMailbox = {
        historyId: () => historyId,
        get history() {
          return history;
        },
        get messages() {
          return messages;
        },
      },
    ): GoogleClient {
      const api = vi.fn(async (url: string) => {
        if (url.endsWith('/profile'))
          return {
            historyId: String(mailbox.historyId()),
            ...(mailbox.address ? { emailAddress: mailbox.address } : {}),
          };
        if (url.endsWith('/watch'))
          return {
            historyId: String(mailbox.historyId()),
            expiration: String(Date.now() + 86_400_000),
          };
        if (url.includes('/history?')) {
          const ids = mailbox.history.splice(0);
          return { history: ids.map((id) => ({ messagesAdded: [{ message: { id } }] })) };
        }
        const id = url.match(/\/messages\/([^/?]+)/)?.[1] ?? '';
        const message = mailbox.messages.get(id);
        if (!message) throw Object.assign(new Error('not found'), { status: 404 });
        const domain = message.from.split('@')[1];
        return {
          id: message.id,
          threadId: message.threadId,
          labelIds: message.labelIds ?? ['INBOX'],
          snippet: message.body.slice(0, 40),
          payload: {
            mimeType: 'text/plain',
            headers: [
              ...(message.automated ? [{ name: 'Precedence', value: 'bulk' }] : []),
              { name: 'From', value: message.from },
              { name: 'Subject', value: message.subject },
              { name: 'Message-ID', value: `<${message.id}@mail>` },
              {
                name: 'Authentication-Results',
                value:
                  message.authenticated === false
                    ? 'mx.google.com; dmarc=fail header.from=spoof.test'
                    : `mx.google.com; dmarc=pass header.from=${domain}`,
              },
            ],
            body: { data: Buffer.from(message.body).toString('base64url') },
          },
        };
      });
      return { api, configured: () => true } as unknown as GoogleClient;
    }

    function deps(overrides: Partial<Config> = {}): EmailSyncDeps {
      const googleClient = gmail();
      const config = {
        ASSISTANT_MODULES: ['google'],
        GMAIL_SYNC_ENABLED: 'true',
        EMAIL_OBSERVER_WORKER_ENABLED: true,
        EMAIL_INGEST_MODE: 'direct',
        EMAIL_INGEST_IMPORTANCE_THRESHOLD: 3,
        EMAIL_INGEST_NOTIFY_THRESHOLD: 5,
        EMAIL_INGEST_MAX_TRIAGE_PER_DAY: 40,
        EMAIL_OBSERVER_MAX_PAID_PER_DAY: 20,
        PROACTIVE_CARDS_ENABLED: false,
        GENERATIVE_CARDS_ENABLED: false,
        ...overrides,
      } as Config;
      return {
        config,
        persistence,
        router: {
          embeddingSpace: async () => SPACE,
          object: async (_role: string, input: { prompt: string }) => {
            scored.push(input.prompt.slice(0, 40));
            return {
              ok: true,
              object: {
                category: 'personal',
                importance: 4,
                actionable: true,
                reason: 'fixture',
                dates: [],
              },
            };
          },
          embed: async (texts: string[]) => texts.map(() => vector()),
        } as unknown as EmailSyncDeps['router'],
        workspace: {} as EmailSyncDeps['workspace'],
        googleClient,
        notifyOwner: async () => {},
        observeInboundEmail: async () => {},
        durableEmailObservers: googleDurableEmailObservers(googleClient),
      };
    }

    async function drainObservers(emailDeps: EmailSyncDeps) {
      const result = await drainEmailObservers(
        {
          ...emailDeps,
          registry: {} as never,
          dispatcher: {} as never,
          ownerNotifier: {
            notifyOwner: async () => ({ legs: [] }),
            notifyApprovals: async () => {},
          },
          emailObservers: [],
          durableEmailObservers: emailDeps.durableEmailObservers ?? [],
        } as never,
        agentId,
        {
          limit: 20,
          shouldContinue: () =>
            emailDeps.config.EMAIL_OBSERVER_WORKER_ENABLED === true &&
            emailDeps.config.GMAIL_SYNC_ENABLED === 'true',
        },
      );
      expect(result.unknown).toBe(0);
      expect(result.failed).toBe(0);
      return result;
    }

    function arrive(message: Omit<FakeMessage, 'threadId'> & { threadId?: string }) {
      messages.set(message.id, { threadId: `thread-${message.id}`, ...message });
      history.push(message.id);
      historyId += 1;
    }

    async function lastHistoryId() {
      return (await persistence.emailSync?.syncState(BOT))?.lastHistoryId;
    }

    it('observes auto-archived forwarded mail and requests mailbox-wide history and push coverage', async () => {
      const mailDeps = deps({ EMAIL_INGEST_MODE: 'forwarded' });
      await syncMailboxWithDistributedLock(mailDeps);
      arrive({
        id: 'archived',
        from: FRIEND,
        subject: 'School form',
        body: 'Please return the signed school form by next Friday.',
        labelIds: [],
      });
      arrive({
        id: 'sent',
        from: OWNER,
        subject: 'Already sent',
        body: 'A sent copy should not enter incoming observation.',
        labelIds: ['SENT'],
      });
      await syncMailboxWithDistributedLock(mailDeps);
      const rows = await store.collection('emailIngest').get();
      expect(rows.docs.map((doc) => doc.get('channelMessageId'))).toEqual(['gmail:archived']);
      const api = vi.mocked(mailDeps.googleClient.api);
      const historyCall = api.mock.calls.find(([url]) => String(url).includes('/history?'));
      expect(historyCall).toBeDefined();
      expect(new URL(String(historyCall?.[0])).searchParams.has('labelId')).toBe(false);
      await renewWatch(mailDeps, 'projects/demo-assistant-test/topics/mail');
      const watchCall = api.mock.calls.find(([url]) => String(url).endsWith('/watch'));
      expect(JSON.parse(String(watchCall?.[1]?.body))).toEqual({
        topicName: 'projects/demo-assistant-test/topics/mail',
      });
      expect(await lastHistoryId()).toBe(BigInt(historyId));
    });

    it('finishes automated direct routing as no-op without requiring a conversation', async () => {
      const mailDeps = deps();
      await syncMailboxWithDistributedLock(mailDeps);
      arrive({
        id: 'auto',
        from: 'newsletter@example.test',
        subject: 'Monthly newsletter',
        body: 'This is an automated newsletter for the owner.',
        automated: true,
      });
      await syncMailboxWithDistributedLock(mailDeps);
      await drainObservers(mailDeps);
      const works = await store
        .collection('emailObserverWork')
        .where('sourceKey', '==', 'gmail:auto')
        .get();
      const routing = works.docs.find(
        (row) => row.get('observerKey') === 'google.direct-email-routing',
      );
      expect(routing?.get('status')).toBe('no_op');
      expect((await store.collection('tasks').where('type', '==', 'email_triage').get()).size).toBe(
        0,
      );
    });

    it('baselines, triages known mail once after durable admission, and advances the cursor', async () => {
      const baselineDeps = deps();
      expect(await syncMailboxWithDistributedLock(baselineDeps)).toEqual({
        processed: 0,
        morePending: false,
      });
      expect(await lastHistoryId()).toBe(100n);

      arrive({
        id: 'm1',
        threadId: 'thread-lunch',
        from: FRIEND,
        subject: 'Lunch Friday?',
        body: 'Are you free for lunch on Friday at noon?',
      });
      arrive({
        id: 'm2',
        from: 'mallory@spoof.test',
        subject: 'Wire money',
        body: 'Urgent',
        authenticated: false,
      });
      const mailDeps = deps();
      expect(await syncMailboxWithDistributedLock(mailDeps)).toEqual({
        processed: 1,
        morePending: false,
      });

      const observerRows = await store
        .collection('emailObserverWork')
        .where('sourceKey', '==', 'gmail:m1')
        .get();
      expect(observerRows.empty).toBe(false);
      expect(observerRows.docs.map((row) => row.get('observerKey'))).toContain(
        'google.direct-email-routing',
      );
      expect(observerRows.docs.every((row) => row.get('status') === 'pending')).toBe(true);
      expect((await store.collection('tasks').where('type', '==', 'email_triage').get()).size).toBe(
        0,
      );
      const binding = await store
        .collection('channelBindings')
        .where('externalId', '==', 'thread-lunch')
        .get();
      expect(binding.size).toBe(1);
      const conversation = await store
        .doc('conversations', binding.docs[0]?.get('conversationId'))
        .get();
      expect([conversation.get('channel'), conversation.get('trust')]).toEqual(['email', 'known']);
      const ingest = await store.collection('emailIngest').get();
      expect(
        ingest.docs.map((doc) => [doc.get('channelMessageId'), doc.get('importance')]),
      ).toEqual([['gmail:m1', 4]]);
      expect(await lastHistoryId()).toBe(BigInt(historyId));

      // Admission commits the source and cursor before applying effects. The
      // installed bounded handler drain restores the prior mailbox behavior.
      expect(await drainObservers(mailDeps)).toMatchObject({ completed: 1 });
      const [triage] = (await store.collection('tasks').where('type', '==', 'email_triage').get())
        .docs;
      expect([triage?.get('externalEventId'), triage?.get('trust')]).toEqual(['gmail:m1', 'known']);

      // Gmail replays m1: nothing is scored, persisted, or admitted twice.
      arrive({ ...(messages.get('m1') as FakeMessage) });
      scored.length = 0;
      expect(await syncMailboxWithDistributedLock(deps())).toEqual({
        processed: 0,
        morePending: false,
      });
      expect(scored).toEqual([]);
      expect(
        (await store.collection('emailObserverWork').where('sourceKey', '==', 'gmail:m1').get())
          .size,
      ).toBe(observerRows.size);
      expect((await store.collection('tasks').where('type', '==', 'email_triage').get()).size).toBe(
        1,
      );
      expect(
        (await store.collection('messages').where('channelMessageId', '==', 'gmail:m1').get()).size,
      ).toBe(1);
    });

    it('learns owner voice and triages the mail after durable admission', async () => {
      await syncMailboxWithDistributedLock(deps());
      arrive({
        id: 'm-owner',
        from: OWNER,
        subject: 'Note to self',
        body: 'Remember to book the dentist next week and move the Thursday call to the afternoon slot.',
      });
      await syncMailboxWithDistributedLock(deps());
      const samples = await store.collection('writingSamples').get();
      expect(samples.empty).toBe(true);
      const observerRows = await store
        .collection('emailObserverWork')
        .where('sourceKey', '==', 'gmail:m-owner')
        .get();
      expect(observerRows.docs.map((row) => row.get('observerKey'))).toContain(
        'google.owner-voice-sample',
      );
      expect(observerRows.docs.every((row) => row.get('status') === 'pending')).toBe(true);
      expect((await store.collection('tasks').where('type', '==', 'email_triage').get()).size).toBe(
        0,
      );
      const mailDeps = deps();
      expect(await drainObservers(mailDeps)).toMatchObject({ completed: 2 });
      const samplesAfterDrain = await store.collection('writingSamples').get();
      expect(
        samplesAfterDrain.docs.map((doc) => [doc.get('register'), doc.get('context')]),
      ).toEqual([['email_casual', 'auto:inbound-email']]);
      const [triage] = (await store.collection('tasks').where('type', '==', 'email_triage').get())
        .docs;
      expect(triage?.get('trust')).toBe('owner');
    });

    it('syncs the owner mailbox beside the assistant mailbox and triages its mail', async () => {
      let ownerHistoryId = 500;
      const owner: FakeMailbox = {
        address: 'Ada@Owner.test',
        historyId: () => ownerHistoryId,
        history: [],
        messages: new Map(),
      };
      const ownerArrive = (message: Omit<FakeMessage, 'threadId'>) => {
        owner.messages.set(message.id, { threadId: `owner-thread-${message.id}`, ...message });
        owner.history.push(message.id);
        ownerHistoryId += 1;
      };
      const assistantDeps = deps();
      const notifyOwner = vi.fn(async () => {});
      const base = deps({ EMAIL_INGEST_MODE: 'forwarded', EMAIL_INGEST_NOTIFY_THRESHOLD: 4 });
      const ownerClient = gmail(owner);
      const ownerDeps: EmailSyncDeps = {
        ...base,
        googleClient: ownerClient,
        notifyOwner,
        ownerMailbox: OWNER,
        durableEmailObservers: googleDurableEmailObservers(base.googleClient, {
          client: ownerClient,
          address: OWNER,
        }),
      };

      await syncMailboxWithDistributedLock(assistantDeps, ownerDeps);
      expect((await persistence.emailSync?.syncState(BOT))?.lastHistoryId).toBe(100n);
      expect((await persistence.emailSync?.syncState(OWNER))?.lastHistoryId).toBe(500n);

      ownerArrive({
        id: 'o1',
        from: FRIEND,
        subject: 'Pickup moved',
        body: 'Practice pickup moves to 5:30 on Thursday.',
      });
      ownerArrive({
        id: 'o-archived',
        from: FRIEND,
        subject: 'Filtered newsletter',
        body: 'This skipped the Inbox.',
        labelIds: [],
      });
      ownerArrive({
        id: 'o-sent',
        from: OWNER,
        subject: 'My own reply',
        body: 'Sent from the owner mailbox.',
        labelIds: ['SENT'],
      });
      await syncMailboxWithDistributedLock(assistantDeps, ownerDeps);

      const rows = (await store.collection('emailIngest').get()).docs;
      expect(
        rows.map((row) => [row.get('channelMessageId'), row.get('mailbox'), row.get('triaged')]),
      ).toEqual([['gmail:o1', OWNER, true]]);
      const triage = (await store.collection('tasks').where('type', '==', 'email_triage').get())
        .docs;
      expect(triage).toHaveLength(1);
      expect(triage[0]?.get('trust')).toBe('owner');
      expect(triage[0]?.get('trigger.payload.threadId')).toBe('owner-thread-o1');
      expect(triage[0]?.get('trigger.payload.ingest')).toMatchObject({
        forwarded: true,
        mailbox: 'owner',
      });
      expect((await persistence.emailSync?.ingestRecord('gmail:o1'))?.mailbox).toBe(OWNER);
      expect(notifyOwner).toHaveBeenCalledTimes(1);
      expect((await persistence.emailSync?.syncState(OWNER))?.lastHistoryId).toBe(503n);
      expect((await persistence.emailSync?.syncState(BOT))?.lastHistoryId).toBe(100n);
      const historyCall = vi
        .mocked(ownerClient.api)
        .mock.calls.find(([url]) => String(url).includes('/history?'));
      expect(new URL(String(historyCall?.[0])).searchParams.get('labelId')).toBe('INBOX');
    });

    const ownerReplyScenarios = [
      'pending',
      'snoozed',
      'accepted',
      'confirmed',
      'follow-up',
      'imported',
      'ambiguous',
      'twice',
    ];
    it.each(ownerReplyScenarios)(
      'rechecks an owner reply and retires only its untouched prompt (%s)',
      async (state) => {
        const assistant = deps();
        const base = deps({ EMAIL_INGEST_MODE: 'forwarded' });
        const now = Date.now();
        let historyId = 500;
        const owner: FakeMailbox = {
          address: OWNER,
          historyId: () => historyId,
          history: [],
          messages: new Map(),
        };
        const client = gmail(owner);
        const read = client.api;
        let replied = false;
        let threadReads = 0;
        const original = {
          id: 'source',
          threadId: 'thread',
          internalDate: String(now - 60_000),
          labelIds: ['INBOX'],
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: FRIEND },
              { name: 'To', value: OWNER },
              { name: 'Subject', value: 'Question' },
              { name: 'Message-ID', value: '<source@mail.test>' },
              {
                name: 'Authentication-Results',
                value: 'mx.google.com; dmarc=pass header.from=friend.test',
              },
            ],
            body: { data: Buffer.from('Please reply with your preference.').toString('base64url') },
          },
        };
        const reply = {
          id: 'sent',
          threadId: original.threadId,
          internalDate: String(now - 30_000),
          labelIds: ['SENT'],
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: OWNER },
              { name: 'To', value: FRIEND },
              { name: 'Message-ID', value: '<sent@mail.test>' },
              { name: 'In-Reply-To', value: '<source@mail.test>' },
            ],
            body: { data: Buffer.from('I prefer the first option.').toString('base64url') },
          },
        };
        const api = vi.fn(async (url: string) => {
          if (url.includes('/messages/source?')) return original;
          if (url.includes('/threads/thread?')) {
            threadReads++;
            if (replied && state === 'confirmed') {
              expect(
                await persistence.emailSync?.decideEmailObligation({
                  agentId,
                  channelMessageId: 'gmail:source',
                  decision: 'confirm_open',
                  expectedVersion: 0,
                  now: new Date(),
                }),
              ).toBe(true);
            }
            if (replied && state === 'twice') {
              const second = {
                ...reply,
                id: 'sent-again',
                internalDate: String(now - 15_000),
                payload: {
                  ...reply.payload,
                  headers: reply.payload.headers.map((header) =>
                    header.name === 'Message-ID'
                      ? { ...header, value: '<second@mail.test>' }
                      : header,
                  ),
                  body: {
                    data: Buffer.from('The second option also works.').toString('base64url'),
                  },
                },
              };
              // Gmail order is not a source of authority.
              return { id: 'thread', messages: [second, original, reply] };
            }
            return {
              id: 'thread',
              messages: !replied
                ? [original]
                : state === 'follow-up'
                  ? [original, reply, { ...original, id: 'another', internalDate: String(now) }]
                  : [original, reply],
            };
          }
          return read(url);
        });
        const ownerDeps: EmailSyncDeps = {
          ...base,
          ownerMailbox: OWNER,
          googleClient: { configured: () => true, api } as unknown as GoogleClient,
          durableEmailObservers: [],
        };
        const sync = () => syncMailboxWithDistributedLock(assistant, ownerDeps);
        await sync();
        historyId++;
        owner.history.push('source');
        await sync();
        const row = (await store.collection('emailIngest').get()).docs[0];
        expect(row?.data()).toMatchObject({
          mailbox: OWNER,
          actionable: true,
          obligationStatus: 'unknown',
          obligationVersion: 0,
          pipelineStage: 'complete',
        });
        expect(threadReads).toBe(1);
        const sourceRef = 'pulse:gmail:source';
        const id = state === 'imported' ? randomUUID() : suggestionIdFor(agentId, sourceRef);
        const proposal = store.doc('suggestions', id);
        const acceptedTaskId = state === 'accepted' ? randomUUID() : null;
        const status = state === 'accepted' || state === 'snoozed' ? state : 'pending';
        await proposal.set({ id, agentId, sourceRef, origin: 'pulse', status, acceptedTaskId });
        const siblingId = randomUUID();
        const sibling = store.doc('suggestions', siblingId);
        await sibling.set({
          id: siblingId,
          agentId,
          origin: 'pulse',
          sourceRef: state === 'ambiguous' ? sourceRef : 'pulse:gmail:source-follow-up',
          status: 'pending',
          acceptedTaskId: null,
        });
        const tasks = (await store.collection('tasks').get()).size;
        const calls = scored.length;
        replied = true;
        await sync();
        expect(threadReads).toBe(1);
        historyId++;
        await sync();
        const protectedState = state === 'confirmed' || state === 'follow-up';
        expect((await proposal.get()).data()).toMatchObject({
          status: protectedState || acceptedTaskId || state === 'ambiguous' ? status : 'superseded',
          acceptedTaskId,
        });
        expect((await sibling.get()).get('status')).toBe('pending');
        expect((await row?.ref.get())?.data()).toMatchObject({
          obligationStatus:
            state === 'confirmed' ? 'open' : state === 'follow-up' ? 'unknown' : 'superseded',
          obligationVersion: state === 'follow-up' ? 0 : 1,
          obligationDecision: state === 'confirmed' ? 'confirm_open' : null,
        });
        expect(await persistence.emailSync?.listEmailObligations(new Date())).toHaveLength(
          protectedState ? 1 : 0,
        );
        const nextBriefing = await persistence.briefing?.inputs(agentId, {
          since: new Date(now - 60_000),
          now: new Date(),
          attentionLimit: 5,
          pendingLimit: 5,
          goalLimit: 5,
          watchLimit: 5,
        });
        expect(nextBriefing?.mail.map((item) => item.channelMessageId)).toEqual(
          protectedState ? ['gmail:source'] : [],
        );
        await sync();
        expect(threadReads).toBe(2);
        expect(scored).toHaveLength(calls);
        expect((await store.collection('tasks').get()).size).toBe(tasks);
      },
    );

    it('rotates owner checks across tied timestamps without touching bills, other accounts or newer requests', async () => {
      const sync = persistence.emailSync;
      if (!sync?.claimOwnerReplyPrompts || !sync.supersedeOwnerReplyPrompt)
        throw new Error('Expected owner reply reconciliation');
      const now = new Date(Date.now() - 1000);
      const add = async (name: string, overrides: Record<string, unknown> = {}) => {
        const channelMessageId = `gmail:${name}`;
        const id = firestoreEmailIngestId(channelMessageId);
        await store.doc('emailIngest', id).set({
          id,
          agentId,
          mailbox: OWNER,
          providerThreadId: name,
          providerMessageId: name,
          sourceMessageId: `<${name}@example.test>`,
          channelMessageId,
          providerReceivedAt: now,
          createdAt: now,
          fromEmail: FRIEND,
          category: 'other',
          pipelineStage: 'complete',
          ingestMode: 'forwarded',
          authenticated: true,
          obligationStatus: 'unknown',
          obligationVersion: 0,
          admittedSourceKind: 'message',
          admittedSourceId: randomUUID(),
          messagePersisted: true,
          actionable: true,
          dates: [],
          ...overrides,
        });
      };
      await Promise.all([
        ...['a', 'b', 'c', 'd', 'e'].map((name) => add(name)),
        add('security', { category: 'security' }),
        add('bill', { billEvidence: { kind: 'invoice' } }),
        add('bot', { mailbox: BOT }),
        add('calendar', { dates: [{ what: 'trip' }] }),
        add('old', { providerReceivedAt: new Date(now.getTime() - 8 * 86400_000) }),
      ]);
      const job = store.doc('privacyErasureJobs', agentId);
      await job.set({ agentId, status: 'complete', generation: 'one' });
      const scope = {
        agentId,
        mailbox: OWNER,
        expectedPrivacyGeneration: (await sync.privacyObservationFence?.(agentId)) ?? null,
      };
      const held = await sync.withLock(async (lease) => {
        const first = await sync.claimOwnerReplyPrompts?.(scope, true, lease);
        const second = await sync.claimOwnerReplyPrompts?.(scope, false, lease);
        expect(first).toHaveLength(4);
        expect(second).toHaveLength(1);
        expect(
          [...(first ?? []), ...(second ?? [])].map((row) => row.originalProviderId).sort(),
        ).toEqual(['a', 'b', 'c', 'd', 'e']);
        const binding = second?.[0];
        if (!binding) throw new Error('Expected a second scan page');
        await expect(
          sync.supersedeOwnerReplyPrompt?.({
            scope,
            binding,
            sentAt: new Date(),
            lease: { ...lease, generation: lease.generation + 1 },
          }),
        ).rejects.toThrow('lease');
        await job.update({ generation: 'two' });
        await expect(
          sync.supersedeOwnerReplyPrompt?.({ scope, binding, sentAt: new Date(), lease }),
        ).rejects.toThrow('Privacy erasure changed');
        scope.expectedPrivacyGeneration = (await sync.privacyObservationFence?.(agentId)) ?? null;
        await add('newer', { providerThreadId: binding.threadId, providerReceivedAt: new Date() });
        expect(
          await sync.supersedeOwnerReplyPrompt?.({ scope, binding, sentAt: new Date(), lease }),
        ).toBe(false);
        expect(
          (await sync.listEmailObligations(new Date())).some(
            (row) => row.channelMessageId === 'gmail:newer',
          ),
        ).toBe(true);
        return true;
      });
      expect(held?.value).toBe(true);
    });

    it('forwarded mode records every verdict and marks what it triaged', async () => {
      const forwarded = deps({ EMAIL_INGEST_MODE: 'forwarded' } as Partial<Config>);
      await syncMailboxWithDistributedLock(forwarded);
      arrive({
        id: 'f1',
        from: FRIEND,
        subject: 'Invoice due',
        body: 'Invoice 42 is due on Monday.',
      });
      await syncMailboxWithDistributedLock(forwarded);
      const [row] = (await store.collection('emailIngest').get()).docs;
      expect([row?.get('channelMessageId'), row?.get('triaged')]).toEqual(['gmail:f1', true]);
      expect(await persistence.emailSync?.triagedSince(new Date(Date.now() - 3_600_000))).toBe(1);
    });

    it('recovers Firestore forwarded stages after source and task commits without another score', async () => {
      const forwarded = deps({ EMAIL_INGEST_MODE: 'forwarded' } as Partial<Config>);
      await syncMailboxWithDistributedLock(forwarded);
      arrive({
        id: 'f-recover',
        from: FRIEND,
        subject: 'Pass for Friday',
        body: 'A ticket/pass is attached for Friday.',
      });
      let interruptAfterSource = true;
      const emailSync = persistence.emailSync;
      if (!emailSync) throw new Error('missing Firestore email sync repository');
      let interruptAfterBegin = true;
      let interruptAfterPreparedScore = true;
      let interruptBeforeReceipt = true;
      persistence = {
        ...persistence,
        emailSync: new Proxy(emailSync, {
          get(target, property, receiver) {
            if (property === 'commitEmailAdmission') {
              return async (...args: Parameters<EmailSyncRepository['commitEmailAdmission']>) => {
                const result = await emailSync.commitEmailAdmission(...args);
                if (interruptAfterSource) {
                  interruptAfterSource = false;
                  throw new Error('simulated crash after Firestore source commit');
                }
                return result;
              };
            }
            if (property === 'beginForwardedIngest') {
              return async (...args: Parameters<EmailSyncRepository['beginForwardedIngest']>) => {
                const result = await emailSync.beginForwardedIngest(...args);
                if (interruptAfterBegin) {
                  interruptAfterBegin = false;
                  throw new Error('simulated crash after Firestore ingest stage creation');
                }
                return result;
              };
            }
            if (property === 'prepareIngestScore') {
              return async (...args: Parameters<EmailSyncRepository['prepareIngestScore']>) => {
                await emailSync.prepareIngestScore(...args);
                if (interruptAfterPreparedScore) {
                  interruptAfterPreparedScore = false;
                  throw new Error('simulated crash after Firestore score checkpoint');
                }
              };
            }
            if (property === 'completeForwardedIngest') {
              return async (
                ...args: Parameters<EmailSyncRepository['completeForwardedIngest']>
              ) => {
                if (interruptBeforeReceipt) {
                  interruptBeforeReceipt = false;
                  throw new Error('simulated crash after Firestore task commit');
                }
                return emailSync.completeForwardedIngest(...args);
              };
            }
            return Reflect.get(target, property, receiver);
          },
        }),
      };

      await expect(
        syncMailboxWithDistributedLock(deps({ EMAIL_INGEST_MODE: 'forwarded' } as Partial<Config>)),
      ).rejects.toThrow('simulated crash after Firestore ingest stage creation');
      expect(scored).toHaveLength(0);
      await expect(
        syncMailboxWithDistributedLock(deps({ EMAIL_INGEST_MODE: 'forwarded' } as Partial<Config>)),
      ).rejects.toThrow('simulated crash after Firestore score checkpoint');
      expect(scored).toHaveLength(1);
      await expect(
        syncMailboxWithDistributedLock(deps({ EMAIL_INGEST_MODE: 'forwarded' } as Partial<Config>)),
      ).rejects.toThrow('simulated crash after Firestore source commit');
      await expect(
        syncMailboxWithDistributedLock(deps({ EMAIL_INGEST_MODE: 'forwarded' } as Partial<Config>)),
      ).rejects.toThrow('simulated crash after Firestore task commit');
      expect(scored).toHaveLength(1);
      await expect(
        syncMailboxWithDistributedLock(deps({ EMAIL_INGEST_MODE: 'forwarded' } as Partial<Config>)),
      ).resolves.toMatchObject({ processed: 1 });
      expect(scored).toHaveLength(1);

      const ingest = await store
        .collection('emailIngest')
        .where('channelMessageId', '==', 'gmail:f-recover')
        .get();
      expect(ingest.size).toBe(1);
      expect(ingest.docs[0]?.data()).toMatchObject({
        pipelineStage: 'complete',
        scoreStatus: 'prepared',
        messagePersisted: true,
        cardCandidate: false,
        triaged: true,
      });
      expect(
        (
          await store
            .collection('messages')
            .where('channelMessageId', '==', 'gmail:f-recover')
            .get()
        ).size,
      ).toBe(1);
      expect(
        (await store.collection('tasks').where('externalEventId', '==', 'gmail:f-recover').get())
          .size,
      ).toBe(1);
    });

    it('lets one instance hold the mailbox lock at a time', async () => {
      const sync = persistence.emailSync;
      if (!sync) throw new Error('missing email sync repository');
      let release: () => void = () => {};
      const first = sync.withLock(
        () =>
          new Promise<string>((resolve) => {
            release = () => resolve('first');
          }),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await sync.withLock(async () => 'second')).toBeNull();
      release();
      expect(await first).toEqual({ value: 'first' });
      expect(await sync.withLock(async () => 'third')).toEqual({ value: 'third' });
    });

    it('fences a stale worker after lease expiry and takeover', async () => {
      const sync = persistence.emailSync;
      if (!sync) throw new Error('missing email sync repository');
      let staleLease: EmailSyncLease | undefined;
      let releaseStale!: () => void;
      let staleStarted!: () => void;
      const staleReady = new Promise<void>((resolve) => (staleStarted = resolve));
      const finishStale = new Promise<void>((resolve) => (releaseStale = resolve));
      const stale = sync.withLock(async (lease) => {
        staleLease = lease;
        staleStarted();
        await finishStale;
      });
      await staleReady;
      await store.doc('coordination', 'gmail-sync-lock').update({ expiresAt: new Date(0) });

      let currentLease: EmailSyncLease | undefined;
      let releaseCurrent!: () => void;
      let currentStarted!: () => void;
      const currentReady = new Promise<void>((resolve) => (currentStarted = resolve));
      const finishCurrent = new Promise<void>((resolve) => (releaseCurrent = resolve));
      const current = sync.withLock(async (lease) => {
        currentLease = lease;
        await sync.saveCursor(BOT, { owner: 'current-worker' }, lease);
        currentStarted();
        await finishCurrent;
      });
      await currentReady;
      if (!staleLease) throw new Error('stale worker did not capture its lease');
      expect(currentLease?.generation).toBeGreaterThan(staleLease?.generation ?? 0);
      await expect(sync.saveCursor(BOT, { owner: 'stale-worker' }, staleLease)).rejects.toThrow(
        'Gmail sync lease is no longer current',
      );
      expect(await sync.syncState(BOT)).toMatchObject({ cursor: { owner: 'current-worker' } });

      releaseStale();
      await stale;
      releaseCurrent();
      await current;
    });
  },
);
