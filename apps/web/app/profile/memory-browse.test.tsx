import { NextRequest } from 'next/server';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withMemoryLibraryPhase } from '@/lib/memory-library-diagnostics';

const mocks = vi.hoisted(() => ({
  owner: vi.fn(),
  noteEditorView: vi.fn(),
  driver: 'postgres',
  people: vi.fn(),
  person: vi.fn(),
  library: vi.fn(),
  filters: vi.fn(),
  map: vi.fn(),
  graph: vi.fn(),
  pgRead: vi.fn(),
  pgOwner: vi.fn(),
  pgTransaction: vi.fn(),
  pgSelfRepository: vi.fn(),
  pgSelf: vi.fn(),
  pgFinalFence: vi.fn(),
  getStore: vi.fn(),
  fsPeople: vi.fn(),
  fsPerson: vi.fn(),
  fsLibrary: vi.fn(),
  fsLoad: vi.fn(),
  fsFocus: vi.fn(),
  fsMap: vi.fn(),
  terminate: vi.fn(),
  fsOwnerFence: vi.fn(),
  fsPrivacyRead: vi.fn(),
  fsPrivacyAssert: vi.fn(),
}));
const pgSavepoint = Object.freeze({ fixture: 'self-read savepoint' });
const pgLease = Object.freeze({ transaction: mocks.pgTransaction });
const firestoreStore = Object.freeze({ db: Object.freeze({ terminate: mocks.terminate }) });
mocks.getStore.mockReturnValue(firestoreStore);
vi.mock('@/auth', () => ({ requireOwner: mocks.owner }));
vi.mock('@/lib/owner-memory-editor-server', () => ({
  loadOwnerMemoryEditorView: mocks.noteEditorView,
}));
vi.mock('@assistant/config', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  loadConfig: () => ({
    PERSISTENCE_DRIVER: mocks.driver,
    FIRESTORE_AGENT_ID: 'owner',
    GCP_PROJECT: 'synthetic',
    ASSISTANT_WORKSPACE_ID: 'synthetic',
    ASSISTANT_RELEASE_WRITES_PAUSED: false,
    RESTORE_REHEARSAL: false,
    WEB_APP_PREVIEW_ENABLED: false,
    AUTH_URL: '',
  }),
  validateAgentPersistenceConfig: () => [],
}));
vi.mock('@assistant/application/people', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  listPeopleDirectory: mocks.people,
  getPersonDossier: mocks.person,
}));
vi.mock('@assistant/application/profile', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  listMemoryLibrary: mocks.library,
  listMemoryLibraryFilters: mocks.filters,
}));
vi.mock('@assistant/application', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getKnowledgeMapSnapshot: mocks.map,
  getKnowledgeGraphOverview: mocks.graph,
}));
vi.mock('@/lib/server', () => ({
  withPostgresMemoryBrowseRead: mocks.pgRead,
  assertPostgresInstallationOwner: mocks.pgOwner,
  createPostgresProfilePeopleReadRepository: mocks.pgSelfRepository,
  getFirestoreInstallationStore: mocks.getStore,
}));
vi.mock('@assistant/firestore', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  assertFirestoreInstallationOwner: mocks.fsOwnerFence,
  readPrivacyErasureFence: mocks.fsPrivacyRead,
  assertPrivacyErasureFenceUnchanged: mocks.fsPrivacyAssert,
}));
vi.mock('@/lib/firestore-people', () => ({
  listFirestorePeopleDirectory: mocks.fsPeople,
  getFirestorePersonDossier: mocks.fsPerson,
}));
vi.mock('@/lib/firestore-knowledge', () => ({
  loadFirestoreMemoryLibrary: mocks.fsLibrary,
  getFirestoreKnowledgeWorkspace: () => ({ load: mocks.fsLoad }),
}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  useRouter: () => ({ refresh: vi.fn() }),
}));

import { proxy } from '@/proxy';
import Person from '../people/[id]/page';
import People from '../people/page';
import { createProductVisualData } from '../product-visual-data';
import SavedNotePage from './knowledge/notes/[id]/page';
import Knowledge from './knowledge/page';
import Hub from './page';

