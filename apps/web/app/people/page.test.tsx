import { randomUUID } from 'node:crypto';
import { GRAPH_EXTRACTION_VERSION } from '@assistant/application/knowledge-graph';
import { resetConfigForTest } from '@assistant/config';
import { createInstallationStore } from '@assistant/firestore';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { listFirestorePeopleDirectory } from '@/lib/firestore-people';
import { assertAllocatedTestTarget } from '../../../../scripts/test-target.js';

const mocks = vi.hoisted(() => ({
  owner: vi.fn(),
  db: vi.fn(),
  beforePostgresSelfRead:
    vi.fn<
      (
        db: Parameters<typeof import('@/lib/server').createPostgresProfilePeopleReadRepository>[0],
      ) => Promise<void>
    >(),
  pgBrowse: vi.fn<typeof import('@/lib/server').withPostgresMemoryBrowseRead>(() => {
    throw new Error('Unexpected PostgreSQL browse fallback');
  }),
}));
vi.mock('@/auth', () => ({ requireOwner: mocks.owner }));
vi.mock('@/lib/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server')>();
  return {
    ...actual,
    getDb: mocks.db,
    withPostgresMemoryBrowseRead: mocks.pgBrowse,
    createPostgresProfilePeopleReadRepository: (
      ...args: Parameters<typeof actual.createPostgresProfilePeopleReadRepository>
    ) => {
      const reads = actual.createPostgresProfilePeopleReadRepository(...args);
      return {
        ...reads,
        async getOwnerContact() {
          await mocks.beforePostgresSelfRead(args[0]);
          return reads.getOwnerContact();
        },
      };
    },
  };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), unstable_cache: (run: unknown) => run }));
// The client controls call useRouter, which needs a mounted App Router.
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const localEmulator = /^(?:127\.0\.0\.1|localhost):\d+$/.test(emulatorHost);

