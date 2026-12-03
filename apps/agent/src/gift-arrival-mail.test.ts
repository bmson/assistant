import { randomUUID } from 'node:crypto';
import { loadConfig } from '@assistant/config';
import {
  agents,
  contacts,
  createPostgresEmailSyncRepository,
  createPostgresExecutionPersistence,
  createPostgresSignalRepository,
  type Db,
  messages,
  readPostgresGiftArrivalSource,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSignalRepository,
  readFirestoreGiftArrivalSource,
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

const mailbox = 'assistant@example.test';
const ownerEmail = 'owner@home.example.test';
const giverEmail = 'giver@example.test';
const arrived = 'I received a gift from <giver@example.test> on 2026-12-07.';
const time = new Date('2026-12-07T19:00:00.000Z');

describe('C2 authenticated gift-arrival mail', () => {
  for (const driver of ['postgres', 'firestore'] as const) {
    it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
      `reopens only a confirmed owner arrival on ${driver}`,
      async () => {
        const agentId = randomUUID();
        const person = {
          id: randomUUID(),
          name: 'Fictional Giver',
          emails: [giverEmail],
          identityAuthority: 'owner' as const,
          trust: 'known',
        };
        const owner = {
          id: agentId,
          name: 'Synthetic Owner',
          email: mailbox,
          timezone: 'America/Los_Angeles',
          workspacePrefix: `gift/${agentId}`,
        };
        let db: Db | undefined;
        let store: InstallationStore | undefined;
        let close: (() => Promise<void>) | undefined;
        let persistence: ExecutionPersistence;
        try {
          if (driver === 'postgres') {
            const isolated = await createIsolatedTestDatabase();
            db = isolated.db;
            close = isolated.close;
            await db.insert(agents).values(owner);
            persistence = {
              ...createPostgresExecutionPersistence(db),
              emailSync: createPostgresEmailSyncRepository(db, agentId),
            };
          } else {
            store = emulatorStore(() => time);
            await store.doc('agents', agentId).set(encodeRecord(owner));
            persistence = createFirestoreExecutionPersistence(store, agentId, {
              provider: 'synthetic',
              model: 'gift-fixture',
              revision: '1',
              dimensions: 1536,
            });
          }
          const saveContact = async (contact: typeof person) => {
            if (store) await store.doc('contacts', contact.id).set(encodeRecord(contact));
            else await db!.insert(contacts).values(contact);
          };
          await saveContact(person);

          const fixtures = new Map<
            string,
            {
              body: string;
              from: string;
              to: string;
              authentication: string;
            }
          >();
          const provider = async (path: string) => {
            const id = /\/messages\/([^?]+)/u.exec(path)?.[1];
            const item = id && fixtures.get(id);
            if (!item) throw new Error('Unexpected synthetic Gmail request');
            return {
              id,
              threadId: id,
              internalDate: String(+time),
              labelIds: ['INBOX'],
              payload: {
                mimeType: 'text/plain',
                body: { data: Buffer.from(item.body).toString('base64url') },
                headers: [
                  { name: 'From', value: item.from },
                  { name: 'To', value: item.to },
                  { name: 'Subject', value: 'Fictional note' },
                  { name: 'Message-ID', value: `<${id}@fixture.example.test>` },
                  { name: 'Authentication-Results', value: item.authentication },
                ],
              },
            };
          };
          const config: EmailSyncDeps['config'] = {
            ...loadConfig(),
            OWNER_EMAIL: ownerEmail,
            GMAIL_SYNC_ENABLED: 'true',
            EMAIL_INGEST_MODE: 'direct',
            ASSISTANT_MODULES: ['google'],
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
                  reason: 'Synthetic mail',
                },
              }),
            },
            workspace: {},
            notifyOwner: async () => {},
            observeInboundEmail: async () => {},
            operationalReady: async () => true,
          } as unknown as EmailSyncDeps;
          const known = new Map([
            [ownerEmail, 'owner'],
            [giverEmail, 'known'],
          ] as const);
          const admit = async (
            body: string,
            overrides: Partial<NonNullable<ReturnType<typeof fixtures.get>>> = {},
            mode: 'direct' | 'forwarded' = 'direct',
          ) => {
            const id = randomUUID();
            fixtures.set(id, {
              body,
              from: ownerEmail,
              to: mailbox,
              authentication: 'mx.google.com; dkim=pass header.d=home.example.test',
              ...overrides,
            });
            await processMessage(
              { ...deps, config: { ...config, EMAIL_INGEST_MODE: mode } },
              agentId,
              mailbox,
              known,
              id,
            );
            return id;
          };
          const list = () =>
            (store
              ? createFirestoreSignalRepository(store)
              : createPostgresSignalRepository(db!)
            ).list({ agentId, kind: 'gift-arrival', asOf: time });

          await admit(`> ${arrived}`);
          await admit(`---------- Forwarded message ---------\n${arrived}`);
          await admit(arrived, {}, 'forwarded');
          await admit(arrived, {
            from: giverEmail,
            authentication: 'mx.google.com; dkim=pass header.d=example.test',
          });
          await admit('Your package was delivered on 2026-12-07.');
          await admit('I ordered a gift from <giver@example.test> on 2026-12-07.');
          await admit(arrived, { to: 'someone-else@example.test' });
          await admit(arrived, {
            authentication: 'mx.google.com; dmarc=pass header.from=home.example.test',
          });
          await admit('I received a gift from <giver@example.test> on 2026-02-31.');
          expect(await list()).toEqual([]);

          const id = await admit(arrived);
          const [gift] = await list();
          if (gift?.kind !== 'gift-arrival') throw new Error('Gift arrival was not admitted');
          const ingest = await persistence.emailSync?.ingestRecord(`gmail:${id}`);
          expect(gift).toMatchObject({
            agentId,
            contactId: person.id,
            issuer: ownerEmail,
            mailbox,
            sourceRefs: [{ kind: 'email', id: ingest?.admittedSourceId }],
            providerMessageId: id,
            arrivalDate: '2026-12-07',
            validFrom: time.toISOString(),
            evidence: arrived,
          });
          expect(await processMessage(deps, agentId, mailbox, known, id)).toBe('skipped');
          expect(await list()).toEqual([gift]);

          const current = (email?: string) =>
            store
              ? store.db.runTransaction((tx) =>
                  readFirestoreGiftArrivalSource(store!, tx, gift, email),
                )
              : db!.transaction((tx) => readPostgresGiftArrivalSource(tx, gift, email));
          expect(await current(ownerEmail)).toMatchObject({ id: person.id });
          expect(await current()).toBeNull();

          const duplicate = { ...person, id: randomUUID(), emails: [giverEmail.toUpperCase()] };
          await saveContact(duplicate);
          await admit(arrived);
          expect(await list()).toEqual([gift]);
          expect(await current(ownerEmail)).toBeNull();
          if (store) await store.doc('contacts', duplicate.id).delete();
          else await db!.delete(contacts).where(eq(contacts.id, duplicate.id));

          const source = gift.sourceRefs[0].id;
          if (store) await store.doc('messages', source).update(encodeRecord({ hiddenAt: time }));
          else await db!.update(messages).set({ hiddenAt: time }).where(eq(messages.id, source));
          expect(await current(ownerEmail)).toBeNull();
        } finally {
          if (store) await disposeStore(store);
          await close?.();
        }
      },
    );
  }
});