const ownerId = '00000000-0000-4000-8000-000000000002';
const personId = '00000000-0000-4000-8000-000000000001';
const emptyMap = {
  nodes: [],
  edges: [],
  components: [],
  totalEdges: 0,
  truncated: false,
  filters: { query: '', kind: '', predicates: [], review: 'all', sourceMemoryId: '' },
};
const emptyLibrary = { rows: [], total: 0, page: 1, totalPages: 0 };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.driver = 'postgres';
  mocks.fsOwnerFence.mockResolvedValue('owner');
  mocks.fsPrivacyRead.mockResolvedValue(null);
  mocks.fsPrivacyAssert.mockResolvedValue(undefined);
  mocks.owner.mockResolvedValue({ user: { email: 'owner@example.test' } });
  mocks.pgRead.mockImplementation(async (read) => {
    const result = await read(pgLease);
    await mocks.pgFinalFence();
    return result;
  });
  mocks.pgOwner.mockResolvedValue(ownerId);
  mocks.pgTransaction.mockImplementation(async (read) => read(pgSavepoint));
  mocks.pgSelfRepository.mockReturnValue({ getOwnerContact: mocks.pgSelf });
  mocks.pgSelf.mockResolvedValue(null);
  mocks.pgFinalFence.mockResolvedValue(undefined);
  mocks.people.mockResolvedValue([]);
  mocks.fsPeople.mockResolvedValue([]);
  mocks.person.mockResolvedValue(null);
  mocks.fsPerson.mockResolvedValue(null);
  mocks.library.mockResolvedValue(emptyLibrary);
  mocks.filters.mockResolvedValue({ subjects: [], sources: [] });
  mocks.map.mockResolvedValue(emptyMap);
  mocks.graph.mockResolvedValue({ selected: null });
  mocks.fsLibrary.mockResolvedValue([emptyLibrary, { subjects: [], sources: [] }]);
  mocks.fsFocus.mockResolvedValue(null);
  mocks.fsMap.mockResolvedValue(emptyMap);
  mocks.fsLoad.mockResolvedValue({ focus: mocks.fsFocus, map: mocks.fsMap });
});
function noWrites(html: string) {
  expect(html).not.toMatch(/<form\b[^>]*\bmethod="post"/i);
  const buttonLabels = [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)]
    .map((match) => (match[1] ?? '').replace(/<[^>]*>/g, '').trim())
    .join(' ');
  expect(buttonLabels).not.toMatch(/Save changes|Delete person|Forget source|Add person/i);
}
describe('Memory browse server composition', () => {
  it.each(['postgres', 'firestore'])(
    'reviews both saved-note lists through owner-only GET routes (%s)',
    async (driver) => {
      mocks.driver = driver;
      const fixture = createProductVisualData(false).library.rows[0];
      if (!fixture) throw new Error('Expected a fictional note fixture');
      const note = (id: string, content: string) => ({
        ...fixture,
        memory: { ...fixture.memory, id, content },
      });
      const query = {
        view: 'library',
        permissions: 'review',
        state: 'review',
        page: '2',
        q: 'stale search',
        domain: 'home',
        filter: 'verified',
      };
      const library = {
        rows: [
          note('00000000-0000-4000-8000-000000000031', 'Apply to roles without review.'),
          note('00000000-0000-4000-8000-000000000032', 'I prefer remote roles.'),
          note('00000000-0000-4000-8000-000000000033', 'In 2024 I applied to three roles.'),
        ],
        total: 64,
        page: 2,
        totalPages: 3,
      };
      mocks.library.mockResolvedValue(library);
      mocks.fsLibrary.mockResolvedValue([library, { sources: [], subjects: [] }]);

      const html = renderToStaticMarkup(await Knowledge({ searchParams: Promise.resolve(query) }));
      const input = expect.objectContaining({
        state: 'review',
        query: '',
        domain: undefined,
        filter: 'all',
        page: 2,
      });
      if (driver === 'firestore') {
        expect(mocks.fsLibrary).toHaveBeenCalledWith(input, expect.anything());
        expect(mocks.pgRead).not.toHaveBeenCalled();
      } else {
        expect(mocks.library).toHaveBeenCalledWith(expect.anything(), input);
        expect(mocks.fsLibrary).not.toHaveBeenCalled();
      }
      expect(html).toContain('Review permissions in saved notes');
      expect(html).toContain('/settings#standing-approvals');
      expect(html).toContain('/approvals#waiting-for-you');
      expect(html).toContain('I prefer remote roles.');
      expect(html).toContain('In 2024 I applied to three roles.');
      expect(html.match(/Possible permission/g)).toHaveLength(1);
      expect(html).toContain('state%3Dreview%26view%3Dlibrary%26page%3D2');
      expect(html).toContain('permissions=review&amp;state=in-use');
      expect(html).toContain('state=review&amp;page=3');
      noWrites(html);

      mocks.owner.mockRejectedValueOnce(new Error('synthetic owner required'));
      mocks.library.mockClear();
      mocks.fsLibrary.mockClear();
      await expect(Knowledge({ searchParams: Promise.resolve(query) })).rejects.toThrow(
        'synthetic owner required',
      );
      expect(mocks.library).not.toHaveBeenCalled();
      expect(mocks.fsLibrary).not.toHaveBeenCalled();
    },
  );

  it.each(['postgres', 'firestore'])(
    'renders legacy and malformed library dates without inventing dates (%s)',
    async (driver) => {
      mocks.driver = driver;
      const fixture = createProductVisualData(false).library.rows[0]?.memory;
      if (!fixture) throw new Error('Expected a saved note fixture');
      const library = {
        rows: [
          {
            memory: {
              ...fixture,
              id: '00000000-0000-4000-8000-000000000021',
              content: 'Malformed legacy timestamps',
              createdAt: new Date('invalid'),
              validFrom: new Date('invalid'),
              validUntil: new Date('invalid'),
            },
            subjectLabel: null,
          },
          {
            memory: {
              ...fixture,
              id: '00000000-0000-4000-8000-000000000022',
              content: 'String timestamp with an invalid end',
              createdAt: '2026-01-02T00:00:00.000Z',
              validFrom: new Date('2026-01-02T00:00:00.000Z'),
              validUntil: new Date('invalid'),
            },
            subjectLabel: null,
          },
          {
            memory: {
              ...fixture,
              id: '00000000-0000-4000-8000-000000000023',
              content: 'Numeric timestamp with missing end',
              createdAt: 1767312000000,
              validFrom: new Date('2026-01-02T00:00:00.000Z'),
              validUntil: undefined,
            },
            subjectLabel: null,
          },
          {
            memory: {
              ...fixture,
              id: '00000000-0000-4000-8000-000000000024',
              content: 'Valid dates with an open end',
              createdAt: new Date(),
              validFrom: new Date('2026-01-02T00:00:00.000Z'),
              validUntil: null,
            },
            subjectLabel: null,
          },
          {
            memory: {
              ...fixture,
              id: '00000000-0000-4000-8000-000000000025',
              content: 'String validity start',
              createdAt: new Date(),
              validFrom: '2026-01-02T00:00:00.000Z',
              validUntil: null,
            },
            subjectLabel: null,
          },
          {
            memory: {
              ...fixture,
              id: '00000000-0000-4000-8000-000000000026',
              content: 'Invalid start with known end',
              createdAt: new Date(),
              validFrom: new Date('invalid'),
              validUntil: new Date('2026-01-03T00:00:00.000Z'),
            },
            subjectLabel: null,
          },
          {
            memory: {
              ...fixture,
              id: '00000000-0000-4000-8000-000000000027',
              content: 'Both validity bounds invalid',
              createdAt: new Date(),
              validFrom: new Date('invalid'),
              validUntil: new Date('invalid'),
            },
            subjectLabel: null,
          },
          {
            memory: {
              ...fixture,
              id: '00000000-0000-4000-8000-000000000028',
              content: 'Null start with known end',
              createdAt: new Date(),
              validFrom: null,
              validUntil: new Date('2026-01-04T00:00:00.000Z'),
            },
            subjectLabel: null,
          },
          {
            memory: {
              ...fixture,
              id: '00000000-0000-4000-8000-000000000029',
              content: 'Both validity bounds null',
              createdAt: new Date(),
              validFrom: null,
              validUntil: null,
            },
            subjectLabel: null,
          },
        ],
        total: 9,
        page: 1,
        totalPages: 1,
      };
      mocks.library.mockResolvedValue(library as never);
      mocks.fsLibrary.mockResolvedValue([library, { subjects: [], sources: [] }] as never);
      const originalRows = structuredClone(library.rows);
      const html = renderToStaticMarkup(
        await Knowledge({ searchParams: Promise.resolve({ view: 'library' }) }),
      );
      expect(html).toContain('Malformed legacy timestamps');
      expect(html).toContain('String timestamp with an invalid end');
      expect(html).toContain('Numeric timestamp with missing end');
      expect(html).toContain('Valid dates with an open end');
      expect(html).toContain('String validity start');
      expect(html).toContain('Invalid start with known end');
      expect(html).toContain('Both validity bounds invalid');
      expect(html).toContain('Null start with known end');
      expect(html).toContain('Both validity bounds null');
      expect(html.match(/Date unavailable/g)).toHaveLength(3);
      expect(html.match(/date unavailable/g)).toHaveLength(9);
      expect(html).toContain('2026-01-02–now');
      expect(html).toContain('2026-01-02–date unavailable');
      expect(html).toContain('date unavailable–2026-01-03');
      expect(html).toContain('date unavailable–date unavailable');
      expect(html).toContain('date unavailable–2026-01-04');
      expect(html).not.toContain('2026-01-02T00:00:00.000Z');
      expect(html).not.toContain('Invalid Date');
      expect(library.rows).toEqual(originalRows);
    },
  );

  it('authenticates a static two-tile hub without reading omitted private panels', async () => {
    const html = renderToStaticMarkup(await Hub());
    expect(html).toContain('What I remember');
    expect(html).toContain('href="/people"');
    expect(html).toContain('/profile/knowledge?view=library');
    expect(mocks.owner).toHaveBeenCalledOnce();
    expect(mocks.pgRead).not.toHaveBeenCalled();
    expect(mocks.fsLoad).not.toHaveBeenCalled();
    expect(mocks.library).not.toHaveBeenCalled();
    noWrites(html);
  });
  it('rejects unauthenticated browse before any data callback', async () => {
    mocks.owner.mockRejectedValueOnce(new Error('unauthorized'));
    await expect(People({ searchParams: Promise.resolve({}) })).rejects.toThrow('unauthorized');
    expect(mocks.pgRead).not.toHaveBeenCalled();
    expect(mocks.people).not.toHaveBeenCalled();
  });
  it.each(['postgres', 'firestore'])(
    'renders bounded directory GET search with q return context (%s)',
    async (driver) => {
      mocks.driver = driver;
      const rows = [
        {
          id: personId,
          name: 'Ada Example',
          relationship: 'friend',
          location: 'Rome',
          group: 'friends',
          trust: 'known',
          birthday: null,
          lastContactAt: null,
        },
      ];
      mocks.people.mockResolvedValue(rows);
      mocks.fsPeople.mockResolvedValue(rows);
      const html = renderToStaticMarkup(
        await People({ searchParams: Promise.resolve({ q: 'Ada' }) }),
      );
      expect(html).toContain(`href="/people/${personId}?q=Ada"`);
      expect(html).toContain('shown in this view');
      expect(html).toContain('method="get"');
      noWrites(html);
      if (driver === 'firestore') {
        expect(mocks.pgRead).not.toHaveBeenCalled();
        expect(mocks.getStore).toHaveBeenCalledOnce();
        expect(mocks.getStore.mock.results[0]?.value).toBe(firestoreStore);
        expect(mocks.terminate).not.toHaveBeenCalled();
      } else {
        expect(mocks.pgOwner).toHaveBeenCalledExactlyOnceWith(pgLease);
        expect(mocks.pgSelfRepository).toHaveBeenCalledExactlyOnceWith(pgSavepoint, ownerId);
        expect(mocks.pgSelf).toHaveBeenCalledOnce();
        expect(mocks.pgFinalFence).toHaveBeenCalledOnce();
        expect(html).not.toContain('?self=1');
      }
    },
  );
  it('withholds PostgreSQL directory results when the final lease fence fails', async () => {
    const { people } = createProductVisualData(false);
    const person = people[0];
    if (!person) throw new Error('Expected a synthetic directory row');
    mocks.people.mockResolvedValue(people);
    mocks.pgFinalFence.mockRejectedValueOnce(new Error('Privacy fence changed'));
    const html = renderToStaticMarkup(await People({ searchParams: Promise.resolve({}) }));
    expect(mocks.pgSelf).toHaveBeenCalledOnce();
    expect(mocks.pgFinalFence).toHaveBeenCalledOnce();
    expect(html).toContain('Could not load this view');
    expect(html).not.toContain(person.name);
    expect(html).not.toContain(`/people/${person.id}`);
  });
  it.each(['wrong-owner', 'erasure', 'unavailable'])(
    'never turns PG %s failure into empty directory',
    async (reason) => {
      mocks.pgRead.mockRejectedValueOnce(new Error(reason));
      const html = renderToStaticMarkup(
        await People({ searchParams: Promise.resolve({ q: 'retained' }) }),
      );
      expect(html).toContain('Could not load this view');
      expect(html).toContain('/people?q=retained');
      expect(mocks.people).not.toHaveBeenCalled();
      expect(html).not.toContain('No people are available');
    },
  );
  it('distinguishes invalid and missing person from read failure', async () => {
    await expect(Person({ params: Promise.resolve({ id: 'invalid' }) })).rejects.toThrow(
      'NOT_FOUND',
    );
    expect(mocks.person).not.toHaveBeenCalled();
    const missing = renderToStaticMarkup(
      await Person({ params: Promise.resolve({ id: personId }) }),
    );
    expect(missing).toContain('Person unavailable');
    expect(missing).toContain('This person is no longer available in this view.');
    expect(mocks.person).toHaveBeenCalledOnce();
    mocks.pgRead.mockRejectedValueOnce(new Error('erasure'));
    const html = renderToStaticMarkup(
      await Person({
        params: Promise.resolve({ id: personId }),
        searchParams: Promise.resolve({ q: 'Ada' }),
      }),
    );
    expect(html).toContain('Person unavailable');
    expect(html).toContain('/people?q=Ada');
  });
  it.each(['postgres', 'firestore'])(
    'only loads library/filter reads for safe cleanup fallback (%s)',
    async (driver) => {
      mocks.driver = driver;
      const html = renderToStaticMarkup(
        await Knowledge({
          searchParams: Promise.resolve({ view: 'cleanup', q: 'held', state: 'review' }),
        }),
      );
      noWrites(html);
      expect(html).toContain('Cleanup is unavailable here');
      expect(html).toContain('Open a saved note or person to review available edits');
      expect(html).not.toContain('Browse only. Editing and cleanup are unavailable');
      expect(html).toContain('method="get"');
      expect(mocks.graph).not.toHaveBeenCalled();
      expect(mocks.map).not.toHaveBeenCalled();
      expect(mocks.fsLoad).not.toHaveBeenCalled();
    },
  );
  it.each(['postgres', 'firestore'])(
    'keeps source-scoped map GET inputs and no library reads (%s)',
    async (driver) => {
      mocks.driver = driver;
      const html = renderToStaticMarkup(
        await Knowledge({
          searchParams: Promise.resolve({
            view: 'map',
            memory: personId,
            family: 'family',
            kind: 'person',
            review: 'unreviewed',
          }),
        }),
      );
      noWrites(html);
      expect(html).toContain('Source note filter');
      expect(html).toContain('Remove source filter');
      expect(html).not.toContain('Start with the memory desk');
      expect(mocks.library).not.toHaveBeenCalled();
      expect(mocks.fsLibrary).not.toHaveBeenCalled();
      const call = (driver === 'postgres' ? mocks.map : mocks.fsMap).mock.calls[0];
      expect(JSON.stringify(call)).toContain(personId);
      expect(JSON.stringify(call)).toContain('unreviewed');
    },
  );
});