describe.skipIf(!localEmulator)('Firestore people directory with PostgreSQL offline', () => {
  const installationId = `web-people-${randomUUID()}`;
  const foreignInstallationId = `web-people-foreign-${randomUUID()}`;
  const agentId = randomUUID();
  const foreignAgentId = randomUUID();
  const foreignContactId = randomUUID();
  const ownerId = randomUUID();
  const annaId = randomUUID();
  const maxId = randomUUID();
  const store = createInstallationStore({ projectId: 'demo-assistant-test', installationId });
  const foreignStore = createInstallationStore({
    projectId: 'demo-assistant-test',
    installationId: foreignInstallationId,
  });
  const now = new Date();
  const birthday = new Date(now.getTime() + 5 * 24 * 3600 * 1000);
  let page: typeof import('./page.js');

  function person(id: string, name: string, relationship: string, trust: string) {
    return store.doc('contacts', id).set({
      id,
      agentId,
      name,
      relationship,
      trust,
      aliases: [],
      emails: [],
      phones: [],
      notes: '',
      createdAt: new Date('2026-09-01T00:00:00Z'),
      updatedAt: new Date('2026-09-01T00:00:00Z'),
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
      person(ownerId, 'Private owner', '', 'owner'),
      person(annaId, 'Anna Example', 'daughter', 'confirmed'),
      person(maxId, 'Max Example', 'owner', 'unknown'),
      store.doc('memories', 'anna-fact').set({
        id: 'anna-fact',
        agentId,
        subjectContactId: annaId,
        category: 'knowledge',
        quarantined: false,
        expiresAt: null,
        createdAt: now,
        validFrom: null,
        contentHash: 'anna-fact-hash',
        embedding: [0.1],
        content: 'Anna lives in Reykjavík',
      }),
      store.doc('occasions', 'anna-birthday').set({
        id: 'anna-birthday',
        agentId,
        contactId: annaId,
        kind: 'birthday',
        label: '',
        month: birthday.getUTCMonth() + 1,
        day: birthday.getUTCDate(),
        year: null,
        recurrence: 'annual',
        leadDays: 7,
        quarantined: false,
      }),
      store.doc('knowledgeGraphEntities', 'anna-entity').set({
        id: 'anna-entity',
        agentId,
        contactId: annaId,
        kind: 'person',
        label: 'Anna',
        canonicalKey: `contact:${annaId}`,
        preferredLabel: null,
      }),
      store.doc('knowledgeGraphEntities', 'reykjavik-entity').set({
        id: 'reykjavik-entity',
        agentId,
        contactId: null,
        kind: 'place',
        label: 'Reykjavík',
        canonicalKey: 'place:reykjavik',
        preferredLabel: null,
      }),
      store.doc('knowledgeGraphSources', 'anna-fact').set({
        memoryId: 'anna-fact',
        status: 'ready',
        contentHash: 'anna-fact-hash',
        extractionVersion: GRAPH_EXTRACTION_VERSION,
      }),
      store.doc('knowledgeGraphRelations', 'anna-lives-in').set({
        id: 'anna-lives-in',
        agentId,
        subjectEntityId: 'anna-entity',
        objectEntityId: 'reykjavik-entity',
        predicate: 'lives_in',
        sourceMemoryId: 'anna-fact',
        reviewStatus: 'confirmed',
        evidenceQuote: 'Anna lives in Reykjavík',
        validUntil: null,
      }),
      foreignStore.doc('agents', foreignAgentId).set({ id: foreignAgentId, name: 'Foreign' }),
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

  const params = (q?: string) => ({ searchParams: Promise.resolve(q ? { q } : {}) });
  const selfParams = (id: string) => ({
    params: Promise.resolve({ id }),
    searchParams: Promise.resolve({ self: '1' }),
  });

  it('admits directory reads and blocks Server Actions through the Firestore proxy', async () => {
    const { proxy } = await import('../../proxy.js');
    const request = (path: string, method = 'GET') =>
      new NextRequest(`http://localhost${path}`, { method });
    expect(proxy(request('/people')).status).toBe(200);
    expect(proxy(request(`/people/${ownerId}?self=1`)).status).toBe(200);
    expect(proxy(request(`/people/${ownerId}?self=1`, 'POST')).status).toBe(405);
    expect(proxy(request('/people', 'POST')).status).toBe(405);
    expect(proxy(request('/people', 'DELETE')).status).toBe(405);
    expect(proxy(request('/people/anna')).status).toBe(307);
  });

  it('renders the browse directory without add-person controls or PostgreSQL', async () => {
    const html = renderToStaticMarkup(await page.default(params()));
    expect(mocks.owner).toHaveBeenCalled();
    expect(mocks.db).not.toHaveBeenCalled();
    expect(mocks.pgBrowse).not.toHaveBeenCalled();
    expect(html).not.toContain('Add person');
    expect(html).toContain('Coming up');
    expect(html).toContain('Anna Example');
    expect(html).toContain('Reykjavík');
    expect(html).toContain('Max Example');
    expect(html).toContain('daughter');
    expect(html).toContain('Relationship to you: Needs review');
    expect(html).toContain('Unverified');
    expect(html).toContain(`href="/people/${annaId}"`);
    expect(html).toContain(`href="/people/${maxId}"`);
    expect(html).toContain('Private owner');
    expect(html).toContain(`href="/people/${ownerId}?self=1"`);
    expect(html).not.toContain(`href="/people/${ownerId}"`);
    expect(html).not.toContain('Foreign private person');
  });

  it('opens the canonical private self entry and excludes it from new person-note selection', async () => {
    const { default: dossier } = await import('./[id]/page');
    const html = renderToStaticMarkup(await page.default(params('you')));
    expect(html).toContain(`href="/people/${ownerId}?self=1"`);
    const detail = renderToStaticMarkup(await dossier(selfParams(ownerId)));
    expect(detail).toContain('Private owner');
    expect(detail).not.toContain('Edit details');
    await expect(dossier(selfParams(maxId))).rejects.toThrow('404');
    await expect(dossier(selfParams(foreignContactId))).rejects.toThrow('404');
    mocks.owner.mockRejectedValueOnce(new Error('owner authentication required'));
    await expect(dossier(selfParams(ownerId))).rejects.toThrow('owner authentication required');
    const picker = renderToStaticMarkup(
      await page.default({
        searchParams: Promise.resolve({ addNote: '1' }),
      }),
    );
    expect(picker).not.toContain(`/people/${ownerId}?self=1`);
    expect(
      (await listFirestorePeopleDirectory(store, agentId, now)).some(({ id }) => id === ownerId),
    ).toBe(false);
  });

  it('adds a person through the shared Server Action in Firestore', async () => {
    const { createPersonAction } = await import('@/app/profile/actions');
    const result = await createPersonAction({
      name: 'Grace Example',
      relationship: 'friend',
      aliases: 'Gracie',
    });
    expect(result.error).toBeUndefined();
    expect(result.contactId).toEqual(expect.any(String));
    const saved = await store.doc('contacts', result.contactId as string).get();
    expect(saved.get('name')).toBe('Grace Example');
    const html = renderToStaticMarkup(await page.default(params()));
    expect(html).toContain('Grace Example');
    expect(html).toContain(`href="/people/${result.contactId}"`);
    expect(mocks.db).not.toHaveBeenCalled();
    expect(mocks.pgBrowse).not.toHaveBeenCalled();
  });

  it('searches names, relationships, and places', async () => {
    const html = renderToStaticMarkup(await page.default(params('daughter')));
    expect(html).toContain('Anna Example');
    expect(html).not.toContain('Max Example');
    const place = renderToStaticMarkup(await page.default(params('reykjav')));
    expect(place).toContain('Anna Example');
    expect(place).not.toContain('Max Example');
  });

  it('authenticates before reading the directory', async () => {
    mocks.owner.mockRejectedValueOnce(new Error('owner authentication required'));
    await expect(page.default(params())).rejects.toThrow('owner authentication required');
  });

  async function expectUnavailable(
    configuredAgentId = agentId,
    reason = 'exactly one configured agent',
  ) {
    // Keep exercising the actual configured-owner/privacy guard, independently
    // of the page's deliberate error-to-unavailable presentation.
    await expect(
      listFirestorePeopleDirectory(store, configuredAgentId, new Date()),
    ).rejects.toThrow(reason);
    const ownerChecks = mocks.owner.mock.calls.length;
    const html = renderToStaticMarkup(await page.default(params('Anna & Bob')));
    expect(mocks.owner).toHaveBeenCalledTimes(ownerChecks + 1);
    expect(mocks.db).not.toHaveBeenCalled();
    expect(mocks.pgBrowse).not.toHaveBeenCalled();
    expect(html).toContain('role="alert"');
    expect(html).toContain('Could not load this view. Your search is preserved.');
    expect(html).toContain('href="/people?q=Anna%20%26%20Bob"');
    expect(html).toContain('Try again');
    expect(html).not.toContain('<form');
    for (const canary of [
      'Anna Example',
      'Max Example',
      'Grace Example',
      'Private owner',
      'Foreign private person',
      'Reykjavík',
    ]) {
      expect(html).not.toContain(canary);
    }
    const { default: dossier } = await import('./[id]/page');
    await expect(dossier(selfParams(ownerId))).rejects.toThrow('404');
  }

  it('shows unavailable without private data for configured owner mismatch or ambiguity', async () => {
    vi.stubEnv('FIRESTORE_AGENT_ID', foreignAgentId);
    resetConfigForTest();
    try {
      await expectUnavailable(foreignAgentId);
    } finally {
      vi.stubEnv('FIRESTORE_AGENT_ID', agentId);
      resetConfigForTest();
    }
    await store.doc('agents', foreignAgentId).set({ id: foreignAgentId });
    try {
      await expectUnavailable();
    } finally {
      await store.doc('agents', foreignAgentId).delete();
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
  'opens the verified private self entry on PostgreSQL without making it a contact target',
  async () => {
    const databaseUrl = process.env.DATABASE_URL;
    assertAllocatedTestTarget({
      databaseUrl,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
      kind: 'standard',
    });
    vi.stubEnv('PERSISTENCE_DRIVER', 'postgres');
    resetConfigForTest();
    const server = await vi.importActual<typeof import('@/lib/server')>('@/lib/server');
    mocks.owner.mockResolvedValue({ user: { email: 'owner@example.test' } });
    mocks.db.mockImplementation(server.getDb);
    mocks.pgBrowse.mockImplementation(server.withPostgresMemoryBrowseRead);
    try {
      const canonical = await server.withPostgresMemoryBrowseRead(async (db) =>
        server
          .createPostgresProfilePeopleReadRepository(
            db,
            await server.assertPostgresInstallationOwner(db),
          )
          .getOwnerContact(),
      );
      if (!canonical) throw new Error('Missing seeded canonical owner');
      const { default: people } = await import('./page.js');
      const { default: dossier } = await import('./[id]/page');
      const html = renderToStaticMarkup(await people({ searchParams: Promise.resolve({}) }));
      expect(html).toContain(`href="/people/${canonical.id}?self=1"`);
      expect(html).not.toContain(`href="/people/${canonical.id}"`);
      const self = await dossier({
        params: Promise.resolve({ id: canonical.id }),
        searchParams: Promise.resolve({ self: '1' }),
      });
      const detail = renderToStaticMarkup(self);
      expect(detail).toContain(canonical.name);
      expect(detail).not.toContain('Edit details');
      const { createPersonAction, updateContactIdentityAction } = await import(
        '@/app/profile/actions'
      );
      expect(
        await updateContactIdentityAction(
          canonical.id,
          'Renamed fixture',
          '',
          canonical.identityRevision ?? undefined,
          'friend',
        ),
      ).toMatchObject({ code: 'not_found' });
      const otherPerson = await createPersonAction({
        name: 'C4 ordinary directory fixture',
        relationship: 'friend',
        aliases: '',
      });
      expect(otherPerson.contactId).toEqual(expect.any(String));
      mocks.beforePostgresSelfRead.mockImplementationOnce(async (tx) => {
        await tx.execute('select 1 / 0');
      });
      const recovered = renderToStaticMarkup(await people({ searchParams: Promise.resolve({}) }));
      expect(recovered).toContain('C4 ordinary directory fixture');
      expect(recovered).not.toContain('?self=1');
      expect(recovered).not.toContain('Could not load this view');
    } finally {
      try {
        await server.getDb().$client.end();
      } finally {
        mocks.owner.mockReset();
        mocks.db.mockReset();
        mocks.pgBrowse.mockReset();
        mocks.beforePostgresSelfRead.mockReset();
        vi.unstubAllEnvs();
        resetConfigForTest();
      }
    }
  },
);
