import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createGoogleHouseholdCalendarService } from '@assistant/application/google-household-calendar';
import { createHouseholdCalendarConsentService } from '@assistant/application/household-calendar-consent';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import {
  createFirestoreGoogleCalendarConnectionRepository,
  createFirestoreHouseholdCalendarConsentRepository,
  createInstallationStore,
  FirestorePrivacyErasureRepository,
  firestoreConfirmedCareCurrent,
} from '@assistant/firestore';
import {
  type ConfirmedCareFence,
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionRepository,
  type HouseholdCalendarConsentRepository,
  type PrivacyErasureRepository,
} from '@assistant/persistence';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/household-calendar-sharing/route';
import {
  GET as pickerGET,
  PUT as pickerPUT,
} from '@/app/api/mobile/v1/connections/google-calendar/household/route';
import { GET as callback } from '@/app/api/oauth/google-calendar/callback/route';
import { HouseholdCalendarSharing } from '@/app/settings/household-calendar-sharing';
import { savedEveningCoverageReview } from '../../../scripts/household-evening-review.fixture.js';
import { createIsolatedTestDatabase } from '../../../scripts/isolated-test-database.fixture.js';
import { recoverHouseholdCalendar } from '../../../scripts/recover-household-calendar.js';

const fixture = vi.hoisted(() => ({
  service: vi.fn(),
  owner: vi.fn(),
  mobileOwner: vi.fn(),
  picker: vi.fn(),
}));
vi.mock('@/auth', () => ({ authMode: 'passkey', isAuthed: fixture.owner }));
vi.mock('./server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./server')>()),
  householdCalendarConsentRuntime: fixture.service,
  getAgentTimezone: async () => 'America/Los_Angeles',
}));

vi.mock('./google-calendar-connection-runtime', () => ({
  getGoogleHouseholdCalendarService: fixture.picker,
}));
vi.mock('@/mobile-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/mobile-auth')>()),
  authenticateMobileOwner: fixture.mobileOwner,
}));

const origin = 'https://assistant.example.test';
const path = `${origin}/api/household-calendar-sharing`;
const callbackUrl = `${origin}/api/oauth/google-calendar/callback`;
const adult = 'adult-b@example.test';
const replacement = 'adult-c@example.test';
const ownId = 'calendar-owned@example.test';
const copiedId = 'calendar-copy@example.test';
const agendaId = 'calendar-agenda@example.test';
const decoyId = 'calendar-agenda-copy@example.test';
const marker = 'DO NOT DISCLOSE';
const interval = { start: '2026-11-26T18:00:00Z', end: '2026-11-26T19:00:00Z' };
const postRequest = (body: Record<string, string>, cookie = '', requestOrigin = origin) =>
  new Request(path, {
    method: 'POST',
    headers: { origin: requestOrigin, cookie },
    body: new URLSearchParams(body),
  });
