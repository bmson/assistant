import { randomUUID } from 'node:crypto';
import { getPersonDossier, type PersonRelation } from '@assistant/application/people';
import { groupPersonRelationships } from '@assistant/application/people-relationship-review';
import { resetConfigForTest } from '@assistant/config';
import { createInstallationStore, rotateFirestoreOwnerEditorEpoch } from '@assistant/firestore';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getFirestorePersonDossier } from '@/lib/firestore-people';
import { assertPostgresInstallationOwner, getDb } from '@/lib/server';
import { GET as getCard } from '../../../people/[id]/route.js';
import { POST as postAnniversary, GET as reopenAnniversary } from './contact-anniversary/route.js';
import { POST as postRelationship } from './contact-relationship/route.js';
import { GET as getProfile } from './route.js';

const auth = vi.hoisted(() => ({ enabled: true, ownerId: '' }));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: async () => auth.enabled,
  authenticateMobileOwner: async () =>
    auth.enabled
      ? { ownerId: auth.ownerId, principal: { kind: 'configured_installation_bearer' } }
      : null,
  mobileJson: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  mobileUnauthorized: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
}));
vi.mock('@/lib/server', async (original) => {
  const real = await original<typeof import('@/lib/server')>();
  const embedding = {
    embeddingSpace: async () => ({
      provider: 'vertex',
      model: 'example-embedding',
      dimensions: 1536,
      revision: 'fixture-v1',
    }),
    embed: async (texts: string[]) => texts.map(() => [1, ...Array<number>(1535).fill(0)]),
  };
  return { ...real, getRouter: () => embedding, getFirestoreOwnerEditorEmbedding: () => embedding };
});

const context = (id: string) => ({ params: Promise.resolve({ id }) });
const memoryURL = (id: string) => `http://localhost/api/mobile/v1/memory/people/${id}`;
const send = (
  handler: typeof postRelationship,
  kind: string,
  id: string,
  body: Record<string, unknown>,
) =>
  handler(
    new Request(`${memoryURL(id)}/contact-${kind}`, { method: 'POST', body: JSON.stringify(body) }),
    context(id),
  );
const reopen = async (id: string, operationId: string) =>
  reopenAnniversary(
    new Request(`${memoryURL(id)}/contact-anniversary?operationId=${operationId}`),
    context(id),
  );
const profile = async (id: string) => {
  const response = await getProfile(new Request(memoryURL(id)), context(id));
  expect(response.status).toBe(200);
  return response.json();
};
const relations = async (id: string) => {
  const response = await getCard(
    new Request(`http://localhost/api/mobile/v1/people/${id}`),
    context(id),
  );
  expect(response.status).toBe(200);
  return (await response.json()).relations;
};

async function exercise(
  left: string,
  right: string,
  peer: string,
  rename: () => Promise<unknown>,
  reviewedRelations: (id: string) => Promise<PersonRelation[]>,
) {
  const anniversary = {
    destinationId: left,
    expectedContactRevision: (await profile(left)).contact.identityRevision,
    operationId: randomUUID(),
    month: 2,
    day: 29,
    year: null,
  };
  const relationship = {
    destinationId: left,
    personRevision: anniversary.expectedContactRevision,
    peerId: peer,
    peerRevision: (await profile(peer)).contact.identityRevision,
    predicate: 'mother_of',
  };
  const date = (id: string, draft: Record<string, unknown> = anniversary) =>
    send(postAnniversary, 'anniversary', id, draft);
  const relation = (id: string, draft: Record<string, unknown> = relationship) =>
    send(postRelationship, 'relationship', id, draft);

  auth.enabled = false;
  expect((await date(left)).status).toBe(401);
  expect((await reopen(left, anniversary.operationId)).status).toBe(401);
  expect((await relation(left)).status).toBe(401);
  auth.enabled = true;
  expect((await date(right)).status).toBe(400);
  expect((await relation(right)).status).toBe(400);
  expect(
    (await relation(left, { ...relationship, sourceContactId: 'fictional-device-id' })).status,
  ).toBe(400);
  expect((await relation(left, { ...relationship, predicate: 'works_for' })).status).toBe(400);
  expect((await date(left, { ...anniversary, year: 2023 })).status).toBe(400);
  expect(
    (await date(left, { ...anniversary, sourceContactId: 'fictional-device-id' })).status,
  ).toBe(400);

  await rename();
  expect(await (await date(left)).json()).toEqual({ outcome: 'review_required' });
  expect(await (await relation(left)).json()).toEqual({ outcome: 'review_required' });
  anniversary.expectedContactRevision = (await profile(left)).contact.identityRevision;
  relationship.personRevision = anniversary.expectedContactRevision;

  const savedDate = {
    outcome: 'saved',
    anniversary: { id: anniversary.operationId, contactId: left, month: 2, day: 29, year: null },
  };
  expect(await (await date(left)).json()).toEqual(savedDate);
  expect(await (await reopen(left, anniversary.operationId)).json()).toEqual(savedDate);
  expect(await (await date(left)).json()).toEqual(savedDate);
  expect(await (await reopen(right, anniversary.operationId)).json()).toEqual({
    outcome: 'unconfirmed',
  });
  expect(
    await (
      await date(right, {
        ...anniversary,
        destinationId: right,
        expectedContactRevision: (await profile(right)).contact.identityRevision,
      })
    ).json(),
  ).toEqual({ outcome: 'review_required' });
  const repeatDate = { ...anniversary, operationId: randomUUID() };
  expect(await (await date(left, repeatDate)).json()).toEqual({
    ...savedDate,
    outcome: 'already_saved',
  });
  expect(await (await reopen(left, repeatDate.operationId)).json()).toEqual({
    outcome: 'unconfirmed',
  });
  expect(await (await date(left, { ...repeatDate, year: 2020 })).json()).toEqual({
    outcome: 'review_required',
  });
  expect(
    await (
      await date(left, { ...repeatDate, operationId: randomUUID(), month: 8, day: 19 })
    ).json(),
  ).toMatchObject({ outcome: 'saved' });
  expect((await profile(left)).occasions).toHaveLength(2);
  expect((await profile(right)).occasions).toEqual([]);

  const savedRelationResponse = await relation(left);
  expect(savedRelationResponse.status).toBe(200);
  const savedRelation = await savedRelationResponse.json();
  expect(savedRelation).toMatchObject({
    outcome: 'saved',
    destinationId: left,
    peerId: peer,
    predicate: 'mother_of',
  });
  relationship.personRevision = (await profile(left)).contact.identityRevision;
  relationship.peerRevision = (await profile(peer)).contact.identityRevision;
  expect(await (await relation(left)).json()).toEqual({ ...savedRelation, outcome: 'unchanged' });
  expect(await relations(right)).toEqual([]);
  expect(await relations(left)).toMatchObject([
    {
      id: savedRelation.relationId,
      otherContactId: peer,
      sentence: expect.stringContaining('mother'),
    },
  ]);
  const leftClaims = groupPersonRelationships(await reviewedRelations(left));
  expect(leftClaims).toHaveLength(1);
  expect(leftClaims[0]).toMatchObject({
    differentRoles: false,
    groups: [[{ familyReview: { meaning: JSON.stringify(['mother_of', 'peer']) } }]],
  });

  const rightRelation = await (
    await relation(right, {
      ...relationship,
      destinationId: right,
      personRevision: (await profile(right)).contact.identityRevision,
    })
  ).json();
  expect(rightRelation).toMatchObject({ outcome: 'saved', destinationId: right, peerId: peer });
  expect(rightRelation.relationId).not.toBe(savedRelation.relationId);
  expect(groupPersonRelationships(await reviewedRelations(peer))).toHaveLength(2);
}

