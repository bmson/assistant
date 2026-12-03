import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { revokeLeaveTrip, saveLeaveTrip } from '@assistant/application/leave-trip';
import { updateSavedPlace } from '@assistant/application/saved-places';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import { clearMapsTokenCache } from '@assistant/core/maps';
import { encryptStoredCredential } from '@assistant/core/mcp-secrets';
import { runLeaveTripWake } from '@assistant/core/proactive/leave-trip';
import {
  agents,
  createPostgresGoogleCalendarConnectionRepository,
  createPostgresLeaveTripRepository,
  createPostgresNudgePolicyRepository,
  createPostgresPulseAdmissionRepository,
  createPostgresSavedPlacesRepository,
  messages,
  notificationPrefs,
  proactiveMoments,
} from '@assistant/db';
import {
  createFirestoreGoogleCalendarConnectionRepository,
  createFirestoreLeaveTripRepository,
  createFirestoreSavedPlacesRepository,
  FirestorePulseRepository,
} from '@assistant/firestore';
import {
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionRepository,
  type LeaveTripRepository,
  notificationLeg,
  type SavedPlacesRepository,
} from '@assistant/persistence';
import { leaveTripCalendar } from '@assistant/tools/modules/google';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  eventLeadMoments,
  persistNextPulseMoment,
} from '../../../packages/core/src/proactive/pulse.js';
import { FirestoreNudgePolicyRepository } from '../../../packages/firestore/src/nudge-policy.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { leaveTripDirections } from './leave-trip-wake.js';

const owner = 'fixture-owner@example.test';
const calendarId = 'fixture-calendar@example.test';
const eventId = 'fixture-workshop';
const starts = '2026-12-02T21:10:00.000Z';
const startTime = '2026-12-02T20:26:00.000Z';
const leaveAt = '2026-12-02T20:28:00.000Z';
const secret = 'a'.repeat(64);
const origin = '1 Example Road, Juniper District, EX 10001, Exampleland';
const venue = '2 Example Road, Paper District, EX 10002, Exampleland';
const venueLabel = 'Paper Finch Hall';
const originLabel = 'Juniper Studio';

async function fixture(driver: 'postgres' | 'firestore') {
  if (driver === 'firestore') {
    const store = emulatorStore();
    const agentId = randomUUID();
    await store.doc('agents', agentId).set({
      id: agentId,
      name: 'Fictional owner',
      email: owner,
      timezone: 'America/Denver',
    });
    return {
      agentId,
      bundle: () => ({
        places: createFirestoreSavedPlacesRepository(store),
        trips: createFirestoreLeaveTripRepository(store),
        connection: createFirestoreGoogleCalendarConnectionRepository(store),
        pulse: new FirestorePulseRepository(store),
      }),
      async setQuiet() {
        await store
          .doc('notificationPrefs', agentId)
          .set({ agentId, quietStartMin: 13 * 60, quietEndMin: 15 * 60, ambientDailyCap: 6 });
      },
      policy: new FirestoreNudgePolicyRepository(store, agentId),
      async readNotices() {
        const [moments, chat] = await Promise.all([
          store.collection('proactiveMoments').where('agentId', '==', agentId).get(),
          store.collection('messages').get(),
        ]);
        return {
          moments: moments.docs.map((row) => row.get('kind')),
          messages: chat.docs.map((row) => row.get('text')),
        };
      },
      close: () => disposeStore(store),
    };
  }
  const local = await createIsolatedTestDatabase();
  const { db } = local;
  const [row] = await db.select({ id: agents.id }).from(agents).limit(1);
  if (!row) throw new Error('Fixture owner missing');
  const agentId = row.id;
  return {
    agentId,
    bundle: () => ({
      places: createPostgresSavedPlacesRepository(db),
      trips: createPostgresLeaveTripRepository(db),
      connection: createPostgresGoogleCalendarConnectionRepository(db),
      pulse: createPostgresPulseAdmissionRepository(db),
    }),
    async setQuiet() {
      const prefs = { agentId, quietStartMin: 13 * 60, quietEndMin: 15 * 60, ambientDailyCap: 6 };
      await db
        .insert(notificationPrefs)
        .values(prefs)
        .onConflictDoUpdate({ target: notificationPrefs.agentId, set: prefs });
    },
    policy: createPostgresNudgePolicyRepository(db),
    async readNotices() {
      const [receipts, chat] = await Promise.all([
        db
          .select({ kind: proactiveMoments.kind })
          .from(proactiveMoments)
          .where(eq(proactiveMoments.agentId, agentId)),
        db.select({ text: messages.text }).from(messages),
      ]);
      return { moments: receipts.map((row) => row.kind), messages: chat.map((row) => row.text) };
    },
    close: local.close,
  };
}

