import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { createInstallationStore } from '@assistant/firestore';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ mobile: vi.fn() }));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: auth.mobile,
  mobileJson: (body: unknown, init?: ResponseInit) =>
    Response.json(body, { ...init, headers: { 'cache-control': 'no-store' } }),
  mobileUnauthorized: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
}));

const localEmulator = /^(?:127\.0\.0\.1|localhost):\d+$/.test(
  process.env.FIRESTORE_EMULATOR_HOST ?? '',
);

describe.skipIf(!localEmulator)('Firestore mobile people mutations with PostgreSQL offline', () => {
  const installationId = `mobile-people-${randomUUID()}`;
  const agentId = randomUUID();
  const contactId = randomUUID();
  const foreignContactId = randomUUID();
  const store = createInstallationStore({ projectId: 'demo-assistant-test', installationId });

  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://offline:offline@127.0.0.1:1/offline_test');
    vi.stubEnv('PERSISTENCE_DRIVER', 'firestore');
    vi.stubEnv('GCP_PROJECT', 'demo-assistant-test');
    vi.stubEnv('ASSISTANT_WORKSPACE_ID', installationId);
    vi.stubEnv('FIRESTORE_AGENT_ID', agentId);
    vi.stubEnv(
      'FIRESTORE_EMBEDDING_SPACE',
      '{"provider":"vertex","model":"example-embedding","dimensions":768,"revision":"fixture-v1"}',
    );
    vi.stubEnv('LLM_PROVIDER', 'vertex');
    vi.stubEnv('ASSISTANT_MODULES', 'minimal');
    vi.stubEnv('QUEUE_DRIVER', 'local');
    vi.stubEnv('CANARY_ENABLED', 'false');
    vi.stubEnv('LOCATION_PING_SECRET', '');
    resetConfigForTest();
    auth.mobile.mockResolvedValue(true);
    await Promise.all([
      store.doc('agents', agentId).set({ id: agentId, name: 'Assistant' }),
      store.doc('contacts', contactId).set({
        id: contactId,
        name: 'Rae',
        relationship: '',
        trust: 'unknown',
        aliases: [],
        emails: [],
        phones: [],
        notes: '',
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
      store.doc('contacts', foreignContactId).set({
        id: foreignContactId,
        agentId: randomUUID(),
        name: 'Other owner',
        relationship: '',
        trust: 'unknown',
        aliases: [],
        emails: [],
        phones: [],
        notes: '',
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
    ]);
  });

  afterAll(async () => {
    await store.db.recursiveDelete(store.root);
    await store.db.terminate();
    vi.unstubAllEnvs();
    resetConfigForTest();
  });

  it('allows person create, edit, merge, and delete mutations through the proxy', async () => {
    const { proxy } = await import('../../../../../../proxy.js');
    const status = (path: string, method: string) =>
      proxy(new NextRequest(`http://localhost${path}`, { method })).status;
    expect(status('/api/mobile/v1/memory/people', 'POST')).toBe(200);
    expect(status(`/api/mobile/v1/memory/people/${contactId}`, 'PATCH')).toBe(200);
    expect(status(`/api/mobile/v1/memory/people/${contactId}`, 'DELETE')).toBe(200);
    expect(status(`/api/mobile/v1/memory/people/${contactId}`, 'POST')).toBe(200);
    expect(status('/api/mobile/v1/memory/people/not-a-uuid', 'PATCH')).toBe(503);
  });

  it('creates and edits installation-owned people without opening PostgreSQL', async () => {
    const { POST } = await import('./route.js');
    const { getDb } = await import('@/lib/server');
    expect(() => getDb()).toThrow('PostgreSQL-backed web surface is unavailable');
    const created = await POST(
      new Request('http://localhost/api/mobile/v1/memory/people', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'New person', relationship: 'friend', aliases: 'N. P.' }),
      }),
    );
    expect(created.status).toBe(201);
    const createdBody = await created.json();
    expect(createdBody).toMatchObject({ contactId: expect.any(String) });
    expect((await store.doc('contacts', createdBody.contactId).get()).data()).toMatchObject({
      agentId,
      name: 'New person',
      relationship: 'friend',
      trust: 'known',
    });

    const { GET, PATCH } = await import('./[id]/route.js');
    // Identity edits carry the revision the phone displayed with the contact.
    const detail = await GET(
      new Request(`http://localhost/api/mobile/v1/memory/people/${contactId}`),
      { params: Promise.resolve({ id: contactId }) },
    );
    expect(detail.status).toBe(200);
    const expectedContactRevision = (await detail.json()).contact.identityRevision as string;
    const updated = await PATCH(
      new Request(`http://localhost/api/mobile/v1/memory/people/${contactId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Rae New',
          relationship: 'colleague',
          aliases: '',
          expectedContactRevision,
        }),
      }),
      { params: Promise.resolve({ id: contactId }) },
    );
    expect(updated.status).toBe(200);
    expect((await store.doc('contacts', contactId).get()).data()).toMatchObject({
      name: 'Rae New',
      relationship: 'colleague',
      // Identity edits keep trust as it was; only the relationship command promotes it.
      trust: 'unknown',
      aliases: ['Rae'],
    });
    const foreign = await PATCH(
      new Request(`http://localhost/api/mobile/v1/memory/people/${foreignContactId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Attempted change',
          relationship: 'friend',
          aliases: '',
          expectedContactRevision,
        }),
      }),
      { params: Promise.resolve({ id: foreignContactId }) },
    );
    expect(foreign.status).toBe(404);
    expect((await store.doc('contacts', foreignContactId).get()).get('name')).toBe('Other owner');
    expect(() => getDb()).toThrow('PostgreSQL-backed web surface is unavailable');
  });

  it('refuses to merge into or delete another owner’s person', async () => {
    const { POST, DELETE } = await import('./[id]/route.js');
    const merge = await POST(
      new Request(`http://localhost/api/mobile/v1/memory/people/${contactId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'merge', targetId: foreignContactId }),
      }),
      { params: Promise.resolve({ id: contactId }) },
    );
    expect(merge.status).toBe(409);
    expect(await merge.json()).toEqual({
      error: 'These people could not be merged. Please try again.',
    });
    const deleted = await DELETE(
      new Request(`http://localhost/api/mobile/v1/memory/people/${foreignContactId}`, {
        method: 'DELETE',
      }),
      { params: Promise.resolve({ id: foreignContactId }) },
    );
    expect(deleted.status).toBe(409);
    expect(await deleted.json()).toEqual({ error: 'Person not found.' });
    expect((await store.doc('contacts', contactId).get()).exists).toBe(true);
    expect((await store.doc('contacts', foreignContactId).get()).exists).toBe(true);
  });
});
