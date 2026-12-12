import { createHash, randomUUID } from 'node:crypto';
import { GRAPH_EXTRACTION_VERSION } from '@assistant/application/knowledge-graph';
import { getPersonDossier } from '@assistant/application/people';
import { resetConfigForTest } from '@assistant/config';
import {
  createInstallationStore,
  embeddingSpaceKey,
  getFirestorePersonDetail,
} from '@assistant/firestore';
import { FieldValue } from '@google-cloud/firestore';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertAllocatedTestTarget } from '../../../../../scripts/test-target.js';

const mocks = vi.hoisted(() => ({
  owner: vi.fn(),
  db: vi.fn(),
  pgBrowse: vi.fn<typeof import('@/lib/server').withPostgresMemoryBrowseRead>(() => {
    throw new Error('Unexpected PostgreSQL browse fallback');
  }),
}));
vi.mock('@/auth', () => ({ requireOwner: mocks.owner }));
vi.mock('@/lib/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server')>()),
  getDb: mocks.db,
  withPostgresMemoryBrowseRead: mocks.pgBrowse,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), unstable_cache: (run: unknown) => run }));
// The client controls call useRouter, which needs a mounted App Router.
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const localEmulator = /^(?:127\.0\.0\.1|localhost):\d+$/.test(emulatorHost);