async function connect(repo: GoogleCalendarConnectionRepository, agentId: string) {
  const id = randomUUID();
  const now = new Date();
  await repo.begin(agentId, {
    id,
    stateHash: secret,
    nonce: 'fictional',
    verifierEncrypted: 'fixture',
    expiresAt: new Date(+now + 7_200_000).toISOString(),
    outcome: 'pending',
  });
  const claim = await repo.consume(agentId, id, secret, now);
  if (!claim) throw new Error('Fixture connection claim missing');
  expect(
    await repo.finish(
      agentId,
      id,
      claim.revision,
      'connected',
      {
        id,
        credentialVersion: 0,
        refreshLease: null,
        status: 'connected',
        account: { subject: 'fictional-subject', email: owner },
        scopes: ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE],
        refreshTokenEncrypted: encryptStoredCredential('fictional-refresh'),
        accessTokenEncrypted: encryptStoredCredential('fictional-access'),
        connectedAt: now.toISOString(),
        accessTokenExpiresAt: new Date(+now + 21_600_000).toISOString(),
      },
      now,
    ),
  ).toBe(true);
  expect(
    await repo.saveHousehold(agentId, id, null, {
      revision: randomUUID(),
      choices: [{ id: calendarId, purpose: 'household' }],
    }),
  ).toBe(true);
}

async function place(
  places: SavedPlacesRepository,
  agentId: string,
  label: string,
  address: string,
) {
  const ref = { id: randomUUID(), revision: randomUUID() };
  expect(
    await updateSavedPlace(places, agentId, {
      ...ref,
      generation: null,
      expectedRevision: null,
      details: { category: 'venue', label, address },
    }),
  ).toHaveProperty('snapshot');
  return ref;
}

