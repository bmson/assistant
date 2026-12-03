import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/mobile/v1/memory/people/[id]/route';
import { getDb, getFirestoreInstallationStore } from './server';

vi.mock('@/auth', () => ({ isAuthed: async () => false }));

describe.each(['postgres', 'firestore'] as const)('saved person occasions on %s', (driver) => {
  const enabled =
    driver === 'postgres'
      ? !!process.env.ASSISTANT_TEST_TARGET_TOKEN
      : /^(?:127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');
  afterEach(() => {
    vi.unstubAllEnvs();
    resetConfigForTest();
  });

  it.skipIf(!enabled)(
    'reopens saved dates for the signed-in selection and drops withdrawn dates',
    async () => {
      const token = 'synthetic-person-occasions-bearer';
      const fixtureOwner = randomUUID();
      vi.stubEnv('MOBILE_API_TOKEN', token);
      vi.stubEnv('PERSISTENCE_DRIVER', driver);
      vi.stubEnv('FIRESTORE_AGENT_ID', fixtureOwner);
      vi.stubEnv('GCP_PROJECT', 'demo-assistant-test');
      vi.stubEnv('ASSISTANT_WORKSPACE_ID', `e7-occasions-${fixtureOwner}`);
      vi.stubEnv('FIRESTORE_DATABASE_ID', '(default)');
      vi.stubEnv(
        'FIRESTORE_EMBEDDING_SPACE',
        '{"provider":"openai","model":"text-embedding-3-small","dimensions":1536,"revision":"1"}',
      );
      vi.stubEnv('QUEUE_DRIVER', 'local');
      vi.stubEnv('CANARY_ENABLED', 'false');
      vi.stubEnv('RESTORE_REHEARSAL', 'false');
      resetConfigForTest();

      const { assertPostgresInstallationOwner, contacts, occasions } = await import(
        '@assistant/db'
      );
      const { eq, inArray } = await import('drizzle-orm');
      const db = driver === 'postgres' ? getDb() : null;
      const store = driver === 'firestore' ? getFirestoreInstallationStore() : null;
      const ownerId = db ? await assertPostgresInstallationOwner(db) : fixtureOwner;
      const sibling = {
        id: randomUUID(),
        name: 'Alex Rivera',
        relationship: 'Sibling',
        trust: 'known',
      };
      const cousin = { ...sibling, id: randomUUID(), relationship: 'Cousin' };
      const rows = [
        {
          id: randomUUID(),
          label: 'Saved birthday',
          month: 2,
          day: 29,
          year: null,
          contactId: sibling.id,
        },
        {
          id: randomUUID(),
          label: 'Saved anniversary',
          month: 6,
          day: 7,
          year: 2021,
          contactId: sibling.id,
          kind: 'anniversary',
        },
        {
          id: randomUUID(),
          label: 'Cousin’s birthday',
          month: 4,
          day: 8,
          year: null,
          contactId: cousin.id,
        },
        {
          id: randomUUID(),
          label: 'Invalid date',
          month: 2,
          day: 31,
          year: null,
          contactId: sibling.id,
        },
        {
          id: randomUUID(),
          label: 'Unconfirmed guess',
          month: 1,
          day: 4,
          year: null,
          contactId: sibling.id,
          ownerConfirmed: false,
        },
        {
          id: randomUUID(),
          label: 'Suppressed birthday',
          month: 3,
          day: 4,
          year: null,
          contactId: sibling.id,
          deceased: true,
        },
      ].map((row) => ({
        agentId: ownerId,
        kind: 'birthday',
        recurrence: 'annual',
        originTrust: 'known',
        ownerConfirmed: true,
        quarantined: false,
        ...row,
      }));
      const request = (id: string, credential: string = token) =>
        GET(
          new Request(`https://example.test/api/mobile/v1/memory/people/${id}?view=occasions`, {
            headers: { authorization: `Bearer ${credential}` },
          }),
          { params: Promise.resolve({ id }) },
        );
      try {
        if (db) {
          await db.insert(contacts).values([sibling, cousin]);
          await db.insert(occasions).values(rows);
        }
        if (store) {
          for (const person of [sibling, cousin])
            await store.doc('contacts', person.id).set(person);
          for (const row of rows) await store.doc('occasions', row.id).set(row);
        }
        expect((await request(sibling.id, 'wrong-token')).status).toBe(401);
        const initial = await request(sibling.id);
        expect(initial.status).toBe(200);
        expect(initial.headers.get('cache-control')).toContain('no-store');
        expect(await initial.json()).toEqual({
          personId: sibling.id,
          name: sibling.name,
          relationship: sibling.relationship,
          occasions: [
            {
              id: rows[0]?.id,
              kind: 'birthday',
              label: 'Saved birthday',
              month: 2,
              day: 29,
              year: null,
            },
            {
              id: rows[1]?.id,
              kind: 'anniversary',
              label: 'Saved anniversary',
              month: 6,
              day: 7,
              year: 2021,
            },
          ],
        });
        expect(await (await request(cousin.id)).json()).toEqual({
          personId: cousin.id,
          name: cousin.name,
          relationship: cousin.relationship,
          occasions: [
            {
              id: rows[2]?.id,
              kind: 'birthday',
              label: 'Cousin’s birthday',
              month: 4,
              day: 8,
              year: null,
            },
          ],
        });

        const [birthday, anniversary] = rows;
        if (!birthday || !anniversary) throw new Error('Missing fixture dates');
        if (db) {
          await db.delete(occasions).where(eq(occasions.id, birthday.id));
          await db
            .update(occasions)
            .set({ quarantined: true })
            .where(eq(occasions.id, anniversary.id));
        }
        if (store) {
          await store.doc('occasions', birthday.id).delete();
          await store.doc('occasions', anniversary.id).update({ quarantined: true });
        }
        expect(await (await request(sibling.id)).json()).toEqual({
          personId: sibling.id,
          name: sibling.name,
          relationship: sibling.relationship,
          occasions: [],
        });
        vi.stubEnv('MOBILE_API_TOKEN', 'replacement-synthetic-bearer');
        resetConfigForTest();
        expect((await request(sibling.id)).status).toBe(401);
      } finally {
        if (db) {
          await db.delete(occasions).where(
            inArray(
              occasions.id,
              rows.map((row) => row.id),
            ),
          );
          await db.delete(contacts).where(inArray(contacts.id, [sibling.id, cousin.id]));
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
