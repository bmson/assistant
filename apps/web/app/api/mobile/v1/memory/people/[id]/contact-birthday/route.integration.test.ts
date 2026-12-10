import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { createInstallationStore } from '@assistant/firestore';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleFamilyOccasionReview } from '@/lib/family-occasions-server';
import { getDb } from '@/lib/server';
import { PATCH } from '../../../occasions/[id]/route.js';
import { GET, POST } from './route.js';

const auth = vi.hoisted(() => vi.fn());
vi.mock('@/auth', () => ({ isAuthed: auth }));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: auth,
  mobileJson: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  mobileUnauthorized: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
}));

const localEmulator = /^(?:127\.0\.0\.1|localhost):\d+$/.test(
  process.env.FIRESTORE_EMULATOR_HOST ?? '',
);
const runFirestore = localEmulator ? describe : describe.skip;

function fixtures() {
  return {
    left: randomUUID(),
    right: randomUUID(),
    ambiguous: randomUUID(),
    changed: randomUUID(),
    beforeC5: randomUUID(),
    afterC5: randomUUID(),
    raceC5: randomUUID(),
  };
}

const path = (id: string) => `/api/mobile/v1/memory/people/${id}/contact-birthday`;
const url = (id: string) => `http://localhost${path(id)}`;
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const post = (id: string, body: Record<string, unknown>) =>
  POST(new Request(url(id), { method: 'POST', body: JSON.stringify(body) }), ctx(id));
const read = (id: string, operationId: string) =>
  GET(new Request(`${url(id)}?operationId=${operationId}`), ctx(id));

