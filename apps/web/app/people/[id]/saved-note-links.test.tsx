import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProductVisualData } from '../../product-visual-data';

const ports = vi.hoisted(() => ({
  owner: vi.fn(),
  fsOwner: vi.fn(),
  fsFence: vi.fn(),
  fsAfter: vi.fn(),
  fsDossier: vi.fn(),
  getStore: vi.fn(),
  terminate: vi.fn(),
}));

vi.mock('@/auth', () => ({ requireOwner: ports.owner }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
}));
vi.mock('@assistant/config', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  loadConfig: () => ({
    PERSISTENCE_DRIVER: 'firestore',
    FIRESTORE_AGENT_ID: '11111111-1111-4111-8111-111111111111',
    GCP_PROJECT: 'offline-test',
    ASSISTANT_WORKSPACE_ID: 'offline-test',
    FIRESTORE_DATABASE_ID: 'offline-test',
    AUTH_SECRET: 'offline-page-test-secret',
    ASSISTANT_RELEASE_WRITES_PAUSED: false,
    RESTORE_REHEARSAL: false,
  }),
  validateAgentPersistenceConfig: () => [],
}));
vi.mock('@/lib/server', () => ({
  getFirestoreInstallationStore: ports.getStore,
}));
vi.mock('@/lib/firestore-people', () => ({ getFirestorePersonDossier: ports.fsDossier }));
vi.mock('@assistant/firestore', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  assertFirestoreInstallationOwner: ports.fsOwner,
  readPrivacyErasureFence: ports.fsFence,
  assertPrivacyErasureFenceUnchanged: ports.fsAfter,
}));

import PersonPage from './page';

const synthetic = createProductVisualData(false).dossier;
const firestoreStore = Object.freeze({
  fixture: 'database-free-firestore-transport',
  db: Object.freeze({ terminate: ports.terminate }),
});
const personId = synthetic.profile.contact.id;
const returnTo = `/people/${personId}`;
const noteId = synthetic.profile.facts[0]?.id;

beforeEach(() => {
  vi.resetAllMocks();
  ports.getStore.mockReturnValue(firestoreStore);
  ports.owner.mockResolvedValue({ user: { email: 'offline@example.test' } });
  ports.fsOwner.mockResolvedValue('11111111-1111-4111-8111-111111111111');
  ports.fsFence.mockResolvedValue({ fixture: 'privacy-fence' });
  ports.fsAfter.mockResolvedValue(undefined);
  ports.fsDossier.mockResolvedValue(synthetic);
});

describe('real PersonPage saved-note destinations with fake storage ports', () => {
  it('renders an exact saved-note link and remains read-only', async () => {
    const html = renderToStaticMarkup(
      await PersonPage({
        params: Promise.resolve({ id: personId }),
        searchParams: Promise.resolve({}),
      }),
    );

    expect(noteId).toBeTruthy();
    expect(html).toContain('Open saved note');
    expect(html).toContain(
      `href="/profile/knowledge/notes/${noteId}?returnTo=${encodeURIComponent(returnTo)}"`,
    );
    expect(html).not.toMatch(/<form\b[^>]*\bmethod="post"/i);
    expect(html).not.toMatch(/Save changes|Forget source/);
    expect(html).not.toMatch(/name="(?:grant|operationId|formSessionScope)"/);

    expect(ports.fsDossier).toHaveBeenCalledOnce();
    expect(ports.fsOwner).toHaveBeenCalledTimes(2);
    expect(ports.fsFence).toHaveBeenCalledOnce();
    expect(ports.fsAfter).toHaveBeenCalledOnce();
    expect(ports.getStore).toHaveBeenCalledOnce();
    expect(ports.terminate).not.toHaveBeenCalled();
  });
});