const getRequest = (url = path, cookie = '') => new Request(url, { headers: { cookie } });
const responseCookie = (response: Response, name: string) =>
  response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${name}=`))
    ?.split(';')[0] ?? '';
const revisionOf = (html: string) => {
  const revision = html.match(/name="revision" value="([^"]+)"/)?.[1];
  if (!revision) throw new Error('Expected Settings revision');
  return revision;
};

// The web's household Calendar consent runtime reads Firestore only (PostgreSQL retirement 2b).
// The PostgreSQL branches left in this file go in stage 4.
const drivers: readonly ('postgres' | 'firestore')[] = ['firestore'];
describe.each(drivers)('G4 household Calendar on %s', (driver) => {
  const enabled =
    driver === 'postgres'
      ? !!process.env.ASSISTANT_TEST_TARGET_TOKEN
      : /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    try {
      await cleanup?.();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      resetConfigForTest();
    }
  }, 30_000);

  it.skipIf(!enabled)(
    'enforces consent through separate browser sessions and a fresh Settings readback',
    async () => {
      vi.stubEnv('MCP_ENC_KEY', 'a'.repeat(64));
      vi.stubEnv('PERSISTENCE_DRIVER', 'postgres');
      resetConfigForTest();
      let eveningBackend: Parameters<typeof savedEveningCoverageReview>[1];
      let openRepository: (epoch: string) => HouseholdCalendarConsentRepository;
      let privacy: PrivacyErasureRepository;
      let pickerRepository: GoogleCalendarConnectionRepository;
      let ownerId = randomUUID() as string;
      const installationId = `g4-${ownerId}`;
      if (driver === 'postgres') {
        const {
          assertPostgresInstallationOwner,
          createPostgresGoogleCalendarConnectionRepository,
          createPostgresHouseholdCalendarConsentRepository,
          createPostgresPrivacyErasureRepository,
        } = await import('@assistant/db');
        // This scenario completes an installation-wide erasure. Give the real
        // HTTP runtime and recovery CLI the same private, disposable installation.
        const target = await createIsolatedTestDatabase();
        const { db } = target;
        eveningBackend = { db };
        cleanup = target.close;
        vi.stubEnv('DATABASE_URL', target.databaseUrl);
        vi.stubEnv('TEST_DATABASE_URL', target.databaseUrl);
        vi.stubEnv('ASSISTANT_TEST_TARGET_TOKEN', target.token);
        vi.stubEnv('ASSISTANT_TEST_TARGET_KIND', 'standard');
        vi.stubGlobal('__assistantDb', db);
        resetConfigForTest();
        ownerId = await assertPostgresInstallationOwner(db);
        const { agents } = await import('@assistant/db');
        const { eq } = await import('drizzle-orm');
        await db
          .update(agents)
          .set({ timezone: 'America/Los_Angeles' })
          .where(eq(agents.id, ownerId));
        openRepository = (epoch) => createPostgresHouseholdCalendarConsentRepository(db, epoch);
        privacy = createPostgresPrivacyErasureRepository(db);
        pickerRepository = createPostgresGoogleCalendarConnectionRepository(db);
      } else {
        const store = createInstallationStore({ projectId: 'demo-g4-household', installationId });
        eveningBackend = { store };
        cleanup = async () => {
          await store.db.recursiveDelete(store.root);
          await store.db.terminate();
        };
        openRepository = (epoch) => createFirestoreHouseholdCalendarConsentRepository(store, epoch);
        await store.doc('agents', ownerId).set({ id: ownerId, timezone: 'America/Los_Angeles' });
        privacy = new FirestorePrivacyErasureRepository(store);
        pickerRepository = createFirestoreGoogleCalendarConnectionRepository(store);
      }
      let epoch = randomUUID();
      const recoveryConfig = (nextEpoch: string) => ({
        ...loadConfig(),
        PERSISTENCE_DRIVER: driver,
        GOOGLE_HOUSEHOLD_CONSENT_EPOCH: nextEpoch,
        GOOGLE_HOUSEHOLD_CONSENT_PREVIEW_ENABLED: false,
        ASSISTANT_RELEASE_WRITES_PAUSED: true,
        QUEUE_DRIVER: 'inert' as const,
        ASSISTANT_WORKSPACE_ID: installationId,
        GCP_PROJECT: 'demo-g4-household',
        FIRESTORE_AGENT_ID: ownerId,
        FIRESTORE_DATABASE_ID: '(default)',
      });
      const recover = (nextEpoch: string) =>
        recoverHouseholdCalendar(recoveryConfig(nextEpoch), ownerId);
      await expect(
        recoverHouseholdCalendar(
          {
            ...recoveryConfig(epoch),
            ASSISTANT_RELEASE_WRITES_PAUSED: false,
          },
          ownerId,
        ),
      ).rejects.toThrow(/keep ingress paused/i);
      let repository = openRepository(epoch);
      await expect(repository.read(ownerId)).rejects.toThrow(/recovery is not confirmed/i);
      await expect(recover(epoch)).resolves.toEqual({ confirmed: true });
      await expect(recover(epoch)).rejects.toThrow(/fresh Calendar epoch/i);

      // Smoke-test the real runtime composition before substituting the
      // provider identity verifier and deterministic clock for the grant flow.
      const runtimeEnv = {
        PERSISTENCE_DRIVER: driver,
        ASSISTANT_MODULES: 'calendar',
        ASSISTANT_WORKSPACE_ID: installationId,
        GCP_PROJECT: 'demo-g4-household',
        FIRESTORE_AGENT_ID: ownerId,
        FIRESTORE_DATABASE_ID: '(default)',
        FIRESTORE_EMBEDDING_SPACE:
          '{"provider":"openai","model":"text-embedding-3-small","dimensions":1536,"revision":"1"}',
        GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client',
        GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
        GOOGLE_CALENDAR_OAUTH_CALLBACK_URL: callbackUrl,
        GOOGLE_HOUSEHOLD_CONSENT_EPOCH: epoch,
        GOOGLE_HOUSEHOLD_CONSENT_PREVIEW_ENABLED: 'true',
        ASSISTANT_RELEASE_WRITES_PAUSED: 'false',
        RESTORE_REHEARSAL: 'false',
        QUEUE_DRIVER: 'local',
        CANARY_ENABLED: 'false',
      };
      for (const [key, value] of Object.entries(runtimeEnv)) vi.stubEnv(key, value);
      resetConfigForTest();
      const { householdCalendarConsentRuntime: realRuntime } =
        await vi.importActual<typeof import('./server')>('./server');
      fixture.service.mockImplementation(realRuntime);
      fixture.owner.mockResolvedValue(null);
      expect((await GET(getRequest(`${path}?view=preview`))).status).toBe(401);
      fixture.owner.mockResolvedValueOnce(true);
      const off = await GET(getRequest(`${path}?view=preview`));
      expect(off.status).toBe(200);
      expect(await off.text()).toContain('Sharing is off');

      let identity = { sub: 'synthetic-adult-b', email: adult, email_verified: true, nonce: '' };
      let ownsCalendar = true;
      let anotherConnection: { subject: string; email: string } | null = null;
      let pickerIdentity: { subject: string; email: string } | null = null;
      const calls: string[] = [];
      const sourceReads: string[] = [];
      let providerDown = false;
      let sharedBusy = interval;
      const pauseEvent = Promise.withResolvers<void>();
      const eventStarted = Promise.withResolvers<void>();
      let blockEvent = false;
      const pauseBusy = Promise.withResolvers<void>();
      const busyStarted = Promise.withResolvers<void>();
      let blockBusy = false;
      const pauseRefresh = Promise.withResolvers<void>();
      const refreshStarted = Promise.withResolvers<void>();
      let blockRefresh = false;
      const pendingWriteStarted = Promise.withResolvers<void>();
      const releaseWrite = Promise.withResolvers<void>();
      let blockWrite = false;
      const fetcher: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        if (providerDown) {
          calls.push('unexpected-provider-request-during-outage');
          throw new Error('Synthetic participant provider unavailable');
        }
        if (url.hostname === 'oauth2.googleapis.com') {
          const body = new URLSearchParams(String(init?.body));
          if (body.get('grant_type') === 'authorization_code') {
            expect(body.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
            calls.push('code');
            return Response.json({
              access_token: 'synthetic-login',
              token_type: 'Bearer',
              refresh_token: 'synthetic-private-refresh',
              id_token: 'synthetic-id-token',
              scope: `openid email ${GOOGLE_CALENDAR_READ_SCOPE}`,
            });
          }
          expect(body.get('refresh_token')).toEqual('synthetic-private-refresh');
          calls.push('refresh');
          if (blockRefresh) {
            refreshStarted.resolve();
            await pauseRefresh.promise;
          }
          return Response.json({ access_token: 'synthetic-access', token_type: 'Bearer' });
        }
        expect(url.hostname).toBe('www.googleapis.com');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-access');
        if (url.pathname.endsWith('/calendarList')) {
          calls.push('roster');
          if (blockWrite) {
            pendingWriteStarted.resolve();
            await releaseWrite.promise;
          }
          return Response.json({
            items: [
              {
                id: ownId,
                accessRole: 'owner',
                dataOwner: ownsCalendar ? identity.email : 'adult-x@example.test',
                summary: 'Owned calendar',
              },
              {
                id: copiedId,
                primary: true,
                accessRole: 'owner',
                dataOwner: 'adult-x@example.test',
                summary: 'Copied calendar',
              },
              {
                id: agendaId,
                accessRole: 'owner',
                dataOwner: identity.email,
                summary: 'Weekend plans',
              },
              {
                id: decoyId,
                accessRole: 'owner',
                dataOwner: 'adult-x@example.test',
                summary: 'Weekend plans',
              },
            ],
          });
        }
        if (url.pathname.includes('/calendarList/')) {
          calls.push('ownership');
          const id = decodeURIComponent(url.pathname.split('/').at(-1) ?? '');
          expect([ownId, agendaId]).toContain(id);
          sourceReads.push(`ownership:${id}`);
          return Response.json({
            id,
            accessRole: 'owner',
            dataOwner: ownsCalendar ? identity.email : 'adult-x@example.test',
          });
        }
        if (url.pathname.endsWith('/freeBusy')) {
          calls.push('busy');
          const items = JSON.parse(String(init?.body)).items;
          const [{ id }] = items;
          expect(items).toEqual([{ id }]);
          expect([ownId, agendaId]).toContain(id);
          sourceReads.push(`busy:${id}`);
          if (blockBusy) {
            busyStarted.resolve();
            await pauseBusy.promise;
          }
          return Response.json({
            calendars: { [id]: { busy: [{ ...sharedBusy, summary: marker }] } },
          });
        }
        const id = decodeURIComponent(url.pathname.split('/').at(-2) ?? '');
        expect([ownId, agendaId]).toContain(id);
        sourceReads.push(`events:${id}`);
        expect(url.pathname).toMatch(/\/events$/);
        expect(url.searchParams.get('fields')).toBe(
          'nextPageToken,items(summary,start(date,dateTime),end(date,dateTime),visibility,status)',
        );
        calls.push('events');
        if (blockEvent) {
          eventStarted.resolve();
          await pauseEvent.promise;
        }
        return Response.json({
          items: [
            {
              summary: '<Trip>',
              start: { dateTime: interval.start },
              end: { dateTime: interval.end },
              description: marker,
              location: marker,
              attendees: [marker],
            },
            {
              summary: marker,
              visibility: 'private',
              start: { dateTime: interval.start },
              end: { dateTime: interval.end },
            },
          ],
        });
      };

      const comparisonWindows: Array<{ timeMin: string; timeMax: string }> = [];
      const service = (
        ownerEmail = 'adult-a@example.test',
        authority: string = epoch,
        clock = () => new Date('2026-11-26T17:00:00Z'),
        boundOwner = ownerId,
      ) =>
        createHouseholdCalendarConsentService({
          ownerId: boundOwner,
          authority,
          repository,
          ownerEmail,
          assistantEmail: 'assistant@example.test',
          ownerCalendarIdentity: async () => anotherConnection ?? pickerIdentity,
          ownerCalendar: pickerRepository,
          readOwnerWorkBusy: (expected, window, assertSharing) => {
            comparisonWindows.push(window);
            return fixture.picker().workBusy(ownerId, expected, window, assertSharing);
          },
          oauth: { clientId: 'synthetic-client', clientSecret: 'synthetic-secret', callbackUrl },
          sealKey: 'a'.repeat(64),
          fetcher,
          now: clock,
          verifyIdentity: async (token, aud) => {
            expect(token).toBe('synthetic-id-token');
            expect(aud).toBe('synthetic-client');
            return identity;
          },
        });
      fixture.service.mockImplementation(() => service());
      fixture.owner.mockResolvedValue(null);
      const ownerPanel = async () => renderToStaticMarkup(await HouseholdCalendarSharing());
      const preview = () => {
        fixture.owner.mockResolvedValueOnce({ user: { email: 'adult-a@example.test' } });
        return GET(getRequest(`${path}?view=preview`));
      };
      const settings = async (session: string) => (await GET(getRequest(path, session))).text();
      const save = async (
        session: string,
        visibility: string,
        calendar = ownId,
        use = 'settings',
      ) =>
        POST(
          postRequest(
            {
              action: 'save',
              visibility,
              calendar,
              use,
              revision: revisionOf(await settings(session)),
            },
            session,
          ),
        );
      const begin = async () => {
        const invite = (await service().ownerSettings()).invitation;
        expect((await GET(getRequest(invite ?? ''))).status).toBe(200);
        const response = await POST(
          postRequest({
            action: 'begin',
            invite: new URL(invite ?? '').searchParams.get('invite') ?? '',
          }),
        );
        expect(response.status).toBe(303);
        const params = new URL(response.headers.get('location') ?? '').searchParams;
        identity.nonce = params.get('nonce') ?? '';
        return {
          state: params.get('state') ?? '',
          cookie: responseCookie(response, 'g4_calendar_attempt'),
        };
      };
      const finish = (flow: Awaited<ReturnType<typeof begin>>, key = 'code') =>
        callback(
          getRequest(
            `${callbackUrl}?${new URLSearchParams({ state: flow.state, [key]: 'synthetic' })}`,
            flow.cookie,
          ),
        );
      const signIn = async () => {
        const response = await finish(await begin());
        expect(response.status).toBe(303);
        return responseCookie(response, 'g4_calendar_session');
      };

      await expect(service().invite('adult-a@example.test')).rejects.toThrow();
      await service().invite(adult);
      expect((await GET(getRequest(`${path}?view=preview`))).status).toBe(401);
      const declined = await finish(await begin(), 'error');
      expect(declined.status).toBe(400);
      expect(await (await preview()).text()).toContain('Sharing is off');
      expect(calls).toEqual([]);

      const session = await signIn();
      expect(session).toMatch(/^g4_calendar_session=.+/);
      expect(await settings(session)).toContain('Sharing: Off');
      expect(await settings(session)).toContain('Household owner: adult-a@example.test');
      calls.length = 0;
      expect(await (await preview()).text()).toContain('Sharing is off');
      expect(calls).toEqual([]);
      const choices = await POST(postRequest({ action: 'calendars' }, session));
      const options = await choices.text();
      expect(options).toContain('Owned calendar');
      expect(options).not.toContain('Copied calendar');
      expect(options).toContain('Busy times only');
      expect(options).toContain('Titles and times');
      expect(options).toContain('Caregiver coverage calendar');
      expect(options).toContain('Share busy times for caregiver coverage');
      expect((await save(session, 'titles', copiedId)).status).toBe(409);
      expect((await service().ownerSettings()).grant).toBeNull();

      expect((await save(session, 'busy')).status).toBe(303);
      expect(await settings(session)).toContain('Busy times only');
      expect((await service().ownerSettings()).grant).toEqual({
        label: 'Owned calendar',
        visibility: 'busy',
      });
      calls.length = 0;
      const busy = await service().preview();
      expect(busy).toEqual({ visibility: 'busy', rows: [interval] });
      expect(calls).toEqual(['refresh', 'ownership', 'busy']);
      calls.length = 0;
      const changedAudience = service('former-owner@example.test');
      expect(await changedAudience.preview()).toEqual({ visibility: 'off', rows: [] });
      expect((await changedAudience.ownerSettings()).grant).toBeNull();
      expect(calls).toEqual([]);

      expect(await ownerPanel()).toContain('Owned calendar · Busy times only');
      ownsCalendar = false;
      calls.length = 0;
      expect((await preview()).status).toBe(409);
      expect(calls).toEqual(['refresh', 'ownership']);
      ownsCalendar = true;
      anotherConnection = { subject: identity.sub, email: 'alias@example.test' };
      calls.length = 0;
      expect((await preview()).status).toBe(409);
      expect(calls).toEqual([]);
      anotherConnection = null;

      expect((await save(session, 'titles')).status).toBe(303);
      expect((await service().preview()).rows).toEqual([
        { ...interval, title: '<Trip>' },
        { ...interval, title: 'Busy' },
      ]);
      const previewBody = await (await preview()).text();
      expect(previewBody).toContain('&lt;Trip&gt;');
      expect(previewBody).not.toContain(marker);

      const upcoming = { timeMin: interval.start, timeMax: '2026-11-27T18:00:00Z' };
      const permission = (link: string | null) => {
        if (!link) throw new Error('A live Calendar reference was expected.');
        const url = new URL(link);
        url.searchParams.set('format', 'permission');
        fixture.owner.mockResolvedValueOnce({ user: { email: 'adult-a@example.test' } });
        return GET(getRequest(url.href));
      };
      const readLink = async (
        link: string | null,
        view?: 'agenda' | 'briefing',
        inCard = false,
      ) => {
        if (!link) throw new Error('A live Calendar reference was expected.');
        const url = new URL(link);
        if (view) url.searchParams.set('view', view);
        if (inCard) url.searchParams.set('format', 'card');
        fixture.owner.mockResolvedValueOnce({ user: { email: 'adult-a@example.test' } });
        return GET(getRequest(url.href));
      };
      // Use the same installation owner for the real B2 and G4 repositories.
      const connectionId = randomUUID();
      const now = new Date();
      const flowHash = 'b'.repeat(64);
      await pickerRepository.begin(ownerId, {
        id: connectionId,
        stateHash: flowHash,
        nonce: 'synthetic-owner',
        verifierEncrypted: 'opaque',
        expiresAt: new Date(+now + 60_000).toISOString(),
        outcome: 'pending',
      });
      const claim = await pickerRepository.consume(ownerId, connectionId, flowHash, now);
      if (!claim) throw new Error('Expected the synthetic owner picker connection');
      expect(
        await pickerRepository.finish(
          ownerId,
          connectionId,
          claim.revision,
          'connected',
          {
            id: connectionId,
            credentialVersion: 0,
            refreshLease: null,
            status: 'connected',
            account: { subject: 'synthetic-adult-a', email: 'adult-a@example.test' },
            refreshTokenEncrypted: 'fixture-owner-sealed',
            accessTokenEncrypted: null,
            accessTokenExpiresAt: null,
            scopes: [GOOGLE_CALENDAR_READ_SCOPE],
            connectedAt: now.toISOString(),
          },
          now,
        ),
      ).toBe(true);

      pickerIdentity = (await pickerRepository.get(ownerId))?.connection?.account ?? null;
      expect(pickerIdentity).toMatchObject({ subject: 'synthetic-adult-a' });
      const work = {
        id: 'owner-work',
        name: 'Work',
        accessRole: 'owner',
        primary: false,
        dataOwner: 'adult-a@example.test',
      };
      const sharedCopy = {
        ...work,
        id: agendaId,
        name: 'Shared roster copy',
        accessRole: 'reader',
        dataOwner: adult,
      };
      const ownerReads: string[] = [];
      let workSlots = [interval];
      let ownsWork = true;
      let onOwnerRoster: (() => Promise<void>) | undefined;
      fixture.picker.mockReturnValue(
        createGoogleHouseholdCalendarService(
          pickerRepository,
          () => ({
            roster: async () => {
              ownerReads.push('roster');
              await onOwnerRoster?.();
              return {
                complete: true,
                calendars: [
                  ownsWork ? work : { ...work, primary: true, dataOwner: adult },
                  sharedCopy,
                ],
              };
            },
            details: async () => {
              throw new Error('Owner Work and the shared copy must never request details');
            },
            busy: async (sources) => {
              expect(sources.map(({ id }) => id)).toEqual([work.id]);
              ownerReads.push(`busy:${work.id}`);
              return {
                complete: true,
                rows: workSlots.map((slot) => ({
                  ...slot,
                  id: 'owner-work-busy',
                  title: 'Busy',
                  calendar: 'Work',
                  allDay: false,
                })),
              };
            },
          }),
          true,
          undefined,
          true,
        ),
      );
      const pickerURL = `${origin}/api/mobile/v1/connections/google-calendar/household`;
      const pickerRequest = (query = '', body?: object) =>
        new Request(`${pickerURL}${query}`, {
          method: body ? 'PUT' : 'GET',
          headers: {
            authorization: 'Bearer synthetic-owner-phone',
            'content-type': 'application/json',
            'x-assistant-household-calendar-version': '2',
          },
          body: body && JSON.stringify(body),
        });
      fixture.mobileOwner.mockImplementation((request: Request) =>
        request.headers.get('authorization') === 'Bearer synthetic-owner-phone'
          ? { ownerId }
          : null,
      );
      const sharing = async () => {
        const previousCalls = calls.slice();
        const previousOwnerReads = ownerReads.slice();
        const response = await pickerGET(pickerRequest('?sharing=1'));
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(calls).toEqual(previousCalls);
        expect(ownerReads).toEqual(previousOwnerReads);
        const body = await response.json();
        expect(JSON.stringify(body)).not.toMatch(/@example.test|synthetic-private-refresh/);
        return body.participantSharing;
      };
      expect((await pickerGET(new Request(`${pickerURL}?sharing=1`))).status).toBe(401);
      const ownerChoices = [
        { id: work.id, purpose: 'work_free_busy' },
        { id: agendaId, purpose: 'ignore' },
      ];
      const pickerSaved = await pickerPUT(
        pickerRequest('', { connectionId, revision: null, choices: ownerChoices }),
      );
      expect(pickerSaved.status).toBe(200);
      const { revision: pickerRevision } = await pickerSaved.json();
      async function expectPickerReopened() {
        expect(await (await pickerGET(pickerRequest())).json()).toMatchObject({
          revision: pickerRevision,
          remaining: 0,
          calendars: ownerChoices,
        });
        expect((await pickerRepository.get(ownerId))?.household).toEqual({
          revision: pickerRevision,
          choices: ownerChoices,
        });
      }
      await expectPickerReopened();
      expect(await sharing()).toMatchObject({
        agenda: { state: 'off' },
        briefing: { state: 'off' },
      });
      expect((await save(session, 'busy', ownId)).status).toBe(303);
      expect((await save(session, 'titles', decoyId, 'agenda')).status).toBe(409);
      expect((await save(session, 'titles', agendaId, 'agenda')).status).toBe(303);
      expect(await sharing()).toEqual({
        state: 'busy',
        calendar: 'Owned calendar',
        agenda: { state: 'titles', calendar: 'Weekend plans' },
        briefing: { state: 'off', calendar: null },
        coverage: { state: 'off', calendar: null },
      });
      sourceReads.length = 0;
      expect(await service().preview()).toEqual({ visibility: 'busy', rows: [interval] });
      const distinctAgenda = await service().consumerLink('agenda', upcoming);
      const agendaRows = await (await readLink(distinctAgenda, 'agenda', true)).json();
      expect(agendaRows).toEqual({
        visibility: 'titles',
        rows: [
          { ...interval, title: '<Trip>' },
          { ...interval, title: 'Busy' },
        ],
      });
      expect(sourceReads).toEqual([
        `ownership:${ownId}`,
        `busy:${ownId}`,
        `ownership:${agendaId}`,
        `events:${agendaId}`,
      ]);
      expect(await service().consumerLink('briefing', upcoming)).toBeNull();
      ownerReads.length = 0;
      const ownerPreview = await (
        await pickerGET(
          pickerRequest(
            `?${new URLSearchParams({
              ...upcoming,
              connectionId,
              revision: pickerRevision,
            })}`,
          ),
        )
      ).json();
      expect(ownerPreview).toMatchObject({
        complete: true,
        rows: [{ title: 'Busy', calendar: 'Work' }],
      });
      expect(ownerReads).toEqual(['roster', `busy:${work.id}`]);

      providerDown = true;
      sourceReads.length = 0;
      calls.length = 0;
      const revoke = (action: 'revoke-use' | 'off') =>
        settings(session).then((html) =>
          POST(postRequest({ action, use: 'agenda', revision: revisionOf(html) }, session)),
        );
      expect((await revoke('revoke-use')).status).toBe(303);
      expect(await sharing()).toMatchObject({ state: 'busy', agenda: { state: 'off' } });
      expect(await (await readLink(distinctAgenda, 'agenda', true)).json()).toEqual({
        visibility: 'off',
        rows: [],
      });
      await expectPickerReopened();
      expect((await revoke('off')).status).toBe(303);
      expect(await sharing()).toMatchObject({
        state: 'off',
        agenda: { state: 'off' },
        briefing: { state: 'off' },
      });
      await expectPickerReopened();
      expect(calls).toEqual([]);
      expect(sourceReads).toEqual([]);
      fixture.service.mockRejectedValueOnce(new Error('Synthetic consent read failure'));
      expect(await sharing()).toEqual({ state: 'unavailable' });
      fixture.service.mockResolvedValueOnce(null);
      expect(await sharing()).toBeUndefined();
      providerDown = false;
      pickerIdentity = null;
      expect((await save(session, 'titles')).status).toBe(303);
      console.info(
        'B2_G4_SAME_SOURCE',
        JSON.stringify({
          driver,
          ownerRevisionPreserved: true,
          participantSources: [ownId, agendaId],
          decoyExcluded: decoyId,
          work: 'freeBusy only',
          privateTitleMasked: true,
          revokedReads: 0,
        }),
      );

      const confirmedWindow = {
        timeMin: '2026-11-26T08:00:00.000Z',
        timeMax: '2026-11-29T08:00:00.000Z',
      };
      const confirmedDay = {
        timeMin: '2026-11-26T18:30:00.000Z',
        timeMax: '2026-11-26T19:30:00.000Z',
      };
      const careForm = async (fields: Record<string, string>, cookie = session) =>
        POST(postRequest({ revision: revisionOf(await settings(session)), ...fields }, cookie));
      const chosenWindow = {
        action: 'save-confirmed-care',
        zone: 'America/Los_Angeles',
        from: '2026-11-26T00:00',
        until: '2026-11-29T00:00',
        'confirm-care': 'yes',
      };
      const chosenCare = {
        ...chosenWindow,
        'start-0': '2026-11-26T10:00',
        'end-0': '2026-11-26T11:00',
      };
      const transactionCurrent = async (
        fence: ConfirmedCareFence,
        clock = () => new Date('2026-11-26T17:00:00Z'),
      ) => {
        if ('db' in eveningBackend) {
          const { postgresConfirmedCareCurrent } = await import('@assistant/db');
          return eveningBackend.db.transaction((tx) =>
            postgresConfirmedCareCurrent(tx, ownerId, fence, clock),
          );
        }
        const { store } = eveningBackend;
        return store.db.runTransaction((tx) =>
          firestoreConfirmedCareCurrent(tx, store, ownerId, fence, clock),
        );
      };
      calls.length = 0;
      expect(await settings(session)).toContain('Confirmed care times · Off');
      expect(await service().confirmedCareSource()).toBeNull();
      expect((await careForm({ ...chosenCare, 'confirm-care': '' })).status).toBe(409);
      expect((await careForm(chosenCare, '')).status).toBe(409);
      expect((await careForm({ ...chosenCare, 'end-0': '2026-11-30T11:00' })).status).toBe(409);
      expect((await careForm(chosenCare)).status).toBe(303);
      expect(await settings(session)).toContain('Confirmed care times · Shared');
      expect(await settings(session)).toContain('2026-11-26T18:00:00.000Z');
      const ownerCareSettings = await ownerPanel();
      expect(ownerCareSettings).toContain('Shared for school and care planning');
      expect(ownerCareSettings).toContain(confirmedWindow.timeMax);
      expect(ownerCareSettings).not.toContain('2026-11-26T18:00:00.000Z');
      const affirmative = await service().confirmedCareSource();
      if (!affirmative) throw new Error('Missing participant-confirmed care');
      expect(affirmative.reference).not.toContain(confirmedWindow.timeMax);
      expect(affirmative.reference).not.toContain(adult);
      expect(await service().readConfirmedCare(affirmative.reference, confirmedDay)).toEqual({
        fence: affirmative.fence,
        intervals: [{ start: confirmedDay.timeMin, end: '2026-11-26T19:00:00.000Z' }],
      });
      expect(
        await service('former-owner@example.test').readConfirmedCare(
          affirmative.reference,
          confirmedDay,
        ),
      ).toBeNull();
      await expect(
        service(undefined, undefined, undefined, randomUUID()).readConfirmedCare(
          affirmative.reference,
          confirmedDay,
        ),
      ).rejects.toThrow();
      anotherConnection = { subject: identity.sub, email: 'different-alias@example.test' };
      await expect(
        service().readConfirmedCare(affirmative.reference, confirmedDay),
      ).rejects.toThrow();
      anotherConnection = null;
      expect(
        await service().readConfirmedCare(affirmative.reference, {
          ...confirmedWindow,
          timeMin: '2026-11-25T08:00:00.000Z',
        }),
      ).toBeNull();
      expect(await transactionCurrent(affirmative.fence)).toBe(true);
      expect(await transactionCurrent({ ...affirmative.fence, ownerId: randomUUID() })).toBe(false);
      expect(
        await transactionCurrent(affirmative.fence, () => new Date(confirmedWindow.timeMax)),
      ).toBe(false);
      expect(
        await service(
          undefined,
          undefined,
          () => new Date(confirmedWindow.timeMax),
        ).readConfirmedCare(affirmative.reference, confirmedDay),
      ).toBeNull();
      expect(await service().consumerLink('briefing', upcoming, true)).toBeNull();

      expect((await careForm(chosenWindow)).status).toBe(303);
      expect(await settings(session)).toContain('No confirmed care in this window.');
      expect(await ownerPanel()).toContain('No confirmed care in the shared window');
      const emptyCare = await service().confirmedCareSource();
      if (!emptyCare) throw new Error('Missing complete empty care window');
      expect(await service().readConfirmedCare(emptyCare.reference, confirmedDay)).toEqual({
        fence: emptyCare.fence,
        intervals: [],
      });
      expect(await service().readConfirmedCare(affirmative.reference, confirmedDay)).toBeNull();
      expect(await transactionCurrent(affirmative.fence)).toBe(false);
      expect(await transactionCurrent(emptyCare.fence)).toBe(true);
      expect((await careForm({ action: 'revoke-confirmed-care' })).status).toBe(303);
      expect(await settings(session)).toContain('Confirmed care times · Off');
      expect(await service().confirmedCareSource()).toBeNull();
      expect(await service().readConfirmedCare(emptyCare.reference, confirmedDay)).toBeNull();
      expect(await transactionCurrent(emptyCare.fence)).toBe(false);
      expect(await (await repository.read(ownerId))?.participant?.confirmedCare).toBeUndefined();
      expect(calls).toEqual([]);

      calls.length = 0;
      expect(await service().consumerLink('agenda', upcoming)).toBeNull();
      expect(await service().consumerLink('briefing', upcoming)).toBeNull();
      expect(calls).toEqual([]);
      expect((await save(session, 'busy', ownId, 'agenda')).status).toBe(303);
      const agendaOnly = await service().consumerLink('agenda', upcoming);
      expect(await service().consumerLink('briefing', upcoming)).toBeNull();
      calls.length = 0;
      expect((await GET(getRequest(agendaOnly ?? ''))).status).toBe(401);
      expect(await (await readLink(agendaOnly, 'briefing')).text()).toContain('Sharing is off');
      expect(calls).toEqual([]);
      const agendaCard = await readLink(agendaOnly, 'agenda', true);
      expect(agendaCard.headers.get('cache-control')).toBe('no-store');
      expect(await agendaCard.json()).toEqual({ visibility: 'busy', rows: [interval] });
      expect(calls).toEqual(['refresh', 'ownership', 'busy']);
      expect((await save(session, 'titles', ownId, 'briefing')).status).toBe(303);
      expect(await settings(session)).toContain('Caregiver coverage · Off');
      expect(await ownerPanel()).not.toContain('Compare busy times');
      const revokeCoverage = async () =>
        POST(
          postRequest(
            {
              action: 'revoke-use',
              use: 'coverage',
              revision: revisionOf(await settings(session)),
            },
            session,
          ),
        );
      const legacy = `${path}?view=briefing&ref=work.earlier-comparison`;
      calls.length = 0;
      ownerReads.length = 0;
      expect(await service().consumerLink('briefing', upcoming, true)).toBeNull();
      expect(await (await permission(legacy)).json()).toEqual({ active: false });
      expect((await save(session, 'titles', agendaId, 'coverage')).status).toBe(409);
      expect(calls).toEqual([]);
      expect(ownerReads).toEqual([]);
      expect((await save(session, 'busy', copiedId, 'coverage')).status).toBe(409);
      expect((await save(session, 'busy', agendaId, 'coverage')).status).toBe(303);
      expect(await settings(session)).toContain(
        'Caregiver coverage · Weekend plans · Busy times only',
      );
      expect(await ownerPanel()).toContain('Weekend plans · Busy times only');
      expect(await sharing()).toEqual({
        state: 'titles',
        calendar: 'Owned calendar',
        agenda: { state: 'busy', calendar: 'Owned calendar' },
        briefing: { state: 'titles', calendar: 'Owned calendar' },
        coverage: { state: 'busy', calendar: 'Weekend plans' },
      });

      const agenda = await service().consumerLink('agenda', upcoming);
      const briefing = await service().consumerLink('briefing', upcoming);
      calls.length = 0;
      ownerReads.length = 0;
      sharedBusy = { start: '2026-11-26T17:45:00-08:00', end: '2026-11-26T21:15:00-08:00' };
      const workEvening = { start: '2026-11-26T20:05:00-08:00', end: '2026-11-26T20:45:00-08:00' };
      // Owner-local Wednesday evening is Thursday in UTC. No scheduled finding
      // or publication is required to compare Thursday from Settings.
      const panelReview = async () => {
        fixture.service.mockImplementationOnce(() =>
          service(undefined, undefined, () => new Date('2026-11-26T03:30:00Z')),
        );
        const html = await ownerPanel();
        const link = html.match(/href="([^"]+view=coverage[^"]+)"/)?.[1]?.replaceAll('&amp;', '&');
        if (!link) throw new Error('Missing signed-in coverage review');
        expect(html).toContain('Compare busy times for 2026-11-26');
        for (const raw of [sharedBusy.start, workEvening.start, marker])
          expect(html).not.toContain(raw);
        return link;
      };
      const direct = await panelReview();
      expect((await GET(getRequest(direct))).status).toBe(401);
      expect(await (await readLink(direct, 'briefing', true)).json()).toEqual({
        visibility: 'off',
        rows: [],
      });
      expect(ownerReads).toEqual([]);
      expect(calls).toEqual([]);
      workSlots = [workEvening];
      const display = await readLink(direct);
      expect(display.headers.get('cache-control')).toBe('no-store');
      const html = await display.text();
      expect(html).toContain('Compare busy times');
      expect(html).not.toContain('Nov 26, 8:05 PM PST');
      expect(html).not.toContain('Nov 26, 8:45 PM PST');
      expect(ownerReads).toEqual([]);
      expect(calls).toEqual([]);
      expect(await (await readLink(direct, undefined, true)).json()).toMatchObject({
        comparison: 'work',
        visibility: 'busy',
        timeZone: 'America/Los_Angeles',
        rows: [{ start: '2026-11-27T04:05:00.000Z', end: '2026-11-27T04:45:00.000Z' }],
      });
      for (const raw of [
        adult,
        agendaId,
        'Weekend plans',
        marker,
        sharedBusy.start,
        sharedBusy.end,
      ])
        expect(html).not.toContain(raw);
      expect(ownerReads).toEqual(['roster', `busy:${work.id}`]);
      expect(calls).toEqual(['refresh', 'ownership', 'busy', 'ownership']);
      ownerReads.length = 0;
      calls.length = 0;
      expect(comparisonWindows.at(-1)).toEqual({
        timeMin: '2026-11-26T08:00:00.000Z',
        timeMax: '2026-11-27T08:00:00.000Z',
      });
      const expired = service(undefined, undefined, () => new Date('2026-11-27T08:00:00Z'));
      expect(
        await expired.consumerActive('coverage', new URL(direct).searchParams.get('ref') ?? ''),
      ).toBe(false);
      // A spring-forward day still covers exactly one owner-local day.
      const spring = service(undefined, undefined, () => new Date('2027-03-14T03:30:00Z'));
      const dst = await spring.tomorrowCoverageLink('America/Los_Angeles');
      if (!dst) throw new Error('Missing March coverage link');
      workSlots = [];
      expect(
        await spring.openConsumer('coverage', new URL(dst.href).searchParams.get('ref') ?? ''),
      ).toMatchObject({
        comparison: 'work',
        rows: [],
      });
      expect(comparisonWindows.at(-1)).toEqual({
        timeMin: '2027-03-14T08:00:00.000Z',
        timeMax: '2027-03-15T07:00:00.000Z',
      });
      expect(calls).toEqual([]);
      ownerReads.length = 0;
      const review = await savedEveningCoverageReview(
        ownerId,
        eveningBackend,
        (input) =>
          service(undefined, undefined, () => new Date()).consumerLink(
            input.use,
            input,
            input.compareWork,
          ),
        [
          adult,
          agendaId,
          'Weekend plans',
          marker,
          sharedBusy.start,
          sharedBusy.end,
          workEvening.start,
          workEvening.end,
        ],
      );
      expect(calls).toEqual([]);
      expect(ownerReads).toEqual([]);
      expect(await service().consumerLink('agenda', upcoming, true)).toBeNull();
      workSlots = [workEvening];
      expect((await GET(getRequest(review))).status).toBe(401);
      const reference = new URL(review).searchParams.get('ref') ?? '';
      expect(reference).toMatch(/^coverage\./);
      await expect(
        service('former-owner@example.test', undefined, () => new Date()).openConsumer(
          'briefing',
          reference,
        ),
      ).resolves.toEqual({ visibility: 'off', rows: [] });
      anotherConnection = { subject: identity.sub, email: 'alias@example.test' };
      expect((await readLink(review, 'briefing', true)).status).toBe(409);
      anotherConnection = null;
      expect(calls).toEqual([]);
      expect(ownerReads).toEqual([]);
      sourceReads.length = 0;
      const opened = await readLink(review, 'briefing', true);
      expect(opened.status).toBe(200);
      const readback = await opened.json();
      expect(readback).toEqual({
        comparison: 'work',
        visibility: 'busy',
        rows: [
          {
            start: new Date(workEvening.start).toISOString(),
            end: new Date(workEvening.end).toISOString(),
          },
        ],
      });
      const output = process.env.ASSISTANT_REPLAY_SCORE_TEMP;
      if (output)
        writeFileSync(
          join(output, `${driver}-signed-in-evening.json`),
          JSON.stringify(
            {
              driver,
              referenceHash: createHash('sha256').update(review).digest('hex'),
              readback,
              ownerProviderReads: ownerReads.slice(),
              participantProviderReads: calls.slice(),
              ownerLocalZone: 'America/Los_Angeles',
            },
            null,
            2,
          ),
          { flag: 'wx' },
        );
      expect(ownerReads).toEqual(['roster', `busy:${work.id}`]);
      expect(calls).toEqual(['refresh', 'ownership', 'busy', 'ownership']);
      expect(sourceReads).toEqual([
        `ownership:${agendaId}`,
        `busy:${agendaId}`,
        `ownership:${agendaId}`,
      ]);
      ownsCalendar = false;
      calls.length = 0;
      expect((await readLink(review, 'briefing', true)).status).toBe(409);
      expect(calls).toEqual(['refresh', 'ownership']);
      ownsCalendar = true;
      expect(await (await readLink(review)).text()).toContain('Compare busy times');
      workSlots = [{ start: sharedBusy.end, end: '2026-11-26T22:00:00-08:00' }];
      expect(await (await readLink(review, 'briefing', true)).json()).toMatchObject({ rows: [] });
      workSlots = [];
      calls.length = 0;
      expect(await (await readLink(review, 'briefing', true)).json()).toEqual({
        comparison: 'work',
        visibility: 'busy',
        rows: [],
      });
      expect(calls).toEqual([]);
      ownsWork = false;
      expect((await readLink(review, 'briefing', true)).status).toBe(409);
      expect(calls).toEqual([]);
      ownsWork = true;
      workSlots = [interval];
      sharedBusy = interval;
      expect(await (await readLink(briefing)).text()).toContain('&lt;Trip&gt;');
      expect(await (await readLink(briefing, 'briefing', true)).json()).toEqual({
        visibility: 'titles',
        rows: [
          { ...interval, title: '<Trip>' },
          { ...interval, title: 'Busy' },
        ],
      });
      expect(await settings(session)).toContain(
        'Scheduled briefing · Owned calendar · Titles and times',
      );
      expect(briefing).not.toContain(ownId);
      expect(briefing).not.toContain('Trip');
      if (!briefing) throw new Error('Expected a briefing reference.');
      await expect(
        service(undefined, 'synthetic-restore').openConsumer(
          'briefing',
          new URL(briefing).searchParams.get('ref') ?? '',
        ),
      ).rejects.toThrow();
      calls.length = 0;
      expect(await (await readLink(agendaOnly)).text()).toContain('Sharing is off');
      expect(calls).toEqual([]);

      const singleUse = revisionOf(await settings(session));
      expect(
        (
          await POST(
            postRequest(
              {
                action: 'revoke-use',
                use: 'agenda',
                revision: singleUse,
              },
              session,
            ),
          )
        ).status,
      ).toBe(303);
      expect(await service().consumerLink('agenda', upcoming)).toBeNull();
      expect(await (await readLink(agenda, 'agenda', true)).json()).toEqual({
        visibility: 'off',
        rows: [],
      });
      expect(calls).toEqual([]);
      ownerReads.length = 0;
      expect(await (await readLink(review, 'briefing', true)).json()).toEqual({
        visibility: 'off',
        rows: [],
      });
      expect(ownerReads).toEqual([]);
      expect(calls).toEqual([]);
      const reviewBeforeWithdrawal = await panelReview();
      const changedWork = await service().consumerLink('briefing', upcoming, true);
      expect(changedWork).toBeTruthy();
      blockBusy = true;
      const liveCoverage = readLink(changedWork, 'briefing', true);
      expect(
        await Promise.race([
          busyStarted.promise.then(() => 'started'),
          liveCoverage.then(({ status }) => status),
        ]),
      ).toBe('started');
      try {
        expect((await revokeCoverage()).status).toBe(303);
      } finally {
        blockBusy = false;
        pauseBusy.resolve();
      }
      expect((await liveCoverage).status).toBe(409);
      expect(calls).toEqual(['refresh', 'ownership', 'busy']);
      calls.length = 0;
      ownerReads.length = 0;
      expect(await (await permission(changedWork)).json()).toEqual({ active: false });
      expect(await (await readLink(reviewBeforeWithdrawal)).text()).toContain('Sharing is off');
      expect(await ownerPanel()).not.toContain('Compare busy times');
      expect(await (await readLink(changedWork, 'briefing', true)).json()).toEqual({
        visibility: 'off',
        rows: [],
      });
      expect(await service().consumerLink('briefing', upcoming, true)).toBeNull();
      expect(await service().consumerLink('briefing', upcoming)).toBeTruthy();
      expect(await settings(session)).toContain('Caregiver coverage · Off');
      expect(await service().ownerSettings()).toMatchObject({ coverage: null });
      expect(await sharing()).toMatchObject({
        briefing: { state: 'titles', calendar: 'Owned calendar' },
        coverage: { state: 'off', calendar: null },
      });
      expect(await ownerPanel()).toMatch(/Caregiver coverage ·\s*(?:<!-- -->)?Off/);
      expect(ownerReads).toEqual([]);
      expect(calls).toEqual([]);

      expect((await save(session, 'busy', agendaId, 'coverage')).status).toBe(303);
      const beforeOwnerRead = await service().consumerLink('briefing', upcoming, true);
      calls.length = 0;
      onOwnerRoster = async () => {
        expect((await revokeCoverage()).status).toBe(303);
      };
      expect((await readLink(beforeOwnerRead, 'briefing', true)).status).toBe(409);
      onOwnerRoster = undefined;
      expect(ownerReads).toEqual(['roster']);
      expect(calls).toEqual([]);

      expect((await save(session, 'busy', agendaId, 'coverage')).status).toBe(303);
      const directBeforeDeselect = await panelReview();
      const beforeWorkDeselect = await service().consumerLink('briefing', upcoming, true);
      expect(beforeWorkDeselect).toBeTruthy();
      calls.length = 0;
      const deselect = await pickerPUT(
        pickerRequest('', {
          connectionId,
          revision: pickerRevision,
          choices: ownerChoices.map(({ id }) => ({ id, purpose: 'ignore' })),
        }),
      );
      expect(deselect.status).toBe(200);
      ownerReads.length = 0;
      expect(await (await permission(beforeWorkDeselect)).json()).toEqual({ active: false });
      expect(await (await readLink(directBeforeDeselect)).text()).toContain('Sharing is off');
      expect(await ownerPanel()).toContain('Select a Work free/busy calendar');
      expect(await (await readLink(beforeWorkDeselect, 'briefing', true)).json()).toEqual({
        visibility: 'off',
        rows: [],
      });
      expect(await service().consumerLink('briefing', upcoming, true)).toBeNull();
      expect(ownerReads).toEqual([]);
      expect(calls).toEqual([]);
      const liveBriefing = await service().consumerLink('briefing', upcoming);
      expect(liveBriefing).toBeTruthy();
      const status = await permission(liveBriefing);
      expect(status.headers.get('cache-control')).toBe('no-store');
      expect(await status.json()).toEqual({ active: true });
      expect(calls).toEqual([]);

      const stale = revisionOf(await settings(session));
      const withdraw = (cookie = session) =>
        POST(postRequest({ action: 'off', revision: stale }, cookie));
      expect(
        (
          await POST(
            postRequest(
              { action: 'off', revision: stale },
              session,
              'https://unrelated.example.test',
            ),
          )
        ).status,
      ).toBe(403);
      blockEvent = true;
      const inFlight = readLink(liveBriefing);
      await eventStarted.promise;
      expect((await withdraw()).status).toBe(303);
      pauseEvent.resolve();
      const deniedPreview = await inFlight;
      expect(deniedPreview.status).toBe(409);
      expect(await deniedPreview.text()).not.toContain('Trip');
      expect(await settings(session)).toContain('Sharing: Off');
      await expect(service().ownerSettings()).resolves.toMatchObject({ grant: null });
      calls.length = 0;
      expect((await withdraw()).status).toBe(409);
      expect(await (await preview()).text()).toContain('Sharing is off');
      expect(await (await readLink(agenda, 'agenda', true)).json()).toEqual({
        visibility: 'off',
        rows: [],
      });
      expect(await (await readLink(briefing, 'briefing', true)).json()).toEqual({
        visibility: 'off',
        rows: [],
      });
      expect(await service().consumerLink('briefing', upcoming)).toBeNull();
      expect(await (await permission(liveBriefing)).json()).toEqual({ active: false });
      expect(calls).toEqual([]);
      expect(await ownerPanel()).toContain('Off');

      expect((await save(session, 'busy')).status).toBe(303);
      await service().invite(replacement);
      const cancelled = await finish(await begin(), 'error');
      expect(cancelled.status).toBe(400);
      const wrongAccount = await finish(await begin());
      expect(wrongAccount.status).toBe(400);
      expect(await settings(session)).toContain('Busy times only');
      expect((await service().ownerSettings()).account).toBe(adult);
      // The old adult can still withdraw after their invitation was replaced,
      // using only identity if their browser session is no longer available.
      const withdrawal = await POST(postRequest({ action: 'verify-withdrawal' }));
      const withdrawalParams = new URL(withdrawal.headers.get('location') ?? '').searchParams;
      expect(withdrawalParams.get('scope')).toBe('openid email');
      identity.nonce = withdrawalParams.get('nonce') ?? '';
      const withdrawalFlow = {
        state: withdrawalParams.get('state') ?? '',
        cookie: responseCookie(withdrawal, 'g4_calendar_attempt'),
      };
      calls.length = 0;
      expect((await finish(withdrawalFlow)).status).toBe(303);
      expect((await service().ownerSettings()).grant).toBeNull();
      expect(calls).toEqual(['code']);
      expect((await save(session, 'busy')).status).toBe(303);
      const flow = await begin();
      blockRefresh = true;
      calls.length = 0;
      const priorPreview = preview();
      await refreshStarted.promise;
      identity = { ...identity, sub: 'synthetic-adult-c', email: replacement };
      const replaced = await finish(flow);
      expect(replaced.status).toBe(303);
      pauseRefresh.resolve();
      expect((await priorPreview).status).toBe(409);
      expect(calls).toEqual(['refresh', 'code']);
      expect((await finish(flow)).status).toBe(400);
      expect((await GET(getRequest(path, session))).status).toBe(401);
      expect(await settings(responseCookie(replaced, 'g4_calendar_session'))).toContain(
        'Sharing: Off',
      );
      expect(await service().ownerSettings()).toMatchObject({ account: replacement, grant: null });
      expect(JSON.stringify(await repository.read(ownerId))).not.toContain(
        'synthetic-private-refresh',
      );
      const replacementSession = responseCookie(replaced, 'g4_calendar_session');
      expect(await service().consumerLink('agenda', upcoming)).toBeNull();
      expect((await save(replacementSession, 'busy', ownId, 'agenda')).status).toBe(303);
      const erasedLink = await service().consumerLink('agenda', upcoming);
      const beforeErase = await repository.read(ownerId);
      if (!beforeErase) throw new Error('Expected consent before erasure.');
      if (driver === 'postgres' && process.env.FIRESTORE_EMULATOR_HOST) {
        const { exportWorkspaceSnapshot } = await import('@assistant/db/workspace-migration');
        const { importWorkspaceBundle } = await import('@assistant/firestore/workspace-migration');
        const target = {
          projectId: 'demo-g4-household',
          databaseId: '(default)',
          installationId: `g4-transfer-${randomUUID()}`,
        };
        const transferStore = createInstallationStore(target);
        try {
          const databaseUrl = process.env.DATABASE_URL;
          if (!databaseUrl) throw new Error('Disposable PostgreSQL URL is required.');
          const bundle = await exportWorkspaceSnapshot({
            databaseUrl,
            agentId: ownerId,
            target,
            tables: ['agents', 'household_calendar_consents'],
          });
          const record = bundle.records.find(
            ({ table }) => table === 'household_calendar_consents',
          );
          expect(record?.data.state).toMatchObject({ invitation: null, participant: null });
          expect(JSON.stringify(record)).not.toMatch(/sealedRefreshToken|recoveryEpoch/);
          await importWorkspaceBundle(transferStore, bundle, {
            sourceAgentId: ownerId,
            target,
            mode: 'write',
          });
          const transferred = createFirestoreHouseholdCalendarConsentRepository(transferStore);
          const destination = await transferred.read(ownerId);
          expect(destination).toMatchObject({ invitation: null, participant: null });
          expect(destination?.revision).not.toBe(beforeErase.revision);
          expect(await transferred.replace(ownerId, beforeErase.revision, beforeErase)).toBe(false);
        } finally {
          await transferStore.db.recursiveDelete(transferStore.root);
          await transferStore.db.terminate();
        }
      }
      blockWrite = true;
      const pendingWrite = save(replacementSession, 'titles', ownId, 'agenda');
      await pendingWriteStarted.promise;
      blockWrite = false;
      const restoredEpoch = randomUUID();
      const restoredRepository = openRepository(restoredEpoch);
      await expect(restoredRepository.read(ownerId)).rejects.toThrow(/recovery is not confirmed/i);
      const oldRepository = repository;
      try {
        await expect(recover(restoredEpoch)).resolves.toEqual({ confirmed: true });
      } finally {
        releaseWrite.resolve();
      }
      expect((await pendingWrite).status).toBe(409);
      await expect(oldRepository.read(ownerId)).rejects.toThrow(/recovery is not confirmed/i);
      expect(await oldRepository.replace(ownerId, beforeErase.revision, beforeErase)).toBe(false);
      epoch = restoredEpoch;
      repository = restoredRepository;
      expect(await repository.read(ownerId)).toMatchObject({ invitation: null, participant: null });
      expect(await repository.replace(ownerId, beforeErase.revision, beforeErase)).toBe(false);
      calls.length = 0;
      expect(await (await permission(erasedLink)).json()).toEqual({ active: false });
      expect((await readLink(erasedLink)).status).toBe(409);
      expect(calls).toEqual([]);
      // Re-consent after the reset to exercise the actual erasure boundary too.
      await service().invite(replacement);
      const restoredSession = await signIn();
      expect((await save(restoredSession, 'busy', ownId, 'agenda')).status).toBe(303);
      const activeBeforeErase = await repository.read(ownerId);
      const activeLink = await service().consumerLink('agenda', upcoming);
      if (!activeBeforeErase) throw new Error('Expected a fresh consent before erasure.');
      await privacy.erase();
      calls.length = 0;
      expect((await readLink(activeLink)).status).toBe(409);
      await expect(
        repository.replace(ownerId, activeBeforeErase.revision, activeBeforeErase),
      ).rejects.toThrow(/erasure is in progress/i);
      await privacy.complete();
      expect(await repository.read(ownerId)).toMatchObject({ participant: null, invitation: null });
      expect(await repository.replace(ownerId, activeBeforeErase.revision, activeBeforeErase)).toBe(
        false,
      );
      expect(await (await readLink(activeLink)).text()).toContain('Sharing is off');
      expect(await service().consumerLink('agenda', upcoming)).toBeNull();
      expect((await GET(getRequest(path, restoredSession))).status).toBe(401);
      expect(calls).toEqual([]);
    },
    90_000,
  );
});
