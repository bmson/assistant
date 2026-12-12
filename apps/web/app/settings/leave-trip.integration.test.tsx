import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import {
  createFirestoreGoogleCalendarConnectionRepository,
  createInstallationStore,
  FirestorePulseRepository,
} from '@assistant/firestore';
import { GOOGLE_CALENDAR_READ_SCOPE, notificationLeg } from '@assistant/persistence';
import { Children, isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ownerSessionCookieName, signToken } from '@/lib/owner-auth/tokens';

const session = vi.hoisted(() => ({ cookie: undefined as string | undefined }));
vi.mock('next-auth', () => ({ default: () => ({}) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ host: 'localhost:3000' }),
  cookies: async () => ({
    get: (name: string) =>
      name === 'assistant-owner' && session.cookie ? { value: session.cookie } : undefined,
  }),
}));

const emulator = /^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');

it.skipIf(!emulator)(
  'reopens a trip set up through the signed-in owner Settings actions',
  async () => {
    const installationId = `leave-trip-${randomUUID()}`;
    const agentId = randomUUID();
    const store = createInstallationStore({ projectId: 'demo-assistant-test', installationId });
    const email = 'fixture-owner@example.test';
    const ownerSecret = 'c'.repeat(64);
    const connectionKey = 'b'.repeat(64);
    const authOrigin = 'http://localhost:3000';
    const calendarId = 'lantern-calendar@example.test';
    const eventId = 'paper-workshop';
    for (const [key, value] of Object.entries({
      PERSISTENCE_DRIVER: 'firestore',
      DATABASE_URL: 'postgres://offline:offline@127.0.0.1:1/offline_test',
      GCP_PROJECT: 'demo-assistant-test',
      ASSISTANT_WORKSPACE_ID: installationId,
      FIRESTORE_AGENT_ID: agentId,
      FIRESTORE_DATABASE_ID: '(default)',
      FIRESTORE_EMBEDDING_SPACE:
        '{"provider":"vertex","model":"example-embedding","dimensions":768,"revision":"fixture-v1"}',
      LLM_PROVIDER: 'vertex',
      ASSISTANT_MODULES: 'calendar',
      QUEUE_DRIVER: 'cloudtasks',
      AGENT_URL: 'https://agent.example.test',
      INTERNAL_AUTH_MODE: 'oidc',
      INTERNAL_OIDC_AUDIENCE: 'https://agent.example.test',
      INTERNAL_OIDC_SERVICE_ACCOUNT: 'fixture-invoker@demo-assistant-test.iam.gserviceaccount.com',
      CLOUD_TASKS_QUEUE: 'fixture-wakes',
      RESTORE_REHEARSAL: 'false',
      ASSISTANT_RELEASE_WRITES_PAUSED: 'false',
      OWNER_AUTH_MODE: 'passkey',
      OWNER_EMAIL: email,
      AUTH_SECRET: ownerSecret,
      AUTH_URL: authOrigin,
      AUTH_DEV_BYPASS: 'false',
      AUTH_LOCALHOST_BYPASS: 'false',
      PROACTIVE_LEAVE_TRIPS_ENABLED: 'true',
      MCP_ENC_KEY: connectionKey,
      GOOGLE_OAUTH_CLIENT_ID: 'fixture-client',
      GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-secret',
      GOOGLE_CALENDAR_OAUTH_CALLBACK_URL:
        'https://assistant.example.test/api/oauth/google-calendar/callback',
    }))
      vi.stubEnv(key, value);
    resetConfigForTest();
    const now = new Date();
    const start = new Date(+now + 90 * 60_000);
    const end = new Date(+start + 60 * 60_000);
    try {
      await store.doc('agents', agentId).set({
        id: agentId,
        name: 'Fixture assistant',
        email,
        timezone: 'America/Denver',
        locale: 'en-US',
        signature: '',
        workspacePrefix: 'synthetic',
        createdAt: now,
        updatedAt: now,
      });
      await store.doc('ownerAuth', 'state').set({ claimedAt: now, sessionGeneration: 3 });
      expect(ownerSessionCookieName(authOrigin)).toBe('assistant-owner');
      const claims = {
        sid: randomUUID(),
        gen: 3,
        iat: Math.floor(+now / 1000),
        exp: Math.floor(+now / 1000) + 3600,
      };
      const cookie = signToken(ownerSecret, 'owner-session-v1', claims);
      const { encryptStoredCredential } = await import('@assistant/core/mcp-secrets');
      const repository = createFirestoreGoogleCalendarConnectionRepository(store);
      const connectionId = randomUUID();
      await repository.begin(agentId, {
        id: connectionId,
        stateHash: connectionKey,
        nonce: 'fictional',
        verifierEncrypted: 'fixture',
        expiresAt: end.toISOString(),
        outcome: 'pending',
      });
      const claimed = await repository.consume(agentId, connectionId, connectionKey, now);
      if (!claimed) throw new Error('Fixture Calendar connection claim missing');
      expect(
        await repository.finish(
          agentId,
          connectionId,
          claimed.revision,
          'connected',
          {
            id: connectionId,
            credentialVersion: 0,
            refreshLease: null,
            status: 'connected',
            account: { email, subject: 'fixture-calendar-subject' },
            scopes: ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE],
            refreshTokenEncrypted: encryptStoredCredential('fixture-refresh'),
            accessTokenEncrypted: encryptStoredCredential('fixture-access'),
            accessTokenExpiresAt: end.toISOString(),
            connectedAt: now.toISOString(),
          },
          now,
        ),
      ).toBe(true);
      expect(
        await repository.saveHousehold(agentId, connectionId, null, {
          revision: randomUUID(),
          choices: [{ id: calendarId, purpose: 'household' }],
        }),
      ).toBe(true);

      const queued: unknown[] = [];
      const google = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = new URL(input);
        if (url.hostname === 'metadata.google.internal')
          return Response.json({ access_token: 'synthetic-queue-credential' });
        if (url.hostname === 'cloudtasks.googleapis.com') {
          queued.push(JSON.parse(String(init?.body)));
          return Response.json({ name: 'synthetic-queued-task' });
        }
        expect(url.hostname).toBe('www.googleapis.com');
        if (url.pathname.includes('/calendarList/'))
          return Response.json({
            id: calendarId,
            accessRole: 'owner',
            dataOwner: email,
            timeZone: 'America/Chicago',
          });
        const event = {
          id: eventId,
          status: 'confirmed',
          summary: 'Lantern Workshop',
          location: 'Paper Finch Hall',
          start: { dateTime: start.toISOString(), timeZone: 'America/Chicago' },
          end: { dateTime: end.toISOString() },
          attendees: [{ email, responseStatus: 'accepted' }],
        };
        return Response.json(url.pathname.endsWith('/events') ? { items: [event] } : event);
      });
      vi.stubGlobal('fetch', google);
      const { requireOwner } = await import('@/auth');
      const { listLeaveTripEvents, confirmLeaveTrip, removeLeaveTripPermission } = await import(
        './leave-trip-action.js'
      );
      await expect(listLeaveTripEvents()).rejects.toThrow('NEXT_REDIRECT');
      expect(google).not.toHaveBeenCalled();
      const oldSession = { ...claims, gen: 2 };
      session.cookie = signToken(ownerSecret, 'owner-session-v1', oldSession);
      await expect(confirmLeaveTrip({})).rejects.toThrow('NEXT_REDIRECT');
      expect(google).not.toHaveBeenCalled();

      session.cookie = cookie;
      expect(await requireOwner()).toMatchObject({ user: { email } });
      const { savePlace } = await import('./saved-places-action.js');
      const save = async (label: string, address: string) => {
        const ref = { id: randomUUID(), revision: randomUUID() };
        expect(
          await savePlace({
            ...ref,
            details: { category: label === 'Juniper Studio' ? 'home' : 'venue', label, address },
            generation: null,
            expectedRevision: null,
          }),
        ).toHaveProperty('snapshot');
        return ref;
      };
      const [from, destination] = await Promise.all([
        save('Juniper Studio', '1 Example Road, Juniper District, EX 10001, Exampleland'),
        save('Paper Finch Hall', '2 Example Road, Paper District, EX 10002, Exampleland'),
      ]);
      const result = await listLeaveTripEvents();
      expect(result.events).toMatchObject([{ calendarId, eventId }]);
      const option = result.events?.[0];
      if (!option) throw new Error('No reviewed Calendar option');
      const command = {
        expectedConnectionId: option.connectionId,
        expectedSelectionRevision: option.selectionRevision,
        calendarId,
        eventId,
        origin: from,
        destination,
        expectedStart: start.toISOString(),
        expectedLocation: 'Paper Finch Hall',
        expectedVenueZone: 'America/Chicago',
        departureZone: 'America/Denver',
        destinationZone: 'America/Chicago',
        expectedGrantId: null,
        approved: true,
      };
      expect(await confirmLeaveTrip({ ...command, approved: false })).toHaveProperty('error');
      expect((await store.doc('leaveTrips', agentId).get()).exists).toBe(false);
      const saved = await confirmLeaveTrip(command);
      expect(saved.trip).toMatchObject({
        origin: from,
        destination,
        status: 'checking',
        event: { eventId },
      });
      if (!saved.trip) throw new Error('No saved setup receipt');
      expect((await store.doc('leaveTrips', agentId).get()).data()).toMatchObject({
        agentId,
        status: 'checking',
        plan: { grantId: saved.trip.grantId, origin: from, destination },
      });
      const stored = (await store.doc('leaveTrips', agentId).get()).data();
      expect(queued).toEqual([
        expect.objectContaining({
          task: expect.objectContaining({
            scheduleTime: stored?.nextWakeAt,
            httpRequest: expect.objectContaining({
              body: Buffer.from(
                JSON.stringify({
                  kind: 'leave-trip-wake',
                  revision: stored?.revision,
                }),
              ).toString('base64'),
            }),
          }),
        }),
      ]);
      const page = await import('./page.js');
      const { LeaveTripPanel } = await import('./leave-trip-panel.js');
      const renderTripSettings = async () => {
        const settings = await page.default();
        const panel = Children.toArray(settings.props.children).find(
          (child) => isValidElement(child) && child.type === LeaveTripPanel,
        );
        if (!panel) throw new Error('Leave times unavailable in owner Settings');
        return renderToStaticMarkup(panel);
      };
      const opened = await renderTripSettings();
      expect(opened).toContain('Leave times');
      expect(opened).toContain('Lantern Workshop');
      expect(opened).toContain('Withdraw route permission');

      const { leaveTripSettingsPorts } = await import('@/lib/server');
      const { runLeaveTripWake } = await import('@assistant/core/proactive/leave-trip');
      const { trips, places, calendar } = await leaveTripSettingsPorts();
      const leaveBy = new Date(+start - 32 * 60_000);
      expect(
        await runLeaveTripWake(
          {
            trips,
            places,
            calendar: calendar.read,
            pulse: new FirestorePulseRepository(store),
            route: async ({ beforeDisclosure, clock }) => {
              await beforeDisclosure();
              return { durationSeconds: 22 * 60, sampledAt: clock() };
            },
            notify: async () => notificationLeg('push', 'skipped', 'sleep-window'),
          },
          agentId,
          () => leaveBy,
        ),
      ).toBe('published');
      const held = await renderTripSettings();
      expect(held).toContain('Leave notice saved in your assistant chat.');
      expect(held).toContain('Phone alert held by your notification settings.');
      expect(held).toContain('Withdraw route permission');

      session.cookie = undefined;
      await expect(removeLeaveTripPermission(saved.trip.grantId)).rejects.toThrow('NEXT_REDIRECT');
      session.cookie = cookie;
      vi.stubEnv('PROACTIVE_LEAVE_TRIPS_ENABLED', 'false');
      resetConfigForTest();
      expect(await renderTripSettings()).toContain('Withdraw route permission');
      expect(await removeLeaveTripPermission(saved.trip.grantId)).toMatchObject({
        trip: { status: 'revoked' },
      });
      const reopened = await renderTripSettings();
      expect(reopened).toContain('Route permission withdrawn.');
      expect(reopened).not.toContain('Withdraw route permission');
    } finally {
      session.cookie = undefined;
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      resetConfigForTest();
      await store.db.recursiveDelete(store.root);
      await store.db.terminate();
    }
  },
  60_000,
);
