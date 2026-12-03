import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { buildReconnectBatch } from '@assistant/persistence';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/mobile/v1/memory/commitments/route';
import { cadenceFixtureMailbox } from '../../../packages/tools/test-fixtures/c8-relationship-cadence.js';
import { createWeeklyReconnectFixture } from '../../../packages/tools/test-fixtures/d10-weekly-reconnect.js';
import { getDb, getFirestoreInstallationStore, getRelationshipCadence } from './server';

vi.mock('@/auth', () => ({ isAuthed: async () => false }));

describe.each(['postgres', 'firestore'] as const)('saved person open items on %s', (driver) => {
  const enabled =
    driver === 'postgres'
      ? !!process.env.ASSISTANT_TEST_TARGET_TOKEN
      : /^(?:127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');
  afterEach(async () => {
    const cache = globalThis as typeof globalThis & {
      __assistantFirestoreStore?: ReturnType<typeof getFirestoreInstallationStore>;
    };
    const store = cache.__assistantFirestoreStore;
    delete cache.__assistantFirestoreStore;
    vi.unstubAllEnvs();
    resetConfigForTest();
    if (store) await store.db.terminate();
  });

  it.skipIf(!enabled)(
    'reads only eligible commitments linked to the selected People ID',
    async () => {
      const token = 'synthetic-person-open-items-bearer';
      const fixtureOwner = randomUUID();
      vi.stubEnv('MOBILE_API_TOKEN', token);
      vi.stubEnv('PERSISTENCE_DRIVER', driver);
      vi.stubEnv('FIRESTORE_AGENT_ID', fixtureOwner);
      vi.stubEnv('GCP_PROJECT', 'demo-assistant-test');
      vi.stubEnv('ASSISTANT_WORKSPACE_ID', `e7-open-items-${fixtureOwner}`);
      vi.stubEnv('FIRESTORE_DATABASE_ID', '(default)');
      vi.stubEnv(
        'FIRESTORE_EMBEDDING_SPACE',
        '{"provider":"openai","model":"text-embedding-3-small","dimensions":1536,"revision":"1"}',
      );
      vi.stubEnv('QUEUE_DRIVER', 'local');
      vi.stubEnv('CANARY_ENABLED', 'false');
      vi.stubEnv('RESTORE_REHEARSAL', 'false');
      resetConfigForTest();

      const {
        agents,
        assertPostgresInstallationOwner,
        commitments,
        contacts,
        conversations,
        messages,
      } = await import('@assistant/db');
      const { eq, inArray } = await import('drizzle-orm');
      const db = driver === 'postgres' ? getDb() : null;
      const store = driver === 'firestore' ? getFirestoreInstallationStore() : null;
      const ownerId = db ? await assertPostgresInstallationOwner(db) : fixtureOwner;
      const people = [
        { id: randomUUID(), name: 'Alex Rivera', relationship: 'Sibling', trust: 'known' },
        { id: randomUUID(), name: 'Alex Rivera', relationship: 'Cousin', trust: 'known' },
      ] as const;
      const [sibling, cousin] = people;
      const otherOwner = randomUUID();
      const conversation = { id: randomUUID(), agentId: ownerId, channel: 'chat', metadata: {} };
      const source = {
        id: randomUUID(),
        conversationId: conversation.id,
        role: 'user',
        origin: 'web',
      };
      const now = new Date();
      const base = {
        agentId: ownerId,
        conversationId: conversation.id,
        kind: 'promise',
        details: '',
        nextAction: '',
        status: 'open',
        dueAt: null,
        resolvedAt: null,
        sourceMessageId: null,
        updatedAt: now,
      };
      const first = { ...base, id: randomUUID(), title: 'Return the library guide to Alex' };
      const second = {
        ...base,
        id: randomUUID(),
        title: 'Send the museum itinerary',
        kind: 'waiting_on',
        sourceMessageId: source.id,
      };
      const decision = {
        ...base,
        id: randomUUID(),
        title: 'Keep the Saturday booking',
        kind: 'decision',
      };
      const question = {
        ...base,
        id: randomUUID(),
        title: 'Confirm the station with Alex',
        kind: 'question',
      };
      const closed = {
        ...base,
        id: randomUUID(),
        title: 'Closed',
        status: 'resolved',
        resolvedAt: now,
        personContactId: sibling.id,
      };
      const foreign = {
        ...base,
        id: randomUUID(),
        title: 'Different owner',
        agentId: otherOwner,
        personContactId: sibling.id,
      };
      const rows = [first, second, decision, question, closed].map((row) => ({
        ...row,
        contentHash: row.id,
      }));
      const url = 'https://example.test/api/mobile/v1/memory/commitments';
      const read = (personId: string, credential = token) =>
        GET(
          new Request(`${url}?personId=${personId}`, {
            headers: { authorization: `Bearer ${credential}` },
          }),
        );
      const change = (id: string, personId: string | null, previous?: string, credential = token) =>
        POST(
          new Request(url, {
            method: 'POST',
            headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
            body: JSON.stringify({
              action: personId === null ? 'unlink-person' : 'link-person',
              id,
              personId,
              expectedPersonId: previous,
            }),
          }),
        );
      const expectItems = async (
        person: (typeof people)[number],
        items: { id: string; title: string; kind: string }[],
      ) => {
        const response = await read(person.id);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toContain('no-store');
        const result = await response.json();
        expect(result).toMatchObject({
          personId: person.id,
          name: person.name,
          relationship: person.relationship,
          hasMore: false,
        });
        expect(result.commitments).toHaveLength(items.length);
        expect(result.commitments).toEqual(
          expect.arrayContaining(
            items.map(({ id, title, kind }) => expect.objectContaining({ id, title, kind })),
          ),
        );
      };
      try {
        if (db) {
          await db.insert(contacts).values([...people]);
          await db.insert(conversations).values(conversation);
          await db.insert(messages).values(source);
          await db.insert(commitments).values(rows);
        }
        if (store) {
          await store.doc('agents', ownerId).set({ id: ownerId });
          for (const person of people) await store.doc('contacts', person.id).set(person);
          await store.doc('conversations', conversation.id).set(conversation);
          await store.doc('messages', source.id).set(source);
          for (const row of [...rows, { ...foreign, contentHash: foreign.id }])
            await store.doc('commitments', row.id).set(row);
          const foreignContact = {
            id: randomUUID(),
            name: 'Alex Rivera',
            agentId: otherOwner,
            trust: 'known',
          };
          await store.doc('contacts', foreignContact.id).set(foreignContact);
          expect((await read(foreignContact.id)).status).toBe(404);
          expect((await change(first.id, foreignContact.id)).status).toBe(409);
          expect((await change(foreign.id, cousin.id, sibling.id)).status).toBe(409);
        }
        await expectItems(sibling, []);
        await expectItems(cousin, []);
        expect((await read(randomUUID())).status).toBe(404);
        expect((await change(first.id, randomUUID())).status).toBe(409);
        expect((await change(closed.id, cousin.id, sibling.id)).status).toBe(409);
        expect((await change(first.id, sibling.id, undefined, 'wrong-token')).status).toBe(401);
        expect((await change(first.id, sibling.id)).status).toBe(200);
        expect((await change(second.id, cousin.id)).status).toBe(200);
        expect((await change(first.id, cousin.id)).status).toBe(409);
        expect((await change(decision.id, sibling.id)).status).toBe(200);
        expect((await change(question.id, cousin.id)).status).toBe(200);
        await expectItems(sibling, [first, decision]);
        await expectItems(cousin, [second, question]);
        const older = Array.from({ length: 29 }, (_, index) => {
          const id = randomUUID();
          return {
            ...base,
            id,
            title: `Synthetic earlier commitment ${index}`,
            contentHash: id,
            personContactId: sibling.id,
            updatedAt: new Date(+now - (index + 1) * 60_000),
          };
        });
        if (db) await db.insert(commitments).values(older);
        if (store) {
          const batch = store.db.batch();
          for (const row of older) batch.set(store.doc('commitments', row.id), row);
          await batch.commit();
        }
        const limited = await read(sibling.id);
        expect(limited.status).toBe(200);
        const page = await limited.json();
        expect(page.hasMore).toBe(true);
        expect(page.commitments).toHaveLength(30);
        expect(page.commitments).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: first.id }),
            expect.objectContaining({ id: decision.id }),
          ]),
        );
        if (db)
          await db.delete(commitments).where(
            inArray(
              commitments.id,
              older.map(({ id }) => id),
            ),
          );
        if (store) {
          const batch = store.db.batch();
          for (const row of older) batch.delete(store.doc('commitments', row.id));
          await batch.commit();
        }
        const normal = await GET(
          new Request(url, { headers: { authorization: `Bearer ${token}` } }),
        );
        expect((await normal.json()).commitments).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: first.id, personContactId: sibling.id }),
            expect.objectContaining({ id: second.id, personContactId: cousin.id }),
          ]),
        );

        expect((await change(decision.id, null, sibling.id)).status).toBe(200);
        expect((await change(question.id, null, cousin.id)).status).toBe(200);
        expect((await change(first.id, cousin.id, sibling.id)).status).toBe(200);
        await expectItems(sibling, []);
        const reassigned = await read(cousin.id);
        expect(reassigned.status).toBe(200);
        expect((await reassigned.json()).commitments).toHaveLength(2);
        expect((await change(first.id, null, cousin.id)).status).toBe(200);
        expect((await change(first.id, null, cousin.id)).status).toBe(200);
        await expectItems(cousin, [second]);

        if (db) {
          await db.insert(agents).values({
            id: otherOwner,
            name: 'Synthetic second owner',
            email: 'second-owner@example.test',
            workspacePrefix: 'synthetic-second-owner',
          });
        }
        if (store) await store.doc('agents', otherOwner).set({ id: otherOwner });
        expect((await read(cousin.id)).status).toBe(503);
        if (db) await db.delete(agents).where(eq(agents.id, otherOwner));
        if (store) await store.doc('agents', otherOwner).delete();
        await expectItems(cousin, [second]);
        if (db) await db.update(messages).set({ hiddenAt: now }).where(eq(messages.id, source.id));
        if (store) await store.doc('messages', source.id).update({ hiddenAt: now });
        expect((await change(second.id, sibling.id, cousin.id)).status).toBe(409);
        await expectItems(cousin, []);
        if (db) await db.delete(contacts).where(eq(contacts.id, cousin.id));
        if (store) await store.doc('contacts', cousin.id).delete();
        expect((await read(cousin.id)).status).toBe(404);
        vi.stubEnv('MOBILE_API_TOKEN', 'replacement-synthetic-token');
        resetConfigForTest();
        expect((await read(sibling.id)).status).toBe(401);
      } finally {
        if (db) {
          await db.delete(agents).where(eq(agents.id, otherOwner));
          await db.delete(commitments).where(eq(commitments.conversationId, conversation.id));
          await db.delete(messages).where(eq(messages.id, source.id));
          await db.delete(conversations).where(eq(conversations.id, conversation.id));
          await db.delete(contacts).where(
            inArray(
              contacts.id,
              people.map((person) => person.id),
            ),
          );
        }
        if (store) await store.db.recursiveDelete(store.root);
      }
    },
    30_000,
  );

  it.skipIf(!enabled)(
    'reopens actionable reconnects for exact People IDs and drops withdrawn or expired evidence',
    async () => {
      const fixture = await createWeeklyReconnectFixture(driver);
      const token = 'synthetic-person-reconnect-bearer';
      const [sibling, cousin, empty] = fixture.people;
      if (!sibling || !cousin || !empty) throw new Error('Missing synthetic people');
      const day = 86_400_000;
      const sunday = Date.parse('2026-03-08T17:00:00Z');
      const url = 'https://example.test/api/mobile/v1/memory/commitments';
      const read = (personId: string, credential = token) =>
        GET(
          new Request(`${url}?personId=${personId}`, {
            headers: { authorization: `Bearer ${credential}` },
          }),
        );
      const expectReconnect = async (personId: string, everyDays: number | null) => {
        const response = await read(personId);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toContain('no-store');
        const result = await response.json();
        expect(result).toMatchObject({ personId, commitments: [], hasMore: false });
        expect(result.reconnect).toEqual({
          state: 'available',
          suggestion: everyDays === null ? null : { reconnectEveryDays: everyDays },
        });
        return result;
      };
      try {
        for (const [key, value] of Object.entries({
          MOBILE_API_TOKEN: token,
          PERSISTENCE_DRIVER: driver,
          AUTH_URL: 'http://localhost:3000',
          ASSISTANT_MODULES: 'google',
          EMAIL_INGEST_MODE: 'direct',
          ASSISTANT_WORKSPACE_ID: fixture.installationId,
          QUEUE_DRIVER: 'local',
          CANARY_ENABLED: 'false',
          RESTORE_REHEARSAL: 'false',
          ...(driver === 'firestore'
            ? {
                GCP_PROJECT: 'demo-assistant-test',
                FIRESTORE_DATABASE_ID: '(default)',
                FIRESTORE_AGENT_ID: fixture.agentId,
                FIRESTORE_EMBEDDING_SPACE:
                  '{"provider":"openai","model":"text-embedding-3-small","dimensions":1536,"revision":"1"}',
              }
            : {}),
        }))
          vi.stubEnv(key, value);
        resetConfigForTest();
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(sunday - day);
        await fixture.write({ timezone: 'America/Los_Angeles', weeklyReconnect: null });
        await fixture.renamePerson(sibling.id, 'Alex Rivera');
        await fixture.renamePerson(cousin.id, 'Alex Rivera');

        await expectReconnect(sibling.id, null);
        const repository = await getRelationshipCadence(fixture.agentId);
        expect(
          (
            await repository.updateWeekly(
              { kind: 'consent', enabled: true, version: 0 },
              new Date(),
            )
          ).ok,
        ).toBe(true);
        for (const [person, interval] of [
          [sibling, 20],
          [cousin, 30],
        ] as const) {
          expect(
            await repository.savePreference(
              person.id,
              {
                mailbox: cadenceFixtureMailbox,
                sender: person.emails[0] as string,
                closenessTier: 'close',
                reconnectEveryDays: interval,
              },
              null,
            ),
          ).toBe(true);
          await fixture.admitMail(person, new Date(sunday - 60 * day));
        }
        vi.setSystemTime(sunday);
        const state = await fixture.persisted();
        const batch = buildReconnectBatch(
          state,
          await repository.read(new Date()),
          'synthetic-reconnect-batch',
        );
        expect(batch.suggestions.map(({ personId }) => personId)).toEqual(
          expect.arrayContaining([sibling.id, cousin.id]),
        );
        await fixture.write({ weeklyReconnect: { ...state, batch } });

        expect((await read(sibling.id, 'wrong-token')).status).toBe(401);
        expect((await expectReconnect(sibling.id, 20)).name).toBe('Alex Rivera');
        expect((await expectReconnect(cousin.id, 30)).name).toBe('Alex Rivera');
        await expectReconnect(empty.id, null);
        vi.stubEnv('EMAIL_INGEST_MODE', 'forwarded');
        resetConfigForTest();
        const unavailable = await read(cousin.id);
        expect(unavailable.status).toBe(200);
        expect(await unavailable.json()).toMatchObject({
          personId: cousin.id,
          commitments: [],
          reconnect: { state: 'unavailable' },
        });
        vi.stubEnv('EMAIL_INGEST_MODE', 'direct');
        resetConfigForTest();

        const cousinSuggestion = batch.suggestions.find(({ personId }) => personId === cousin.id);
        if (!cousinSuggestion) throw new Error('Missing saved cousin suggestion');
        expect(
          (
            await repository.updateWeekly(
              {
                kind: 'decision',
                week: batch.week,
                personId: cousin.id,
                version: cousinSuggestion.version,
                decision: 'snoozed',
              },
              new Date(),
            )
          ).ok,
        ).toBe(true);
        await expectReconnect(cousin.id, null);

        await fixture.updateEmails(sibling.id, []);
        await expectReconnect(sibling.id, null);
        vi.setSystemTime(sunday + day);
        await expectReconnect(cousin.id, 30);
        vi.setSystemTime(sunday + 7 * day);
        await expectReconnect(cousin.id, null);

        vi.setSystemTime(sunday + day);
        expect(
          (
            await repository.updateWeekly(
              { kind: 'consent', enabled: false, version: 1 },
              new Date(),
            )
          ).ok,
        ).toBe(true);
        await expectReconnect(cousin.id, null);
      } finally {
        vi.useRealTimers();
        await fixture.dispose();
      }
    },
    60_000,
  );
});
