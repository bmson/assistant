import { randomUUID } from 'node:crypto';
import { loadConfig } from '@assistant/config';
import {
  agents,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresSignalRepository,
  type Db,
  emailIngest,
  messages,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSignalRepository,
} from '@assistant/firestore';
import {
  type ExecutionPersistence,
  emailIngestReadable,
  type Records,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  decodeRecord,
  encodeRecord,
  type InstallationStore,
} from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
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

describe('C2 invitation mail admission', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `reopens the invitation lifecycle and delivery evidence on ${driver}`,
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
        let db = forbidden<Db>('SQL on Firestore');
        let closeSql: (() => Promise<void>) | undefined;
        let persistence: ExecutionPersistence;
        try {
          if (driver === 'postgres') {
            const isolated = await createIsolatedTestDatabase();
            db = isolated.db;
            closeSql = isolated.close;
            await db.insert(agents).values([owner, otherOwner]);
            persistence = {
              ...createPostgresExecutionPersistence(db),
              emailSync: createPostgresEmailSyncRepository(db, agentId),
            };
          } else {
            store = emulatorStore(() => new Date('2026-12-02T23:00:00Z'));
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
          const provider = vi.fn(async (path: string) => {
            if (path.endsWith('/profile')) return { emailAddress: profileAddress };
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

          const delivery = inviteMail(
            'invitation-and-delivery',
            [
              base('member-81'),
              'Store delivery ORD-812 was moved from 2026-12-09. The current delivery date is 2026-12-10.',
              'Carrier for delivery ORD-812: UPS.',
              'A signature is required for delivery ORD-812.',
            ].join('\n'),
            atHour(10),
          );
          const deliverySource = await admitMail(delivery);
          expect(await readInvitation('member-81')).toMatchObject({
            sourceRefs: [{ kind: 'email', id: deliverySource }],
          });
          expect(
            await invitationReader().list({ agentId, kind: 'delivery', asOf: atHour(23) }),
          ).toEqual([
            expect.objectContaining({
              kind: 'delivery',
              deliveryDate: '2026-12-10',
              carrier: 'UPS',
              sourceRefs: [{ kind: 'email', id: deliverySource }],
            }),
          ]);
        } finally {
          if (store) await disposeStore(store);
          else await closeSql?.();
        }
      },
      180_000,
    );
  }
});
