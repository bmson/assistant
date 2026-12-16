import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { getChatConversationView, pulseCardRating } from '@assistant/application/chat';
import { revokeLeaveTrip, saveLeaveTrip } from '@assistant/application/leave-trip';
import { updateSavedPlace } from '@assistant/application/saved-places';
import {
  proactivePublishingCostsView,
  pulseCandidateActivityView,
  savedPulseDeliveriesView,
} from '@assistant/application/tasks';
import { type Config, loadConfig, resetConfigForTest } from '@assistant/config';
import { clearMapsTokenCache } from '@assistant/core/maps';
import { encryptStoredCredential } from '@assistant/core/mcp-secrets';
import { leaveTripPushDeadline, runLeaveTripWake } from '@assistant/core/proactive/leave-trip';
import {
  agents,
  createPostgresApplicationChatPersistence,
  createPostgresGoogleCalendarConnectionRepository,
  createPostgresLeaveTripRepository,
  createPostgresNotificationOutboxRepository,
  createPostgresNudgePolicyRepository,
  createPostgresPulseAdmissionRepository,
  createPostgresPulseCardRatingRepository,
  createPostgresSavedPlacesRepository,
  createPostgresSettingsRepository,
  messages,
  notificationOutbox,
  notificationPrefs,
  proactiveMoments,
} from '@assistant/db';
import {
  createFirestoreGoogleCalendarConnectionRepository,
  createFirestoreLeaveTripRepository,
  createFirestoreSavedPlacesRepository,
  FirestoreApplicationChatPersistence,
  FirestoreNotificationOutboxRepository,
  FirestorePulseCardRatingRepository,
  FirestorePulseRepository,
  FirestoreSettingsRepository,
  firestoreSavedPulseDeliveryClaims,
  readFirestoreLeaveTripActivity,
} from '@assistant/firestore';
import { firestorePulseCostPublications } from '@assistant/firestore/pulse-cost-publications';
import {
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionRepository,
  LEAVE_TRIP_PHONE_PUBLICATION_PART,
  LEAVE_TRIP_PUSH_TEXT,
  type LeaveTripOccurrence,
  type LeaveTripPhoneTarget,
  type LeaveTripRepository,
  leaveTripMomentKey,
  leaveTripPushKey,
  type NotificationOutboxRepository,
  notificationOutboxDeliveryKey,
  pulseNoticeMessageId,
  pushDeviceKey,
  type SavedPlacesRepository,
  savedLeaveTripPhoneDeliveryKey,
} from '@assistant/persistence';
import { leaveTripCalendar } from '@assistant/tools/modules/google';
import { AmbiguousApnsDeliveryError, type ApnsClient } from '@assistant/tools/modules/push';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  eventLeadMoments,
  persistNextPulseMoment,
} from '../../../packages/core/src/proactive/pulse.js';
import { FirestoreNudgePolicyRepository } from '../../../packages/firestore/src/nudge-policy.js';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import {
  drainPushNotificationOutbox,
  leaveTripPushAdmission,
  notifyOwnerByPush,
  type PushChannelDeps,
} from '../../../packages/modules/src/push/channel.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { configuredLeaveTripWake } from './leave-trip-wake.js';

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
const originLabel = 'Fixture Home';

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
      store,
      db: undefined,
      bundle: () => ({
        places: createFirestoreSavedPlacesRepository(store),
        trips: createFirestoreLeaveTripRepository(store),
        connection: createFirestoreGoogleCalendarConnectionRepository(store),
        pulse: new FirestorePulseRepository(store),
      }),
      readMessage: async (id: string) => (await store.doc('messages', id).get()).data(),
      settings: new FirestoreSettingsRepository(store, agentId),
      outbox: new FirestoreNotificationOutboxRepository(store, agentId),
      readOutbox: async () =>
        (await store.collection('notificationOutbox').get()).docs.map((doc) => doc.data()),
      async setUpcoming(enabled: boolean) {
        await new FirestoreSettingsRepository(store, agentId).patchPulseKindPreferences(agentId, {
          'event-lead': enabled,
        });
      },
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
    db,
    store: undefined,
    bundle: () => ({
      places: createPostgresSavedPlacesRepository(db),
      trips: createPostgresLeaveTripRepository(db),
      connection: createPostgresGoogleCalendarConnectionRepository(db),
      pulse: createPostgresPulseAdmissionRepository(db),
    }),
    readMessage: async (id: string) =>
      (await db.select().from(messages).where(eq(messages.id, id)))[0],
    settings: createPostgresSettingsRepository(db),
    outbox: createPostgresNotificationOutboxRepository(db),
    readOutbox: () =>
      db.select().from(notificationOutbox).where(eq(notificationOutbox.agentId, agentId)),
    async setUpcoming(enabled: boolean) {
      await createPostgresSettingsRepository(db).patchPulseKindPreferences(agentId, {
        'event-lead': enabled,
      });
    },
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
        accessTokenExpiresAt: new Date(+now + 8 * 60 * 60_000).toISOString(),
      },
      now,
    ),
  ).toBe(true);
  const selectionRevision = randomUUID();
  expect(
    await repo.saveHousehold(agentId, id, null, {
      revision: selectionRevision,
      choices: [{ id: calendarId, purpose: 'household' }],
    }),
  ).toBe(true);
  return { connectionId: id, subject: 'fictional-subject', selectionRevision };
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
      details: { category: label === originLabel ? 'home' : 'venue', label, address },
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
        const calendarConfig: Config = {
          ...loadConfig(),
          OWNER_EMAIL: owner,
          ASSISTANT_MODULES: ['calendar'],
          GOOGLE_OAUTH_CLIENT_ID: 'fixture-oauth',
          GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-secret',
          GOOGLE_CALENDAR_OAUTH_CALLBACK_URL:
            'https://assistant.example.test/api/oauth/google-calendar/callback',
        };
        const provider = leaveTripCalendar(calendarConfig, {
          googleCalendarConnection: connection,
        });
        const [option] = await provider.list(agentId, new Date());
        if (!option) throw new Error('No reviewed Calendar option');
        const setup = {
          expectedConnectionId: option.connectionId,
          expectedSelectionRevision: option.selectionRevision,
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
        const transport = vi
          .fn<ApnsClient['send']>()
          .mockResolvedValue({ ok: true, apnsId: 'synthetic-apns-receipt' });
        const ownerRecord = async () => ({
          id: agentId,
          timezone: 'America/Denver',
          name: 'Fictional owner',
        });
        const listedDevices = [{ token: 'synthetic-device', environment: 'sandbox' as const }];
        const push: PushChannelDeps = {
          apns: { configured: () => true, send: transport } as unknown as ApnsClient,
          devices: { listActive: async () => listedDevices, invalidate: async () => {} },
          notificationOutbox: state.outbox satisfies NotificationOutboxRepository,
          owner: ownerRecord,
          admitAmbientSleepWindow: async (id, now) => {
            const agent = await ownerRecord();
            if (id !== agent.id) throw new Error('Push outbox owner changed');
            return state.policy.evaluate(agent, { urgency: 'ambient', sleepWindowOnly: true, now });
          },
          admitLeaveTrip: leaveTripPushAdmission(ownerRecord, state.policy, trips, provider.read),
        };
        const notify = vi.fn((input: Parameters<typeof notifyOwnerByPush>[1]) =>
          notifyOwnerByPush(push, input),
        );
        const enqueue = vi
          .fn<(revision: string, dueAt: string) => Promise<void>>()
          .mockResolvedValue(undefined);
        const { db, store } = state;
        const config = {
          ...calendarConfig,
          PERSISTENCE_DRIVER: driver,
          FIRESTORE_AGENT_ID: agentId,
          PROACTIVE_LEAVE_TRIPS_ENABLED: true,
          QUEUE_DRIVER: 'cloudtasks' as const,
          MAPKIT_TEAM_ID: 'fixture-team',
          MAPKIT_KEY_ID: 'fixture-key',
          MAPKIT_PRIVATE_KEY: Buffer.from(
            privateKey.export({ type: 'pkcs8', format: 'pem' }),
          ).toString('base64'),
        };
        const deps = {
          config,
          db,
          firestoreStore: store,
          persistence: { googleCalendarConnection: connection },
          outOfBandNotifier: { notifyOwner: notify },
        };
        // Exercise the worker's installed-mode composition with fixture transports.
        vi.stubEnv('NODE_ENV', 'production');
        const wake = configuredLeaveTripWake(deps, () => new Date(), enqueue, maps);
        if (!wake) throw new Error('Opted-in installed worker rejected the trip');
        expect(
          configuredLeaveTripWake(
            {
              ...deps,
              config: { ...config, ASSISTANT_RELEASE_WRITES_PAUSED: true },
            },
            () => new Date(),
            enqueue,
            maps,
          ),
        ).toBeUndefined();
        expect(
          configuredLeaveTripWake({
            ...deps,
            config: { ...config, QUEUE_DRIVER: 'local' },
          }),
        ).toBeTypeOf('function');
        expect(await wake()).toBe('idle');
        google.mockClear();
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
        expect(
          await saveLeaveTrip(ports, { ...setup, expectedSelectionRevision: randomUUID() }),
        ).toHaveProperty('error');
        expect(await trips.alertsEnabled(agentId)).toBe(true);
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
        const initial = await trip(trips, agentId);
        await state.setUpcoming(false);
        const disclosureCount = requests.length;
        expect(await wake(initial.revision)).toBe('preference-held');
        expect(requests).toHaveLength(disclosureCount);
        expect(enqueue).not.toHaveBeenCalled();
        expect(await trip(state.bundle().trips, agentId)).toEqual(initial);
        await state.setUpcoming(true);

        // A missed initial callback is recovered from the saved wake by maintenance.
        expect(await wake()).toBe('scheduled');
        expect(await wake(initial.revision)).toBe('idle');
        expect(await trip(state.bundle().trips, agentId)).toMatchObject({
          leaveBy: leaveAt,
          durationSeconds: 1920,
          nextWakeAt: '2026-12-02T20:27:00.000Z',
        });
        const scheduled = await trip(trips, agentId);
        expect(enqueue).toHaveBeenLastCalledWith(scheduled.revision, scheduled.nextWakeAt);
        expect(await wake(scheduled.revision)).toBe('early');
        vi.setSystemTime(new Date('2026-12-02T20:27:00Z'));
        expect(await wake(scheduled.revision)).toBe('scheduled');
        expect(await trip(trips, agentId)).toMatchObject({ nextWakeAt: leaveAt });

        // One live route checks in after the first deadline and postpones that wake.
        durationSeconds = 30 * 60;
        vi.setSystemTime(new Date(leaveAt));
        const oldDeadline = await trip(trips, agentId);
        enqueue.mockRejectedValueOnce(new Error('Synthetic queue unavailable'));
        await expect(wake(oldDeadline.revision)).rejects.toThrow('Synthetic queue unavailable');
        const recomputed = await trip(trips, agentId);
        expect(recomputed).toMatchObject({ leaveBy: '2026-12-02T20:30:00.000Z' });
        expect(await wake()).toBe('idle');
        expect(enqueue).toHaveBeenLastCalledWith(recomputed.revision, recomputed.nextWakeAt);
        expect(await wake(oldDeadline.revision)).toBe('idle');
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
        const deadline = await trip(trips, agentId);
        const [first, second, fixedResult] = await Promise.all([
          wake(deadline.revision),
          wake(deadline.revision),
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
        expect(await notify.mock.results[0]?.value).toMatchObject({
          legs: [{ reason: 'quiet-hours' }],
        });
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
        expect(notify).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            savedMessageTarget: expect.objectContaining({
              kind: 'pulse-review',
              agentId,
              conversationId: expect.any(String),
              messageId: expect.any(String),
            }),
          }),
        );
        expect(transport).not.toHaveBeenCalled();
        expect(await state.readOutbox()).toMatchObject([
          { status: 'skipped', attempts: 1, result: { reason: 'quiet-hours' } },
        ]);

        const deliveredTarget = notify.mock.calls[0]?.[0]?.savedMessageTarget;
        if (deliveredTarget?.kind !== 'pulse-review') throw new Error('Missing exact trip card');
        const heldTrip = await trip(trips, agentId);
        const heldKey = notificationOutboxDeliveryKey(agentId, leaveTripPushKey(heldTrip));
        const heldNotice = await state.readMessage(deliveredTarget.messageId);
        expect(savedLeaveTripPhoneDeliveryKey(heldNotice?.parts)).toBe(heldKey);
        const readPhoneSettlements = async () =>
          store
            ? (await firestorePulseCostPublications(store, agentId, new Date(Date.now() + 1), true))
                .phoneOutcomes
            : null;
        const settled = {
          kind: 'leave-by',
          saved: 2,
          acknowledged: 1,
          skipped: 1,
          failed: 0,
          unknown: 0,
        };
        if (store)
          expect(await readPhoneSettlements()).toEqual([{ ...settled, saved: 1, acknowledged: 0 }]);
        const tripCardId = leaveTripMomentKey(agentId, heldTrip.plan);
        const ratingTarget = { ...deliveredTarget, cardId: tripCardId };
        const portsForRating = store
          ? {
              chat: new FirestoreApplicationChatPersistence(store, agentId),
              ratings: new FirestorePulseCardRatingRepository(store),
            }
          : db && {
              chat: createPostgresApplicationChatPersistence(db),
              ratings: createPostgresPulseCardRatingRepository(db),
            };
        if (!portsForRating) throw new Error('Missing Chat fixture');
        const { chat, ratings } = portsForRating;
        const reopened = await getChatConversationView(chat, ratingTarget.conversationId, {
          savedMessageTarget: deliveredTarget,
        });
        expect(reopened?.messages.find(({ id }) => id === ratingTarget.messageId)?.parts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              data: expect.objectContaining({
                id: tripCardId,
                pulseRatingAvailable: true,
              }),
            }),
          ]),
        );
        const vote = {
          operationId: randomUUID(),
          expectedRevision: 0,
          verdict: 'not_useful',
        } as const;
        expect(await pulseCardRating(chat, ratings, ratingTarget, vote)).toBeNull();
        const choice = { ...vote, reason: 'already_knew' } as const;
        expect(
          await pulseCardRating(chat, ratings, { ...ratingTarget, cardId: randomUUID() }, choice),
        ).toBeNull();
        const feedback = await pulseCardRating(chat, ratings, ratingTarget, choice);
        expect(feedback).toMatchObject({
          receipt: { revision: 1, verdict: 'not_useful' },
          feedback: { operationId: vote.operationId, reason: choice.reason },
          conflict: false,
        });
        expect(await pulseCardRating(chat, ratings, ratingTarget)).toEqual(feedback);
        expect(await pulseCardRating(chat, ratings, ratingTarget, choice)).toEqual(feedback);
        expect(
          await pulseCardRating(chat, ratings, ratingTarget, {
            operationId: randomUUID(),
            expectedRevision: 1,
            verdict: 'useful',
          }),
        ).toEqual({
          receipt: { revision: 2, verdict: 'useful' },
          feedback: feedback?.feedback,
          conflict: false,
        });
        const revisit = { ...vote, operationId: randomUUID(), expectedRevision: 2 };
        const revised = await pulseCardRating(chat, ratings, ratingTarget, revisit);
        expect(revised).toEqual({
          receipt: { revision: 3, verdict: 'not_useful' },
          feedback: feedback?.feedback,
          conflict: false,
        });
        expect(await pulseCardRating(chat, ratings, ratingTarget, revisit)).toEqual(revised);
        expect(await pulseCardRating(chat, ratings, ratingTarget)).toEqual(revised);
        expect(await trip(trips, agentId)).toMatchObject({
          status: 'published',
          outcome: 'push-held',
        });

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
        listedDevices.push({ token: 'synthetic-retry-device', environment: 'sandbox' });
        transport
          .mockResolvedValueOnce({ ok: true, apnsId: 'synthetic-apns-receipt' })
          .mockResolvedValueOnce({
            ok: false,
            status: 503,
            unregistered: false,
            reason: 'synthetic-rejection',
          });
        expect(await wake()).toBe('published');
        expect(await trip(trips, agentId)).toMatchObject({
          status: 'published',
          outcome: 'push-acknowledged',
        });
        expect(transport).toHaveBeenCalledTimes(2);
        const exactNotice = notify.mock.lastCall?.[0].savedMessageTarget;
        expect(exactNotice).toMatchObject({
          kind: 'pulse-review',
          agentId,
          conversationId: expect.any(String),
          messageId: expect.any(String),
        });
        expect(transport.mock.calls[0]?.[0]).toMatchObject({
          expiresAt: Date.parse('2026-12-02T22:39:00Z'),
          body: 'It’s time to leave. Open Assistant for your trip details.',
          category: 'ASSISTANT_PULSE_REVIEW',
          data: {
            route: 'chat',
            agentId,
            conversationId: exactNotice?.conversationId,
            messageId: exactNotice?.messageId,
            messageKind: 'pulse-review',
          },
        });
        const publication = await trip(trips, agentId);
        const key = notificationOutboxDeliveryKey(agentId, leaveTripPushKey(publication));
        const savedTarget = exactNotice;
        if (!savedTarget) throw new Error('Missing saved Leave-by notice');
        const publishedNotice = await state.readMessage(savedTarget.messageId);
        expect(savedLeaveTripPhoneDeliveryKey(publishedNotice?.parts)).toBe(key);
        expect(key).not.toBe(heldKey);
        if (store) expect(await readPhoneSettlements()).toEqual([settled]);
        expect(await state.readOutbox()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              deliveryKey: key,
              status: 'delivered',
              providerMessageId: 'synthetic-apns-receipt',
            }),
            expect.objectContaining({ deliveryKey: key, status: 'failed', retryable: true }),
          ]),
        );
        await state.setUpcoming(false);
        vi.setSystemTime(new Date('2026-12-02T22:38:15Z'));
        await Promise.all([drainPushNotificationOutbox(push), drainPushNotificationOutbox(push)]);
        expect(transport).toHaveBeenCalledTimes(2);
        expect(await state.readOutbox()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              deliveryKey: key,
              status: 'skipped',
              attempts: 2,
              result: expect.objectContaining({
                reason: 'leave-trip-authority-changed-or-expired',
              }),
            }),
          ]),
        );
        expect(await trip(state.bundle().trips, agentId)).toEqual(publication);
        await state.setUpcoming(true);
        await drainPushNotificationOutbox(push);
        expect(transport).toHaveBeenCalledTimes(2);
        if (store && publishedNotice) {
          const noticeRef = store.doc('messages', savedTarget.messageId);
          const parts = publishedNotice.parts;
          if (!Array.isArray(parts)) throw new Error('Missing saved trip parts');
          const witness = parts.find((part) => part?.type === LEAVE_TRIP_PHONE_PUBLICATION_PART);
          if (!witness) throw new Error('Missing exact persisted Leave-by phone witness');
          expect(witness).toEqual({
            type: LEAVE_TRIP_PHONE_PUBLICATION_PART,
            data: { version: 1, deliveryKey: key },
          });
          const withoutWitness = parts.filter(
            (part) => part?.type !== LEAVE_TRIP_PHONE_PUBLICATION_PART,
          );
          const unsupported = { ...settled, acknowledged: 0, unknown: 1 };
          for (const unproven of [
            withoutWitness,
            [...parts, witness],
            [...withoutWitness, { ...witness, data: { version: 0, deliveryKey: key } }],
          ]) {
            await noticeRef.update({ parts: unproven });
            expect(await readPhoneSettlements()).toEqual([unsupported]);
          }
          await noticeRef.update({
            parts: [...withoutWitness, { ...witness, data: { version: 1, deliveryKey: heldKey } }],
          });
          expect(await readPhoneSettlements()).toEqual([
            { ...unsupported, skipped: 0, unknown: 2 },
          ]);
          await noticeRef.update({ parts });
          const chat = new FirestoreApplicationChatPersistence(store, agentId);
          const opened = await getChatConversationView(chat, savedTarget.conversationId, {
            savedMessageTarget: savedTarget,
          });
          expect(opened?.notificationMessageId).toBe(savedTarget.messageId);
          expect(JSON.stringify(opened?.messages)).not.toContain(key);
          const legs = await store
            .collection('notificationOutbox')
            .where('deliveryKey', '==', key)
            .get();
          const accepted = legs.docs.find((doc) => doc.get('status') === 'delivered');
          if (!accepted) throw new Error('No APNs receipt for the opened Leave-by notice');
          const acceptedData = accepted.get('payload.data');
          for (const changed of [
            { agentId: randomUUID() },
            { conversationId: randomUUID() },
            { messageId: deliveredTarget.messageId },
            { taskId: randomUUID() },
          ]) {
            await accepted.ref.update({ 'payload.data': { ...acceptedData, ...changed } });
            expect(await readPhoneSettlements()).toEqual([unsupported]);
          }
          await accepted.ref.update({
            'payload.data': acceptedData,
            'payload.purpose': 'answer-ready',
          });
          expect(await readPhoneSettlements()).toEqual([unsupported]);
          await accepted.ref.update({ 'payload.purpose': 'leave-by' });
          expect(await readPhoneSettlements()).toEqual([settled]);
        }
        const expiresAt = new Date('2026-12-02T22:39:00Z');
        expect(
          await leaveTripPushDeadline(trips, provider.read, agentId, key, new Date(), savedTarget),
        ).toBe(+expiresAt);
        raw.status = 'cancelled';
        expect(
          await leaveTripPushDeadline(trips, provider.read, agentId, key, new Date(), savedTarget),
        ).toBeNull();
        raw.status = 'confirmed';
        raw.start.dateTime = '2026-12-02T17:11:00-06:00';
        expect(
          await leaveTripPushDeadline(trips, provider.read, agentId, key, new Date(), savedTarget),
        ).toBeNull();
        raw.start.dateTime = '2026-12-02T17:10:00-06:00';
        expect(
          await leaveTripPushDeadline(trips, provider.read, agentId, key, expiresAt, savedTarget),
        ).toBeNull();

        const queueTripLeg = async (token: string, target: LeaveTripPhoneTarget = savedTarget) => {
          const device = { token, environment: 'sandbox' as const };
          listedDevices.push(device);
          const deviceKey = pushDeviceKey(device.token);
          const legKey = `push:${deviceKey}`;
          await state.outbox.prepare({
            agentId,
            deliveryKey: key,
            adapter: 'push',
            legKey,
            destination: { deviceKey, environment: device.environment },
            payload: {
              purpose: 'leave-by',
              urgency: 'ambient',
              title: 'Assistant',
              body: LEAVE_TRIP_PUSH_TEXT,
              category: 'ASSISTANT_PULSE_REVIEW',
              data: {
                route: 'chat',
                agentId,
                conversationId: target.conversationId,
                messageId: target.messageId,
                messageKind: 'pulse-review',
              },
            },
            now: new Date(),
          });
          return legKey;
        };
        const expectSkippedTripLeg = async (legKey: string, reason: string) => {
          expect(await state.readOutbox()).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                deliveryKey: key,
                legKey,
                status: 'skipped',
                result: expect.objectContaining({ reason }),
              }),
            ]),
          );
        };

        // The older saved message is real and in the same Chat, with a different grant witness.
        expect(deliveredTarget.conversationId).toBe(savedTarget.conversationId);
        const wrongMessage = await queueTripLeg('synthetic-wrong-message', deliveredTarget);
        const wrongConversation = await queueTripLeg('synthetic-wrong-conversation', {
          ...savedTarget,
          conversationId: randomUUID(),
        });
        await drainPushNotificationOutbox(push);
        expect(transport).toHaveBeenCalledTimes(2);
        await expectSkippedTripLeg(wrongMessage, 'leave-trip-authority-changed-or-expired');
        await expectSkippedTripLeg(wrongConversation, 'leave-trip-authority-changed-or-expired');

        // Copying the current card and phone witness does not republish it under an older ID.
        const replaceParts = async (id: string, parts: unknown[]) => {
          if (store) await store.doc('messages', id).update({ parts });
          else if (db) await db.update(messages).set({ parts }).where(eq(messages.id, id));
        };
        const currentParts = publishedNotice?.parts;
        const previousParts = heldNotice?.parts;
        if (!Array.isArray(currentParts) || !Array.isArray(previousParts))
          throw new Error('Missing saved notices');
        try {
          await replaceParts(deliveredTarget.messageId, currentParts);
          expect(await trips.deliveryRecord(agentId, key, deliveredTarget)).toBeNull();
          const withoutWitness = currentParts.filter(
            (part) => part?.type !== LEAVE_TRIP_PHONE_PUBLICATION_PART,
          );
          const withoutCard = currentParts.filter((part) => part?.type !== 'data-card');
          for (const invalid of [withoutWitness, withoutCard, [...currentParts, ...withoutCard]]) {
            await replaceParts(savedTarget.messageId, invalid);
            expect(await trips.deliveryRecord(agentId, key, savedTarget)).toBeNull();
          }
        } finally {
          await replaceParts(deliveredTarget.messageId, previousParts);
          await replaceParts(savedTarget.messageId, currentParts);
        }
        expect(await trips.deliveryRecord(agentId, key, savedTarget)).toEqual(publication);

        // A saved sleep window holds a grant-bound push after an earlier delivery was admitted.
        const sleepLeg = await queueTripLeg('synthetic-sleep-device');
        expect(
          await state.settings.updateSleepWindow(agentId, {
            sleepStartMin: 15 * 60 + 30,
            sleepEndMin: 7 * 60,
          }),
        ).toBe(true);
        await drainPushNotificationOutbox(push);
        expect(transport).toHaveBeenCalledTimes(2);
        await expectSkippedTripLeg(sleepLeg, 'sleep-window');
        expect(await trip(trips, agentId)).toEqual(publication);
        expect(
          await state.settings.updateSleepWindow(agentId, {
            sleepStartMin: null,
            sleepEndMin: null,
          }),
        ).toBe(true);

        const beforeCutoffTest = new Date();
        const lastEligible = new Date(+expiresAt - 1);
        const admitAmbientSleepWindow = vi.fn(async () => {
          vi.setSystemTime(expiresAt);
          return { deliver: true };
        });
        try {
          vi.setSystemTime(lastEligible);
          const expiryLeg = await queueTripLeg('synthetic-cutoff-device');
          await drainPushNotificationOutbox({ ...push, admitAmbientSleepWindow });
          expect(admitAmbientSleepWindow).toHaveBeenNthCalledWith(1, agentId, lastEligible);
          expect(admitAmbientSleepWindow).toHaveBeenNthCalledWith(2, agentId, expiresAt);
          expect(transport).toHaveBeenCalledTimes(2);
          await expectSkippedTripLeg(expiryLeg, 'leave-trip-expired');
        } finally {
          vi.setSystemTime(beforeCutoffTest);
        }

        const revokedLeg = await queueTripLeg('synthetic-new-device');
        expect(await revokeLeaveTrip(trips, agentId, publication.plan.grantId)).toHaveProperty(
          'record',
        );
        await drainPushNotificationOutbox(push);
        expect(transport).toHaveBeenCalledTimes(2);
        await expectSkippedTripLeg(revokedLeg, 'leave-trip-authority-changed-or-expired');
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
        expect((await trip(trips, agentId)).plan.grantId).not.toBe(publication.plan.grantId);
        expect(
          savedLeaveTripPhoneDeliveryKey((await state.readMessage(savedTarget.messageId))?.parts),
        ).toBe(key);
        if (store) {
          expect(await readPhoneSettlements()).toEqual([settled]);
          const deliveryOnly = await firestorePulseCostPublications(
            store,
            agentId,
            new Date(Date.now() + 1),
          );
          expect(deliveryOnly.claims.filter(({ kind }) => kind === 'leave-by')).toHaveLength(2);
          expect(deliveryOnly.phoneOutcomes).toBeNull();
          const readActivity = async (ownerId = agentId) =>
            (
              await savedPulseDeliveriesView(
                firestoreSavedPulseDeliveryClaims(store),
                ownerId,
                new Date(Date.now() + 1),
              )
            ).byKind.find(({ label }) => label === 'Leave-by alerts');
          const expected = { label: 'Leave-by alerts', delivered: 2, recordOnly: 0 };
          expect(await readActivity()).toEqual(expected);
          expect(await readActivity(randomUUID())).toBeUndefined();

          const publicationCosts = async (ownerId = agentId) => {
            const { claims, publications } = await firestorePulseCostPublications(
              store,
              ownerId,
              new Date(Date.now() + 1),
            );
            const view = proactivePublishingCostsView(claims, publications);
            expect(view.byKind.filter(({ label }) => label.startsWith('Leave-by'))).toEqual([]);
            return view.leaveBy;
          };
          const twoSaved = { saved: 2, known: 2, provenZero: 2, unknown: 0 };
          expect(await publicationCosts()).toMatchObject(twoSaved);
          expect(await publicationCosts(randomUUID())).toMatchObject({ saved: 0 });

          const messageRef = store.doc('messages', deliveredTarget.messageId);
          const savedMessage = (await messageRef.get()).data();
          if (!savedMessage) throw new Error('Missing exact held leave-by notice');
          const copyId = randomUUID();
          const copyRef = store.doc('messages', copyId);
          await copyRef.create({ ...savedMessage, id: copyId });
          try {
            expect(await readActivity()).toEqual(expected);
            expect(await publicationCosts()).toMatchObject(twoSaved);
            const markers = savedMessage.parts.filter(
              (part: { type?: string }) => part.type === 'data-leave-by-no-model-dispatch',
            );
            expect(markers).toHaveLength(1);
            const otherParts = savedMessage.parts.filter(
              (part: { type?: string }) => part.type !== 'data-leave-by-no-model-dispatch',
            );
            const marker = markers[0];
            for (const invalid of [
              [],
              [marker, marker],
              [{ ...marker, data: { ...marker.data, momentKey: 'different' } }],
              [{ ...marker, data: { ...marker.data, publishedAtMs: 0 } }],
            ]) {
              await messageRef.update({ parts: [...otherParts, ...invalid] });
              expect(await publicationCosts()).toMatchObject({
                saved: 2,
                known: 1,
                provenZero: 1,
                unknown: 1,
              });
            }
            await messageRef.set(savedMessage);
            await messageRef.update({ hiddenAt: new Date() });
            expect(await publicationCosts()).toMatchObject({ saved: 1, known: 1, provenZero: 1 });
            expect(await readActivity()).toEqual({ ...expected, delivered: 1, recordOnly: 1 });
          } finally {
            await messageRef.set(savedMessage);
            await copyRef.delete();
          }
          expect(await readActivity()).toEqual(expected);
        }
        raw.location = 'Different Fictional Hall';
        const beforeVenueChange = requests.length;
        expect(await wake()).toBe('confirmed-place-changed');
        expect(requests).toHaveLength(beforeVenueChange);
        expect(await trip(trips, agentId)).toMatchObject({
          status: 'needs-review',
          nextWakeAt: null,
        });
        // A venue change invalidates directions. The normal fixed lead is still eligible.
        vi.setSystemTime(new Date('2026-12-03T00:15:00Z'));
        expect(
          await pulse.admitNotice({
            ...fixedInput,
            now: new Date(),
            pacing: {
              dailyCap: 6,
              gapSince: new Date(Date.now() - 3_600_000),
              windowSince: new Date(Date.now() - 86_400_000),
            },
            moment: { ...fixedInput.moment, key: 'fixed-venue-fallback' },
            fixedLeaveLead: {
              calendarId,
              eventId,
              start: raw.start.dateTime,
              end: raw.end.dateTime,
            },
          }),
        ).toMatchObject({ status: 'persisted' });
        expect(requests).toHaveLength(beforeVenueChange);
        expect((await state.readNotices()).moments.sort()).toEqual([
          'event-lead',
          'leave-by',
          'leave-by',
        ]);

        // Reopen the exact card and receipt from two newly published occurrences.
        raw.location = venueLabel;
        listedDevices.splice(2);
        const overnight = { sleepStartMin: 18 * 60, sleepEndMin: 7 * 60 };
        for (const ambiguous of [false, true]) {
          const leaveAt = new Date(ambiguous ? '2026-12-03T02:21:00Z' : '2026-12-03T01:20:00Z');
          const eventStart = new Date(+leaveAt + (durationSeconds + 10 * 60) * 1000);
          raw.start.dateTime = eventStart.toISOString();
          raw.end.dateTime = new Date(+eventStart + 60 * 60_000).toISOString();
          // The final millisecond is still eligible for the dedicated notice.
          vi.setSystemTime(new Date(+leaveAt + (ambiguous ? 0 : 59_999)));
          expect(
            await state.settings.updateSleepWindow(
              agentId,
              ambiguous ? { sleepStartMin: null, sleepEndMin: null } : overnight,
            ),
          ).toBe(true);
          if (ambiguous) {
            transport.mockImplementationOnce(async () => {
              // The next device sees authoritative suppression after this dispatch.
              await state.settings.updateSleepWindow(agentId, overnight);
              throw new AmbiguousApnsDeliveryError('Synthetic provider ambiguity');
            });
          }
          const earlier = await trip(trips, agentId);
          const savedTrip = await saveLeaveTrip(ports, {
            ...setup,
            expectedGrantId: earlier.plan.grantId,
            expectedStart: eventStart.toISOString(),
          });
          expect(savedTrip.record).toBeDefined();
          const attempts = transport.mock.calls.length;
          expect(await wake()).toBe('published');
          expect(transport).toHaveBeenCalledTimes(attempts + (ambiguous ? 1 : 0));

          const persisted = await trip(state.bundle().trips, agentId);
          const key = notificationOutboxDeliveryKey(agentId, leaveTripPushKey(persisted));
          const target = notify.mock.lastCall?.[0].savedMessageTarget;
          if (!target) throw new Error('Leave notice has no saved message target');
          expect(await state.readMessage(target.messageId)).toMatchObject({
            id: target.messageId,
            conversationId: target.conversationId,
            parts: expect.arrayContaining([
              expect.objectContaining({
                type: 'data-card',
                data: expect.objectContaining({
                  title: raw.summary,
                  startsAt: eventStart.toISOString(),
                  urgencyLabel: 'Leave by',
                }),
              }),
            ]),
          });
          const receipts = (await state.readOutbox()).filter((row) => row.deliveryKey === key);
          expect(receipts).toHaveLength(2);
          expect(receipts).toContainEqual(
            expect.objectContaining({ status: 'skipped', result: { reason: 'sleep-window' } }),
          );
          if (ambiguous)
            expect(receipts).toContainEqual(
              expect.objectContaining({
                status: 'unknown',
                result: { reason: 'provider-outcome-unknown' },
              }),
            );
          else
            expect(receipts).toEqual(
              expect.arrayContaining(
                listedDevices.map(({ token }) =>
                  expect.objectContaining({
                    legKey: `push:${pushDeviceKey(token)}`,
                    status: 'skipped',
                    result: { reason: 'sleep-window' },
                  }),
                ),
              ),
            );
          expect(persisted).toMatchObject({
            status: 'published',
            nextWakeAt: null,
            leaveBy: leaveAt.toISOString(),
            plan: savedTrip.record?.plan,
            outcome: ambiguous ? 'push-unconfirmed' : 'push-held',
          });
        }

        // One more fictional occurrence is already outside its exact delivery window.
        // Earlier receipts are outside the minimum gap, so pacing cannot mask a bad score.
        raw.start.dateTime = '2026-12-03T03:55:00.000Z';
        raw.end.dateTime = '2026-12-03T04:55:00.000Z';
        vi.setSystemTime(new Date('2026-12-03T03:24:00.000Z'));
        const prior = await trip(trips, agentId);
        const lateTrip = await saveLeaveTrip(ports, {
          ...setup,
          expectedGrantId: prior.plan.grantId,
          expectedStart: raw.start.dateTime,
        });
        expect(lateTrip.record).toBeDefined();
        const priorNotices = await state.readNotices();
        const priorOutboxCount = (await state.readOutbox()).length;
        const notifyCount = notify.mock.calls.length;
        expect(await wake()).toBe('deadline-missed');
        expect(await trip(state.bundle().trips, agentId)).toMatchObject({
          status: 'missed',
          outcome: 'deadline-missed',
          nextWakeAt: null,
        });
        expect(await state.readNotices()).toEqual(priorNotices);
        expect(await state.readOutbox()).toHaveLength(priorOutboxCount);
        expect(notify).toHaveBeenCalledTimes(notifyCount);
      } finally {
        await state.close();
      }
    },
    90_000,
  );
});

