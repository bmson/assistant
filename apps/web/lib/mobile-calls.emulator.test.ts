import { randomUUID } from 'node:crypto';
import { createInstallationStore, FirestoreCallSessionRepository } from '@assistant/firestore';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ mobile: vi.fn() }));
vi.mock('@/mobile-auth', () => ({
  isMobileAuthed: auth.mobile,
  mobileJson: (body: unknown, init?: ResponseInit) => Response.json(body, init),
  mobileUnauthorized: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
}));

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const localEmulator = /^(?:127\.0\.0\.1|localhost):\d+$/.test(emulatorHost);

describe.skipIf(!localEmulator)('Firestore mobile call readback with PostgreSQL offline', () => {
  const installationId = `mobile-calls-${randomUUID()}`;
  const agentId = randomUUID();
  const otherAgentId = randomUUID();
  const store = createInstallationStore({ projectId: 'demo-assistant-test', installationId });
  const url = (id: string) => `http://localhost/api/mobile/v1/calls/${id}`;
  const createCall = (owner: string, contactName: string) =>
    new FirestoreCallSessionRepository(store, owner).create({
      id: randomUUID(),
      agentId: owner,
      taskId: randomUUID(),
      toolCallId: randomUUID(),
      status: 'completed',
      to: '+14155550123',
      contactName,
      brief: { goal: 'Ask about opening hours' },
      voiceModel: 'openai:gpt-realtime-2.1',
      voiceRoute: null,
      maxMinutes: 10,
      streamTokenHash: 'hash-readback',
      callbackToken: 'wake',
      reservationId: 'res',
    });

  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://assistant:assistant@127.0.0.1:1/offline_test');
    vi.stubEnv('PERSISTENCE_DRIVER', 'firestore');
    vi.stubEnv('ASSISTANT_MODULES', 'minimal');
    vi.stubEnv('ASSISTANT_WORKSPACE_ID', installationId);
    vi.stubEnv('FIRESTORE_AGENT_ID', agentId);
    vi.stubEnv(
      'FIRESTORE_EMBEDDING_SPACE',
      '{"provider":"openai","model":"text-embedding-3-small","dimensions":1536,"revision":"1"}',
    );
    vi.stubEnv('GCP_PROJECT', 'demo-assistant-test');
    vi.stubEnv('QUEUE_DRIVER', 'local');
    vi.stubEnv('CANARY_ENABLED', 'false');
    vi.stubEnv('LOCATION_PING_SECRET', '');
    vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
    auth.mobile.mockResolvedValue(true);
  });

  afterAll(async () => {
    await store.db.recursiveDelete(store.root);
    await store.db.terminate();
    vi.unstubAllEnvs();
  });

  it('admits the exact call route through the Firestore proxy', async () => {
    const { proxy } = await import('../proxy.js');
    const status = (path: string, method = 'GET') =>
      proxy(new NextRequest(`http://localhost${path}`, { method })).status;
    const id = randomUUID();
    expect(status(`/api/mobile/v1/calls/${id}`)).toBe(200);
    expect(status('/api/mobile/v1/calls/not-a-call')).toBe(503);
  });

  it("returns the owner's call and hides another owner's or a missing call", async () => {
    const { GET } = await import('../app/api/mobile/v1/calls/[id]/route.js');
    const { getDb } = await import('./server.js');
    expect(() => getDb()).toThrow('PostgreSQL-backed web surface is unavailable');
    const read = (id: string) => GET(new Request(url(id)), { params: Promise.resolve({ id }) });

    const own = await createCall(agentId, 'Fictional Bistro');
    const foreign = await createCall(otherAgentId, 'Fictional Bakery');

    const owned = await read(own.id);
    expect(owned.status).toBe(200);
    expect(await owned.json()).toMatchObject({
      call: {
        id: own.id,
        taskId: own.taskId,
        to: '+14155550123',
        contactName: 'Fictional Bistro',
        status: 'completed',
      },
    });

    for (const id of [foreign.id, randomUUID()]) {
      const hidden = await read(id);
      expect(hidden.status).toBe(404);
      expect(await hidden.json()).toEqual({ error: 'call not found' });
    }

    const malformed = await read('not-a-call');
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: 'invalid call id' });
  });

  it('authenticates before reading', async () => {
    const { GET } = await import('../app/api/mobile/v1/calls/[id]/route.js');
    auth.mobile.mockResolvedValueOnce(false);
    const id = randomUUID();
    const denied = await GET(new Request(url(id)), { params: Promise.resolve({ id }) });
    expect(denied.status).toBe(401);
  });
});