describe.skipIf(!localEmulator)('Firestore person detail with PostgreSQL offline', () => {
  const installationId = `web-person-${randomUUID()}`;
  const foreignInstallationId = `web-person-foreign-${randomUUID()}`;
  const agentId = randomUUID();
  const otherAgentId = randomUUID();
  const contactId = randomUUID();
  const friendId = randomUUID();
  const foreignContactId = randomUUID();
  const ownerContactId = randomUUID();
  const factId = randomUUID();
  const eventId = randomUUID();
  const store = createInstallationStore({ projectId: 'demo-assistant-test', installationId });
  const foreignStore = createInstallationStore({
    projectId: 'demo-assistant-test',
    installationId: foreignInstallationId,
  });
  const now = new Date();
  const hashContent = (content: string) => createHash('sha256').update(content).digest('hex');
  const embeddingSpace = {
    provider: 'vertex',
    model: 'example-embedding',
    dimensions: 768,
    revision: 'fixture-v1',
  } as const;
  const embedding = Array.from({ length: embeddingSpace.dimensions }, (_, index) =>
    index === 0 ? 1 : 0,
  );
  let page: typeof import('./page.js');
  const params = (id: string) => ({ params: Promise.resolve({ id }) });

  function person(id: string, name: string, patch: Record<string, unknown> = {}) {
    return store.doc('contacts', id).set({
      id,
      agentId,
      name,
      relationship: '',
      trust: 'known',
      aliases: [],
      emails: [],
      phones: [],
      notes: '',
      createdAt: new Date('2026-09-01T00:00:00Z'),
      updatedAt: new Date('2026-09-01T00:00:00Z'),
      ...patch,
    });
  }

  function memory(id: string, content: string, patch: Record<string, unknown>) {
    return store.doc('memories', id).set({
      id,
      agentId,
      subjectContactId: contactId,
      content,
      contentHash: hashContent(content),
      kind: 'fact',
      category: 'knowledge',
      confidence: '0.70',
      importance: 3,
      quarantined: false,
      ownerConfirmed: false,
      pinned: false,
      originTrust: 'owner',
      domain: 'relationships',
      sourceTaskId: null,
      supersededById: null,
      lastConsolidatedAt: null,
      expiresAt: null,
      validFrom: null,
      validUntil: null,
      embedding: FieldValue.vector(embedding),
      embeddingSpace: embeddingSpaceKey(embeddingSpace),
      createdAt: now,
      ...patch,
    });
  }

  beforeAll(async () => {
    vi.stubEnv('PERSISTENCE_DRIVER', 'firestore');
    vi.stubEnv('DATABASE_URL', 'postgres://offline:offline@127.0.0.1:1/offline_test');
    vi.stubEnv('GCP_PROJECT', 'demo-assistant-test');
    vi.stubEnv('ASSISTANT_WORKSPACE_ID', installationId);
    vi.stubEnv('FIRESTORE_DATABASE_ID', '(default)');
    vi.stubEnv('FIRESTORE_AGENT_ID', agentId);
    vi.stubEnv(
      'FIRESTORE_EMBEDDING_SPACE',
      '{"provider":"vertex","model":"example-embedding","dimensions":768,"revision":"fixture-v1"}',
    );
    vi.stubEnv('LLM_PROVIDER', 'vertex');
    vi.stubEnv('VERTEX_PROJECT', 'demo-assistant-test');
    vi.stubEnv('VERTEX_LOCATION', 'us-central1');
    vi.stubEnv('ASSISTANT_MODULES', 'minimal');
    vi.stubEnv('QUEUE_DRIVER', 'local');
    vi.stubEnv('CANARY_ENABLED', 'false');
    vi.stubEnv('LOCATION_PING_SECRET', '');
    resetConfigForTest();
    mocks.owner.mockResolvedValue({ user: { email: 'owner@example.test' } });
    mocks.db.mockImplementation(() => {
      throw new Error('PostgreSQL is unreachable');
    });
    page = await import('./page.js');
    await Promise.all([
      store.doc('agents', agentId).set({ id: agentId, name: 'Assistant', timezone: 'UTC' }),
      person(contactId, 'Anna Example', { relationship: 'daughter', trust: 'confirmed' }),
      person(friendId, 'Bob Example', { relationship: 'friend' }),
      person(ownerContactId, 'Owner private contact', { trust: 'owner' }),
      memory(factId, 'Anna is close friends with Bob', {}),
      memory(eventId, 'Went hiking with Anna', {
        kind: 'event',
        category: 'experience',
        embedding: null,
        validFrom: new Date('2026-09-10T00:00:00Z'),
      }),
      store.doc('occasions', 'anna-birthday').set({
        id: 'anna-birthday',
        agentId,
        contactId,
        kind: 'birthday',
        label: '',
        month: 3,
        day: 14,
        year: null,
        recurrence: 'annual',
        leadDays: 7,
        notes: '',
        originTrust: 'owner',
        ownerConfirmed: true,
        source: null,
        quarantined: false,
        createdAt: new Date('2026-09-01T00:00:00Z'),
        updatedAt: new Date('2026-09-01T00:00:00Z'),
      }),
      store.doc('knowledgeGraphEntities', 'anna-entity').set({
        id: 'anna-entity',
        agentId,
        contactId,
        kind: 'person',
        label: 'Anna',
        canonicalKey: `contact:${contactId}`,
        preferredLabel: null,
      }),
      store.doc('knowledgeGraphEntities', 'bob-entity').set({
        id: 'bob-entity',
        agentId,
        contactId: friendId,
        kind: 'person',
        label: 'Bobby',
        canonicalKey: `contact:${friendId}`,
        preferredLabel: null,
      }),
      store.doc('knowledgeGraphSources', factId).set({
        memoryId: factId,
        status: 'ready',
        contentHash: hashContent('Anna is close friends with Bob'),
        extractionVersion: GRAPH_EXTRACTION_VERSION,
      }),
      store.doc('knowledgeGraphRelations', 'anna-friend-bob').set({
        id: 'anna-friend-bob',
        agentId,
        subjectEntityId: 'anna-entity',
        objectEntityId: 'bob-entity',
        predicate: 'friend_of',
        sourceMemoryId: factId,
        reviewStatus: 'confirmed',
        evidenceQuote: 'Anna is close friends with Bob',
        validFrom: null,
        validUntil: null,
        createdAt: now,
      }),
      foreignStore.doc('agents', otherAgentId).set({ id: otherAgentId, name: 'Foreign' }),
      foreignStore.doc('contacts', foreignContactId).set({
        id: foreignContactId,
        name: 'Foreign private person',
        relationship: 'friend',
        trust: 'confirmed',
      }),
    ]);
  });

  afterAll(async () => {
    await Promise.all([
      store.db.recursiveDelete(store.root),
      foreignStore.db.recursiveDelete(foreignStore.root),
    ]);
    const { getFirestoreInstallationStore } = await import('@/lib/server');
    await getFirestoreInstallationStore().db.terminate();
    await Promise.all([store.db.terminate(), foreignStore.db.terminate()]);
    vi.unstubAllEnvs();
    resetConfigForTest();
  });

  it('admits UUID detail reads and blocks Server Actions through the Firestore proxy', async () => {
    const { proxy } = await import('../../../proxy.js');
    const request = (path: string, method = 'GET') =>
      new NextRequest(`http://localhost${path}`, { method });
    expect(proxy(request(`/people/${contactId}`)).status).toBe(200);
    expect(proxy(request(`/people/${contactId}`, 'POST')).status).toBe(405);
    expect(proxy(request(`/people/${contactId}`, 'DELETE')).status).toBe(405);
    expect(proxy(request('/people/not-a-uuid')).status).toBe(307);
    expect(proxy(request('/people/not-a-uuid', 'POST')).status).toBe(410);
  });

  it('renders the browse dossier without edit controls when the owner cookie lacks a form scope', async () => {
    const html = renderToStaticMarkup(await page.default(params(contactId)));
    expect(mocks.owner).toHaveBeenCalled();
    expect(mocks.db).not.toHaveBeenCalled();
    expect(mocks.pgBrowse).not.toHaveBeenCalled();
    expect(html).toContain('Anna Example');
    expect(html).toContain('daughter');
    // Saved facts, the timeline, occasions, and graph relations.
    expect(html).toContain('Anna is close friends with Bob');
    expect(html).toContain('Open saved note');
    expect(html).toContain(
      `href="/profile/knowledge/notes/${factId}?returnTo=${encodeURIComponent(`/people/${contactId}`)}"`,
    );
    expect(html).toContain('Went hiking with Anna');
    expect(html).toContain('id="important-dates"');
    expect(html).toContain('Browse this person');
    expect(html).toContain('Bobby');
    expect(html).toContain(`href="/people/${friendId}"`);
    // This fixture has an owner cookie but no form-session scope, so editing stays unavailable.
    expect(html).not.toContain('Add a fact about Anna Example');
    expect(html).not.toContain('Add connection');
    expect(html).not.toContain('Save changes');
    expect(html).not.toContain('merge into…');
    expect(html).not.toContain('Delete person…');
    expect(html).toContain('Deletion is unavailable in this view.');
  });

  it('edits the person and adds an occasion through the shared Server Actions', async () => {
    const { addOccasionAction, updateContactIdentityAction } = await import(
      '@/app/profile/actions'
    );
    const displayedContact = await getFirestorePersonDetail(store, agentId, contactId);
    expect(displayedContact?.identityRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(
      await updateContactIdentityAction(contactId, 'Unreviewed rename', '', undefined, 'son'),
    ).toMatchObject({ code: 'review_required' });
    expect((await store.doc('contacts', contactId).get()).get('name')).toBe('Anna Example');
    expect(
      await updateContactIdentityAction(
        contactId,
        'Anna Renamed',
        'Annie, Nan',
        displayedContact?.identityRevision,
        'daughter',
      ),
    ).toEqual({});
    expect(
      await addOccasionAction(contactId, {
        kind: 'anniversary',
        label: '',
        month: '6',
        day: '12',
        year: '2015',
        leadDays: '7',
        notes: 'Wedding day',
      }),
    ).toEqual({});

    const saved = await store.doc('contacts', contactId).get();
    expect(saved.get('name')).toBe('Anna Renamed');
    expect(saved.get('relationship')).toBe('daughter');
    // The previous name is kept as an alias, as in PostgreSQL.
    expect(saved.get('aliases')).toEqual(['Annie', 'Nan', 'Anna Example']);
    const occasions = await store
      .collection('occasions')
      .where('contactId', '==', contactId)
      .where('kind', '==', 'anniversary')
      .get();
    expect(occasions.size).toBe(1);
    expect(occasions.docs[0]?.get('notes')).toBe('Wedding day');

    const html = renderToStaticMarkup(await page.default(params(contactId)));
    expect(html).toContain('Anna Renamed');
    expect(html).toContain('Wedding day');
    expect(mocks.db).not.toHaveBeenCalled();
    expect(mocks.pgBrowse).not.toHaveBeenCalled();
  });

  it('marks a legacy owner label as needing review until the signed-in owner corrects it', async () => {
    const legacyId = randomUUID();
    await person(legacyId, 'Taylor Fixture', { relationship: ' Owner ' });
    const { updateContactIdentityAction } = await import('@/app/profile/actions');
    const html = renderToStaticMarkup(await page.default(params(legacyId)));
    expect(html).toContain('Relationship to you: Needs review');
    expect((await store.doc('contacts', legacyId).get()).get('relationship')).toBe(' Owner ');
    const contact = await getFirestorePersonDetail(store, agentId, legacyId);
    expect(contact?.identityRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(
      await updateContactIdentityAction(
        legacyId,
        'Taylor Fixture',
        '',
        contact?.identityRevision,
        'co-op owner',
      ),
    ).toEqual({});
    const reopened = renderToStaticMarkup(await page.default(params(legacyId)));
    expect(reopened).toContain('Relationship to you: co-op owner');
    expect(reopened).not.toContain('Relationship to you: Needs review');
    expect((await getFirestorePersonDetail(store, agentId, legacyId))?.relationship).toBe(
      'co-op owner',
    );
  });

  it('keeps the legacy delete Server Action behavior and renders a privacy-safe missing page', async () => {
    const { deleteContactAction } = await import('@/app/profile/actions');
    const doomedId = randomUUID();
    await person(doomedId, 'Temporary Example');
    expect(renderToStaticMarkup(await page.default(params(doomedId)))).toContain(
      'Temporary Example',
    );
    expect(await deleteContactAction(doomedId)).toEqual({});
    const html = renderToStaticMarkup(await page.default(params(doomedId)));
    expect(html).toContain('Person unavailable');
    expect(html).toContain('This person is no longer available in this view.');
    expect(html).toContain('Open People');
    expect(html).not.toContain('Temporary Example');
  });

  it('authenticates before reading and hides absent, foreign, and owner contacts', async () => {
    mocks.owner.mockRejectedValueOnce(new Error('owner authentication required'));
    await expect(page.default(params(contactId))).rejects.toThrow('owner authentication required');
    for (const id of [randomUUID(), foreignContactId, ownerContactId]) {
      const html = renderToStaticMarkup(await page.default(params(id)));
      expect(html).toContain('Person unavailable');
      expect(html).toContain('This person is no longer available in this view.');
      expect(html).not.toContain(id);
      expect(html).not.toContain('Foreign private person');
      expect(html).not.toContain('Owner private contact');
    }
    expect(mocks.db).not.toHaveBeenCalled();
    expect(mocks.pgBrowse).not.toHaveBeenCalled();
  });

  async function expectUnavailable(
    configuredAgentId = agentId,
    reason = 'exactly one configured agent',
  ) {
    await expect(getFirestorePersonDetail(store, configuredAgentId, contactId)).rejects.toThrow(
      reason,
    );
    const ownerChecks = mocks.owner.mock.calls.length;
    const html = renderToStaticMarkup(
      await page.default({
        ...params(contactId),
        searchParams: Promise.resolve({ q: 'Anna & Bob' }),
      }),
    );
    expect(mocks.owner).toHaveBeenCalledTimes(ownerChecks + 1);
    expect(mocks.db).not.toHaveBeenCalled();
    expect(mocks.pgBrowse).not.toHaveBeenCalled();
    expect(html).toContain('Person unavailable');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Could not load this view. Your search is preserved.');
    expect(html).toContain(`href="/people/${contactId}?q=Anna%20%26%20Bob"`);
    expect(html).toContain('href="/people?q=Anna%20%26%20Bob"');
    expect(html).toContain('Try again');
    expect(html).not.toContain('<form');
    for (const canary of [
      'Anna Example',
      'Anna Renamed',
      'Bob Example',
      'Owner private contact',
      'Foreign private person',
      'Anna is close friends with Bob',
      'Went hiking with Anna',
      'Wedding day',
    ]) {
      expect(html).not.toContain(canary);
    }
  }

  it('shows unavailable without private data for configured owner mismatch or ambiguity', async () => {
    vi.stubEnv('FIRESTORE_AGENT_ID', otherAgentId);
    resetConfigForTest();
    try {
      await expectUnavailable(otherAgentId);
    } finally {
      vi.stubEnv('FIRESTORE_AGENT_ID', agentId);
      resetConfigForTest();
    }
    await store.doc('agents', otherAgentId).set({ id: otherAgentId });
    try {
      await expectUnavailable();
    } finally {
      await store.doc('agents', otherAgentId).delete();
    }
  });

  it('fails closed while privacy erasure is active', async () => {
    await store.doc('privacyErasureJobs', agentId).set({ agentId, status: 'active' });
    try {
      await expectUnavailable(agentId, 'Privacy erasure is in progress');
    } finally {
      await store.doc('privacyErasureJobs', agentId).delete();
    }
  });
});

it.skipIf(!process.env.ASSISTANT_TEST_TARGET_TOKEN)(
  'reopens a signed-in PostgreSQL dossier after explicit repair of a legacy owner label',
  async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) throw new Error('Missing disposable database URL');
    assertAllocatedTestTarget({
      databaseUrl,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
      kind: 'standard',
    });
    vi.stubEnv('PERSISTENCE_DRIVER', 'postgres');
    resetConfigForTest();
    const server = await vi.importActual<typeof import('@/lib/server')>('@/lib/server');
    const name = 'Morgan Fixture';
    mocks.owner.mockResolvedValue({ user: { email: 'owner@example.test' } });
    mocks.db.mockImplementation(server.getDb);
    mocks.pgBrowse.mockImplementation(server.withPostgresMemoryBrowseRead);
    try {
      const { default: personPage } = await import('./page.js');
      const { createPersonAction, updateContactIdentityAction } = await import(
        '@/app/profile/actions'
      );
      const { contactId: id } = await createPersonAction({
        name,
        relationship: 'OWNER',
        aliases: '',
      });
      if (!id) throw new Error('Missing synthetic People contact');
      const canonicalContact = () =>
        server.withPostgresMemoryBrowseRead(
          async (db) => (await getPersonDossier(db, id))?.profile.contact,
        );
      const params = { params: Promise.resolve({ id }) };
      expect(renderToStaticMarkup(await personPage(params))).toContain(
        'Relationship to you: Needs review',
      );
      const displayed = await canonicalContact();
      expect(displayed?.relationship).toBe('OWNER');
      if (!displayed?.identityRevision) throw new Error('Missing signed-in review revision');
      expect(
        await updateContactIdentityAction(
          id,
          name,
          '',
          displayed.identityRevision,
          'family friend',
        ),
      ).toEqual({});
      const reopened = renderToStaticMarkup(await personPage(params));
      expect(reopened).toContain('Relationship to you: family friend');
      expect(reopened).not.toContain('Relationship to you: Needs review');
      expect(await canonicalContact()).toMatchObject({
        id,
        relationship: 'family friend',
        trust: 'known',
      });
    } finally {
      try {
        await server.getDb().$client.end();
      } finally {
        mocks.owner.mockReset();
        mocks.db.mockReset();
        mocks.pgBrowse.mockReset();
        vi.unstubAllEnvs();
        resetConfigForTest();
      }
    }
  },
);