it.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  'records only verified independent leave-by production and holds in Firestore Activity',
  async () => {
    vi.stubEnv('MCP_ENC_KEY', secret);
    resetConfigForTest();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(startTime));
    const state = await fixture('firestore');
    try {
      const { agentId, store } = state;
      if (!store) throw new Error('Missing disposable Firestore');
      const { places, trips, connection, pulse } = state.bundle();
      const binding = await connect(connection, agentId);
      const [originRef, destination] = await Promise.all([
        place(places, agentId, originLabel, origin),
        place(places, agentId, venueLabel, venue),
      ]);
      const event: LeaveTripOccurrence = {
        calendarId,
        eventId,
        start: starts,
        end: '2026-12-02T22:10:00.000Z',
        title: 'Lantern Workshop',
        location: venueLabel,
        originalStart: null,
        uid: 'fixture-workshop@example.test',
        venueZone: 'America/Chicago',
      };
      const calendar = async () => ({ ...binding, event });
      const setup = async () => {
        const { record } = await trips.read(agentId);
        expect(
          await saveLeaveTrip(
            { agentId, trips, places, calendar },
            {
              calendarId,
              eventId: event.eventId,
              expectedConnectionId: binding.connectionId,
              expectedSelectionRevision: binding.selectionRevision,
              expectedGrantId: record?.plan.grantId ?? null,
              expectedStart: event.start,
              expectedLocation: venueLabel,
              expectedVenueZone: 'America/Chicago',
              origin: originRef,
              destination,
              departureZone: 'America/Denver',
              destinationZone: 'America/Chicago',
              approved: true,
            },
          ),
        ).toHaveProperty('record');
      };
      let sampleAgeMs = 0;
      let beforeAdmission = async () => {};
      const wake = () =>
        runLeaveTripWake(
          {
            trips,
            places,
            calendar,
            pulse: {
              admitNotice: async (input) => {
                await beforeAdmission();
                return pulse.admitNotice(input);
              },
            },
            route: async ({ beforeDisclosure, clock }) => {
              await beforeDisclosure();
              return { durationSeconds: 32 * 60, sampledAt: new Date(+clock() - sampleAgeMs) };
            },
          },
          agentId,
        );
      const activity = async (ownedBy = agentId) =>
        pulseCandidateActivityView(
          await readFirestoreLeaveTripActivity(store, ownedBy, new Date(Date.now() + 1)),
        );
      const counts = { label: 'Leave-by alerts', invalid: 0, unresolved: 0 };
      const capHold = { label: 'Daily Pulse limit', count: 1 };
      const gapHold = { label: 'Minimum time between Pulse cards', count: 1 };

      await setup();
      expect(await wake()).toBe('scheduled');
      expect(await activity()).toEqual([]);
      sampleAgeMs = 120_000;
      vi.setSystemTime(new Date('2026-12-02T20:27:00Z'));
      expect(await wake()).toBe('scheduled');
      expect(await activity()).toEqual([]);

      sampleAgeMs = 0;
      vi.setSystemTime(new Date(leaveAt));
      expect(await state.settings.updateDailyAlertCap(agentId, 0)).toBe(true);
      expect(await wake()).toBe('daily-cap');
      expect(await wake()).toBe('idle');
      expect(await activity()).toEqual([{ ...counts, produced: 1, held: [capHold] }]);
      expect((await state.readNotices()).messages).toEqual([]);
      const firstHold = await readFirestoreLeaveTripActivity(
        store,
        agentId,
        new Date(Date.now() + 1),
      );

      vi.setSystemTime(new Date('2026-12-02T20:28:15Z'));
      await setup();
      expect(await wake()).toBe('daily-cap');
      expect(
        await readFirestoreLeaveTripActivity(store, agentId, new Date(Date.now() + 1)),
      ).toEqual(firstHold);

      vi.setSystemTime(new Date('2026-12-02T20:28:30Z'));
      expect(await state.settings.updateDailyAlertCap(agentId, 6)).toBe(true);
      await setup();
      expect(await wake()).toBe('published');
      expect(await wake()).toBe('idle');
      expect(await activity()).toEqual([{ ...counts, produced: 1, held: [] }]);
      const saved = await trip(trips, agentId);
      const messageId = pulseNoticeMessageId(agentId, leaveTripMomentKey(agentId, saved.plan));

      vi.setSystemTime(new Date('2026-12-02T20:40:00Z'));
      event.eventId = 'another-workshop';
      event.uid = 'another-workshop@example.test';
      event.start = '2026-12-02T21:22:00.000Z';
      event.end = '2026-12-02T22:22:00.000Z';
      await setup();
      expect(await wake()).toBe('min-gap');
      expect(await wake()).toBe('idle');
      expect(await activity()).toEqual([{ ...counts, produced: 2, held: [gapHold] }]);
      expect(await activity(randomUUID())).toEqual([]);

      const messageRef = store.doc('messages', messageId);
      const message = (await messageRef.get()).data();
      if (!message) throw new Error('Missing independently published leave-by card');
      await messageRef.update({ hiddenAt: new Date() });
      const copyId = randomUUID();
      await store.doc('messages', copyId).create({ ...message, id: copyId });
      expect(await activity()).toEqual([{ ...counts, produced: 1, held: [gapHold] }]);
      await store.doc('messages', copyId).delete();
      await messageRef.set(message);

      vi.setSystemTime(new Date('2026-12-02T20:45:00Z'));
      event.eventId = 'paused-workshop';
      event.uid = 'paused-workshop@example.test';
      event.start = '2026-12-02T21:27:00.000Z';
      event.end = '2026-12-02T22:27:00.000Z';
      await setup();
      // Turning off Upcoming during admission still has a verified route to count.
      beforeAdmission = () => state.setUpcoming(false);
      expect(await wake()).toBe('scheduled');
      expect(await activity()).toEqual([
        { ...counts, produced: 3, held: [gapHold, { label: 'Kind turned off', count: 1 }] },
      ]);
      expect(await wake()).toBe('preference-held');
      await state.setUpcoming(true);
      beforeAdmission = async () => {};
      vi.setSystemTime(new Date('2026-12-02T20:45:10Z'));
      expect(await wake()).toBe('min-gap');
      const finalCounts = [{ ...counts, produced: 3, held: [{ ...gapHold, count: 2 }] }];
      expect(await activity()).toEqual(finalCounts);

      vi.setSystemTime(new Date('2026-12-02T20:50:00Z'));
      event.eventId = 'withdrawn-workshop';
      event.uid = 'withdrawn-workshop@example.test';
      event.start = '2026-12-02T21:32:00.000Z';
      event.end = '2026-12-02T22:32:00.000Z';
      await setup();
      beforeAdmission = async () => {
        const current = await trip(trips, agentId);
        expect(await revokeLeaveTrip(trips, agentId, current.plan.grantId)).toHaveProperty(
          'record',
        );
      };
      expect(await wake()).toBe('contended');
      expect(await trip(trips, agentId)).toMatchObject({ status: 'revoked' });
      expect(await activity()).toEqual(finalCounts);
      expect((await state.readNotices()).moments).toEqual(['leave-by']);
      expect(await state.readOutbox()).toEqual([]);

      const tripRef = store.doc('leaveTrips', agentId);
      const tripSnapshot = (await tripRef.get()).data();
      if (!tripSnapshot) throw new Error('Missing saved trip history');
      const { leaveTripActivity: history, ...legacyTrip } = tripSnapshot;
      const opaqueHistory = JSON.stringify(history);
      for (const sensitive of [origin, venue, event.title, eventId, binding.connectionId])
        expect(opaqueHistory).not.toContain(sensitive);
      await tripRef.set(legacyTrip);
      expect(await activity()).toEqual([]);
      await tripRef.set(tripSnapshot);
      expect(await activity()).toEqual(finalCounts);

      // A new privacy generation cannot recover the older candidate observations.
      const erasure = store.doc('privacyErasureJobs', agentId);
      await erasure.set({ agentId, status: 'running' });
      await expect(activity()).rejects.toThrow('Privacy erasure is in progress');
      await erasure.set({ agentId, status: 'complete' });
      expect(await activity()).toEqual([]);
    } finally {
      await state.close();
    }
  },
  60_000,
);
