import { randomUUID } from 'node:crypto';
import { loadConfig } from '@assistant/config';
import {
  agents,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresSignalRepository,
  type Db,
  messages,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSignalRepository,
} from '@assistant/firestore';
import type { ExecutionPersistence } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { encodeRecord, type InstallationStore } from '../../../packages/firestore/src/store.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  type EmailSyncDeps,
  processMessage,
} from '../../../packages/modules/src/google/email-sync.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';

const at = (hour: number) => new Date(Date.UTC(2026, 11, 7, hour));
const school = 'office@school.example.test';
const anotherSchool = 'other@school.example.test';
const club = 'club@club.example.test';
const ownerAddress = 'owner@home.example.test';
const mailbox = 'assistant@example.test';
const signed = 'mx.google.com; dkim=pass header.d=school.example.test';
const cutoff = 'Submit the art order form by 2026-12-10.';
const correction = 'The art order form deadline has been corrected to 2026-12-11.';
const withdrawal = 'The art order form deadline has been withdrawn.';
const newsletter = `The school art show takes place next week.\n${cutoff}`;

describe('C2 school-form admission', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `reopens authenticated school-form history on ${driver}`,
      async () => {
        if (!process.env.ASSISTANT_TEST_TARGET_TOKEN || process.env.NODE_ENV === 'production')
          throw new Error('Use a disposable test target');
        const agentId = randomUUID();
        const owner = {
          id: agentId,
          name: 'Synthetic Owner',
          email: mailbox,
          timezone: 'America/Los_Angeles',
          workspacePrefix: `c2/${agentId}`,
        };
        const other = {
          ...owner,
          id: randomUUID(),
          email: 'other-owner@example.test',
          workspacePrefix: 'other',
        };
        let store: InstallationStore | undefined;
        let db: Db | undefined;
        let close: (() => Promise<void>) | undefined;
        let persistence: ExecutionPersistence;
        try {
          if (driver === 'postgres') {
            const isolated = await createIsolatedTestDatabase();
            db = isolated.db;
            close = isolated.close;
            await db.insert(agents).values([owner, other]);
            persistence = {
              ...createPostgresExecutionPersistence(db),
              emailSync: createPostgresEmailSyncRepository(db, agentId),
            };
          } else {
            store = emulatorStore(() => at(23));
            await store.doc('agents', agentId).set(encodeRecord(owner));
            await store.doc('agents', other.id).set(encodeRecord(other));
            persistence = createFirestoreExecutionPersistence(store, agentId, {
              provider: 'synthetic',
              model: 'school-admission',
              revision: '1',
              dimensions: 1536,
            });
          }

          type Mail = {
            id: string;
            rfc: string;
            thread: string;
            body: string;
            hour: number;
            from: string;
            authentication: string;
            replyTo?: string;
            subject?: string;
          };
          const messagesById = new Map<string, Mail>();
          const mail = (
            thread: string,
            body: string,
            hour: number,
            overrides: Partial<Mail> = {},
          ) => {
            const id = randomUUID();
            const message = {
              id,
              rfc: `<${id}@example.test>`,
              thread,
              body,
              hour,
              from: school,
              authentication: signed,
              ...overrides,
            };
            messagesById.set(id, message);
            return message;
          };
          const provider = async (path: string) => {
            const id = /\/messages\/([^?]+)/u.exec(path)?.[1];
            const item = id && messagesById.get(id);
            if (!item) throw new Error('Unexpected synthetic provider read');
            return {
              id,
              threadId: item.thread,
              internalDate: String(at(item.hour).getTime()),
              labelIds: ['INBOX'],
              payload: {
                mimeType: 'text/plain',
                body: { data: Buffer.from(item.body).toString('base64url') },
                headers: [
                  { name: 'From', value: item.from },
                  { name: 'To', value: mailbox },
                  { name: 'Subject', value: item.subject ?? 'Art order form' },
                  { name: 'Message-ID', value: item.rfc },
                  { name: 'Authentication-Results', value: item.authentication },
                  ...(item.replyTo ? [{ name: 'In-Reply-To', value: item.replyTo }] : []),
                ],
              },
            };
          };
          const config: EmailSyncDeps['config'] = {
            ...loadConfig(),
            GMAIL_SYNC_ENABLED: 'true',
            EMAIL_INGEST_MODE: 'direct',
            ASSISTANT_MODULES: ['google'],
            SCHOOL_FORM_ISSUERS: [school, anotherSchool],
            OWNER_EMAIL: ownerAddress,
          };
          const deps = {
            config,
            persistence,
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
                  reason: 'Synthetic generic triage',
                },
              }),
            },
            workspace: {},
            notifyOwner: async () => {},
            observeInboundEmail: async () => {
              throw new Error('Unexpected legacy routing');
            },
            operationalReady: async () => true,
          } as unknown as EmailSyncDeps;
          const known = new Map<string, 'known' | 'owner'>([
            [school, 'known'],
            [anotherSchool, 'known'],
            [club, 'known'],
            [ownerAddress, 'owner'],
          ]);
          const admit = (item: Mail) => processMessage(deps, agentId, mailbox, known, item.id);
          const repository = () =>
            store ? createFirestoreSignalRepository(store) : createPostgresSignalRepository(db!);
          const read = (hour: number, id = agentId) =>
            repository().list({
              agentId: id,
              kind: 'school-form-deadline',
              asOf: at(hour),
            });

          // Some direct callers supply an unparsed, partial runtime config.
          const legacyConfig: Partial<EmailSyncDeps['config']> = { ...config };
          delete legacyConfig.SCHOOL_FORM_ISSUERS;
          delete legacyConfig.OWNER_EMAIL;
          const legacyDeps = { ...deps, config: legacyConfig as EmailSyncDeps['config'] };
          for (const item of [
            mail('missing-issuer-config', newsletter, 8),
            mail('missing-owner-config', newsletter, 8, {
              from: ownerAddress,
              authentication: 'mx.google.com; dmarc=pass header.from=home.example.test',
            }),
          ]) {
            expect(await processMessage(legacyDeps, agentId, mailbox, known, item.id)).toBe(
              'triaged',
            );
            expect(await persistence.emailSync?.ingestRecord(`gmail:${item.id}`)).toMatchObject({
              admittedSourceKind: 'message',
              dates: [],
            });
          }
          expect(await read(8)).toEqual([]);

          const renewalReference = 'Subscription ID: SYN-ART-01.';
          const renewalDate = 'Your subscription will renew on January 15, 2027.';
          const originalBody = [newsletter, renewalReference, renewalDate].join('\n');
          const original = mail('school-thread', originalBody, 9);
          expect(await admit(original)).toBe('triaged');
          const ingest = await persistence.emailSync?.ingestRecord(`gmail:${original.id}`);
          expect(ingest?.dates).toEqual([
            {
              kind: 'school-notice',
              noticeType: 'form-deadline',
              formName: 'art order form',
              iso: '2026-12-10',
              precision: 'date',
              what: 'School form deadline',
              dateEvidence: cutoff,
            },
          ]);
          const source = ingest?.admittedSourceId;
          if (!source) throw new Error('Missing canonical source');
          const canonical = store
            ? (await store.doc('messages', source).get()).data()
            : (await db!.select().from(messages).where(eq(messages.id, source)))[0];
          expect(canonical).toMatchObject({
            id: source,
            channelMessageId: `gmail:${original.id}`,
            parts: [{ type: 'text', text: originalBody }],
          });
          expect(await repository().list({ agentId, kind: 'renewal', asOf: at(9) })).toEqual([
            expect.objectContaining({
              agentId,
              issuer: school,
              subscriptionReference: 'SYN-ART-01',
              renewalDate: '2027-01-15',
              sourceRefs: [{ kind: 'email', id: source }],
              evidence: expect.objectContaining({
                subscriptionReference: renewalReference,
                renewalDate,
              }),
            }),
          ]);
          const [initial] = await read(9);
          expect(initial).toMatchObject({
            agentId,
            issuer: school,
            mailbox,
            status: 'active',
            authority: 'school-dkim',
            providerThreadId: original.thread,
            sourceMessageId: original.rfc,
            sourceRefs: [{ kind: 'email', id: source }],
            dateEvidence: cutoff,
            cutoffDate: '2026-12-10',
          });

          const linked = (
            body: string,
            hour: number,
            parent: Mail,
            overrides: Partial<Mail> = {},
          ) =>
            mail(parent.thread, `${body}\n> Earlier quoted notice.`, hour, {
              replyTo: parent.rfc,
              ...overrides,
            });
          const revised = linked(correction, 11, original);
          await admit(linked(correction, 10, original, { thread: 'different-thread' }));
          await admit(linked(correction, 10, original, { from: anotherSchool }));
          await admit(linked(correction, 10, original, { replyTo: '<wrong@example.test>' }));
          expect(await read(10)).toEqual([initial]);
          await admit(revised);
          const [current] = await read(11);
          expect(current).toMatchObject({
            status: 'active',
            action: 'correction',
            replaces: initial?.id,
            cutoffDate: '2026-12-11',
            sourceMessageId: revised.rfc,
            dateEvidence: correction,
          });
          expect(await admit(revised)).toBe('skipped');
          await admit(linked(withdrawal, 10, revised));
          expect(await read(12)).toEqual([current]);
          expect((await read(9))[0]).toMatchObject({ id: initial?.id, supersededBy: current?.id });

          const conflicted = linked(
            `${correction}\nThe art order form deadline has been corrected to 2026-12-12.`,
            12,
            revised,
          );
          await admit(conflicted);
          expect(await read(12)).toMatchObject([{ status: 'uncertain', action: 'uncertain' }]);
          const withdrawn = linked(withdrawal, 13, conflicted);
          await admit(withdrawn);
          await admit(linked(correction, 14, withdrawn));
          const closed = await read(14);
          expect(closed).toMatchObject([
            { status: 'withdrawn', dateEvidence: withdrawal, sourceMessageId: withdrawn.rfc },
          ]);
          expect(await read(14, other.id)).toEqual([]);

          for (const item of [
            mail('non-school', newsletter, 14, {
              from: club,
              authentication: 'mx.google.com; dkim=pass header.d=club.example.test',
            }),
            mail('same-domain', newsletter, 14, { from: 'unlisted@school.example.test' }),
            mail('spf-only', newsletter, 14, {
              authentication: 'mx.google.com; spf=pass smtp.mailfrom=school.example.test',
            }),
            mail('spoof', newsletter, 14, {
              authentication: 'mx.google.com; dkim=pass header.d=elsewhere.example.test',
            }),
            mail('no-context', cutoff, 14),
            mail(
              'quoted',
              newsletter
                .split('\n')
                .map((line) => `> ${line}`)
                .join('\n'),
              14,
            ),
            mail('forwarded', newsletter, 14, { subject: 'Fwd: School art form' }),
            mail('conflicting', `${newsletter}\nThe art order form is due on 2026-12-12.`, 14),
            mail('ordinary', 'The school event is on 2026-12-10.', 14),
            mail('truncated', `${newsletter}\n${'z'.repeat(25000)}`, 14),
          ]) {
            await admit(item);
            const negative = await persistence.emailSync?.ingestRecord(`gmail:${item.id}`);
            expect(negative?.dates ?? []).not.toContainEqual(
              expect.objectContaining({ kind: 'school-notice' }),
            );
          }
          config.SCHOOL_FORM_ISSUERS = [];
          await admit(mail('removed-authority', newsletter, 15));
          expect(await read(15)).toEqual(closed);
          await admit(
            mail(
              'owner-school-form',
              'This is the school art cutoff.\nThe art order form is due on 2026-12-12.',
              16,
              {
                from: ownerAddress,
                authentication: 'mx.google.com; dmarc=pass header.from=home.example.test',
              },
            ),
          );
          expect(await read(16)).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                status: 'active',
                authority: 'owner',
                cutoffDate: '2026-12-12',
              }),
            ]),
          );
          expect(await read(16)).toHaveLength(2);
        } finally {
          if (store) await disposeStore(store);
          else await close?.();
        }
      },
      180_000,
    );
  }
});
