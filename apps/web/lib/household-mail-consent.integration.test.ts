import { randomUUID } from 'node:crypto';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import {
  createFirestoreHouseholdCalendarConsentRepository,
  createFirestoreHouseholdMailConsentRepository,
  createInstallationStore,
} from '@assistant/firestore';
import type {
  HouseholdCalendarConsentRepository,
  HouseholdMailConsent,
  HouseholdMailConsentRepository,
} from '@assistant/persistence';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/household-mail-sharing/route';
import { HouseholdMailSharing, inviteMailParticipant } from '@/app/settings/household-mail-sharing';
import { createIsolatedTestDatabase } from '../../../scripts/isolated-test-database.fixture.js';
import { recoverHouseholdMail } from '../../../scripts/recover-household-mail.js';
import { householdMailRuntime } from './household-mail-runtime';

const fixture = vi.hoisted(() => ({
  fetcher: vi.fn(),
  verifyIdentity: vi.fn(),
  verifyAddonToken: vi.fn(),
  fetchAddon: vi.fn(),
  now: vi.fn(),
  authMode: 'passkey',
  owner: vi.fn(),
  requireOwner: vi.fn(),
}));
vi.mock('@/auth', () => ({
  get authMode() {
    return fixture.authMode;
  },
  isAuthed: fixture.owner,
  requireOwner: fixture.requireOwner,
}));
vi.mock('@assistant/application/household-mail-consent', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@assistant/application/household-mail-consent')>();
  return {
    ...actual,
    createHouseholdMailConsentService: (
      options: Parameters<typeof actual.createHouseholdMailConsentService>[0],
    ) =>
      actual.createHouseholdMailConsentService({
        ...options,
        fetcher: fixture.fetcher,
        verifyIdentity: fixture.verifyIdentity,
        now: fixture.now,
      }),
  };
});
vi.mock('@assistant/application/household-school-gmail-addon', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@assistant/application/household-school-gmail-addon')>();
  return {
    ...actual,
    respondToHouseholdSchoolAddon: (
      ...args: Parameters<typeof actual.respondToHouseholdSchoolAddon>
    ) =>
      actual.respondToHouseholdSchoolAddon(args[0], args[1], args[2], args[3], {
        verify: fixture.verifyAddonToken,
        fetcher: fixture.fetchAddon,
      }),
  };
});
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

