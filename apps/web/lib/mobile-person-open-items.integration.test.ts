import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/mobile/v1/memory/commitments/route';
import { getDb, getFirestoreInstallationStore } from './server';

vi.mock('@/auth', () => ({ isAuthed: async () => false }));

describe.each(['postgres', 'firestore'] as const)('saved person open items on %s', (driver) => {
  const enabled =
    driver === 'postgres'
      ? !!process.env.ASSISTANT_TEST_TARGET_TOKEN
      : /^(?:127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');
  afterEach(() => {
    vi.unstubAllEnvs();
    resetConfigForTest();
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
        sourceMessageId: source.id,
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
      const rows = [first, second, closed].map((row) => ({ ...row, contentHash: row.id }));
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
        items: { id: string; title: string }[],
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
        expect(
          result.commitments.map(({ id, title }: { id: string; title: string }) => ({ id, title })),
        ).toEqual(items.map(({ id, title }) => ({ id, title })));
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
        await expectItems(sibling, [first]);
        await expectItems(cousin, [second]);
        const normal = await GET(
          new Request(url, { headers: { authorization: `Bearer ${token}` } }),
        );
        expect((await normal.json()).commitments).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: first.id, personContactId: sibling.id }),
            expect.objectContaining({ id: second.id, personContactId: cousin.id }),
          ]),
        );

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
        if (store) {
          await store.db.recursiveDelete(store.root);
          await store.db.terminate();
        }
      }
    },
    30_000,
  );
});
