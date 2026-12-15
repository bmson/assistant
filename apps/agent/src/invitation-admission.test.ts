import { randomUUID } from 'node:crypto';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { extractOwnerIntent } from '@assistant/core/workflow/owner-intent';
import {
  agents,
  commitmentDigestMentions,
  commitments,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresSignalRepository,
  type Db,
  emailIngest,
  messages,
  readPostgresRenewalSource,
  tasks,
} from '@assistant/db';
import { exportWorkspaceSnapshot } from '@assistant/db/workspace-migration';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSignalRepository,
  readFirestoreRenewalSource,
} from '@assistant/firestore';
import { importWorkspaceBundle } from '@assistant/firestore/workspace-migration';
import {
  type ExecutionPersistence,
  emailIngestReadable,
  invitationReminderReceiptId,
  type Records,
} from '@assistant/persistence';
import { GoogleClient } from '@assistant/tools/modules/google';
import { ToolRegistry } from '@assistant/tools/registry';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { runBriefing } from '../../../packages/core/src/workflow/briefing.js';
import {
  decodeRecord,
  encodeRecord,
  type InstallationStore,
} from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
  syncMailboxWithDistributedLock,
} from '../../../packages/modules/src/google/email-sync.js';
import { googleModule } from '../../../packages/modules/src/google/module.js';
import type { ModulePlatformContext } from '../../../packages/modules/src/platform.js';
import { exerciseApprovedInvitation } from './accepted-invitation-calendar.fixture.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