function savedHref(html: string, matches: (url: URL) => boolean): string {
  const paths = [...html.matchAll(/href="([^"]+)"/g)].map((match) =>
    (match[1] ?? '').replaceAll('&amp;', '&'),
  );
  const path = paths.find((value) => matches(new URL(value, 'https://assistant.test')));
  if (!path) throw new Error('Expected retained GET link was not rendered');
  return path;
}

// This composes actual proxy ingress and actual server page components with
// named synthetic I/O. HEAD is ingress-only; this is not a browser/HTTP journey.
describe.each(['postgres', 'firestore'])('synthetic retained page journey (%s)', (driver) => {
  it('follows hub, searched directory, positive dossier, return context, library filters and source map', async () => {
    mocks.driver = driver;
    const data = createProductVisualData(false);
    const person = data.dossier.profile.contact;
    const memory = data.library.rows[0]?.memory;
    if (!memory) throw new Error('Expected synthetic source note');
    const pageTwoLibrary = { ...data.library, page: 2, totalPages: 3 };
    const filters = {
      subjects: [{ id: person.id, label: person.name, trust: person.trust }],
      sources: ['manual'],
    };
    mocks.people.mockResolvedValue(data.people);
    mocks.fsPeople.mockResolvedValue(data.people);
    mocks.person.mockResolvedValue(data.dossier);
    mocks.fsPerson.mockResolvedValue(data.dossier);
    mocks.library.mockResolvedValue(pageTwoLibrary as never);
    mocks.filters.mockResolvedValue(filters);
    mocks.fsLibrary.mockResolvedValue([pageTwoLibrary, filters] as never);
    mocks.map.mockResolvedValue(data.map);
    mocks.fsMap.mockResolvedValue(data.map);
    const trace: string[] = [];
    const visited: string[] = [];
    const get = async (path: string, page: (url: URL) => Promise<ReactNode>) => {
      const url = new URL(path, 'https://assistant.test');
      const exact = `${url.pathname}${url.search}`;
      visited.push(exact);
      for (const method of ['GET', 'HEAD']) {
        const response = proxy(new NextRequest(url, { method }));
        trace.push(`${method} ${exact}`);
        expect(response.headers.get('x-middleware-next')).toBe('1');
        expect(response.headers.get('location')).toBeNull();
      }
      const html = renderToStaticMarkup(await page(url));
      noWrites(html);
      return html;
    };
    const hub = await get('/profile', () => Hub());
    const directoryPath = savedHref(hub, (url) => url.pathname === '/people');
    const directory = await get(`${directoryPath}?q=Sam`, (url) =>
      People({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) }),
    );
    const dossierPath = savedHref(directory, (url) => url.pathname === `/people/${person.id}`);
    const dossier = await get(dossierPath, (url) =>
      Person({
        params: Promise.resolve({ id: person.id }),
        searchParams: Promise.resolve({ q: url.searchParams.get('q') ?? undefined }),
      }),
    );
    expect(dossier).toContain(person.name);
    expect(dossier).toContain(data.dossier.profile.facts[0]?.content ?? 'missing synthetic fact');
    expect(dossier).toContain(data.dossier.events[0]?.content ?? 'missing synthetic event');
    const back = savedHref(
      dossier,
      (url) => url.pathname === '/people' && url.searchParams.get('q') === 'Sam',
    );
    const returned = await get(back, (url) =>
      People({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) }),
    );
    expect(returned).toContain(person.name);
    const libraryURL = new URL(
      savedHref(hub, (url) => url.searchParams.get('view') === 'library'),
      'https://assistant.test',
    );
    libraryURL.searchParams.set('q', 'Alex');
    libraryURL.searchParams.set('state', 'review');
    libraryURL.searchParams.set('filter', 'verified');
    libraryURL.searchParams.set('subject', person.id);
    libraryURL.searchParams.set('domain', 'home');
    libraryURL.searchParams.set('source', 'manual');
    libraryURL.searchParams.set('age', '90');
    libraryURL.searchParams.set('connectivity', 'connected');
    libraryURL.searchParams.set('page', '2');
    const libraryPath = `${libraryURL.pathname}${libraryURL.search}`;
    const library = await get(libraryPath, (url) =>
      Knowledge({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) }),
    );
    expect(library).toContain('method="get"');
    expect(library).toContain('Filters (7 active)');
    expect(library).toContain('Search saved notes');
    expect(library).toContain('Open saved note');
    expect(library).toMatch(/<a\b[^>]*class="[^"]*bg-accent[^"]*"[^>]*>Open saved note<\/a>/);
    expect(library).not.toContain('Review / edit saved note');
    expect(library).toContain('Page 2 of 3');
    expect(library).toContain('<details class="rounded-xl border border-edge/60 px-3" open="">');
    const libraryForm = /<form\b[\s\S]*?<\/form>/.exec(library)?.[0] ?? '';
    const filtersStart = libraryForm.indexOf('<details');
    expect(filtersStart).toBeGreaterThan(0);
    expect(libraryForm.indexOf('name="q"')).toBeLessThan(filtersStart);
    expect(libraryForm).not.toContain('name="page"');
    for (const field of [
      'q',
      'state',
      'filter',
      'subject',
      'domain',
      'source',
      'age',
      'connectivity',
    ]) {
      expect([...libraryForm.matchAll(new RegExp(`name="${field}"`, 'g'))]).toHaveLength(1);
    }
    for (const field of ['q', 'filter', 'subject', 'domain', 'source', 'connectivity'])
      expect(library).toContain(`name="${field}"`);
    expect(library).toContain(memory.content);
    const libraryInput =
      driver === 'postgres' ? mocks.library.mock.calls[0]?.[1] : mocks.fsLibrary.mock.calls[0]?.[0];
    expect(libraryInput).toMatchObject({
      query: 'Alex',
      state: 'review',
      filter: 'verified',
      subjectId: person.id,
      domain: 'home',
      source: 'manual',
      ageDays: 90,
      connectivity: 'connected',
      page: 2,
    });
    const nextPageHref = savedHref(
      library,
      (url) => url.pathname === '/profile/knowledge' && url.searchParams.get('page') === '3',
    );
    const nextPageURL = new URL(nextPageHref, 'https://assistant.test');
    for (const [key, value] of Object.entries({
      q: 'Alex',
      state: 'review',
      filter: 'verified',
      subject: person.id,
      domain: 'home',
      source: 'manual',
      age: '90',
      connectivity: 'connected',
    })) {
      expect(nextPageURL.searchParams.get(key)).toBe(value);
    }
    const openNoteHref = savedHref(
      library,
      (url) => url.pathname === `/profile/knowledge/notes/${memory.id}`,
    );
    const openNoteURL = new URL(openNoteHref, 'https://assistant.test');
    const returnTo = openNoteURL.searchParams.get('returnTo');
    expect(returnTo).not.toBeNull();
    const expectedBackParams = {
      view: 'library',
      q: 'Alex',
      state: 'review',
      filter: 'verified',
      subject: person.id,
      domain: 'home',
      source: 'manual',
      age: '90',
      connectivity: 'connected',
      page: '2',
    };
    const noteReturnURL = new URL(returnTo ?? '', 'https://assistant.test');
    expect(noteReturnURL.pathname).toBe('/profile/knowledge');
    for (const [key, value] of Object.entries(expectedBackParams)) {
      expect(noteReturnURL.searchParams.get(key)).toBe(value);
    }
    mocks.noteEditorView.mockResolvedValue({
      snapshot: {
        memoryId: memory.id,
        ownerId: 'synthetic-owner',
        content: memory.content,
        contentHash: 'synthetic-content-hash',
        revision: 'synthetic-revision',
        ownerCorrection: null,
        sourceLabel: 'Synthetic source',
        eligible: false,
      },
      session: null,
      grant: null,
      unavailableReason: 'maintenance',
    });
    const noteDetail = await get(openNoteHref, (url) =>
      SavedNotePage({
        params: Promise.resolve({ id: memory.id }),
        searchParams: Promise.resolve({ returnTo: url.searchParams.get('returnTo') ?? undefined }),
      }),
    );
    const renderedBackHref = savedHref(
      noteDetail,
      (url) => url.pathname === '/profile/knowledge' && url.searchParams.get('page') === '2',
    );
    const renderedBackURL = new URL(renderedBackHref, 'https://assistant.test');
    for (const [key, value] of Object.entries(expectedBackParams)) {
      expect(renderedBackURL.searchParams.get(key)).toBe(value);
    }
    expect(mocks.noteEditorView).toHaveBeenCalledWith(memory.id, undefined);
    const sourceMapPath = savedHref(
      library,
      (url) =>
        url.searchParams.get('view') === 'map' && url.searchParams.get('memory') === memory.id,
    );
    expect(new URL(sourceMapPath, 'https://assistant.test').searchParams.has('page')).toBe(false);
    const map = await get(sourceMapPath, (url) =>
      Knowledge({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) }),
    );
    expect(map).toContain('Source note filter');
    const mapInput =
      driver === 'postgres' ? mocks.map.mock.calls[0]?.[1] : mocks.fsMap.mock.calls[0]?.[0];
    expect(mapInput).toMatchObject({
      sourceMemoryId: memory.id,
      completeOverview: driver === 'firestore',
    });
    expect(trace).toEqual([
      'GET /profile',
      'HEAD /profile',
      'GET /people?q=Sam',
      'HEAD /people?q=Sam',
      `GET /people/${person.id}?q=Sam`,
      `HEAD /people/${person.id}?q=Sam`,
      'GET /people?q=Sam',
      'HEAD /people?q=Sam',
      `GET ${libraryPath}`,
      `HEAD ${libraryPath}`,
      `GET ${openNoteURL.pathname}${openNoteURL.search}`,
      `HEAD ${openNoteURL.pathname}${openNoteURL.search}`,
      `GET ${sourceMapPath}`,
      `HEAD ${sourceMapPath}`,
    ]);
    const writeHandler = vi.fn();
    for (const path of new Set(visited)) {
      const response = proxy(
        new NextRequest(`https://assistant.test${path}`, {
          method: 'POST',
          headers: { 'next-action': 'synthetic-write-action' },
        }),
      );
      if (response.headers.get('x-middleware-next') === '1') writeHandler();
      expect(response.status).toBe(405);
      expect(response.headers.get('x-middleware-next')).toBeNull();
    }
    expect(writeHandler).not.toHaveBeenCalled();
    expect(mocks.owner).toHaveBeenCalledTimes(7);
    if (driver === 'firestore') {
      expect(mocks.pgRead).not.toHaveBeenCalled();
      expect(mocks.people).not.toHaveBeenCalled();
      expect(mocks.person).not.toHaveBeenCalled();
      expect(mocks.library).not.toHaveBeenCalled();
      expect(mocks.map).not.toHaveBeenCalled();
    }
  });
});

