import { randomUUID } from 'node:crypto';
import { agents, contacts, createDb, emailIngest, memories } from '@assistant/db';
import { createInstallationStore } from '@assistant/firestore';
import { eq, inArray } from 'drizzle-orm';
import {
  assertAllocatedTestDatabaseOwnership,
  assertAllocatedTestTargetMarker,
} from '../../../scripts/test-target.js';

export const cadenceFixtureMailbox = 'assistant@example.test';

export async function createCadenceFixture(
  driver: 'postgres' | 'firestore',
  targetEnv: NodeJS.ProcessEnv = process.env,
  additionalNames: readonly string[] = [],
) {
  const now = new Date();
  const installationId = `c8-${randomUUID()}`;
  let db: ReturnType<typeof createDb> | null = null;
  let store: ReturnType<typeof createInstallationStore> | null = null;
  let agentId: string = randomUUID();
  let originalEmail: string | null = null;

  const people = [
    'Avery Quinn',
    'Casey Vale',
    'Ellis Reed',
    'Jules Rowan',
    'Robin Shaw',
    ...additionalNames,
  ].map((name, i) => ({
    id: randomUUID(),
    name,
    trust: 'known',
    identityAuthority: 'owner' as const,
    emails: [`person-${i}@example.test`],
    aliases: [],
    phones: [],
    relationship: '',
    notes: '',
    createdAt: now,
    updatedAt: now,
  }));
  const personIds = people.map(({ id }) => id);
  const mailIds: string[] = [];

  async function dispose() {
    if (db) {
      try {
        if (mailIds.length) await db.delete(emailIngest).where(inArray(emailIngest.id, mailIds));
        await db.delete(memories).where(inArray(memories.subjectContactId, personIds));
        await db.delete(contacts).where(inArray(contacts.id, personIds));
        if (originalEmail)
          await db.update(agents).set({ email: originalEmail }).where(eq(agents.id, agentId));
      } finally {
        await db.$client.end();
      }
    }
    if (store) {
      try {
        await store.db.recursiveDelete(store.root);
      } finally {
        await store.db.terminate();
      }
    }
  }

  try {
    if (driver === 'postgres') {
      const target = assertAllocatedTestTargetMarker({
        databaseUrl: targetEnv.DATABASE_URL,
        testDatabaseUrl: targetEnv.TEST_DATABASE_URL,
        token: targetEnv.ASSISTANT_TEST_TARGET_TOKEN,
      });
      const connection = createDb(target.databaseUrl);
      try {
        await assertAllocatedTestDatabaseOwnership(connection, target);
      } catch (error) {
        await connection.$client.end();
        throw error;
      }
      db = connection;
      const [owner] = await db.select({ id: agents.id, email: agents.email }).from(agents);
      if (!owner) throw new Error('Disposable database has no owner fixture');
      agentId = owner.id;
      originalEmail = owner.email;
      await db.update(agents).set({ email: cadenceFixtureMailbox }).where(eq(agents.id, agentId));
      await db.insert(contacts).values(people);
    } else {
      if (!/^(localhost|127\.0\.0\.1):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? ''))
        throw new Error('Cadence fixtures require a loopback Firestore emulator');
      store = createInstallationStore({ projectId: 'demo-assistant-test', installationId });
      await store.doc('agents', agentId).set({
        id: agentId,
        email: cadenceFixtureMailbox,
        name: 'Assistant',
        timezone: 'UTC',
      });
      for (const person of people)
        await store.doc('contacts', person.id).set({ ...person, agentId });
    }
  } catch (error) {
    await dispose();
    throw error;
  }

  return {
    agentId,
    db,
    store,
    installationId,
    people,
    now,
    async admitMail(
      person: (typeof people)[number],
      providerReceivedAt: Date | null,
      overrides: Partial<typeof emailIngest.$inferInsert> = {},
    ) {
      const id = randomUUID();
      const row = {
        id,
        agentId,
        mailbox: cadenceFixtureMailbox,
        fromEmail: person.emails[0] as string,
        providerReceivedAt,
        channelMessageId: `fake-mail:${id}`,
        authenticated: true,
        ingestMode: 'direct',
        admittedSourceKind: 'message',
        admittedSourceId: randomUUID(),
        messagePersisted: true,
        pipelineStage: 'message_persisted',
        scoreStatus: 'prepared',
        scoreOutcome: 'model_prepared',
        classificationStatus: 'prepared',
        preparedClassification: { automated: false },
        category: 'personal',
        subject: 'Fixture subject must stay private',
        ...overrides,
      };
      mailIds.push(id);
      if (db) await db.insert(emailIngest).values(row);
      if (store) await store.doc('emailIngest', id).set(row);
      return id;
    },
    async saveUndatedExperience(personId: string, createdAt: Date) {
      const row = {
        id: randomUUID(),
        agentId,
        subjectContactId: personId,
        category: 'experience',
        kind: 'episode',
        content: 'Fictional person mentioned in a note',
        contentHash: randomUUID(),
        quarantined: false,
        validFrom: null,
        expiresAt: null,
        originTrust: 'owner',
        createdAt,
      };
      if (db) await db.insert(memories).values(row);
      if (store) await store.doc('memories', row.id).set(row);
    },
    async updateEmails(personId: string, emails: string[]) {
      if (db) await db.update(contacts).set({ emails }).where(eq(contacts.id, personId));
      if (store) await store.doc('contacts', personId).update({ emails });
    },
    dispose,
  };
}