function forbidden<T>(name: string): T {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(`Replay attempted ${name}`);
      },
    },
  ) as T;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('C2 invitation mail admission', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `reopens invitation history and publishes the due pending invitation on ${driver}`,
      async () => {
        if (!process.env.ASSISTANT_TEST_TARGET_TOKEN || process.env.NODE_ENV === 'production')
          throw new Error('Use pnpm test with an isolated target');
        const agentId = randomUUID();
        const otherOwnerId = randomUUID();
        const owner = {
          id: agentId,
          name: 'Replay Owner',
          email: `replay-${agentId}@example.test`,
          timezone: 'America/Los_Angeles',
          workspacePrefix: `replay/${agentId}`,
        };
        const otherOwner = {
          ...owner,
          id: otherOwnerId,
          email: `replay-${otherOwnerId}@example.test`,
          workspacePrefix: `replay/${otherOwnerId}`,
        };
        let store: InstallationStore | undefined;
        let storeNow = new Date('2026-12-02T23:00:00Z');
        let db = forbidden<Db>('SQL on Firestore');
        let closeSql: (() => Promise<void>) | undefined;
        let databaseUrl: string | undefined;
        let persistence: ExecutionPersistence;
        try {
          if (driver === 'postgres') {
            const isolated = await createIsolatedTestDatabase();
            db = isolated.db;
            closeSql = isolated.close;
            databaseUrl = isolated.databaseUrl;
            await db.insert(agents).values([owner, otherOwner]);
            persistence = {
              ...createPostgresExecutionPersistence(db),
              emailSync: createPostgresEmailSyncRepository(db, agentId),
            };
          } else {
            store = emulatorStore(() => storeNow);
            await store.doc('agents', agentId).set(encodeRecord(owner));
            await store.doc('agents', otherOwnerId).set(encodeRecord(otherOwner));
            persistence = createFirestoreExecutionPersistence(store, agentId, {
              provider: 'synthetic',
              model: 'invitation-admission',
              dimensions: 1536,
              revision: '1',
            });
          }
          const fixtureMail = new Map<
            string,
            {
              threadId: string;
              from: string;
              subject: string;
              body: string;
              at: Date;
              to?: string;
              rfc?: string;
              replyTo?: string;
              sent?: true;
            }
          >();
          const providerMessage = (id: string) => {
            const fixture = fixtureMail.get(id);
            if (!fixture) throw new Error('Unexpected provider message');
            const { threadId, from, subject, body, at, to, rfc, replyTo, sent } = fixture;
            return {
              id,
              threadId,
              internalDate: String(at.getTime()),
              labelIds: sent ? ['SENT'] : ['INBOX'],
              payload: {
                headers: [
                  { name: 'From', value: `Fixture Sender <${from}>` },
                  { name: 'Subject', value: subject },
                  ...(to ? [{ name: 'To', value: to }] : []),
                  ...(rfc ? [{ name: 'Message-ID', value: rfc }] : []),
                  ...(replyTo ? [{ name: 'In-Reply-To', value: replyTo }] : []),
                  {
                    name: 'Authentication-Results',
                    value: 'mx.google.com; dmarc=pass header.from=example.test',
                  },
                ],
                mimeType: 'text/plain',
                body: { data: Buffer.from(body).toString('base64url') },
              },
            };
          };
          let profileAddress = owner.email;
          let onProviderMessageRead: ((id: string) => Promise<void>) | undefined;
          const provider = vi.fn(async (path: string) => {
            if (path.endsWith('/profile')) return { emailAddress: profileAddress, historyId: '91' };
            if (new URL(path).pathname.endsWith('/history')) return { history: [] };
            const threadId = /\/threads\/([^?]+)\?/.exec(path)?.[1];
            if (threadId)
              return {
                id: threadId,
                messages: [...fixtureMail.entries()]
                  .filter(([, mail]) => mail.threadId === threadId)
                  .map(([id]) => providerMessage(id)),
              };
            const id = /\/messages\/([^?]+)\?/.exec(path)?.[1];
            if (!id) throw new Error('Unexpected provider read');
            await onProviderMessageRead?.(id);
            return providerMessage(id);
          });
          const deps = {
            persistence,
            config: {
              ...loadConfig(),
              EMAIL_INGEST_MODE: 'direct',
              GMAIL_SYNC_ENABLED: 'true',
              ASSISTANT_MODULES: ['google'],
            },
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
                  reason: 'Synthetic provider score',
                },
              }),
            },
            workspace: forbidden('attachment writes'),
            notifyOwner: async () => {
              throw new Error('Unexpected arrival notification');
            },
            observeInboundEmail: async () => {
              throw new Error('Unexpected legacy observer');
            },
            operationalReady: async () => true,
          } as unknown as EmailSyncDeps;

          const known = new Map<string, 'known'>();
          const readIngest = async (key: string) => {
            const pointer = await persistence.emailSync?.ingestRecord(key);
            if (!pointer) throw new Error('No canonical ingest row');
            const row = store
              ? decodeRecord<Records['emailIngest']>(
                  (await store.doc('emailIngest', pointer.id).get()).data(),
                )
              : (await db.select().from(emailIngest).where(eq(emailIngest.id, pointer.id)))[0];
            if (!row) throw new Error('Missing native source fact');
            return row;
          };
          const organizer = 'events@example.test';
          known.set(organizer, 'known');
          const invitationReader = () =>
            store ? createFirestoreSignalRepository(store) : createPostgresSignalRepository(db);
          const atHour = (hour: number) =>
            new Date(`2026-12-02T${String(hour).padStart(2, '0')}:00:00Z`);
          const inviteMail = (
            threadId: string,
            body: string,
            at: Date,
            headers: { to?: string; from?: string; replyTo?: string; sent?: true } = {},
          ) => {
            const id = randomUUID();
            const rfc = `<${id}@example.test>`;
            fixtureMail.set(id, {
              threadId,
              body,
              at,
              rfc,
              subject: 'Garden day',
              from: organizer,
              to: owner.email,
              ...headers,
            });
            return { id, rfc };
          };
          const admitMail = async ({ id }: { id: string }) => {
            expect(await processMessage(deps, agentId, owner.email, known, id)).toBe('triaged');
            const row = await readIngest(`gmail:${id}`);
            expect(emailIngestReadable(row)).toBe(true);
            if (!row.admittedSourceId) throw new Error('Missing invitation source');
            return row.admittedSourceId;
          };
          const readInvitation = async (ref: string, asOf = atHour(23)) => {
            const rows = await invitationReader().list({ agentId, kind: 'invitation', asOf });
            return rows.find((row) => row.kind === 'invitation' && row.eventReference === ref);
          };
          const base = (ref: string) =>
            [
              `Event ID: ${ref}`,
              "You're invited to the garden day on 2026-12-12.",
              'Please RSVP by 2026-12-10.',
              'We are still awaiting your RSVP.',
            ].join('\n');
          const pendingMail = inviteMail('pending-garden', base('GARDEN-28B'), atHour(10));
          const pendingSource = await admitMail(pendingMail);
          const pending = await readInvitation('GARDEN-28B');
          const canonical = store
            ? (await store.doc('messages', pendingSource).get()).data()
            : (await db.select().from(messages).where(eq(messages.id, pendingSource)))[0];
          expect(canonical).toMatchObject({
            id: pendingSource,
            parts: [{ type: 'text', text: base('GARDEN-28B') }],
          });
          expect(pending).toMatchObject({
            kind: 'invitation',
            agentId,
            recipient: owner.email,
            organizer,
            eventReference: 'GARDEN-28B',
            title: 'the garden day',
            eventDate: '2026-12-12',
            rsvpDeadline: '2026-12-10',
            sourceReceivedAt: atHour(10).toISOString(),
            sourceRefs: [{ kind: 'email', id: pendingSource }],
            invitationSourceId: pendingSource,
            rootMessageId: pendingMail.rfc,
            responseStatus: 'awaiting',
            reply: null,
            lifecycle: 'active',
            organizerEvidence: {
              pending: { sourceId: pendingSource, quote: 'We are still awaiting your RSVP.' },
              eventDate: {
                sourceId: pendingSource,
                quote: "You're invited to the garden day on 2026-12-12.",
              },
              deadline: { sourceId: pendingSource, quote: 'Please RSVP by 2026-12-10.' },
            },
          });
          if (pending?.kind !== 'invitation') throw new Error('Missing pending invitation');

          const followBody = (ref: string, line: string) =>
            `Invitation reference: ${ref}.\nThis invitation has been updated.\n${line}\n> Earlier message.`;
          await admitMail(
            inviteMail(
              'pending-garden',
              followBody('GARDEN-28B', 'Event date: 2026-12-30.'),
              atHour(11),
              {
                replyTo: '<unrelated@example.test>',
              },
            ),
          );
          await admitMail(
            inviteMail(
              'pending-garden',
              followBody('OTHER-29', 'Event date: 2026-12-30.'),
              atHour(11),
              {
                replyTo: pendingMail.rfc,
              },
            ),
          );
          await admitMail(
            inviteMail(
              'copied',
              base('COPIED-31')
                .split('\n')
                .map((line) => `> ${line}`)
                .join('\n'),
              atHour(11),
            ),
          );
          await admitMail(
            inviteMail('other-recipient', base('MISDIRECTED-32'), atHour(11), {
              to: 'different-recipient@example.test',
            }),
          );
          expect(await readInvitation('GARDEN-28B')).toEqual(pending);
          expect(await readInvitation('OTHER-29')).toBeUndefined();
          expect(await readInvitation('COPIED-31')).toBeUndefined();
          expect(await readInvitation('MISDIRECTED-32')).toBeUndefined();

          const follow = inviteMail(
            'pending-garden',
            followBody('GARDEN-28B', 'RSVP deadline: 2026-12-11.'),
            atHour(14),
            {
              replyTo: pendingMail.rfc,
            },
          );
          const followSource = await admitMail(follow);
          const followed = await readInvitation('GARDEN-28B');
          expect(followed).toMatchObject({
            invitationIdentity: pending.invitationIdentity,
            replaces: pending.id,
            eventDate: '2026-12-12',
            rsvpDeadline: '2026-12-11',
            responseStatus: 'unknown',
            organizerEvidence: {
              eventDate: { sourceId: pendingSource },
              deadline: { sourceId: followSource, quote: 'RSVP deadline: 2026-12-11.' },
            },
          });
          await admitMail(
            inviteMail(
              'pending-garden',
              followBody('GARDEN-28B', 'RSVP deadline: 2026-12-09.'),
              atHour(13),
              {
                replyTo: pendingMail.rfc,
              },
            ),
          );
          expect(await readInvitation('GARDEN-28B')).toEqual(followed);

          const cancelled = inviteMail(
            'pending-garden',
            'Event reference: GARDEN-28B.\nThis event has been cancelled.\n> Earlier message.',
            atHour(15),
            { replyTo: follow.rfc },
          );
          const cancelSource = await admitMail(cancelled);
          const closed = await readInvitation('GARDEN-28B');
          expect(closed).toMatchObject({
            invitationIdentity: pending.invitationIdentity,
            lifecycle: 'cancelled',
            sourceRefs: [{ kind: 'email', id: cancelSource }],
            organizerEvidence: {
              action: { sourceId: cancelSource, quote: 'This event has been cancelled.' },
            },
          });
          expect(await readInvitation('GARDEN-28B', atHour(14))).toMatchObject({
            id: followed?.id,
            lifecycle: 'active',
            validTo: atHour(15).toISOString(),
            supersededBy: closed?.id,
          });
          await admitMail(
            inviteMail(
              'pending-garden',
              followBody('GARDEN-28B', 'Event date: 2026-12-30.'),
              atHour(16),
              {
                replyTo: pendingMail.rfc,
              },
            ),
          );
          expect(await readInvitation('GARDEN-28B')).toEqual(closed);
          expect(await invitationReader().get(otherOwnerId, pending.id)).toBeNull();

          const sent = (thread: string, response: string, parent: string) =>
            inviteMail(thread, `${response}\n> The earlier invitation.`, atHour(12), {
              from: owner.email,
              to: organizer,
              sent: true,
              replyTo: parent,
            });
          for (const [ref, status] of [
            ['picnic.97@events.example', 'accepted'],
            ['volunteer-8', 'declined'],
          ] as const) {
            const thread = `settled-${status}`;
            const root = inviteMail(thread, base(ref), atHour(10));
            const responseQuote = `RSVP for ${ref}: ${status}.`;
            const response = sent(thread, responseQuote, root.rfc);
            await admitMail(root);
            const settled = await readInvitation(ref);
            expect(settled).toMatchObject({
              lifecycle: 'active',
              responseStatus: status,
              reply: {
                messageId: response.id,
                rfcMessageId: response.rfc,
                inReplyTo: root.rfc,
                from: owner.email,
                to: organizer,
                sentAt: atHour(12).toISOString(),
                quote: responseQuote,
              },
            });
            expect(await readInvitation(ref, atHour(11))).toBeUndefined();
            await admitMail(
              inviteMail(thread, followBody(ref, 'We are still awaiting your RSVP.'), atHour(14), {
                replyTo: root.rfc,
              }),
            );
            expect(await readInvitation(ref)).toMatchObject({
              responseStatus: status,
              reply: { messageId: response.id },
            });
          }
          const uncertain = inviteMail('unrelated-rsvp', base('MUSIC-26'), atHour(10));
          sent('unrelated-rsvp', 'RSVP for OTHER-91: accepted.', uncertain.rfc);
          await admitMail(uncertain);
          expect(await readInvitation('MUSIC-26')).toMatchObject({
            responseStatus: 'unknown',
            reply: null,
          });
          const quoted = inviteMail('quoted-rsvp', base('MARKET-18'), atHour(10));
          sent('quoted-rsvp', '> RSVP for MARKET-18: accepted.', quoted.rfc);
          await admitMail(quoted);
          expect(await readInvitation('MARKET-18')).toMatchObject({
            responseStatus: 'unknown',
            reply: null,
          });

          await admitMail(
            inviteMail(
              'deadline-only',
              'Invitation ID: library-77.\nWe invite you to the library opening.\nRSVP deadline: 2026-12-08.',
              atHour(10),
            ),
          );
          expect(await readInvitation('library-77')).toMatchObject({
            eventDate: null,
            rsvpDeadline: '2026-12-08',
            responseStatus: 'unknown',
            reply: null,
          });
          const noRead = inviteMail('unverified-mailbox', base('GAME-27'), atHour(10));
          sent('unverified-mailbox', 'RSVP for GAME-27: accepted.', noRead.rfc);
          profileAddress = 'different-mailbox@example.test';
          await admitMail(noRead);
          expect(await readInvitation('GAME-27')).toMatchObject({
            responseStatus: 'unknown',
            reply: null,
          });
          profileAddress = owner.email;

          // Exercise the ordinary registered owner thread read used by email review.
          const moduleConfig = {
            ...deps.config,
            GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client',
            GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
            BOT_GOOGLE_REFRESH_TOKEN: 'synthetic-refresh',
          };
          const readWithOwnerRequest = extractOwnerIntent({
            trust: 'owner',
            text: 'Review my email and tell me what needs a reply.',
          });
          expect(readWithOwnerRequest.authorizedScopes).toContain('private_read');
          const constructThreadRead = () => {
            const registry = new ToolRegistry();
            googleModule.create({
              config: moduleConfig,
              registry,
              db,
              persistence,
              router: deps.router,
              workspace: deps.workspace,
              workspacePrefix: 'synthetic',
              workspaceRoot: '/tmp',
              repoRoot: '/tmp',
            } satisfies ModulePlatformContext);
            const tool = registry.get('gmail.read_thread')?.tool;
            if (!tool) throw new Error('Ordinary Gmail read was not registered');
            return (
              threadId: string,
              now: Date,
              scoped = true,
              readerId = agentId,
              mailScope?: {
                maxMessages?: number;
                received?: { start: string; endExclusive: string };
                fromAddresses?: string[];
              },
            ) =>
              tool.execute(tool.inputSchema.parse({ threadId, ...mailScope }), {
                taskId: randomUUID(),
                agentId: readerId,
                db,
                trust: 'owner',
                tainted: false,
                ownerIntent: scoped ? readWithOwnerRequest : undefined,
                now: () => now,
                signal: new AbortController().signal,
                log: async () => {},
              });
          };
          const apiMock = vi
            .spyOn(GoogleClient.prototype, 'api')
            .mockImplementation((path) => provider(path) as Promise<never>);
          try {
            const monday = new Date('2026-12-07T10:00:00Z');
            const tuesday = new Date('2026-12-08T11:00:00Z');
            const wednesday = new Date('2026-12-09T12:00:00Z');
            const thursday = new Date('2026-12-10T13:00:00Z');
            const friday = new Date('2026-12-11T14:00:00Z');
            const ref = 'orchard-37';
            const thread = 'later-owner-reply';
            const root = inviteMail(
              thread,
              `${base(ref)}\nThe event starts at 2:30 PM at Orchard Gardens.`,
              monday,
            );
            const rootSource = await admitMail(root);
            const old = await readInvitation(ref, monday);
            expect(old).toMatchObject({ responseStatus: 'awaiting', reply: null });
            expect(old?.id).toBeDefined();

            const response = (threadId: string, parent: string, quoted: string, at: Date) =>
              inviteMail(threadId, quoted, at, {
                from: owner.email,
                to: organizer,
                sent: true,
                replyTo: parent,
              });
            const accepted = response(
              thread,
              root.rfc,
              `RSVP for ${ref}: accepted.\nI will take both children.\n> Original invitation.`,
              tuesday,
            );
            const unrelated = response(
              thread,
              '<unrelated@example.test>',
              'RSVP for another-47: declined.',
              new Date(tuesday.getTime() + 5000),
            );
            const readThread = constructThreadRead();
            const sync = persistence.emailSync;
            if (!sync) throw new Error('Missing mail sync repository');
            await sync.withLock((lease) => sync.raiseBaseline(owner.email, 91n, lease));
            const initialSync = await sync.syncState(owner.email);
            expect(initialSync?.lastHistoryId).toBe(91n);

            for (const filter of [
              { received: { start: monday.toISOString(), endExclusive: tuesday.toISOString() } },
              { fromAddresses: [organizer] },
            ]) {
              provider.mockClear();
              const result = await readThread(thread, wednesday, true, agentId, filter);
              expect(result).toMatchObject({ messages: [{ messageId: root.id }] });
              expect(result).not.toHaveProperty('invitationResponse');
              expect(provider.mock.calls).toHaveLength(1);
              expect(await readInvitation(ref, wednesday)).toMatchObject({
                id: old?.id,
                responseStatus: 'awaiting',
              });
            }

            provider.mockClear();
            expect(await readThread(thread, wednesday, false)).not.toHaveProperty(
              'invitationResponse',
            );
            expect(provider.mock.calls.map(([path]) => path)).toHaveLength(1);
            provider.mockClear();
            expect(await readThread(thread, wednesday, true, otherOwnerId)).not.toHaveProperty(
              'invitationResponse',
            );
            expect(provider.mock.calls).toHaveLength(1);
            provider.mockClear();
            const withExtraMessage = await readThread(thread, wednesday);
            expect(withExtraMessage).not.toHaveProperty('invitationResponse.acceptedEvent');
            expect(withExtraMessage).toMatchObject({
              invitationResponse: {
                lifecycle: 'active',
                organizerSaidAwaiting: true,
                responseStatus: 'accepted',
              },
            });
            const urls = provider.mock.calls.map(([path]) => new URL(path));
            expect(urls.map((url) => url.pathname)).toEqual([
              `/gmail/v1/users/me/threads/${thread}`,
              '/gmail/v1/users/me/profile',
              `/gmail/v1/users/me/threads/${thread}`,
              `/gmail/v1/users/me/messages/${accepted.id}`,
            ]);
            expect(urls[2]?.searchParams.get('format')).toBe('metadata');
            expect(urls.some((url) => url.pathname.endsWith(unrelated.id))).toBe(false);

            const acceptedRow = await readInvitation(ref, wednesday);
            expect(acceptedRow).toMatchObject({
              responseStatus: 'accepted',
              sourceRefs: [{ kind: 'email', id: rootSource }],
              eventDate: '2026-12-12',
              rsvpDeadline: '2026-12-10',
              sourceReceivedAt: monday.toISOString(),
              responseObservedAt: wednesday.toISOString(),
              organizerEvidence: {
                pending: { sourceId: rootSource, quote: 'We are still awaiting your RSVP.' },
              },
              reply: {
                from: owner.email,
                to: organizer,
                threadId: thread,
                inReplyTo: root.rfc,
                messageId: accepted.id,
                rfcMessageId: accepted.rfc,
                sentAt: tuesday.toISOString(),
              },
            });
            expect(await readInvitation(ref, tuesday)).toMatchObject({
              id: old?.id,
              responseStatus: 'awaiting',
              validTo: wednesday.toISOString(),
            });
            expect(await invitationReader().get(otherOwnerId, acceptedRow?.id ?? '')).toBeNull();
            const reopened = constructThreadRead();
            expect(await reopened(thread, thursday)).toMatchObject({
              invitationResponse: { responseStatus: 'accepted' },
            });
            expect((await readInvitation(ref, thursday))?.id).toBe(acceptedRow?.id);

            fixtureMail.delete(unrelated.id);
            const partial = await readThread(thread, wednesday, true, agentId, { maxMessages: 1 });
            expect(partial).not.toHaveProperty('invitationResponse.acceptedEvent');
            const reviewed = (await readThread(thread, wednesday)) as {
              invitationResponse: import('@assistant/persistence').InvitationResponseReadback;
              messages: Array<{ messageId: string; text: string }>;
            };
            const event = reviewed.invitationResponse.acceptedEvent;
            expect(event).toEqual({
              invitationMessageId: root.id,
              sentMessageId: accepted.id,
              title: 'the garden day',
              eventDate: '2026-12-12',
              timeAndPlace: { localTime: '2:30 PM', place: 'Orchard Gardens' },
              calendarStatus: 'not_checked',
            });
            if (!event) throw new Error('Missing accepted event');
            expect(
              reviewed.messages.find((m) => m.messageId === event.sentMessageId)?.text,
            ).toContain('both children');
            expect(JSON.stringify(await readInvitation(ref, wednesday))).not.toMatch(
              /Orchard Gardens|both children|acceptedEvent/u,
            );
            expect(await constructThreadRead()(thread, thursday)).toMatchObject({
              invitationResponse: { acceptedEvent: event },
            });
            const original = fixtureMail.get(root.id);
            if (!original) throw new Error('Missing admitted invitation');
            fixtureMail.set(root.id, {
              ...original,
              body: `${original.body}\nStarts at 4:00 PM at Field House.`,
            });
            expect(await readThread(thread, thursday)).not.toHaveProperty(
              'invitationResponse.acceptedEvent.timeAndPlace',
            );
            fixtureMail.set(root.id, {
              ...original,
              body: original.body.replace('garden day', 'other event'),
            });
            expect(await readThread(thread, thursday)).not.toHaveProperty(
              'invitationResponse.acceptedEvent',
            );
            fixtureMail.set(root.id, {
              ...original,
              body: original.body.replace('The event starts', 'The shuttle starts'),
            });
            expect(await readThread(thread, thursday)).not.toHaveProperty(
              'invitationResponse.acceptedEvent.timeAndPlace',
            );
            fixtureMail.set(root.id, original);
            await exerciseApprovedInvitation({ event, agentId, db, store, persistence });
            const declined = response(
              thread,
              root.rfc,
              `RSVP for ${ref}: declined.\n> Original invitation.`,
              new Date(wednesday.getTime() + 5000),
            );
            const afterDecline = await reopened(thread, thursday);
            expect(afterDecline).not.toHaveProperty('invitationResponse.acceptedEvent');
            expect(afterDecline).toMatchObject({
              invitationResponse: { organizerSaidAwaiting: true, responseStatus: 'declined' },
            });
            const declinedRow = await readInvitation(ref, thursday);
            expect(declinedRow).toMatchObject({
              reply: { messageId: declined.id },
              replaces: acceptedRow?.id,
              responseObservedAt: thursday.toISOString(),
            });
            expect(await readInvitation(ref, wednesday)).toMatchObject({
              responseStatus: 'accepted',
            });

            const quotedRef = 'gallery-48';
            const quotedThread = 'quoted-later-response';
            const quotedRoot = inviteMail(quotedThread, base(quotedRef), monday);
            await admitMail(quotedRoot);
            response(quotedThread, quotedRoot.rfc, `> RSVP for ${quotedRef}: accepted.`, tuesday);
            expect(await reopened(quotedThread, wednesday)).toMatchObject({
              invitationResponse: { organizerSaidAwaiting: true, responseStatus: 'unknown' },
            });
            expect(await readInvitation(quotedRef, thursday)).toMatchObject({
              responseStatus: 'awaiting',
              reply: null,
            });

            const racing = response(
              thread,
              root.rfc,
              `RSVP for ${ref}: accepted.\n> Original invitation.`,
              new Date(thursday.getTime() + 5000),
            );
            const pause = () => {
              const entered = deferred();
              const release = deferred();
              onProviderMessageRead = async (id) => {
                if (id === racing.id) {
                  entered.resolve();
                  await release.promise;
                }
              };
              return { entered: entered.promise, release: release.resolve };
            };

            onProviderMessageRead = async (id) => {
              if (id === racing.id)
                throw Object.assign(new Error('Synthetic revoked Gmail grant'), { status: 403 });
            };
            expect(await reopened(thread, friday)).toMatchObject({
              invitationResponse: { responseStatus: 'unknown', lifecycle: 'unknown' },
            });
            expect((await readInvitation(ref, friday))?.id).toBe(declinedRow?.id);

            const revoked = pause();
            const readingWithRevocation = reopened(thread, friday);
            await Promise.race([
              revoked.entered,
              readingWithRevocation.then(() => {
                throw new Error('Response read never reached the revocation gate');
              }),
            ]);
            moduleConfig.GMAIL_SYNC_ENABLED = 'false';
            revoked.release();
            expect(await readingWithRevocation).toMatchObject({
              invitationResponse: { responseStatus: 'unknown', lifecycle: 'unknown' },
            });
            expect((await readInvitation(ref, friday))?.id).toBe(declinedRow?.id);
            moduleConfig.GMAIL_SYNC_ENABLED = 'true';

            const cancelling = pause();
            const readingWithCancellation = reopened(thread, friday);
            await Promise.race([
              cancelling.entered,
              readingWithCancellation.then(() => {
                throw new Error('Response read never reached the cancellation gate');
              }),
            ]);
            try {
              await admitMail(
                inviteMail(
                  thread,
                  `Event reference: ${ref}.\nThis event has been cancelled.\n> Original invitation.`,
                  // This organizer source was received before the most recent check.
                  new Date(wednesday.getTime() + 10_000),
                  { replyTo: root.rfc },
                ),
              );
            } finally {
              cancelling.release();
            }
            expect(await readingWithCancellation).toMatchObject({
              invitationResponse: { responseStatus: 'unknown', lifecycle: 'unknown' },
            });
            expect(await reopened(thread, friday)).toMatchObject({
              invitationResponse: { lifecycle: 'cancelled', responseStatus: 'unknown' },
            });
            expect(await readInvitation(ref, friday)).toMatchObject({
              lifecycle: 'cancelled',
              sourceReceivedAt: new Date(wednesday.getTime() + 10_000).toISOString(),
              validFrom: new Date(thursday.getTime() + 1).toISOString(),
            });
            expect(await readInvitation(ref, thursday)).toMatchObject({ id: declinedRow?.id });
            expect(await sync.syncState(owner.email)).toEqual(initialSync);

            // Feed the ordinary briefing exclusively from invitations admitted by the mail paths.
            onProviderMessageRead = undefined;
            const received = new Date('2026-12-05T15:45:00Z');
            const replyAt = new Date('2026-12-06T15:45:00Z');
            const due = new Date('2026-12-07T15:45:00Z');
            const dueMail = inviteMail('briefing-pending', base('briefing-pending'), received);
            const pendingSourceId = await admitMail(dueMail);
            const repliedMail = inviteMail('briefing-replied', base('briefing-replied'), received);
            await admitMail(repliedMail);
            const sentReply = response(
              'briefing-replied',
              repliedMail.rfc,
              'RSVP for briefing-replied: declined.\n> Original invitation.',
              replyAt,
            );
            expect(
              await constructThreadRead()('briefing-replied', new Date(+replyAt + 3_600_000)),
            ).toMatchObject({
              invitationResponse: { lifecycle: 'active', responseStatus: 'declined' },
            });
            const cancelledMail = inviteMail(
              'briefing-cancelled',
              base('briefing-cancelled'),
              received,
            );
            await admitMail(cancelledMail);
            const cancelledSourceId = await admitMail(
              inviteMail(
                'briefing-cancelled',
                'Event reference: briefing-cancelled.\nThis event has been cancelled.\n> Original invitation.',
                replyAt,
                { replyTo: cancelledMail.rfc },
              ),
            );

            const duePending = await readInvitation('briefing-pending', due);
            expect(duePending).toMatchObject({
              lifecycle: 'active',
              responseStatus: 'awaiting',
              sourceRefs: [{ kind: 'email', id: pendingSourceId }],
            });
            if (duePending?.kind !== 'invitation')
              throw new Error('Missing persisted pending invitation');
            expect(await readInvitation('briefing-replied', due)).toMatchObject({
              lifecycle: 'active',
              responseStatus: 'declined',
              reply: { messageId: sentReply.id, inReplyTo: repliedMail.rfc },
            });
            expect(await readInvitation('briefing-cancelled', due)).toMatchObject({
              lifecycle: 'cancelled',
              sourceRefs: [{ kind: 'email', id: cancelledSourceId }],
            });

            // Owner notice publication requires a single configured owner in Firestore.
            if (store) await store.doc('agents', otherOwnerId).delete();
            const scheduleId = 'joined-rsvp-fixture';
            const occurrenceId = `schedule:${scheduleId}:${due.toISOString()}`;
            const trigger = {
              source: 'schedule' as const,
              externalEventId: occurrenceId,
              payload: {
                schedule: 'daily-briefing',
                scheduleId,
                occurrenceId,
                job: 'briefing.compose',
              },
            };
            const taskInput = {
              agentId,
              type: 'scheduled' as const,
              trust: 'assistant' as const,
              trigger,
            };
            const task = store
              ? (await persistence.tasks.createTask(taskInput)).task
              : (await db.insert(tasks).values(taskInput).returning())[0];
            if (!task) throw new Error('Missing scheduled briefing task');

            vi.stubEnv('EMAIL_INGEST_MODE', 'direct');
            vi.stubEnv('GMAIL_SYNC_ENABLED', 'true');
            resetConfigForTest();
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(due);
            const originalStoreTime = storeNow;
            storeNow = due;
            try {
              const run = () =>
                runBriefing(
                  {
                    db,
                    ...(store ? { persistence } : {}),
                    router: deps.router,
                    notifyOwner: async () => undefined,
                  },
                  { agentId, taskId: task.id, trigger, now: due },
                );
              const momentKey = `rsvp-pending:first:${duePending.invitationIdentity}`;
              // The quoted acceptance is not a reply. Its Monday invitation
              // is already at T−3, before the first 48-hour mention.
              const shortNotice = await readInvitation(quotedRef, due);
              if (shortNotice?.kind !== 'invitation')
                throw new Error('Missing short-notice invitation');
              expect(shortNotice).toMatchObject({
                responseStatus: 'awaiting',
                reply: null,
                rsvpDeadline: '2026-12-10',
              });
              const deadlineKey = `rsvp-pending:deadline:${shortNotice.invitationIdentity}:2026-12-10`;
              const readReceipts = async () =>
                store
                  ? (
                      await store
                        .collection('commitmentDigestMentions')
                        .where('agentId', '==', agentId)
                        .get()
                    ).docs.map((doc) =>
                      decodeRecord<Records['commitmentDigestMentions']>(doc.data()),
                    )
                  : db
                      .select()
                      .from(commitmentDigestMentions)
                      .where(eq(commitmentDigestMentions.agentId, agentId));
              const result = await run();
              const receipts = await readReceipts();
              const receipt = receipts.find((row) => row.momentKey === momentKey);
              if (!receipt) throw new Error('Missing reminder receipt');
              expect(result.outcome).toEqual({ kind: 'delivered', messageId: receipt.messageId });
              expect(receipts).toHaveLength(2);
              for (const key of [momentKey, deadlineKey]) {
                expect(receipts.find((row) => row.momentKey === key)).toMatchObject({
                  id: invitationReminderReceiptId(agentId, key),
                  agentId,
                  momentKey: key,
                  messageId: receipt.messageId,
                  deliveredAt: due,
                });
              }
              const saved = store
                ? (await store.doc('messages', receipt.messageId).get()).data()
                : (await db.select().from(messages).where(eq(messages.id, receipt.messageId)))[0];
              if (!saved || !Array.isArray(saved.parts))
                throw new Error('Missing saved RSVP briefing');
              const sections = (
                saved.parts as Array<{
                  type: string;
                  data?: { sections?: Array<{ title: string; items: unknown[] }> };
                }>
              ).flatMap((part) => (part.type === 'data-card' ? (part.data?.sections ?? []) : []));
              const reminders = sections.filter(({ title }) => title === 'RSVP reminders');
              expect(reminders).toHaveLength(1);
              const items = reminders[0]?.items;
              expect(items).toHaveLength(2);
              for (const mail of [dueMail, quotedRoot])
                expect(items).toContainEqual(
                  expect.objectContaining({
                    source: {
                      label: 'Review invitation',
                      href: `https://mail.google.com/mail/u/0/#all/${mail.id}`,
                    },
                  }),
                );
              expect((await run()).outcome).toEqual(result.outcome);
              expect(await readReceipts()).toEqual(receipts);
            } finally {
              storeNow = originalStoreTime;
              vi.useRealTimers();
              vi.unstubAllEnvs();
              resetConfigForTest();
            }
          } finally {
            apiMock.mockRestore();
            onProviderMessageRead = undefined;
          }

          const delivery = inviteMail(
            'invitation-delivery-and-renewal',
            [
              base('member-81'),
              'Store delivery ORD-812 was moved from 2026-12-09. The current delivery date is 2026-12-10.',
              'Carrier for delivery ORD-812: UPS.',
              'A signature is required for delivery ORD-812.',
              'Subscription ID: SYN-MEMBER-812.',
              'Your subscription will renew on January 15, 2027.',
              'Effective date: 2027-01-01.',
              'Annual renewal price: USD 18.00.',
              'Please reply with your preferred session.',
            ].join('\n'),
            atHour(10),
          );
          const deliverySource = await admitMail(delivery);
          const mixedInvitation = await readInvitation('member-81');
          expect(mixedInvitation).toMatchObject({
            kind: 'invitation',
            eventDate: '2026-12-12',
            sourceRefs: [{ kind: 'email', id: deliverySource }],
          });
          const deliveryQuery = { agentId, kind: 'delivery' as const, asOf: atHour(23) };
          const deliveries = await invitationReader().list(deliveryQuery);
          expect(deliveries).toEqual([
            expect.objectContaining({
              kind: 'delivery',
              deliveryDate: '2026-12-10',
              carrier: 'UPS',
              sourceRefs: [{ kind: 'email', id: deliverySource }],
            }),
          ]);
          const renewalQuery = { agentId, kind: 'renewal' as const, asOf: atHour(23) };
          const renewals = await invitationReader().list(renewalQuery);
          expect(renewals).toHaveLength(1);
          const [renewal] = renewals;
          expect(renewal).toMatchObject({
            kind: 'renewal',
            subscriptionReference: 'SYN-MEMBER-812',
            renewalDate: '2027-01-15',
            effectiveDate: '2027-01-01',
            newAmountMinor: 1800,
            sourceRefs: [{ kind: 'email', id: deliverySource }],
            evidence: { effectiveDate: 'Effective date: 2027-01-01.' },
          });
          if (!mixedInvitation || !renewal) throw new Error('Missing mixed admission');
          const canonicalRenewal = {
            agentId,
            id: deliverySource,
            issuer: organizer,
            providerMessageId: delivery.id,
          };
          expect(
            store
              ? await readFirestoreRenewalSource(store, agentId, deliverySource)
              : await readPostgresRenewalSource(db, agentId, deliverySource),
          ).toEqual(canonicalRenewal);
          expect(await processMessage(deps, agentId, owner.email, known, delivery.id)).toBe(
            'skipped',
          );
          expect(await invitationReader().list(renewalQuery)).toEqual(renewals);

          const readReplyCommitment = async () =>
            store
              ? decodeRecord<Records['commitments']>(
                  (await store.doc('commitments', deliverySource).get()).data(),
                )
              : (await db.select().from(commitments).where(eq(commitments.id, deliverySource)))[0];
          const originalReply = await readReplyCommitment();
          expect(originalReply).toMatchObject({
            id: deliverySource,
            agentId,
            sourceMessageId: deliverySource,
            status: 'open',
          });
          const mixedReply = inviteMail(
            'invitation-delivery-and-renewal',
            'The morning session works for me.',
            atHour(12),
            { from: owner.email, to: organizer, sent: true, replyTo: delivery.rfc },
          );
          await syncMailboxWithDistributedLock(deps);
          const closedReply = await readReplyCommitment();
          expect(closedReply).toMatchObject({
            id: deliverySource,
            agentId,
            sourceMessageId: deliverySource,
            status: 'resolved',
            resolution: `Reply sent. Evidence: gmail:${mixedReply.id} ${mixedReply.rfc}`,
          });
          await syncMailboxWithDistributedLock(deps);
          expect(await readReplyCommitment()).toEqual(closedReply);
          expect(await readInvitation('member-81')).toEqual(mixedInvitation);
          expect(await invitationReader().list(renewalQuery)).toEqual(renewals);
          expect(await invitationReader().list(deliveryQuery)).toEqual(deliveries);

          if (databaseUrl && process.env.FIRESTORE_EMULATOR_HOST) {
            const destination = emulatorStore();
            try {
              const target = {
                projectId: 'demo-assistant-test',
                databaseId: '(default)',
                installationId: destination.installationId,
              };
              const bundle = await exportWorkspaceSnapshot({
                agentId,
                databaseUrl,
                target,
                tables: [
                  'agents',
                  'conversations',
                  'tasks',
                  'email_ingest',
                  'messages',
                  'signals',
                  'commitment_digest_mentions',
                ],
              });
              expect(
                bundle.records.some(
                  ({ table, id }) => table === 'messages' && id === deliverySource,
                ),
              ).toBe(true);
              const imported = await importWorkspaceBundle(destination, bundle, {
                sourceAgentId: agentId,
                target,
                mode: 'write',
              });
              expect(imported.verified).toBe(true);
              const delivered = await destination
                .collection('commitmentDigestMentions')
                .where('agentId', '==', agentId)
                .get();
              const originals = await db
                .select()
                .from(commitmentDigestMentions)
                .where(eq(commitmentDigestMentions.agentId, agentId));
              expect(originals).toHaveLength(2);
              const original = originals[0];
              if (!original) throw new Error('Missing pre-transfer RSVP receipt');
              expect(delivered.size).toBe(2);
              for (const row of originals) {
                expect(row.messageId).toBe(original.messageId);
                const restoredReceipt = delivered.docs.find((doc) => doc.get('id') === row.id);
                expect(decodeRecord(restoredReceipt?.data())).toEqual(row);
              }
              const restoredNotice = await destination.doc('messages', original.messageId).get();
              expect(restoredNotice.exists).toBe(true);
              expect(
                (await destination.doc('tasks', restoredNotice.get('taskId')).get()).exists,
              ).toBe(true);
              const restored = createFirestoreSignalRepository(destination);
              expect(await restored.get(agentId, mixedInvitation.id)).toEqual(mixedInvitation);
              expect(await restored.get(agentId, pending.id)).toEqual(
                await invitationReader().get(agentId, pending.id),
              );
              expect(await restored.list(renewalQuery)).toEqual(renewals);
              expect(await restored.get(otherOwnerId, renewal.id)).toBeNull();
              expect(
                await readFirestoreRenewalSource(destination, agentId, deliverySource),
              ).toEqual(canonicalRenewal);
            } finally {
              await disposeStore(destination);
            }
          }
        } finally {
          if (store) await disposeStore(store);
          else await closeSql?.();
        }
      },
      180_000,
    );
  }
});
