import { randomUUID } from 'node:crypto';
import {
  agents,
  contacts,
  createDb,
  createPostgresProfilePeopleReadRepository,
  createPostgresRelationshipCadenceRepository,
  googleCalendarConnections,
  googleHouseholdCalendarChoices,
  messages,
  notificationOutbox,
  postgresContactFieldImport,
  tasks,
} from '@assistant/db';
import {
  createFirestoreRelationshipCadenceRepository,
  createInstallationStore,
  FirestoreProfilePeopleCommandRepository,
  FirestoreProfilePeopleReadRepository,
} from '@assistant/firestore';
import {
  type ContactFieldImport,
  type GoogleCalendarConnectionState,
  readWeeklyReconnectState,
  type WeeklyReconnectRepository,
  type WeeklyReconnectState,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { createCadenceFixture } from './c8-relationship-cadence.js';

/** Store probes stay outside the signed-in web adapter under test. */
export async function createWeeklyReconnectFixture(driver: 'postgres' | 'firestore') {
  const fixture = await createCadenceFixture(driver);
  const { db, store, agentId } = fixture;
  const feedbackThread = randomUUID();
  let hasFeedbackThread = false;
  const owner = async () =>
    (
      await db
        ?.select({ timezone: agents.timezone, weeklyReconnect: agents.weeklyReconnect })
        .from(agents)
        .where(eq(agents.id, agentId))
    )?.[0];
  const previous = await owner();
  async function write(values: {
    timezone?: string;
    weeklyReconnect: WeeklyReconnectState | null;
  }) {
    if (db) await db.update(agents).set(values).where(eq(agents.id, agentId));
    if (store) await store.doc('agents', agentId).update(values);
  }
  async function writeCalendar(value: GoogleCalendarConnectionState | null) {
    const { household, ...connection } = value ?? { household: undefined, connection: null };
    const settings =
      household && connection.connection
        ? {
            ...household,
            connectionId: connection.connection.id,
          }
        : null;
    if (db) {
      if (!value) {
        await db
          .delete(googleHouseholdCalendarChoices)
          .where(eq(googleHouseholdCalendarChoices.agentId, agentId));
        await db
          .delete(googleCalendarConnections)
          .where(eq(googleCalendarConnections.agentId, agentId));
      } else {
        await db
          .insert(googleCalendarConnections)
          .values({ agentId, state: connection })
          .onConflictDoUpdate({
            target: googleCalendarConnections.agentId,
            set: { state: connection },
          });
        if (settings)
          await db
            .insert(googleHouseholdCalendarChoices)
            .values({ agentId, settings })
            .onConflictDoUpdate({
              target: googleHouseholdCalendarChoices.agentId,
              set: { settings },
            });
      }
    }
    if (store) {
      const ref = store.doc('googleCalendarConnections', agentId);
      if (value) await ref.set({ agentId, state: connection });
      else await ref.delete();
      const choiceRef = store.doc('googleHouseholdCalendarChoices', agentId);
      if (settings) await choiceRef.set({ agentId, settings });
      else await choiceRef.delete();
    }
  }
  return {
    agentId,
    installationId: fixture.installationId,
    people: fixture.people,
    admitMail: fixture.admitMail,
    async admitFeedbackMail(person: (typeof fixture.people)[number], received: Date) {
      if (!store) throw new Error('Missing Firestore fixture');
      if (!hasFeedbackThread) {
        const thread = { id: feedbackThread, agentId, channel: 'email', trust: 'known' };
        await store.doc('conversations', feedbackThread).set(thread);
        hasFeedbackThread = true;
      }
      const messageId = randomUUID();
      const channelMessageId = `fake-mail:${randomUUID()}`;
      const admission = await fixture.admitMail(person, received, {
        admittedSourceId: messageId,
        channelMessageId,
        conversationId: feedbackThread,
      });
      const message = {
        id: messageId,
        conversationId: feedbackThread,
        channelMessageId,
        role: 'user',
        origin: 'known_contact',
        createdAt: received,
        hiddenAt: null,
      };
      await store.doc('messages', messageId).set(message);
      return {
        admission,
        messageId,
        channelMessageId,
        async changeSource(state: 'hidden' | 'mismatch' | 'visible' | 'missing') {
          if (state === 'missing') {
            await store.doc('messages', messageId).delete();
            return;
          }
          const patch = {
            hiddenAt: state === 'hidden' ? new Date() : null,
            channelMessageId: state === 'mismatch' ? `fake-mail:${randomUUID()}` : channelMessageId,
          };
          await store.doc('messages', messageId).update(patch);
        },
      };
    },
    updateEmails: fixture.updateEmails,
    async renamePerson(personId: string, name: string) {
      if (db) await db.update(contacts).set({ name }).where(eq(contacts.id, personId));
      if (store) await store.doc('contacts', personId).update({ name });
    },
    write,
    async importField(input: ContactFieldImport) {
      if (store)
        return new FirestoreProfilePeopleCommandRepository(store, agentId).importContactField(
          input,
        );
      if (db) return postgresContactFieldImport(db, agentId, input);
      throw new Error('Missing disposable People store');
    },
    async contact(personId: string) {
      if (store)
        return new FirestoreProfilePeopleReadRepository(store, agentId).getContact(personId);
      if (db) return createPostgresProfilePeopleReadRepository(db, agentId).getContact(personId);
      throw new Error('Missing disposable People store');
    },
    async setPhones(personId: string, phones: string[]) {
      if (store) await store.doc('contacts', personId).update({ phones });
      if (db) await db.update(contacts).set({ phones }).where(eq(contacts.id, personId));
    },
    writeCalendar,
    async persisted() {
      const value = store
        ? (await store.doc('agents', agentId).get()).get('weeklyReconnect')
        : (await owner())?.weeklyReconnect;
      return readWeeklyReconnectState(value);
    },
    async reopen<T>(run: (repository: WeeklyReconnectRepository) => Promise<T>): Promise<T> {
      if (store) {
        const reopened = createInstallationStore({
          projectId: 'demo-assistant-test',
          installationId: fixture.installationId,
        });
        try {
          return await run(createFirestoreRelationshipCadenceRepository(reopened, agentId, true));
        } finally {
          await reopened.db.terminate();
        }
      }
      const url = process.env.DATABASE_URL;
      if (!url) throw new Error('Missing disposable database URL');
      const reopened = createDb(url);
      try {
        return await run(createPostgresRelationshipCadenceRepository(reopened, agentId, true));
      } finally {
        await reopened.$client.end();
      }
    },
    async activity() {
      return store
        ? Promise.all(
            (['tasks', 'messages', 'notificationOutbox', 'outbox'] as const).map(
              async (name) => (await store.collection(name).get()).size,
            ),
          )
        : Promise.all([db?.$count(tasks), db?.$count(messages), db?.$count(notificationOutbox)]);
    },
    async dispose() {
      try {
        if (previous) await write(previous);
      } finally {
        await fixture.dispose();
      }
    },
  };
}