// The web's household mail consent runtime reads Firestore only (PostgreSQL retirement 2b).
// The PostgreSQL branches left in this file go in stage 4.
const drivers: readonly ('postgres' | 'firestore')[] = ['firestore'];
describe.each(drivers)('G4 household mail on %s', (driver) => {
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
      vi.unstubAllGlobals();
      resetConfigForTest();
    }
  });

  async function runJourney(db?: ReturnType<typeof import('@assistant/db')['createDb']>) {
    vi.stubEnv('MCP_ENC_KEY', 'b'.repeat(64));
    vi.stubEnv('PERSISTENCE_DRIVER', 'postgres');
    resetConfigForTest();
    const ownerId = db
      ? await (await import('@assistant/db')).assertPostgresInstallationOwner(db)
      : randomUUID();
    const installationId = `mail-${ownerId}`;
    let repository: HouseholdMailConsentRepository;
    let calendar: HouseholdCalendarConsentRepository;
    let sideEffects: () => Promise<unknown>;
    let restoreRow: (state: HouseholdMailConsent) => Promise<unknown>;
    if (db) {
      vi.stubGlobal('__assistantDb', db);
      const {
        createPostgresHouseholdMailConsentRepository,
        createPostgresHouseholdCalendarConsentRepository,
      } = await import('@assistant/db');
      const { sql } = await import('drizzle-orm');
      restoreRow = (state) =>
        db.execute(sql`UPDATE household_mail_consents
        SET state = ${JSON.stringify(state)}::text::jsonb WHERE agent_id = ${ownerId}`);
      repository = createPostgresHouseholdMailConsentRepository(db);
      calendar = createPostgresHouseholdCalendarConsentRepository(db);
      sideEffects = () =>
        db.execute(sql`
        SELECT (SELECT count(*) FROM email_ingest) AS ingest,
        (SELECT count(*) FROM signals) AS signals,
        (SELECT count(*) FROM messages) AS messages,
        (SELECT count(*) FROM tasks) AS tasks,
        (SELECT count(*) FROM memories) AS memories,
        (SELECT count(*) FROM model_calls) AS model_calls,
        (SELECT count(*) FROM model_call_audit) AS model_audit,
        (SELECT count(*) FROM notification_outbox) AS notification_outbox`);
    } else {
      const store = createInstallationStore({
        projectId: 'demo-g4-household',
        installationId,
      });
      vi.stubGlobal('__assistantFirestoreStore', store);
      cleanup = async () => {
        await store.db.recursiveDelete(store.root);
        await store.db.terminate();
      };
      await store.doc('agents', ownerId).set({ id: ownerId });
      const priorDocuments = [
        [
          store.doc('schoolRhythms', 'example-school'),
          { revision: randomUUID(), fixture: 'school-settings' },
        ],
        [
          store.doc('weeklyCarePlans', 'example-care'),
          { revision: randomUUID(), fixture: 'weekly-care' },
        ],
      ] as const;
      await Promise.all(priorDocuments.map(([doc, value]) => doc.set(value)));
      sideEffects = async () =>
        Promise.all([
          ...priorDocuments.map(async ([doc]) => (await doc.get()).data()),
          ...[
            'emailIngest',
            'signals',
            'messages',
            'tasks',
            'memories',
            'modelCalls',
            'modelCallAudit',
            'ownerNotices',
            'notificationOutbox',
          ].map(async (name) => (await store.collection(name).limit(1).get()).size),
        ]);
      restoreRow = (state) =>
        store.doc('householdMailConsentRecords', ownerId).set({ agentId: ownerId, state });
      repository = createFirestoreHouseholdMailConsentRepository(store);
      calendar = createFirestoreHouseholdCalendarConsentRepository(store);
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
            { id: 'Label_456', type: 'user', name: 'School' },
          ],
        });
      }
      if (path === '/labels/Label_456') {
        expect(endpoint.searchParams.get('fields')).toBe('id,name,type');
        return Response.json({ id: 'Label_456', type: 'user', name: 'School' });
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
    fixture.now.mockImplementation(() => clock);
    fixture.fetcher.mockImplementation(provider);
    fixture.verifyIdentity.mockImplementation(async (id, audience) => {
      expect([id, audience]).toEqual(['synthetic-id', 'mock-mail-client']);
      return { sub: `subject-for-${user}`, email: user, email_verified: true, nonce };
    });
    const initialEpoch = randomUUID();
    const setRuntime = (values: Record<string, string>) => {
      for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value);
      resetConfigForTest();
    };
    setRuntime({
      NODE_ENV: 'production',
      AUTH_URL: origin,
      OWNER_EMAIL: owner,
      ASSISTANT_EMAIL: 'assistant@example.test',
      ASSISTANT_WORKSPACE_ID: installationId,
      PERSISTENCE_DRIVER: driver,
      FIRESTORE_AGENT_ID: ownerId,
      FIRESTORE_DATABASE_ID: '(default)',
      FIRESTORE_EMBEDDING_SPACE: JSON.stringify({
        provider: 'synthetic',
        model: 'mail-fixture',
        dimensions: 1536,
        revision: '1',
      }),
      GCP_PROJECT: 'demo-g4-household',
      ASSISTANT_MODULES: 'minimal',
      QUEUE_DRIVER: 'local',
      RESTORE_REHEARSAL: 'false',
      ASSISTANT_RELEASE_WRITES_PAUSED: 'false',
      CANARY_ENABLED: 'false',
      GOOGLE_HOUSEHOLD_MAIL_EPOCH: initialEpoch,
      GOOGLE_HOUSEHOLD_MAIL_OAUTH_CLIENT_ID: 'mock-mail-client',
      GOOGLE_HOUSEHOLD_MAIL_OAUTH_CLIENT_SECRET: 'mock-mail-secret',
      GOOGLE_HOUSEHOLD_MAIL_OAUTH_CALLBACK_URL: url,
    });
    const ownerSettings = async () => {
      const runtime = await householdMailRuntime();
      if (!runtime) throw new Error('Expected installed mail runtime');
      return runtime.ownerSettings();
    };
    const recoveryConfig = (epoch: string) => ({
      ...loadConfig(),
      PERSISTENCE_DRIVER: driver,
      GOOGLE_HOUSEHOLD_MAIL_EPOCH: epoch,
      GOOGLE_HOUSEHOLD_MAIL_PREVIEW_ENABLED: false,
      ASSISTANT_RELEASE_WRITES_PAUSED: true,
      QUEUE_DRIVER: 'inert' as const,
      ASSISTANT_WORKSPACE_ID: installationId,
      GCP_PROJECT: 'demo-g4-household',
      FIRESTORE_AGENT_ID: ownerId,
      FIRESTORE_DATABASE_ID: '(default)',
    });
    let authed = true;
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
      const invitation = new URL((await ownerSettings()).invitation ?? '');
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
    setRuntime({ GOOGLE_HOUSEHOLD_MAIL_PREVIEW_ENABLED: 'false' });
    expect((await ownerCall('count')).status).toBe(404);
    expect(await ownerPanel()).toBe('');
    expect(await repository.read(ownerId)).toBeNull();
    expect(calls).toEqual([]);

    setRuntime({ GOOGLE_HOUSEHOLD_MAIL_PREVIEW_ENABLED: 'true' });
    for (const authMode of ['disabled', 'dev-bypass']) {
      fixture.authMode = authMode;
      expect((await ownerCall('count')).status).toBe(404);
      expect(await ownerPanel()).toBe('');
    }
    fixture.authMode = 'passkey';
    setRuntime({ ASSISTANT_RELEASE_WRITES_PAUSED: 'true' });
    expect((await ownerCall('count')).status).toBe(404);
    setRuntime({ ASSISTANT_RELEASE_WRITES_PAUSED: 'false' });
    setRuntime({
      GOOGLE_HOUSEHOLD_MAIL_OAUTH_CALLBACK_URL:
        'https://other.example.test/api/household-mail-sharing',
    });
    expect((await ownerCall('count')).status).toBe(404);
    setRuntime({
      GOOGLE_HOUSEHOLD_MAIL_OAUTH_CALLBACK_URL: url,
      AUTH_GOOGLE_ID: 'mock-mail-client',
    });
    expect((await ownerCall('count')).status).toBe(404);
    setRuntime({ AUTH_GOOGLE_ID: '' });
    const staleRuntime = await householdMailRuntime();
    expect(staleRuntime).not.toBeNull();
    expect(await (await ownerCall('count')).json()).toEqual({ state: 'off' });
    expect(await ownerPanel()).toContain('Household mail sharing is off.');
    expect(calls).toEqual([]);
    authed = false;
    await expect(invite(adult)).rejects.toThrow('Sign in first.');
    authed = true;
    await invite(adult);
    expect(await repository.read(ownerId)).toMatchObject({
      epoch: initialEpoch,
      participant: null,
    });
    const expired =
      new URL((await ownerSettings()).invitation ?? '').searchParams.get('invite') ?? '';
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

    calls.length = 0;
    // The authenticated G4 session is real application flow. The opened message is
    // a synthetic server-side capability, with no mailbox list or owner-sync input.
    const school = await householdMailRuntime();
    if (!school) throw new Error('Missing school-sharing runtime');
    const schoolUse = 'school-deadline-review';
    const schoolLabel = 'Label_456';
    const message = {
      account: { subject: `subject-for-${adult}`, email: adult },
      id: 'provider-private-message',
      readLabelIds: vi.fn(async () => [schoolLabel]),
      readSenderLines: vi.fn(async () => [
        'The school art show is next week.',
        'Submit the art order form by 2030-02-18.',
        marker,
      ]),
    };
    const schoolSession = session
      .split('; ')
      .find((cookie) => cookie.startsWith('household_mail_session='))
      ?.slice('household_mail_session='.length);
    if (!schoolSession) throw new Error('Missing authenticated participant session');
    const currentRevision = async () => revisionOf(await settings(session));
    const approveSchool = async () =>
      school.approveSchoolSharing(schoolSession, await currentRevision(), schoolLabel, schoolUse);
    const submitSchool = async (selected: Parameters<typeof school.admitSchoolForm>[2] = message) =>
      school.admitSchoolForm(schoolSession, await currentRevision(), selected);
    expect(await school.schoolForms()).toEqual({ state: 'off' });
    expect(await (await ownerCall('school-forms')).json()).toEqual({ state: 'off' });
    expect(await submitSchool()).toBe(false);
    expect(message.readLabelIds).not.toHaveBeenCalled();
    await expect(
      school.approveSchoolSharing(
        schoolSession,
        await currentRevision(),
        schoolLabel,
        'owner-settings',
      ),
    ).rejects.toThrow();
    await expect(
      school.approveSchoolSharing('', await currentRevision(), schoolLabel, schoolUse),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
    await approveSchool();
    expect(calls).toEqual(['refresh_token', '/profile', '/labels/Label_456']);
    calls.length = 0;
    expect(
      await submitSchool({
        ...message,
        account: { ...message.account, subject: 'wrong-participant' },
      }),
    ).toBe(false);
    expect(message.readLabelIds).not.toHaveBeenCalled();
    const previousRevision = await currentRevision();
    expect(await school.admitSchoolForm(schoolSession, randomUUID(), message)).toBe(false);
    expect(message.readLabelIds).not.toHaveBeenCalled();
    expect(await submitSchool({ ...message, readLabelIds: async () => ['Label_123'] })).toBe(false);
    expect(message.readSenderLines).not.toHaveBeenCalled();
    expect(
      await submitSchool({
        ...message,
        readSenderLines: async () => ['The school payment form is due sometime.'],
      }),
    ).toBe(false);
    expect(await school.schoolForms()).toEqual({
      state: 'active',
      forms: [],
      reference: expect.any(String),
    });
    message.readLabelIds.mockResolvedValueOnce([schoolLabel]).mockResolvedValueOnce([]);
    expect(await submitSchool()).toBe(false);
    expect(await school.schoolForms()).toEqual({
      state: 'active',
      forms: [],
      reference: expect.any(String),
    });
    expect(await submitSchool()).toBe(true);
    expect(await school.admitSchoolForm(schoolSession, previousRevision, message)).toBe(false);
    expect(await submitSchool()).toBe(true);
    const reopenedSchool = await householdMailRuntime();
    expect(await reopenedSchool?.schoolForms()).toEqual({
      state: 'active',
      forms: [
        { formName: 'art order form', cutoffDate: '2030-02-18', source: 'participant-shared' },
      ],
      reference: expect.any(String),
    });
    const savedSchool = (await repository.read(ownerId))?.participant?.schoolSharing;
    expect(savedSchool?.forms).toHaveLength(1);
    for (const privateValue of [marker, message.id, 'Submit the art order form', adult])
      expect(JSON.stringify(savedSchool)).not.toContain(privateValue);
    expect(calls).toEqual([]);

    // A different label starts empty, even when returning to the original label.
    await school.approveSchoolSharing(
      schoolSession,
      await currentRevision(),
      'Label_123',
      schoolUse,
    );
    expect(await reopenedSchool?.schoolForms()).toMatchObject({ state: 'active', forms: [] });
    expect(await submitSchool()).toBe(false);
    await approveSchool();
    expect(await reopenedSchool?.schoolForms()).toMatchObject({ state: 'active', forms: [] });
    expect(await submitSchool()).toBe(true);
    calls.length = 0;

    const permissionRevision = await currentRevision();
    const atSave = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    const labelsBeforeSave = vi
      .fn(async () => [schoolLabel])
      .mockResolvedValueOnce([schoolLabel])
      .mockImplementationOnce(async () => {
        atSave.resolve();
        await releaseSave.promise;
        return [schoolLabel];
      });
    const inFlightSchool = school.admitSchoolForm(schoolSession, permissionRevision, {
      ...message,
      id: 'different-private-message',
      readLabelIds: labelsBeforeSave,
      readSenderLines: async () => [
        'The school art show is next week.',
        'Submit the ticket order form by 2030-02-19.',
      ],
    });
    const staleAdmission = expect(inFlightSchool).rejects.toThrow('Mail permission changed');
    await Promise.race([
      atSave.promise,
      inFlightSchool.then(() => {
        throw new Error('Did not reach the save boundary');
      }),
    ]);
    try {
      await school.revokeSchoolSharing(schoolSession, permissionRevision);
    } finally {
      releaseSave.resolve();
    }
    await staleAdmission;
    expect(await reopenedSchool?.schoolForms()).toEqual({ state: 'off' });
    expect((await repository.read(ownerId))?.participant?.schoolSharing).toBeUndefined();
    message.readLabelIds.mockClear();
    expect(await submitSchool()).toBe(false);
    expect(message.readLabelIds).not.toHaveBeenCalled();
    expect(await ownerPanel()).toContain('View shared count');
    expect(calls).toEqual([]);

    const addonClient = 'synthetic-addon.apps.googleusercontent.com';
    const addonPrincipal = 'school-fixture@synthetic.iam.gserviceaccount.com';
    let addOnMessage = 'msg-f:fixture-school-form';
    const requestAddon = (
      ref?: string,
      {
        caller = 'system-token',
        actor = 'participant-id-token',
        bearer = 'participant-access-token',
        id = addOnMessage,
      } = {},
    ) =>
      POST(
        new Request(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${caller}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            commonEventObject: {
              hostApp: 'GMAIL',
              ...(ref && { parameters: { shareSchoolForm: ref } }),
            },
            authorizationEventObject: { userIdToken: actor, userOAuthToken: bearer },
            gmail: { messageId: id, accessToken: 'current-message-token' },
          }),
        }),
      );
    expect((await requestAddon()).status).toBe(404);
    setRuntime({
      GOOGLE_HOUSEHOLD_SCHOOL_ADDON_CLIENT_ID: addonClient,
      GOOGLE_HOUSEHOLD_SCHOOL_ADDON_SERVICE_ACCOUNT: addonPrincipal,
    });
    fixture.verifyAddonToken.mockImplementation(async (id, audience) => {
      if (id === 'system-token' && audience === url)
        return { email: addonPrincipal, email_verified: true };
      if (audience !== addonClient) return undefined;
      if (id === 'participant-id-token' || id === 'owner-id-token') {
        const address = id === 'participant-id-token' ? adult : owner;
        return { sub: `subject-for-${address}`, email: address, email_verified: true };
      }
    });
    const addonReads: string[] = [];
    let openedLabels = [schoolLabel];
    let changeOnSave: (() => Promise<void>) | undefined;
    const privateBody =
      'This school message contains information beyond the form.\nSubmit the concert permission form by 2030-02-20.\n' +
      marker;
    fixture.fetchAddon.mockImplementation(async (input, init) => {
      const endpoint = new URL(String(input));
      const headers = new Headers(init?.headers);
      const wrongBearer = headers.get('authorization') === 'Bearer wrong-mailbox-token';
      if (endpoint.href === 'https://openidconnect.googleapis.com/v1/userinfo') {
        addonReads.push('identity');
        const address = wrongBearer ? replacement : adult;
        return Response.json({
          sub: `subject-for-${address}`,
          email: address,
          email_verified: true,
        });
      }
      expect(endpoint.origin).toBe('https://gmail.googleapis.com');
      expect(decodeURIComponent(endpoint.pathname)).toBe(
        `/gmail/v1/users/me/messages/${addOnMessage}`,
      );
      expect(headers.get('authorization')).toBe('Bearer participant-access-token');
      expect(headers.get('x-goog-gmail-access-token')).toBe('current-message-token');
      const format = endpoint.searchParams.get('format');
      if (format === 'minimal') {
        expect(endpoint.searchParams.get('fields')).toBe('id,labelIds');
        const afterContent = addonReads.at(-1) === 'body';
        addonReads.push('labels');
        if (afterContent) await changeOnSave?.();
        return Response.json({ id: addOnMessage, labelIds: openedLabels });
      }
      expect(format).toBe('full');
      expect(endpoint.searchParams.get('fields')).not.toMatch(
        /snippet|attachment|thread|headers\(value/,
      );
      addonReads.push('body');
      return Response.json({
        id: addOnMessage,
        payload: {
          mimeType: 'text/plain',
          body: { data: Buffer.from(privateBody).toString('base64url') },
        },
      });
    });
    const schoolSettingsAction = async (action: string, use = schoolUse) =>
      POST(
        request({ action, revision: await currentRevision(), label: schoolLabel, use }, session),
      );
    const getAction = async () => {
      const card = await requestAddon();
      expect(card.status).toBe(200);
      const payload = await card.json();
      const onClick =
        payload.action.navigations[0].pushCard.sections[0].widgets[1].buttonList.buttons[0].onClick
          .action;
      expect(onClick.function).toBe(url);
      expect(onClick.parameters[0].key).toBe('shareSchoolForm');
      return String(onClick.parameters[0].value);
    };
    const beforeOptIn = await requestAddon();
    expect(await beforeOptIn.text()).not.toContain('shareSchoolForm');
    expect((await requestAddon(undefined, { caller: 'untrusted-system' })).status).toBe(401);
    expect(await (await POST(request({ action: 'labels' }, session))).text()).toContain(
      'School label',
    );
    expect((await schoolSettingsAction('approve-school', 'owner-settings')).status).toBe(409);
    expect((await schoolSettingsAction('approve-school')).status).toBe(303);
    expect(await settings(session)).toContain('School deadline review is on.');
    const action = await getAction();
    expect(addonReads).toEqual([]);
    expect(await (await requestAddon(action, { id: 'msg-f:another-message' })).text()).toContain(
      'was not shared',
    );
    expect(await (await requestAddon(action, { actor: 'owner-id-token' })).text()).toContain(
      'was not shared',
    );
    expect(addonReads).toEqual([]);
    expect((await requestAddon(action, { bearer: 'wrong-mailbox-token' })).status).toBe(409);
    expect(addonReads.splice(0)).toEqual(['identity']);
    openedLabels = ['Label_123'];
    expect(await (await requestAddon(action)).text()).toContain('was not shared');
    expect(addonReads.splice(0)).toEqual(['identity', 'labels']);
    openedLabels = [schoolLabel];
    const beforeAdmission = await currentRevision();
    const admitted = await requestAddon(action);
    expect(admitted.headers.get('cache-control')).toBe('no-store');
    expect(await admitted.text()).toContain('Form deadline shared.');
    expect(addonReads.splice(0)).toEqual(['identity', 'labels', 'body', 'labels']);
    const schoolPanel = await ownerPanel();
    expect(schoolPanel).toContain('View shared school deadlines');
    expect(schoolPanel).not.toContain('concert permission form');
    const viewSchool = await ownerCall('school-forms');
    expect(viewSchool.headers.get('cache-control')).toBe('no-store');
    const savedView = await viewSchool.json();
    expect(savedView).toEqual({
      state: 'active',
      forms: [
        {
          formName: 'concert permission form',
          cutoffDate: '2030-02-20',
          source: 'participant-shared',
        },
      ],
      reference: expect.any(String),
    });
    const savedRecord = await repository.read(ownerId);
    expect((await (await ownerCall('school-forms')).json()).forms).toEqual(savedView.forms);
    expect(await repository.read(ownerId)).toEqual(savedRecord);
    expect(await (await ownerCall('school-permission', savedView.reference)).json()).toEqual({
      state: 'active',
    });
    expect((await ownerCall('permission', savedView.reference)).status).toBe(409);
    const openCount = await (await ownerCall('count')).json();
    expect((await ownerCall('school-permission', openCount.reference)).status).toBe(409);
    calls.length = 0;
    for (const privateValue of [
      marker,
      addOnMessage,
      'current-message-token',
      'participant-access-token',
    ])
      expect(JSON.stringify(savedView)).not.toContain(privateValue);
    authed = false;
    expect((await ownerCall('school-forms')).status).toBe(401);
    expect((await ownerCall('school-permission', savedView.reference)).status).toBe(401);
    authed = true;
    expect(
      (await POST(request({ action: 'school-forms' }, '', 'https://other.example.test'))).status,
    ).toBe(403);
    expect(addonReads).toEqual([]);
    expect(calls).toEqual([]);

    // Reconfirm the preselected label through the participant's normal Settings action.
    const activePicker = await (await POST(request({ action: 'labels' }, session))).text();
    expect(activePicker).toContain('<option value="Label_456" selected>School</option>');
    calls.length = 0;
    const approval = { action: 'approve-school', label: schoolLabel, use: schoolUse };
    expect((await POST(request({ ...approval, revision: beforeAdmission }, session))).status).toBe(
      409,
    );
    expect(calls).toEqual([]);
    failRefresh = true;
    expect((await schoolSettingsAction('approve-school')).status).toBe(409);
    failRefresh = false;
    expect(calls.splice(0)).toEqual(['refresh_token']);
    expect(await repository.read(ownerId)).toEqual(savedRecord);
    expect((await schoolSettingsAction('approve-school')).status).toBe(303);
    expect(calls.splice(0)).toEqual(['refresh_token', '/profile', '/labels/Label_456']);
    expect((await (await ownerCall('school-forms')).json()).forms).toEqual(savedView.forms);
    expect((await repository.read(ownerId))?.participant?.schoolSharing).toEqual(
      savedRecord?.participant?.schoolSharing,
    );
    expect(addonReads).toEqual([]);

    const boundaryReached = Promise.withResolvers<void>();
    const allowCommit = Promise.withResolvers<void>();
    changeOnSave = async () => {
      boundaryReached.resolve();
      await allowCommit.promise;
    };
    // A fresh action has the current revision. Revoke after the body has
    // been read and the final label verification has started, before saving.
    addOnMessage = 'msg-f:fixture-pending-form';
    const beforeWithdrawal = await getAction();
    const pendingAdmission = requestAddon(beforeWithdrawal);
    await Promise.race([
      boundaryReached.promise,
      pendingAdmission.then(() => {
        throw new Error('Add-on did not reach save boundary');
      }),
    ]);
    try {
      expect((await schoolSettingsAction('revoke-school')).status).toBe(303);
    } finally {
      allowCommit.resolve();
    }
    expect((await pendingAdmission).status).toBe(409);
    expect(addonReads.splice(0)).toEqual(['identity', 'labels', 'body', 'labels']);
    expect(await (await requestAddon(beforeWithdrawal)).text()).toContain('was not shared');
    expect(addonReads).toEqual([]);
    expect(await (await ownerCall('school-permission', savedView.reference)).json()).toEqual({
      state: 'off',
    });
    expect(await (await ownerCall('school-forms')).json()).toEqual({ state: 'off' });
    expect((await repository.read(ownerId))?.participant?.schoolSharing).toBeUndefined();
    expect(addonReads).toEqual([]);
    expect(calls).toEqual([]);
    const revokedPanel = await ownerPanel();
    expect(revokedPanel).not.toContain('concert permission form');
    expect(revokedPanel).toContain('School deadline sharing is off.');
    expect(revokedPanel).toContain('View shared count');

    // Restoring the same grant after revocation cannot restore the old deadlines.
    await approveSchool();
    expect(await reopenedSchool?.schoolForms()).toMatchObject({ state: 'active', forms: [] });
    expect(await submitSchool()).toBe(true);
    await invite(replacement);
    const nextInvitation =
      new URL((await ownerSettings()).invitation ?? '').searchParams.get('invite') ?? '';
    expect((await finish('begin', nextInvitation)).status).toBe(400);
    expect((await (await ownerCall('count')).json()).state).toBe('active');
    user = replacement;
    expect((await finish('begin', nextInvitation)).status).toBe(400);
    expect((await repository.read(ownerId))?.participant?.schoolSharing).toEqual(savedSchool);
    verifiedMailbox = replacement;
    const newSession = await signIn();
    expect(await reopenedSchool?.schoolForms()).toEqual({ state: 'off' });
    expect((await repository.read(ownerId))?.participant?.schoolSharing).toBeUndefined();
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
    const prior = await repository.read(ownerId);
    if (!prior?.participant?.grant) throw new Error('Expected the synthetic grant in storage.');
    if (db && process.env.FIRESTORE_EMULATOR_HOST) {
      const { exportWorkspaceSnapshot } = await import('@assistant/db/workspace-migration');
      const { importWorkspaceBundle } = await import('@assistant/firestore/workspace-migration');
      const target = {
        projectId: 'demo-g4-household',
        databaseId: '(default)',
        installationId: `mail-transfer-${randomUUID()}`,
      };
      const transferStore = createInstallationStore(target);
      try {
        const databaseUrl = process.env.DATABASE_URL;
        if (!databaseUrl) throw new Error('Disposable PostgreSQL URL is required.');
        const bundle = await exportWorkspaceSnapshot({
          databaseUrl,
          agentId: ownerId,
          target,
          tables: ['agents', 'household_mail_consents'],
        });
        const record = bundle.records.find(({ table }) => table === 'household_mail_consents');
        expect(record?.data.state).toMatchObject({ invitation: null, participant: null });
        expect(JSON.stringify(record)).not.toContain('credential');
        await importWorkspaceBundle(transferStore, bundle, {
          sourceAgentId: ownerId,
          target,
          mode: 'write',
        });
        const destination =
          await createFirestoreHouseholdMailConsentRepository(transferStore).read(ownerId);
        expect(destination).toMatchObject({ invitation: null, participant: null });
        expect(destination?.epoch).not.toBe(prior.epoch);
        expect(await repository.read(ownerId)).toEqual(prior);
      } finally {
        await transferStore.db.recursiveDelete(transferStore.root);
        await transferStore.db.terminate();
      }
    }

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
    // Put the older backup state back in storage. The recovery command must
    // clear it before a runtime configured with the new epoch can serve it.
    await restoreRow(prior);
    expect(await repository.read(ownerId)).toEqual(prior);
    const restoredEpoch = randomUUID();
    setRuntime({ GOOGLE_HOUSEHOLD_MAIL_EPOCH: restoredEpoch });
    expect(await (await ownerCall('count')).json()).toEqual({ state: 'unavailable' });
    expect(calls).toEqual([]);
    await expect(recoverHouseholdMail(recoveryConfig(restoredEpoch), ownerId)).rejects.toThrow(
      /keep ingress paused/i,
    );
    setRuntime({ NODE_ENV: 'test' });
    await expect(recoverHouseholdMail(recoveryConfig(restoredEpoch), ownerId)).resolves.toEqual({
      confirmed: true,
    });
    await expect(recoverHouseholdMail(recoveryConfig(restoredEpoch), ownerId)).rejects.toThrow(
      /fresh mail epoch/i,
    );
    setRuntime({ NODE_ENV: 'production' });
    expect(await repository.read(ownerId)).toMatchObject({
      epoch: restoredEpoch,
      invitation: null,
      participant: null,
    });
    expect(await repository.replace(ownerId, prior.revision, prior)).toBe(false);
    expect(await (await ownerCall('count')).json()).toEqual({ state: 'off' });
    expect(await (await ownerCall('permission', active.reference)).json()).toEqual({
      state: 'unavailable',
    });
    expect(await staleRuntime?.count()).toEqual({ state: 'unavailable' });
    expect((await GET(new Request(url, { headers: { cookie: newSession } }))).status).toBe(401);
    expect(calls).toEqual([]);
    expect(await sideEffects()).toEqual(baseline);
    expect(await calendar.read(ownerId)).toEqual(calendarGrant);
  }

  it.skipIf(!enabled)(
    'runs installed Settings with independent consent, private readback and withdrawal',
    async () => {
      if (driver === 'firestore') return runJourney();
      const installation = await createIsolatedTestDatabase();
      cleanup = installation.close;
      vi.stubEnv('DATABASE_URL', installation.databaseUrl);
      vi.stubEnv('TEST_DATABASE_URL', installation.databaseUrl);
      vi.stubEnv('ASSISTANT_TEST_TARGET_TOKEN', installation.token);
      vi.stubEnv('ASSISTANT_TEST_TARGET_KIND', 'standard');
      return runJourney(installation.db);
    },
    60_000,
  );
});