const firestoreFailureCases = (['directory', 'dossier', 'library'] as const).flatMap((surface) =>
  ['wrong-owner', 'active-erasure', 'bounded-scan-limit', 'transport'].map((failure) => ({
    surface,
    failure,
  })),
);

it.each(['postgres', 'firestore'] as const)(
  'logs only a sanitized Library load category and preserves the whole-view failure (%s)',
  async (driver) => {
    mocks.driver = driver;
    const querySentinel = 'private-library-query-sentinel';
    const filterSentinel = 'private-library-filter-sentinel';
    const noteSentinel = 'private-library-row-must-not-render';
    const failureMessage = 'private repository failure details';
    const failure = Object.assign(new Error(failureMessage), {
      code:
        driver === 'postgres'
          ? 'POSTGRES_PROFILE_LIBRARY_FILTER_LIMIT'
          : 'FIRESTORE_PROFILE_READ_LIMIT',
    });
    const library = createProductVisualData(false).library;
    const firstRow = library.rows[0];
    if (!firstRow) throw new Error('Expected a synthetic note row');
    const privateLibrary = {
      ...library,
      rows: [{ ...firstRow, memory: { ...firstRow.memory, content: noteSentinel } }],
    };
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    let firestoreContext: Parameters<typeof withMemoryLibraryPhase>[0] | undefined;

    try {
      if (driver === 'postgres') {
        mocks.library.mockResolvedValue(privateLibrary as never);
        mocks.filters.mockRejectedValue(failure);
      } else {
        mocks.fsLibrary.mockImplementation(async (_input, diagnostics) => {
          firestoreContext = diagnostics;
          const [listed] = await Promise.all([
            withMemoryLibraryPhase(diagnostics, 'list', async () => privateLibrary),
            withMemoryLibraryPhase(diagnostics, 'filters', async () => {
              throw failure;
            }),
          ]);
          return [listed, { subjects: [], sources: [] }];
        });
      }

      const html = renderToStaticMarkup(
        await Knowledge({
          searchParams: Promise.resolve({
            view: 'library',
            q: querySentinel,
            page: '3',
            filter: 'verified',
            source: filterSentinel,
          }),
        }),
      );
      const retryPath = savedHref(
        html,
        (url) =>
          url.pathname === '/profile/knowledge' &&
          url.searchParams.get('q') === querySentinel &&
          url.searchParams.get('page') === '3',
      );
      const retry = new URL(retryPath, 'https://assistant.test');
      expect(html).toContain('Could not load this view');
      expect(html).toContain('Try again');
      expect(html).not.toContain(noteSentinel);
      expect(retry.searchParams.get('view')).toBe('library');
      expect(retry.searchParams.get('q')).toBe(querySentinel);
      expect(retry.searchParams.get('page')).toBe('3');
      expect(retry.searchParams.get('filter')).toBe('verified');
      expect(retry.searchParams.get('source')).toBe(filterSentinel);
      noWrites(html);

      const lines = info.mock.calls.map(([line]) => String(line));
      const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(events.map((event) => event.phase)).toEqual(
        driver === 'postgres' ? ['overall'] : ['filters', 'overall'],
      );
      expect(events.every((event) => event.outcome === 'error')).toBe(true);
      expect(events.at(-1)).toMatchObject({
        event: 'memory_library_phase',
        outcome: 'error',
        errorCode: failure.code,
      });
      expect(new Set(events.map((event) => event.requestId)).size).toBe(1);
      expect(lines.join('\n')).not.toContain(querySentinel);
      expect(lines.join('\n')).not.toContain(filterSentinel);
      expect(lines.join('\n')).not.toContain(noteSentinel);
      expect(lines.join('\n')).not.toContain(failureMessage);

      if (driver === 'postgres') {
        expect(mocks.pgRead).toHaveBeenCalledOnce();
        expect(mocks.library).toHaveBeenCalledOnce();
        expect(mocks.filters).toHaveBeenCalledOnce();
        expect(firestoreContext).toBeUndefined();
      } else {
        expect(mocks.fsLibrary).toHaveBeenCalledOnce();
        expect(firestoreContext).toBeDefined();
        expect(events[0]?.requestId).toBe(firestoreContext?.requestId);
        expect(mocks.library).not.toHaveBeenCalled();
        expect(mocks.filters).not.toHaveBeenCalled();
      }
    } finally {
      info.mockRestore();
    }
  },
);

