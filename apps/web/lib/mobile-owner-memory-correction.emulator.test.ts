import { createHash, randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { createInstallationStore } from '@assistant/firestore';
import { embeddingSpaceIdentityKey, ownerEditorPrivacyDigest } from '@assistant/persistence';
import { afterEach, expect, it, vi } from 'vitest';

// The native route authenticates the real configured bearer; cookie sessions are absent.
vi.mock('@/auth', () => ({ isAuthed: async () => null }));
const embed = vi.hoisted(() => vi.fn());
vi.mock('@assistant/core/model-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@assistant/core/model-router')>();
  return {
    ...actual,
    ModelRouter: class extends actual.ModelRouter {
      override embed = embed;
    },
  };
});

const host = process.env.FIRESTORE_EMULATOR_HOST;
const localEmulator = Boolean(host && /^(127\.0\.0\.1|localhost):\d+$/.test(host));
const space = { provider: 'vertex', model: 'fixture-embedding', dimensions: 768, revision: '1' };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

afterEach(() => {
  embed.mockReset();
  vi.unstubAllEnvs();
  resetConfigForTest();
});

it.skipIf(!localEmulator)(
  'saves and reopens an authorized mobile correction on Firestore',
  async () => {
    const projectId = 'demo-assistant-test';
    const installationId = `mobile-memory-correction-${randomUUID()}`;
    const ownerId = randomUUID();
    const memoryId = randomUUID();
    const epoch = randomUUID();
    const token = 'synthetic-mobile-correction-bearer';
    const now = new Date();
    const original = 'The fictional meeting is on Tuesday.';
    const corrected = 'The fictional meeting is on Wednesday.';
    const contentHash = hash(original);
    for (const [key, value] of Object.entries({
      PERSISTENCE_DRIVER: 'firestore',
      DATABASE_URL: 'postgres://offline:offline@127.0.0.1:1/offline_test',
      GCP_PROJECT: projectId,
      ASSISTANT_WORKSPACE_ID: installationId,
      FIRESTORE_AGENT_ID: ownerId,
      FIRESTORE_DATABASE_ID: '(default)',
      FIRESTORE_EMBEDDING_SPACE: JSON.stringify(space),
      MOBILE_API_TOKEN: token,
      MOBILE_API_TOKEN_SECRET_NAME: '',
      AUTH_SECRET: 'synthetic-memory-correction-secret-for-the-emulator',
      LLM_PROVIDER: 'vertex',
      ASSISTANT_MODULES: 'minimal',
      QUEUE_DRIVER: 'local',
    }))
      vi.stubEnv(key, value);
    resetConfigForTest();
    const store = createInstallationStore({ projectId, installationId, databaseId: '(default)' });
    const vector = [1, ...Array<number>(space.dimensions - 1).fill(0)];
    embed.mockResolvedValue([vector]);
    const { getFirestoreInstallationStore, loadOwnerMemoryCorrectionAuthorizationState } =
      await import('./server.js');
    try {
      await Promise.all([
        store.doc('agents', ownerId).set({ id: ownerId }),
        store.doc('maintenanceCursors', `owner-editor-epoch:${ownerId}`).set({
          name: `owner-editor-epoch:${ownerId}`,
          updatedAt: now,
          cursor: JSON.stringify({
            ownerId,
            epoch,
            ready: true,
            privacyGenerationDigest: ownerEditorPrivacyDigest(null),
          }),
        }),
        store.doc('memories', memoryId).set({
          id: memoryId,
          agentId: ownerId,
          category: 'knowledge',
          content: original,
          contentHash,
          createdAt: now,
          source: 'manual',
          sourceTaskId: null,
          subjectContactId: null,
          expiresAt: null,
          supersededById: null,
          quarantined: false,
          kind: 'fact',
          domain: 'home',
          originTrust: 'known',
          ownerConfirmed: false,
          confidence: '0.70',
          importance: 3,
          pinned: false,
          validFrom: null,
          validUntil: null,
          goalId: null,
          embedding: vector,
          embeddingSpaceKey: embeddingSpaceIdentityKey(space),
          lastAccessedAt: null,
          lastConsolidatedAt: null,
        }),
        store
          .doc('memoryContentHashes', contentHash)
          .set({ contentHash, memoryId, agentId: ownerId }),
      ]);
      const before = await loadOwnerMemoryCorrectionAuthorizationState(ownerId, memoryId);
      expect(before?.snapshot).toMatchObject({ eligible: true, content: original });
      if (!before?.context) throw new Error('Missing emulator editor context');

      const { POST: authorize } = await import(
        '../app/api/mobile/v1/memory/[id]/correction/authorize/route.js'
      );
      const { POST: apply } = await import(
        '../app/api/mobile/v1/memory/[id]/correction/[operationId]/apply/route.js'
      );
      const { GET: readStatus } = await import(
        '../app/api/mobile/v1/memory/[id]/correction/[operationId]/status/route.js'
      );
      const root = `http://localhost/api/mobile/v1/memory/${memoryId}/correction`;
      const fields = {
        expectedContentHash: contentHash,
        expectedMemoryRevision: before.snapshot.revision,
        content: corrected,
      };
      const request = (suffix: string, body?: unknown, proof?: string, bearer = token) =>
        new Request(root + suffix, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            authorization: `Bearer ${bearer}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(proof ? { 'x-owner-memory-correction-authorization': proof } : {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

      const authorizeContext = { params: Promise.resolve({ id: memoryId }) };
      const authorizationBody = { version: 1, intent: 'authorize', ...fields };
      expect(
        (
          await authorize(
            request('/authorize', authorizationBody, undefined, 'wrong'),
            authorizeContext,
          )
        ).status,
      ).toBe(401);
      const issued = await authorize(request('/authorize', authorizationBody), authorizeContext);
      expect(issued.status).toBe(200);
      expect(embed).not.toHaveBeenCalled();
      const { operationId, authorization } = await issued.json();
      const context = { params: Promise.resolve({ id: memoryId, operationId }) };
      const submission = {
        version: 1,
        intent: 'apply',
        command: 'correct_owner_memory',
        operationId,
        memoryId,
        ...fields,
      };
      const submit = () =>
        apply(request(`/${operationId}/apply`, submission, authorization), context);
      const applied = await submit();
      const receipt = await applied.json();
      expect({ status: applied.status, receipt }).toMatchObject({
        status: 200,
        receipt: {
          authority: 'operation_receipt',
          outcome: 'saved',
          operationId,
          ids: { memoryId },
        },
      });
      const status = await readStatus(
        request(`/${operationId}/status`, undefined, authorization),
        context,
      );
      expect(status.status).toBe(200);
      expect(await status.json()).toEqual(receipt);
      const replay = await submit();
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(receipt);
      expect(embed).toHaveBeenCalledTimes(1);
      expect(embed).toHaveBeenCalledWith([corrected], { expectedSpace: space });
      expect((await store.doc('memories', memoryId).get()).data()).toMatchObject({
        agentId: ownerId,
        content: corrected,
        contentHash: hash(corrected),
      });
    } finally {
      await store.db.recursiveDelete(store.root);
      await store.db.terminate();
      await getFirestoreInstallationStore().db.terminate();
    }
  },
  30_000,
);