function trip(trips: LeaveTripRepository, agentId: string) {
  return trips.read(agentId).then(({ record }) => {
    if (!record) throw new Error('Saved trip is missing');
    return record;
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetConfigForTest();
  clearMapsTokenCache();
});

describe.each([
  { driver: 'postgres', skip: !process.env.ASSISTANT_TEST_TARGET_TOKEN },
  { driver: 'firestore', skip: !process.env.FIRESTORE_EMULATOR_HOST },
] as const)('D4 $driver', ({ driver, skip }) => {
  it.skipIf(skip)(
    'saves permission and wakes at the fresh route deadline across both zones',
    async () => {
      const state = await fixture(driver);
      const { agentId } = state;
      const { places, trips, connection, pulse } = state.bundle();
      vi.stubEnv('MCP_ENC_KEY', secret);
      resetConfigForTest();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(startTime));
      let mode: 'normal' | 'stale' | 'wrong-route' = 'normal';
      let durationSeconds = 32 * 60;
      let afterDirections = async () => {};
      const raw = {
        id: eventId,
        iCalUID: 'fictional-workshop@example.test',
        summary: 'Lantern Workshop',
        status: 'confirmed',
        location: venueLabel,
        start: { dateTime: '2026-12-02T15:10:00-06:00', timeZone: 'America/Chicago' },
        end: { dateTime: '2026-12-02T16:10:00-06:00' },
        attendees: [{ email: owner, responseStatus: 'accepted' }],
      };
      const from = { latitude: 42.1, longitude: -103.1 };
      const to = { latitude: 42.2, longitude: -102.8 };
      const requests: URL[] = [];
      const maps = async (input: string) => {
        const url = new URL(input);
        expect(url.hostname).toBe('maps-api.apple.com');
        requests.push(url);
        if (url.pathname.endsWith('/token'))
          return Response.json({ accessToken: 'fictional', expiresInSeconds: 7200 });
        if (url.pathname.endsWith('/geocode')) {
          const address = url.searchParams.get('q');
          expect([origin, venue]).toContain(address);
          return Response.json({
            results: [
              {
                formattedAddressLines: [address],
                structuredAddress: { subThoroughfare: '1', thoroughfare: 'Example Road' },
                coordinate: address === origin ? from : to,
              },
            ],
          });
        }
        expect(url.pathname).toBe('/v1/directions');
        expect(url.searchParams.get('transportType')).toBe('Automobile');
        expect(url.searchParams.has('arrivalDate')).toBe(false);
        expect(url.searchParams.has('departureDate')).toBe(false);
        await afterDirections();
        if (mode === 'stale') vi.setSystemTime(new Date(Date.now() + 120_000));
        return Response.json({
          origin: { coordinate: from },
          destination: { coordinate: mode === 'wrong-route' ? from : to },
          routes: [{ durationSeconds, distanceMeters: 18_000, transportType: 'Automobile' }],
        });
      };
      const google = vi.fn(async (input: string | URL) => {
        const url = new URL(input);
        expect(url.hostname).toBe('www.googleapis.com');
        if (url.pathname.includes('/calendarList/'))
          return Response.json({
            id: calendarId,
            dataOwner: owner,
            accessRole: 'owner',
            timeZone: 'America/Chicago',
          });
        if (url.pathname.endsWith('/events'))
          return Response.json({
            items: [
              raw,
              { ...raw, id: 'remote-copy', hangoutLink: 'https://meet.example.test/workshop' },
            ],
          });
        if (url.pathname.endsWith('/events/remote-copy'))
          return Response.json({
            ...raw,
            id: 'remote-copy',
            conferenceData: { entryPoints: [{ entryPointType: 'video' }] },
          });
        expect(url.pathname.endsWith(`/events/${eventId}`)).toBe(true);
        return Response.json(raw);
      });
      vi.stubGlobal('fetch', google);
      try {
        await connect(connection, agentId);
        const [originRef, destinationRef] = await Promise.all([
          place(places, agentId, originLabel, origin),
          place(places, agentId, venueLabel, venue),
        ]);
        const provider = leaveTripCalendar(
          {
            ...loadConfig(),
            OWNER_EMAIL: owner,
            ASSISTANT_MODULES: ['calendar'],
            GOOGLE_OAUTH_CLIENT_ID: 'fixture-oauth',
            GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-secret',
            GOOGLE_CALENDAR_OAUTH_CALLBACK_URL:
              'https://assistant.example.test/api/oauth/google-calendar/callback',
          },
          { googleCalendarConnection: connection },
        );
        const setup = {
          calendarId,
          eventId,
          origin: originRef,
          destination: destinationRef,
          departureZone: 'America/Denver',
          destinationZone: 'America/Chicago',
          approved: true,
          expectedGrantId: null,
          expectedStart: starts,
          expectedLocation: venueLabel,
          expectedVenueZone: 'America/Chicago',
        };
        const ports = { agentId, trips, places, calendar: provider.read };
        const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const route = leaveTripDirections(
          {
            teamId: 'fixture-team',
            keyId: 'fixture-key',
            privateKeyBase64: Buffer.from(
              privateKey.export({ type: 'pkcs8', format: 'pem' }),
            ).toString('base64'),
          },
          maps,
        );
        const transport = vi.fn(async () => notificationLeg('push', 'delivered', 'synthetic-sink'));
        const notify = vi.fn(async (input: { urgency?: 'ambient' | 'interrupt' }) => {
          const result = await state.policy.evaluate(
            { id: agentId, timezone: 'America/Denver' },
            {
              urgency: input.urgency ?? 'interrupt',
              now: new Date(),
            },
          );
          return result.deliver ? transport() : notificationLeg('push', 'held', result.reason);
        });
        const wake = () =>
          runLeaveTripWake(
            { trips, places, calendar: provider.read, route, pulse, notify },
            agentId,
          );
        expect(await wake()).toBe('idle');
        expect(await saveLeaveTrip(ports, { ...setup, approved: false })).toHaveProperty('error');
        expect(google).not.toHaveBeenCalled();
        expect((await provider.list(agentId, new Date())).map((row) => row.eventId)).toEqual([
          eventId,
        ]);
        expect(await saveLeaveTrip(ports, { ...setup, eventId: 'remote-copy' })).toHaveProperty(
          'error',
        );
        expect(
          await saveLeaveTrip(ports, { ...setup, calendarId: 'unselected-calendar' }),
        ).toHaveProperty('error');
        expect(await saveLeaveTrip(ports, setup)).toHaveProperty('record');
        expect(await trip(state.bundle().trips, agentId)).toMatchObject({
          status: 'checking',
          nextWakeAt: new Date(startTime).toISOString(),
          plan: {
            origin: originRef,
            destination: destinationRef,
            occurrence: { eventId, start: starts },
          },
        });
        expect(await wake()).toBe('scheduled');
        expect(await trip(state.bundle().trips, agentId)).toMatchObject({
          leaveBy: leaveAt,
          durationSeconds: 1920,
          nextWakeAt: '2026-12-02T20:27:00.000Z',
        });
        vi.setSystemTime(new Date('2026-12-02T20:27:00Z'));
        expect(await wake()).toBe('scheduled');
        expect(await trip(trips, agentId)).toMatchObject({ nextWakeAt: leaveAt });

        // One live route checks in after the first deadline and postpones that wake.
        durationSeconds = 30 * 60;
        vi.setSystemTime(new Date(leaveAt));
        expect(await wake()).toBe('scheduled');
        expect(await trip(trips, agentId)).toMatchObject({ leaveBy: '2026-12-02T20:30:00.000Z' });
        expect((await state.readNotices()).moments).toEqual([]);

        // A moved time invalidates the old wake and uses the new source instant.
        raw.start.dateTime = '2026-12-02T15:40:00-06:00';
        raw.end.dateTime = '2026-12-02T16:40:00-06:00';
        vi.setSystemTime(new Date('2026-12-02T20:29:00Z'));
        expect(await wake()).toBe('scheduled');
        expect(await trip(trips, agentId)).toMatchObject({ outcome: 'event-moved', leaveBy: null });
        durationSeconds = 22 * 60;
        expect(await wake()).toBe('scheduled');
        expect(await trip(trips, agentId)).toMatchObject({
          leaveBy: '2026-12-02T21:08:00.000Z',
          plan: { occurrence: { start: '2026-12-02T21:40:00.000Z' } },
        });

        // A wrong route and a stale result never use the last successful sample.
        vi.setSystemTime(new Date('2026-12-02T20:59:00Z'));
        mode = 'wrong-route';
        expect(await wake()).toBe('scheduled');
        mode = 'stale';
        vi.setSystemTime(new Date('2026-12-02T21:02:00Z'));
        expect(await wake()).toBe('scheduled');
        expect((await state.readNotices()).moments).toEqual([]);

        mode = 'normal';
        vi.setSystemTime(new Date('2026-12-02T21:07:01Z'));
        expect(await wake()).toBe('scheduled');
        expect(await trip(trips, agentId)).toMatchObject({
          nextWakeAt: '2026-12-02T21:08:00.000Z',
        });
        await state.setQuiet();
        vi.setSystemTime(new Date('2026-12-02T21:08:00Z'));
        const routeCount = requests.filter(({ pathname }) =>
          pathname.endsWith('/directions'),
        ).length;
        const fixedInput = {
          agentId,
          now: new Date(),
          observationFence: null,
          pacing: {
            gapSince: new Date(Date.now() - 3_600_000),
            windowSince: new Date(Date.now() - 86_400_000),
            dailyCap: 6,
          },
          moment: { key: 'fixed-fixture', kind: 'event-lead', summary: 'Fixture fixed tour' },
          notice: { text: 'Fixture fixed tour', extraParts: [] },
          fixedLeaveLead: {
            calendarId: 'copy-of-calendar',
            eventId: 'copy',
            iCalUID: raw.iCalUID,
            start: raw.start.dateTime,
            end: raw.end.dateTime,
          },
        };
        const [first, second, fixedResult] = await Promise.all([
          wake(),
          wake(),
          pulse.admitNotice(fixedInput),
        ]);
        expect(requests.filter(({ pathname }) => pathname.endsWith('/directions'))).toHaveLength(
          routeCount + 1,
        );
        expect([first, second]).toContain('published');
        expect(fixedResult).toEqual({ status: 'already-said' });
        for (const rankingDedupeV2 of [false, true]) {
          const candidates = eventLeadMoments(
            [
              {
                event: {
                  ...fixedInput.fixedLeaveLead,
                  calendar: 'Fictional calendar copy',
                  summary: raw.summary,
                  allDay: false,
                },
                score: 1,
                reasons: ['it is at Paper Finch Hall'],
              },
            ],
            new Date(),
            rankingDedupeV2,
            true,
          );
          expect(candidates).toHaveLength(1);
          expect(
            await persistNextPulseMoment(pulse, {
              agentId,
              now: new Date(),
              observationFence: null,
              timeZone: 'America/Denver',
              dailyCap: 6,
              candidates,
              rankingDedupeV2,
              fenceFixedLeaveLead: true,
            }),
          ).toMatchObject({ heldBy: 'already-said', notice: null });
        }
        expect(await wake()).toBe('idle');
        expect(await trip(state.bundle().trips, agentId)).toMatchObject({
          status: 'published',
          nextWakeAt: null,
          leaveBy: '2026-12-02T21:08:00.000Z',
          durationSeconds: 1320,
          outcome: 'push-held',
          trafficCheckedAt: '2026-12-02T21:08:00.000Z',
        });
        const saved = await state.readNotices();
        expect(saved.moments).toEqual(['leave-by']);
        expect(saved.messages.join(' ')).toContain('2:08 PM MST');
        expect(saved.messages.join(' ')).toContain('3:40 PM CST');
        expect(saved.messages.join(' ')).toContain('10-minute buffer');
        expect(notify).toHaveBeenCalledTimes(1);
        expect(transport).not.toHaveBeenCalled();

        // Cancellation during a provider request closes the next authorized revision.
        raw.start.dateTime = '2026-12-02T17:10:00-06:00';
        raw.end.dateTime = '2026-12-02T18:10:00-06:00';
        let active = await trip(trips, agentId);
        expect(
          await saveLeaveTrip(ports, {
            ...setup,
            expectedGrantId: active.plan.grantId,
            expectedStart: '2026-12-02T23:10:00.000Z',
          }),
        ).toHaveProperty('record');
        expect(
          await pulse.admitNotice({
            ...fixedInput,
            moment: { ...fixedInput.moment, key: 'fixed-after-replacement' },
          }),
        ).toEqual({ status: 'already-said' });
        afterDirections = async () => {
          raw.status = 'cancelled';
        };
        expect(await wake()).toBe('event-cancelled');
        expect(await trip(trips, agentId)).toMatchObject({ status: 'cancelled', nextWakeAt: null });

        // Withdrawing inside the route call also fences admission and future wakes.
        raw.status = 'confirmed';
        active = await trip(trips, agentId);
        expect(
          await saveLeaveTrip(ports, {
            ...setup,
            expectedGrantId: active.plan.grantId,
            expectedStart: '2026-12-02T23:10:00.000Z',
          }),
        ).toHaveProperty('record');
        active = await trip(trips, agentId);
        afterDirections = async () => {
          expect(await revokeLeaveTrip(trips, agentId, active.plan.grantId)).toHaveProperty(
            'record',
          );
        };
        await wake();
        const revoked = await trip(trips, agentId);
        expect(revoked).toMatchObject({ status: 'revoked', nextWakeAt: null, leaveBy: null });
        const requestCount = requests.length;
        expect(await wake()).toBe('idle');
        expect(requests).toHaveLength(requestCount);
        expect((await state.readNotices()).moments).toEqual(['leave-by']);

        // A fresh setup of the later occurrence can notify outside quiet hours.
        afterDirections = async () => {};
        vi.setSystemTime(new Date('2026-12-02T22:37:00Z'));
        expect(
          await saveLeaveTrip(ports, {
            ...setup,
            expectedGrantId: revoked.plan.grantId,
            expectedStart: '2026-12-02T23:10:00.000Z',
          }),
        ).toHaveProperty('record');
        expect(await wake()).toBe('scheduled');
        expect(await trip(trips, agentId)).toMatchObject({
          nextWakeAt: '2026-12-02T22:38:00.000Z',
        });
        vi.setSystemTime(new Date('2026-12-02T22:38:00Z'));
        expect(await wake()).toBe('published');
        expect(await trip(trips, agentId)).toMatchObject({
          status: 'published',
          outcome: 'push-acknowledged',
        });
        expect(transport).toHaveBeenCalledOnce();
        expect((await state.readNotices()).moments).toEqual(['leave-by', 'leave-by']);

        // A venue-only change needs a fresh confirmation before another Maps request.
        raw.start.dateTime = '2026-12-02T18:30:00-06:00';
        raw.end.dateTime = '2026-12-02T19:30:00-06:00';
        active = await trip(trips, agentId);
        expect(
          await saveLeaveTrip(ports, {
            ...setup,
            expectedGrantId: active.plan.grantId,
            expectedStart: '2026-12-03T00:30:00.000Z',
          }),
        ).toHaveProperty('record');
        raw.location = 'Different Fictional Hall';
        const beforeVenueChange = requests.length;
        expect(await wake()).toBe('confirmed-place-changed');
        expect(requests).toHaveLength(beforeVenueChange);
        expect(await trip(trips, agentId)).toMatchObject({
          status: 'needs-review',
          nextWakeAt: null,
        });
      } finally {
        await state.close();
      }
    },
    90_000,
  );
});