it('keeps Library auth rejection outside the diagnostic load catch', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    mocks.owner.mockRejectedValueOnce(new Error('unauthorized'));
    await expect(Knowledge({ searchParams: Promise.resolve({ view: 'library' }) })).rejects.toThrow(
      'unauthorized',
    );
    expect(info).not.toHaveBeenCalled();
    expect(mocks.pgRead).not.toHaveBeenCalled();
    expect(mocks.library).not.toHaveBeenCalled();
    expect(mocks.filters).not.toHaveBeenCalled();
    expect(mocks.fsLibrary).not.toHaveBeenCalled();
  } finally {
    info.mockRestore();
  }
});

it.each(firestoreFailureCases)(
  'keeps Firestore $surface $failure unavailable with a query-preserving retry',
  async ({ surface, failure }) => {
    mocks.driver = 'firestore';
    const error = new Error(`Synthetic ${failure}`);
    let html: string;
    let retryPath: string;
    if (surface === 'directory') {
      mocks.fsPeople.mockRejectedValueOnce(error);
      html = renderToStaticMarkup(
        await People({ searchParams: Promise.resolve({ q: 'retained' }) }),
      );
      retryPath = '/people?q=retained';
      expect(mocks.getStore).toHaveBeenCalledOnce();
      expect(mocks.getStore.mock.results[0]?.value).toBe(firestoreStore);
      expect(mocks.terminate).not.toHaveBeenCalled();
    } else if (surface === 'dossier') {
      mocks.fsPerson.mockRejectedValueOnce(error);
      html = renderToStaticMarkup(
        await Person({
          params: Promise.resolve({ id: personId }),
          searchParams: Promise.resolve({ q: 'retained' }),
        }),
      );
      retryPath = `/people/${personId}?q=retained`;
      expect(html).toContain('Person unavailable');
      expect(mocks.getStore).toHaveBeenCalledOnce();
      expect(mocks.getStore.mock.results[0]?.value).toBe(firestoreStore);
      expect(mocks.terminate).not.toHaveBeenCalled();
    } else {
      mocks.fsLibrary.mockRejectedValueOnce(error);
      html = renderToStaticMarkup(
        await Knowledge({
          searchParams: Promise.resolve({
            view: 'library',
            q: 'retained',
            filter: 'verified',
            source: 'manual',
          }),
        }),
      );
      retryPath = savedHref(
        html,
        (url) => url.pathname === '/profile/knowledge' && url.searchParams.get('q') === 'retained',
      );
      const retry = new URL(retryPath, 'https://assistant.test');
      expect(retry.searchParams.get('filter')).toBe('verified');
      expect(retry.searchParams.get('source')).toBe('manual');
    }
    expect(html).toContain('Could not load this view');
    expect(savedHref(html, (url) => `${url.pathname}${url.search}` === retryPath)).toBe(retryPath);
    expect(html).toContain('Try again');
    expect(html).not.toMatch(
      /No people are available|No people match|No matching notes|No connected knowledge/,
    );
    expect(mocks.pgRead).not.toHaveBeenCalled();
    expect(mocks.people).not.toHaveBeenCalled();
    expect(mocks.person).not.toHaveBeenCalled();
    expect(mocks.library).not.toHaveBeenCalled();
    expect(mocks.filters).not.toHaveBeenCalled();
    expect(mocks.map).not.toHaveBeenCalled();
    expect(mocks.graph).not.toHaveBeenCalled();
    for (const method of ['GET', 'HEAD']) {
      const response = proxy(new NextRequest(`https://assistant.test${retryPath}`, { method }));
      expect(response.headers.get('x-middleware-next')).toBe('1');
    }
    noWrites(html);
  },
);

