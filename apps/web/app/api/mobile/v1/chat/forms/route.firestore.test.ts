import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { createInstallationStore } from '@assistant/firestore';
import { describe, it, vi } from 'vitest';
import { seedSavedPlanningCard, verifySavedCardForm } from './saved-card.test-support';

// Vitest runs without Next's browser-session context. Native bearer verification
// still runs through the real mobile authentication code.
vi.mock('@/auth', () => ({
  isAuthed: () => {
    throw new Error('Mobile form requests should not use a browser session');
  },
}));

const localEmulator = /^(?:127\.0\.0\.1|localhost):\d+$/.test(
  process.env.FIRESTORE_EMULATOR_HOST ?? '',
);

describe.skipIf(!localEmulator)('saved iPhone card form through the real Firestore route', () => {
  it('admits a saved form once and reads back the same receipt on replay', async () => {
    const projectId = 'demo-assistant-test';
    const installationId = `mobile-saved-form-${randomUUID()}`;
    const ownerId = randomUUID();
    const bearer = randomUUID();
    vi.stubEnv('PERSISTENCE_DRIVER', 'firestore');
    vi.stubEnv('GCP_PROJECT', projectId);
    vi.stubEnv('ASSISTANT_WORKSPACE_ID', installationId);
    vi.stubEnv('FIRESTORE_DATABASE_ID', '(default)');
    vi.stubEnv('FIRESTORE_AGENT_ID', ownerId);
    vi.stubEnv(
      'FIRESTORE_EMBEDDING_SPACE',
      '{"provider":"openai","model":"text-embedding-3-small","dimensions":1536,"revision":"1"}',
    );
    vi.stubEnv('MOBILE_API_TOKEN', bearer);
    vi.stubEnv('ASSISTANT_MODULES', 'minimal');
    vi.stubEnv('QUEUE_DRIVER', 'local');
    vi.stubEnv('CANARY_ENABLED', 'false');
    vi.stubEnv('LOCATION_PING_SECRET', '');
    resetConfigForTest();

    const store = createInstallationStore({ projectId, installationId });
    try {
      const submission = await seedSavedPlanningCard(store, ownerId);
      const { POST } = await import('./route');
      await verifySavedCardForm(store, ownerId, submission, (body, authenticated) =>
        POST(
          new Request('http://localhost/api/mobile/v1/chat/forms', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(authenticated ? { authorization: `Bearer ${bearer}` } : {}),
            },
            body,
          }),
        ),
      );
    } finally {
      await store.db.recursiveDelete(store.root);
      await store.db.terminate();
      vi.unstubAllEnvs();
      resetConfigForTest();
    }
  });
});