async function exercise(
  { left, right, ambiguous, changed }: ReturnType<typeof fixtures>,
  readRows: (id: string) => Promise<unknown[]>,
) {
  const operationId = randomUUID();
  const first = { operationId, month: 2, day: 29, year: null };
  const second = { ...first, operationId: randomUUID(), month: 5, day: 12, year: 1986 };
  auth.mockResolvedValue(false);
  expect((await post(left, first)).status).toBe(401);
  expect((await read(left, operationId)).status).toBe(401);
  auth.mockResolvedValue(true);
  expect((await post(left, { ...first, sourceName: 'Sam Vale' })).status).toBe(400);
  expect((await post(left, { ...first, year: 1800 })).status).toBe(400);
  expect((await post(left, { ...first, day: 30 })).status).toBe(400);
  expect(await readRows(left)).toEqual([]);
  expect(await (await read(left, operationId)).json()).toEqual({ outcome: 'unconfirmed' });

  // Two concurrent imports of the same date, with different operation IDs, converge.
  const writes = await Promise.all([
    post(left, first),
    post(left, { ...first, operationId: randomUUID() }),
  ]);
  const results = await Promise.all(writes.map((response) => response.json()));
  expect(results.map((result) => result.outcome).sort()).toEqual(['already_saved', 'saved']);
  const winner = results.find((result) => result.outcome === 'saved').birthday;
  expect(winner).toEqual({
    id: expect.any(String),
    contactId: left,
    month: 2,
    day: 29,
    year: null,
  });
  expect(await (await read(left, winner.id)).json()).toEqual({
    outcome: 'saved',
    birthday: winner,
  });
  expect(await (await read(right, winner.id)).json()).toEqual({ outcome: 'unconfirmed' });
  expect(await (await post(left, { ...first, operationId: winner.id })).json()).toEqual({
    outcome: 'saved',
    birthday: winner,
  });
  expect(await (await post(left, second)).json()).toEqual({ outcome: 'review_required' });
  expect(await (await post(right, second)).json()).toMatchObject({
    outcome: 'saved',
    birthday: { contactId: right, year: 1986 },
  });
  expect(
    await (await post(right, { ...second, operationId: randomUUID(), year: null })).json(),
  ).toMatchObject({ outcome: 'already_saved', birthday: { contactId: right, year: 1986 } });
  expect(
    await (await post(right, { ...second, operationId: randomUUID(), year: 1987 })).json(),
  ).toEqual({ outcome: 'review_required' });
  expect(await (await post(ambiguous, first)).json()).toEqual({ outcome: 'review_required' });
  expect(await (await post(changed, first)).json()).toEqual({ outcome: 'review_required' });
  expect(await (await post(randomUUID(), first)).json()).toEqual({ outcome: 'not_found' });
  expect(await readRows(left)).toEqual([
    expect.objectContaining({
      contactId: left,
      kind: 'birthday',
      year: null,
      ownerConfirmed: true,
      source: 'iphone_contacts',
    }),
  ]);
  expect(await readRows(right)).toEqual([
    expect.objectContaining({ contactId: right, year: 1986 }),
  ]);
  expect(await readRows(ambiguous)).toHaveLength(2);
  expect(await readRows(changed)).toEqual([expect.objectContaining({ month: 8, day: 23 })]);
  const correction = await PATCH(
    new Request(`http://localhost/api/mobile/v1/memory/occasions/${winner.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        kind: 'birthday',
        month: '3',
        day: '1',
        year: '',
        label: '',
        leadDays: '7',
        notes: '',
      }),
    }),
    ctx(winner.id),
  );
  expect(correction.status).toBe(200);
  expect(await (await post(left, { ...first, operationId: randomUUID() })).json()).toEqual({
    outcome: 'review_required',
  });
  expect(await readRows(left)).toEqual([
    expect.objectContaining({
      id: winner.id,
      contactId: left,
      month: 3,
      day: 1,
      year: null,
    }),
  ]);
}

type Fixtures = ReturnType<typeof fixtures>;

function familyRequest(body: Record<string, unknown>) {
  return handleFamilyOccasionReview(
    new Request('http://localhost/api/people/family-occasions', {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

async function familyRevision(contactId: string): Promise<string> {
  const response = await familyRequest({ action: 'review' });
  expect(response.status).toBe(200);
  const { review } = (await response.json()) as {
    review: { rows: Array<{ person: { id: string }; expected: string }> };
  };
  const reviewed = review.rows.find((row) => row.person.id === contactId);
  if (!reviewed) throw new Error('Synthetic person missing from family date review');
  return reviewed.expected;
}

function confirmFamilyDate(contactId: string, expected: string, day: number) {
  return familyRequest({
    action: 'confirm',
    contactId,
    kind: 'birthday',
    month: '6',
    day: String(day),
    deceased: false,
    expected,
  });
}

async function exerciseFamilyReview(
  { beforeC5, afterC5, raceC5 }: Fixtures,
  readRows: (id: string) => Promise<unknown[]>,
) {
  const date = { month: 6, day: 14, year: 1990 };
  const initial = { operationId: randomUUID(), ...date };
  expect(await (await post(beforeC5, initial)).json()).toMatchObject({ outcome: 'saved' });
  expect((await confirmFamilyDate(beforeC5, await familyRevision(beforeC5), 14)).status).toBe(200);
  expect(await (await read(beforeC5, initial.operationId)).json()).toEqual({
    outcome: 'unconfirmed',
  });
  expect(
    await (await post(beforeC5, { ...date, operationId: randomUUID(), year: null })).json(),
  ).toMatchObject({ outcome: 'already_saved', birthday: { contactId: beforeC5, year: 1990 } });
  expect(await readRows(beforeC5)).toEqual([
    expect.objectContaining({
      id: initial.operationId,
      contactId: beforeC5,
      day: 14,
      year: 1990,
      recurrence: 'annual',
      ownerConfirmed: true,
      source: 'family-occasion-review',
    }),
  ]);

  expect((await confirmFamilyDate(afterC5, await familyRevision(afterC5), 14)).status).toBe(200);
  expect(
    await (await post(afterC5, { ...date, year: null, operationId: randomUUID() })).json(),
  ).toMatchObject({ outcome: 'already_saved', birthday: { contactId: afterC5, year: null } });
  for (const input of [date, { ...date, day: 15, year: null }]) {
    expect(await (await post(afterC5, { ...input, operationId: randomUUID() })).json()).toEqual({
      outcome: 'review_required',
    });
  }
  expect(await readRows(afterC5)).toEqual([
    expect.objectContaining({
      contactId: afterC5,
      day: 14,
      year: null,
      recurrence: 'annual',
      ownerConfirmed: true,
      source: 'family-occasion-review',
    }),
  ]);

  const expected = await familyRevision(raceC5);
  const [imported, confirmed] = await Promise.all([
    post(raceC5, { ...date, operationId: randomUUID() }),
    confirmFamilyDate(raceC5, expected, 15),
  ]);
  const { outcome } = await imported.json();
  if (confirmed.status === 200) expect(outcome).toBe('review_required');
  else {
    expect(confirmed.status).toBe(409);
    expect(outcome).toBe('saved');
  }
  expect(await readRows(raceC5)).toEqual([
    expect.objectContaining({
      contactId: raceC5,
      day: confirmed.ok ? 15 : 14,
      recurrence: 'annual',
      ownerConfirmed: true,
    }),
  ]);
}

const stubBirthdays = (agentId: string, { ambiguous, changed }: ReturnType<typeof fixtures>) =>
  [
    { contactId: ambiguous, month: 2, day: 29 },
    { contactId: ambiguous, month: 3, day: 9 },
    { contactId: changed, month: 8, day: 23 },
  ].map((row) => ({
    ...row,
    id: randomUUID(),
    agentId,
    kind: 'birthday',
    label: '',
    notes: '',
    year: null,
    leadDays: 7,
    recurrence: 'annual',
    ownerConfirmed: true,
    quarantined: false,
    originTrust: 'owner',
    source: 'profile',
  }));

beforeEach(() => {
  vi.stubEnv('AUTH_URL', 'http://localhost');
  vi.stubEnv('LLM_PROVIDER', 'vertex');
  vi.stubEnv('ASSISTANT_MODULES', 'minimal');
  vi.stubEnv('QUEUE_DRIVER', 'local');
  vi.stubEnv('CANARY_ENABLED', 'false');
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTest();
  auth.mockReset();
});

describe('PostgreSQL Contacts birthday route', () => {
  it('saves for the exact person, reads the same operation, and leaves conflicts intact', async () => {
    vi.stubEnv('PERSISTENCE_DRIVER', 'postgres');
    resetConfigForTest();
    const fixtureDb = getDb().$client;
    const [agent] = await fixtureDb<
      { id: string }[]
    >`select id from agents order by created_at, id limit 1`;
    if (!agent) throw new Error('Missing disposable test owner');
    const people = fixtures();
    try {
      for (const id of Object.values(people)) {
        await fixtureDb`insert into contacts (id, name, trust, relationship) values (${id}, 'Sam Vale', 'known', 'sister')`;
      }
      for (const row of stubBirthdays(agent.id, people)) {
        await fixtureDb`insert into occasions
          (id, agent_id, contact_id, kind, month, day, owner_confirmed, source)
          values (${row.id}, ${agent.id}, ${row.contactId}, 'birthday', ${row.month}, ${row.day}, true, 'profile')`;
      }
      const readRows = async (id: string) =>
        Array.from(
          await fixtureDb`
        select id, contact_id as "contactId", kind, month, day, year, recurrence, owner_confirmed as "ownerConfirmed", source
        from occasions where contact_id = ${id}
      `,
        );
      await exercise(people, readRows);
      await exerciseFamilyReview(people, readRows);
    } finally {
      for (const id of Object.values(people)) {
        await fixtureDb`delete from occasions where contact_id = ${id}`;
        await fixtureDb`delete from contacts where id = ${id}`;
      }
    }
  });
});

runFirestore('Firestore Contacts birthday route', () => {
  it('saves for the exact person, reads the same operation, and leaves conflicts intact', async () => {
    const agentId = randomUUID();
    const installationId = `b4-contacts-${randomUUID()}`;
    const store = createInstallationStore({ projectId: 'demo-assistant-test', installationId });
    const people = fixtures();
    vi.stubEnv('PERSISTENCE_DRIVER', 'firestore');
    vi.stubEnv('GCP_PROJECT', 'demo-assistant-test');
    vi.stubEnv('ASSISTANT_WORKSPACE_ID', installationId);
    vi.stubEnv('FIRESTORE_AGENT_ID', agentId);
    vi.stubEnv(
      'FIRESTORE_EMBEDDING_SPACE',
      '{"provider":"vertex","model":"example-embedding","dimensions":768,"revision":"fixture-v1"}',
    );
    resetConfigForTest();
    try {
      const { proxy } = await import('../../../../../../../../proxy.js');
      for (const method of ['GET', 'POST', 'PATCH']) {
        expect(proxy(new NextRequest(url(people.left), { method })).status).toBe(
          method === 'PATCH' ? 503 : 200,
        );
      }
      expect(proxy(new NextRequest(url('invalid'))).status).toBe(503);
      await store.doc('agents', agentId).set({ id: agentId, name: 'Assistant' });
      for (const id of Object.values(people)) {
        await store.doc('contacts', id).set({
          id,
          name: 'Sam Vale',
          trust: 'known',
          relationship: 'sister',
          aliases: [],
          emails: [],
          phones: [],
        });
      }
      for (const row of stubBirthdays(agentId, people))
        await store.doc('occasions', row.id).set(row);
      const readRows = async (id: string) => {
        const rows = await store.collection('occasions').where('contactId', '==', id).get();
        return rows.docs.map((doc) => doc.data());
      };
      await exercise(people, readRows);
      await exerciseFamilyReview(people, readRows);
      const marker = await store
        .collection('occasionDateKeys')
        .where('contactId', '==', people.right)
        .get();
      expect(marker.size).toBe(1);
      expect(marker.docs[0]?.data()).not.toHaveProperty('notes');
    } finally {
      await store.db.recursiveDelete(store.root);
      await store.db.terminate();
    }
  }, 30_000);
});