function activeMemoryTab(html: string): string[] {
  const nav = memoryNavigation(html);
  return [...nav.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)]
    .filter((match) => match[1]?.includes('aria-current="page"'))
    .map((match) => (match[2] ?? '').replace(/<[^>]*>/g, '').trim());
}

function memoryNavigation(html: string): string {
  const nav = /<nav\b[^>]*aria-label="Memory"[\s\S]*?<\/nav>/.exec(html)?.[0];
  if (!nav) throw new Error('Expected shared Memory navigation');
  return nav;
}

function secondaryMapLink(html: string): { attrs: string; href: string } {
  const match = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].find(
    ([, , content]) => (content ?? '').replace(/<[^>]*>/g, '').trim() === 'Map',
  );
  if (!match) throw new Error('Expected secondary Map link');
  const attrs = match[1] ?? '';
  const href = /\bhref="([^"]+)"/.exec(attrs)?.[1]?.replaceAll('&amp;', '&');
  if (!href) throw new Error('Expected Map destination');
  return { attrs, href };
}

it.each(['postgres', 'firestore'])(
  'switches focused legacy Map to explicit Library and back through actual tab hrefs (%s)',
  async (driver) => {
    mocks.driver = driver;
    const data = createProductVisualData(false);
    const selected = data.map.nodes[0];
    const source = data.library.rows[0]?.memory;
    if (!selected || !source) throw new Error('Expected synthetic focused source fixture');
    mocks.map.mockResolvedValue(data.map);
    mocks.fsMap.mockResolvedValue(data.map);
    mocks.graph.mockResolvedValue({ selected });
    mocks.fsFocus.mockResolvedValue({ selected });
    mocks.library.mockResolvedValue(data.library);
    mocks.filters.mockResolvedValue({ subjects: [], sources: [] });
    mocks.fsLibrary.mockResolvedValue([data.library, { subjects: [], sources: [] }]);
    const context = {
      entity: selected.id,
      memory: source.id,
      q: 'Alex',
      family: 'family',
      kind: 'person',
      review: 'unreviewed',
    };
    const mapRead = driver === 'postgres' ? mocks.map : mocks.fsMap;
    const libraryRead = driver === 'postgres' ? mocks.library : mocks.fsLibrary;
    const mapInput = () =>
      driver === 'postgres' ? mapRead.mock.lastCall?.[1] : mapRead.mock.lastCall?.[0];
    const renderTab = async (path: string) => {
      const url = new URL(path, 'https://assistant.test');
      for (const method of ['GET', 'HEAD']) {
        expect(proxy(new NextRequest(url, { method })).headers.get('x-middleware-next')).toBe('1');
      }
      return renderToStaticMarkup(
        await Knowledge({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) }),
      );
    };
    // Compatibility: an entity with no explicit view still opens the Map.
    const focused = renderToStaticMarkup(
      await Knowledge({ searchParams: Promise.resolve(context) }),
    );
    expect(activeMemoryTab(focused)).toEqual([]);
    expect(secondaryMapLink(focused).attrs).toContain('aria-current="page"');
    expect(mapRead).toHaveBeenCalledTimes(1);
    expect(libraryRead).not.toHaveBeenCalled();
    expect(mapInput()).toMatchObject({ entityId: selected.id, sourceMemoryId: source.id });
    const libraryHref = savedHref(
      memoryNavigation(focused),
      (url) => url.pathname === '/profile/knowledge' && url.searchParams.get('view') === 'library',
    );
    const libraryURL = new URL(libraryHref, 'https://assistant.test');
    for (const [key, value] of Object.entries(context))
      expect(libraryURL.searchParams.get(key)).toBe(value);
    const library = await renderTab(libraryHref);
    expect(activeMemoryTab(library)).toEqual(['Saved notes']);
    expect(library).toContain('Saved notes</h1>');
    expect(libraryRead).toHaveBeenCalledTimes(1);
    expect(mapRead).toHaveBeenCalledTimes(1);
    const libraryInput =
      driver === 'postgres' ? libraryRead.mock.lastCall?.[1] : libraryRead.mock.lastCall?.[0];
    expect(libraryInput).not.toHaveProperty('entityId');
    expect(libraryInput).not.toHaveProperty('sourceMemoryId');
    expect(library).toContain(source.content);
    expect(library).toContain(
      'Map filters are retained for the Map view; they do not filter these notes.',
    );
    expect(library).toContain('Map source note filter retained (not applied to Saved notes)');
    expect(library).not.toContain('aria-label="Selected knowledge item"');
    expect(library).toContain('Filters (0 active)');
    const collapsedFilters = /<details\b[^>]*>[\s\S]*?Filters \(0 active\)[\s\S]*?<\/details>/.exec(
      library,
    )?.[0];
    expect(collapsedFilters).toBeDefined();
    expect(collapsedFilters).not.toContain(' open=""');
    const mapHref = secondaryMapLink(library).href;
    const mapURL = new URL(mapHref, 'https://assistant.test');
    for (const [key, value] of Object.entries(context))
      expect(mapURL.searchParams.get(key)).toBe(value);
    const restored = await renderTab(mapHref);
    expect(activeMemoryTab(restored)).toEqual([]);
    expect(mapRead).toHaveBeenCalledTimes(2);
    expect(libraryRead).toHaveBeenCalledTimes(1);
    expect(mapInput()).toMatchObject({ entityId: selected.id, sourceMemoryId: source.id });
    expect(restored).toContain('aria-label="Selected knowledge item"');
    noWrites(library);
    noWrites(restored);
    if (driver === 'firestore') expect(mocks.pgRead).not.toHaveBeenCalled();
  },
);

