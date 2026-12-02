import { randomUUID } from 'node:crypto';
import { createHouseholdMailConsentService } from '@assistant/application/household-mail-consent';
import { resetConfigForTest } from '@assistant/config';
import {
  createFirestoreHouseholdCalendarConsentRepository,
  createFirestoreHouseholdMailConsentRepository,
  createInstallationStore,
} from '@assistant/firestore';
import type {
  HouseholdCalendarConsentRepository,
  HouseholdMailConsentRepository,
} from '@assistant/persistence';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/household-mail-sharing/route';
import { HouseholdMailSharing, inviteMailParticipant } from '@/app/settings/household-mail-sharing';
import { withDisposableTestDatabase } from '../../../packages/db/src/disposable-test-database.js';

const fixture = vi.hoisted(() => ({ runtime: vi.fn(), owner: vi.fn(), requireOwner: vi.fn() }));
vi.mock('@/auth', () => ({
  authMode: 'passkey',
  isAuthed: fixture.owner,
  requireOwner: fixture.requireOwner,
}));
vi.mock('./household-mail-runtime', () => ({ householdMailRuntime: fixture.runtime }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const origin = 'https://assistant.example.test';
const url = `${origin}/api/household-mail-sharing`;
const owner = 'adult-a@example.test';
const adult = 'adult-b@example.test';
const replacement = 'adult-c@example.test';
const meta = 'https://www.googleapis.com/auth/gmail.metadata';
const marker = 'SYNTHETIC MESSAGE CONTENT MUST NEVER APPEAR';
const request = (body: Record<string, string>, cookie = '', from = origin) =>
  new Request(url, {
    method: 'POST',
    headers: { origin: from, cookie },
    body: new URLSearchParams(body),
  });
const cookieOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .filter((value) => !value?.endsWith('='))
    .join('; ');
const revisionOf = (html: string) => html.match(/name="revision" value="([^"]+)"/)?.[1] ?? '';

describe.each(['postgres', 'firestore'] as const)('G4 household mail on %s', (driver) => {
  const enabled =
    driver === 'postgres'
      ? !!process.env.ASSISTANT_TEST_TARGET_TOKEN
      : /^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    try {
      await cleanup?.();
    } finally {
      vi.unstubAllEnvs();
      resetConfigForTest();
    }
  });

  async function runJourney(db?: ReturnType<typeof import('@assistant/db')['createDb']>) {
    vi.stubEnv('MCP_ENC_KEY', 'b'.repeat(64));
    vi.stubEnv('PERSISTENCE_DRIVER', 'postgres');
    resetConfigForTest();
    const ownerId: string = randomUUID();
    let repository: HouseholdMailConsentRepository;
    let calendar: HouseholdCalendarConsentRepository;
    let sideEffects: () => Promise<unknown>;
    if (db) {
      const {
        createPostgresHouseholdMailConsentRepository,
        createPostgresHouseholdCalendarConsentRepository,
      } = await import('@assistant/db');
      const { sql } = await import('drizzle-orm');
      await db.execute(sql`INSERT INTO agents (id, name, email, workspace_prefix)
          VALUES (${ownerId}, 'Synthetic owner', ${owner}, 'synthetic-g4-mail')`);
      // Apply only in the allocator-owned test database while 0152 is being frozen.
      await db.execute(sql`CREATE TABLE IF NOT EXISTS household_mail_consents (
        agent_id uuid PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
        state jsonb NOT NULL
      )`);
      repository = createPostgresHouseholdMailConsentRepository(db);
      calendar = createPostgresHouseholdCalendarConsentRepository(db);
      sideEffects = () =>
        db.execute(sql`
        SELECT (SELECT count(*) FROM email_ingest) AS ingest,
        (SELECT count(*) FROM messages) AS messages,
        (SELECT count(*) FROM tasks) AS tasks,
        (SELECT count(*) FROM memories) AS memories,
        (SELECT count(*) FROM model_calls) AS model_calls,
        (SELECT count(*) FROM model_call_audit) AS model_audit`);
    } else {
      const store = createInstallationStore({
        projectId: 'demo-g4-household',
        installationId: `mail-${ownerId}`,
      });
      cleanup = async () => {
        await store.db.recursiveDelete(store.root);
        await store.db.terminate();
      };
      await store.doc('agents', ownerId).set({ id: ownerId });
      repository = createFirestoreHouseholdMailConsentRepository(store);
      calendar = createFirestoreHouseholdCalendarConsentRepository(store);
      sideEffects = async () =>
        Promise.all(
          [
            'emailIngest',
            'messages',
            'tasks',
            'memories',
            'modelCalls',
            'modelCallAudit',
            'ownerNotices',
          ].map(async (name) => (await store.collection(name).limit(1).get()).size),
        );
    }

    const calendarGrant = {
      revision: randomUUID(),
      invitation: { id: randomUUID(), email: adult },
      participant: {
        generation: randomUUID(),
        subject: 'synthetic-calendar-subject',
        email: adult,
        sealedRefreshToken: 'synthetic-calendar-credential',
        grant: {
          calendarId: 'synthetic-calendar',
          label: 'Family',
          visibility: 'busy' as const,
          audienceEmail: owner,
          audience: 'owner_settings' as const,
        },
      },
    };
    expect(await calendar.replace(ownerId, null, calendarGrant)).toBe(true);

    let user = adult;
    let verifiedMailbox = adult;
    let nonce = '';
    let scopes = `openid email ${meta}`;
    let unread = 0;
    let offline = false;
    let wrongLabel = false;
    let failRefresh = false;
    let pending: { entered: () => void; wait: Promise<void> } | null = null;
    const calls: string[] = [];
    const provider: typeof fetch = async (input, init) => {
      const endpoint = new URL(String(input));
      if (endpoint.hostname === 'oauth2.googleapis.com') {
        const params = new URLSearchParams(String(init?.body));
        const mode = params.get('grant_type');
        calls.push(String(mode));
        if (mode === 'refresh_token' && failRefresh)
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        return Response.json({
          access_token: 'synthetic-access',
          token_type: 'Bearer',
          ...(mode === 'authorization_code'
            ? { id_token: 'synthetic-id', refresh_token: 'synthetic-refresh', scope: scopes }
            : {}),
        });
      }
      expect(endpoint.origin).toBe('https://gmail.googleapis.com');
      const path = endpoint.pathname.replace('/gmail/v1/users/me', '');
      calls.push(path);
      if (path === '/profile') {
        expect(endpoint.searchParams.get('fields')).toBe('emailAddress');
        return Response.json({ emailAddress: verifiedMailbox });
      }
      if (path === '/labels') {
        expect(endpoint.searchParams.get('fields')).toBe('labels(id,name,type)');
        return Response.json({
          labels: [
            { id: 'INBOX', type: 'system', name: 'Inbox' },
            { id: 'Label_123', type: 'user', name: '<Household>' },
          ],
        });
      }
      expect(path).toBe('/labels/Label_123');
      if (endpoint.searchParams.get('fields') === 'id,name,type')
        return Response.json({ id: 'Label_123', type: 'user', name: '<Household>' });
      expect(endpoint.searchParams.get('fields')).toBe('id,type,messagesUnread');
      if (pending) {
        pending.entered();
        await pending.wait;
      }
      if (offline) return Response.json({}, { status: 503 });
      return Response.json({
        id: wrongLabel ? 'Label_456' : 'Label_123',
        type: 'user',
        messagesUnread: unread,
        subject: marker,
        snippet: marker,
        payload: marker,
      });
    };
    let clock = Date.parse('2030-01-01T12:00:00Z');
    const service = createHouseholdMailConsentService({
      ownerId,
      ownerEmail: owner,
      assistantEmail: 'assistant@example.test',
      installation: `synthetic-${driver}`,
      epoch: randomUUID(),
      secret: 'b'.repeat(64),
      repository,
      oauth: { clientId: 'mock-mail-client', clientSecret: 'mock-mail-secret', callbackUrl: url },
      now: () => clock,
      fetcher: provider,
      verifyIdentity: async (id, audience) => {
        expect([id, audience]).toEqual(['synthetic-id', 'mock-mail-client']);
        return { sub: `subject-for-${user}`, email: user, email_verified: true, nonce };
      },
    });
    let authed = true;
    fixture.runtime.mockResolvedValue(service);
    fixture.owner.mockImplementation(async () => authed);
    fixture.requireOwner.mockImplementation(async () => {
      if (!authed) throw new Error('Sign in first.');
    });
    const ownerPanel = async () => renderToStaticMarkup(await HouseholdMailSharing());
    const invite = async (email: string) => {
      const form = new FormData();
      form.set('email', email);
      return inviteMailParticipant(form);
    };
    const ownerCall = (action: string, ref = '') => POST(request({ action, ref }));
    const settings = (session: string) =>
      GET(new Request(url, { headers: { cookie: session } })).then((r) => r.text());
    const finish = async (action: 'begin' | 'verify-withdrawal', invite = '') => {
      const begin = await POST(request({ action, invite }));
      expect(begin.status).toBe(303);
      const params = new URL(begin.headers.get('location') ?? '').searchParams;
      expect(params.get('scope')).toBe(scopes);
      nonce = params.get('nonce') ?? '';
      const callback = new URL(url);
      callback.search = new URLSearchParams({
        state: params.get('state') ?? '',
        code: 'mock-code',
      }).toString();
      return GET(new Request(callback, { headers: { cookie: cookieOf(begin) } }));
    };
    const signIn = async () => {
      const invitation = new URL((await service.ownerSettings()).invitation ?? '');
      const token = invitation.searchParams.get('invite') ?? '';
      const response = await finish('begin', token);
      expect(response.status).toBe(303);
      expect((await POST(request({ action: 'begin', invite: token }))).status).toBe(409);
      return cookieOf(response);
    };
    const approve = async (session: string, id = 'Label_123') =>
      POST(
        request(
          { action: 'approve', revision: revisionOf(await settings(session)), label: id },
          session,
        ),
      );
    const baseline = await sideEffects();
    expect(await (await ownerCall('count')).json()).toEqual({ state: 'off' });
    expect(await ownerPanel()).toContain('Household mail sharing is off.');
    expect(calls).toEqual([]);
    authed = false;
    await expect(invite(adult)).rejects.toThrow('Sign in first.');
    authed = true;
    await invite(adult);
    const expired =
      new URL((await service.ownerSettings()).invitation ?? '').searchParams.get('invite') ?? '';
    clock += 24 * 3600_000;
    expect((await POST(request({ action: 'begin', invite: expired }))).status).toBe(409);
    await invite(adult);
    const session = await signIn();
    calls.length = 0;
    expect(await (await ownerCall('count')).json()).toEqual({ state: 'off' });
    expect(calls).toEqual([]);
    const picker = await (await POST(request({ action: 'labels' }, session))).text();
    expect(picker).toContain('&lt;Household&gt;');
    expect(picker).not.toContain('>Inbox<');
    expect((await approve(session, 'INBOX')).status).toBe(409);
    expect((await approve(session)).status).toBe(303);
    expect((await repository.read(ownerId))?.participant?.grant).toEqual({
      audience: owner,
      labelId: 'Label_123',
      use: 'owner-settings',
      category: 'household-logistics',
      field: 'unread-count',
    });
    calls.length = 0;
    expect(await ownerPanel()).toContain('View shared count');
    expect(calls).toEqual([]);
    authed = false;
    expect((await ownerCall('count')).status).toBe(401);
    authed = true;
    expect(
      (await POST(request({ action: 'count' }, '', 'https://other.example.test'))).status,
    ).toBe(403);
    expect(calls).toEqual([]);
    const response = await ownerCall('count');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const zero = await response.json();
    expect(zero).toEqual({ state: 'active', unread: 0, reference: expect.any(String) });
    expect(calls).toEqual(['refresh_token', '/profile', '/labels/Label_123']);
    calls.length = 0;
    expect(await (await ownerCall('permission', zero.reference)).json()).toEqual({
      state: 'active',
    });
    expect(calls).toEqual([]);

    offline = true;
    expect(await (await ownerCall('count')).json()).toEqual({ state: 'unavailable' });
    offline = false;
    wrongLabel = true;
    expect(await (await ownerCall('count')).json()).toEqual({ state: 'unavailable' });
    wrongLabel = false;
    failRefresh = true;
    calls.length = 0;
    expect(await (await ownerCall('count')).json()).toEqual({ state: 'unavailable' });
    expect(calls).toEqual(['refresh_token']);
    failRefresh = false;

    await invite(replacement);
    const nextInvitation =
      new URL((await service.ownerSettings()).invitation ?? '').searchParams.get('invite') ?? '';
    expect((await finish('begin', nextInvitation)).status).toBe(400);
    expect((await (await ownerCall('count')).json()).state).toBe('active');
    user = replacement;
    expect((await finish('begin', nextInvitation)).status).toBe(400);
    verifiedMailbox = replacement;
    const newSession = await signIn();
    calls.length = 0;
    expect(await (await ownerCall('count')).json()).toEqual({ state: 'off' });
    expect(await (await ownerCall('permission', zero.reference)).json()).toEqual({
      state: 'off',
    });
    expect(calls).toEqual([]);
    expect((await GET(new Request(url, { headers: { cookie: session } }))).status).toBe(401);
    expect((await approve(newSession)).status).toBe(303);

    unread = 4;
    const active = await (await ownerCall('count')).json();
    expect(active).toEqual({ state: 'active', unread: 4, reference: expect.any(String) });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    pending = { entered: entered.resolve, wait: release.promise };
    const inFlight = ownerCall('count');
    await entered.promise;
    calls.length = 0;
    scopes = 'openid email';
    try {
      expect((await finish('verify-withdrawal')).status).toBe(303);
      expect(calls).toEqual(['authorization_code']);
    } finally {
      release.resolve();
    }
    expect(await (await inFlight).json()).toEqual({ state: 'off' });
    calls.length = 0;
    expect(await (await ownerCall('permission', active.reference)).json()).toEqual({
      state: 'off',
    });
    expect(await (await ownerCall('count')).json()).toEqual({ state: 'off' });
    expect(calls).toEqual([]);
    const stored = JSON.stringify(await repository.read(ownerId));
    expect(stored).not.toMatch(/synthetic-refresh|SYNTHETIC MESSAGE|unread|Label_123/);
    expect(await sideEffects()).toEqual(baseline);
    expect(await calendar.read(ownerId)).toEqual(calendarGrant);
  }

  it.skipIf(!enabled)(
    'enforces independent Settings consent before metadata and discards stale data',
    async () => {
      if (driver === 'firestore') return runJourney();
      const { createDb } = await import('@assistant/db');
      return withDisposableTestDatabase(async (_client, databaseUrl) => {
        const db = createDb(databaseUrl);
        try {
          await runJourney(db);
        } finally {
          await db.$client.end({ timeout: 5 });
        }
      });
    },
    60_000,
  );
});