beforeEach(() => {
  for (const [key, value] of Object.entries({
    AUTH_URL: 'http://localhost',
    LLM_PROVIDER: 'vertex',
    ASSISTANT_MODULES: 'minimal',
    QUEUE_DRIVER: 'local',
    CANARY_ENABLED: 'false',
  }))
    vi.stubEnv(key, value);
  auth.enabled = true;
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetConfigForTest();
});

describe('selected Contacts anniversaries and normalized relationships', () => {
  it('verifies scope, reimport and distinct People identities on PostgreSQL', async () => {
    vi.stubEnv('PERSISTENCE_DRIVER', 'postgres');
    resetConfigForTest();
    const db = getDb();
    auth.ownerId = await assertPostgresInstallationOwner(db);
    const { rotatePostgresOwnerEditorEpoch } = await import('@assistant/db');
    await rotatePostgresOwnerEditorEpoch(db, auth.ownerId, true);
    const [left, right, peer] = [randomUUID(), randomUUID(), randomUUID()];
    const sql = db.$client;
    await sql`insert into contacts (id, name, trust) values
      (${left}, 'Parker Reed', 'known'), (${right}, 'Parker Reed', 'known'), (${peer}, 'Taylor Reed', 'known')`;
    // The test runner drops this disposable database, including graph evidence.
    await exercise(
      left,
      right,
      peer,
      () => sql`update contacts set relationship = 'Neighbor' where id = ${left}`,
      async (id) => (await getPersonDossier(db, id))?.relations ?? [],
    );
  });

  it.skipIf(!/^(?:127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? ''))(
    'verifies scope, reimport and distinct People identities on Firestore',
    async () => {
      const [left, right, peer, agentId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      const installationId = `b4-contact-people-${randomUUID()}`;
      const store = createInstallationStore({ projectId: 'demo-assistant-test', installationId });
      auth.ownerId = agentId;
      for (const [key, value] of Object.entries({
        PERSISTENCE_DRIVER: 'firestore',
        GCP_PROJECT: 'demo-assistant-test',
        ASSISTANT_WORKSPACE_ID: installationId,
        FIRESTORE_AGENT_ID: agentId,
        FIRESTORE_EMBEDDING_SPACE:
          '{"provider":"vertex","model":"example-embedding","dimensions":1536,"revision":"fixture-v1"}',
      }))
        vi.stubEnv(key, value);
      resetConfigForTest();
      const { proxy } = await import('../../../../../../../proxy.js');
      for (const [kind, read] of [
        ['anniversary', 200],
        ['relationship', 503],
      ] as const) {
        const url = `${memoryURL(left)}/contact-${kind}`;
        expect(proxy(new NextRequest(url)).status).toBe(read);
        expect(proxy(new NextRequest(url, { method: 'POST' })).status).toBe(200);
        expect(proxy(new NextRequest(url, { method: 'PATCH' })).status).toBe(503);
      }
      await store
        .doc('agents', agentId)
        .set({ id: agentId, name: 'Assistant', timezone: 'UTC', locale: 'en' });
      await rotateFirestoreOwnerEditorEpoch(store, agentId, true);
      for (const [id, name] of [
        [left, 'Parker Reed'],
        [right, 'Parker Reed'],
        [peer, 'Taylor Reed'],
      ] as const)
        await store.doc('contacts', id).set({
          id,
          name,
          agentId,
          trust: 'known',
          relationship: '',
          aliases: [],
          emails: [],
          notes: '',
          phones: [],
        });
      await exercise(
        left,
        right,
        peer,
        () => store.doc('contacts', left).update({ relationship: 'Neighbor' }),
        async (id) =>
          (await getFirestorePersonDossier(store, agentId, id, { factLimit: 10, now: new Date() }))
            ?.relations ?? [],
      );
    },
    20_000,
  );
});