it.each(['postgres', 'firestore'])(
  'composes compact Connections GET controls once without losing per-row review context (%s)',
  async (driver) => {
    mocks.driver = driver;
    const data = createProductVisualData(false);
    mocks.map.mockResolvedValue(data.map);
    mocks.fsMap.mockResolvedValue(data.map);
    const html = renderToStaticMarkup(
      await Knowledge({
        searchParams: Promise.resolve({
          view: 'connections',
          q: 'Alex',
          kind: 'person',
          family: 'family',
          review: 'unreviewed',
        }),
      }),
    );
    expect(activeMemoryTab(html)).toEqual(['Connections']);
    const nav = memoryNavigation(html);
    expect(nav).not.toContain('Library');
    expect(nav).toContain('Saved notes');
    expect(nav).toContain('Connections');
    expect(nav).not.toContain('Map');
    expect(html).toContain('aria-label="Memory"');
    expect([...html.matchAll(/aria-label="Memory"/g)]).toHaveLength(1);
    expect(html).not.toContain('aria-label="Knowledge views"');
    expect(secondaryMapLink(html).href).toContain('view=map');
    expect(html.match(/Add connection/g)).toHaveLength(1);
    expect(html.match(/<form/g)).toHaveLength(1);
    expect(html).toContain('Filters (3 active)');
    expect(html.indexOf('Add connection')).toBeLessThan(html.indexOf('<details'));
    expect(html).toContain('Browse Alex');
    expect(html).not.toContain('connectionId=');
    expect(html).not.toContain('to review this connection');
    expect(html).toContain('Editing and removal are unavailable from this list');
    expect(html).toContain('returnTo=');
    const read = driver === 'postgres' ? mocks.map : mocks.fsMap;
    expect(read).toHaveBeenCalledTimes(1);
    const input = driver === 'postgres' ? read.mock.lastCall?.[1] : read.mock.lastCall?.[0];
    expect(input).toMatchObject({ query: 'Alex', kind: 'person', review: 'unreviewed' });
    expect(input.predicates.length).toBeGreaterThan(0);
    expect(html).not.toContain('method="post"');
  },
);
