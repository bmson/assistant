import { randomUUID } from 'node:crypto';
import { getAgent } from '@assistant/core/chat';
import {
  createDb,
  createPostgresGoogleCalendarConnectionRepository,
  createPostgresToolExecutionRepository,
  googleCalendarConnections,
} from '@assistant/db';
import { assertAllocatedTestTarget } from '@assistant/db/test-target';
import {
  createFirestoreGoogleCalendarConnectionRepository,
  FirestoreToolExecutionRepository,
} from '@assistant/firestore';
import {
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionState,
  phoneCalendarSharingWindow,
  readPhoneCalendars,
} from '@assistant/persistence';
import { GoogleClient, readFamilyOccasionCalendar } from '@assistant/tools/modules/google';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';

type Choice = { id: string; purpose: 'household' | 'school' | 'work_free_busy' | 'ignore' };
const host = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const now = new Date('2026-09-10T12:00:00Z');
for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !/^(localhost|127\.0\.0\.1):\d+$/.test(host))(
    `draws family claims only from current verified B2 choices on ${driver}`,
    async () => {
      if (driver === 'postgres')
        assertAllocatedTestTarget({
          databaseUrl: process.env.DATABASE_URL,
          testDatabaseUrl: process.env.TEST_DATABASE_URL,
          token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
        });
      const db = driver === 'postgres' ? createDb(process.env.DATABASE_URL as string) : null;
      const store = driver === 'firestore' ? emulatorStore() : null;
      const owner = db ? (await getAgent(db)).id : randomUUID();
      const ports = db
        ? {
            repo: createPostgresGoogleCalendarConnectionRepository(db),
            cache: createPostgresToolExecutionRepository(db),
          }
        : store
          ? {
              repo: createFirestoreGoogleCalendarConnectionRepository(store),
              cache: new FirestoreToolExecutionRepository(store),
            }
          : null;
      if (!ports) throw new Error('Missing synthetic test store');
      const { repo, cache } = ports;
      const put = async (state: GoogleCalendarConnectionState) => {
        if (db)
          await db
            .insert(googleCalendarConnections)
            .values({ agentId: owner, state })
            .onConflictDoUpdate({ target: googleCalendarConnections.agentId, set: { state } });
        if (store)
          await store.doc('googleCalendarConnections', owner).set({ agentId: owner, state });
      };
      try {
        const connectionId = randomUUID();
        const state: GoogleCalendarConnectionState = {
          ownerId: owner,
          adopted: true,
          version: 1,
          flow: null,
          revision: 1,
          connection: {
            id: connectionId,
            status: 'connected',
            account: { email: 'family@example.invalid', subject: 'verified-personal-account' },
            credentialVersion: 0,
            refreshTokenEncrypted: 'synthetic-token',
            accessTokenEncrypted: null,
            accessTokenExpiresAt: null,
            refreshLease: null,
            connectedAt: now.toISOString(),
            scopes: [GOOGLE_CALENDAR_READ_SCOPE],
          },
        };
        await put(state);
        const sharing = cache.phoneCalendarSharing;
        if (!sharing) throw new Error('Missing phone sharing fixture port');
        const publisherId = 'synthetic-phone';
        const calendars = [
          {
            id: 'phone-family',
            name: 'Shared phone',
            purpose: 'reference' as const,
            timeZone: 'UTC',
          },
          { id: 'phone-work', name: 'Work', purpose: 'commitments' as const, timeZone: 'UTC' },
        ];
        const enabled = await sharing.apply(
          owner,
          {
            command: 'enable',
            publisherId,
            expectedGeneration: 0,
            mutationId: randomUUID(),
            consentVersion: 1,
            calendars,
          },
          now,
        );
        expect(enabled.ok).toBe(true);
        const uploaded = await sharing.apply(
          owner,
          {
            command: 'snapshot',
            publisherId,
            expectedGeneration: enabled.state.generation,
            snapshot: {
              ...phoneCalendarSharingWindow('UTC', now),
              calendars,
              timeZone: 'UTC',
              capturedAt: now.toISOString(),
              selectionRevision: enabled.state.generation,
              complete: true,
              truncated: false,
              sourceAvailability: calendars.map(({ id }) => ({
                calendarId: id,
                status: 'available' as const,
                complete: true,
              })),
              events: calendars.map(({ id }, index) => ({
                calendarId: id,
                eventId: `phone-event-${index}`,
                summary: index === 0 ? 'Phone-only Person’s Birthday' : 'Phone work anniversary',
                start: '2026-09-12',
                end: '2026-09-13',
                allDay: true,
                blocksTime: false,
                location: '',
              })),
            },
          },
          now,
        );
        expect(uploaded.ok).toBe(true);
        expect((await readPhoneCalendars(cache, owner, now))?.events).toHaveLength(2);

        const log: string[] = [];
        let ownership: 'owner' | 'reader' | 'ambiguous' | 'hidden' | 'foreign' = 'owner';
        let revokeDuringRead: (() => Promise<void>) | undefined;
        const client = (_connectionId: string, authorizeRequest: () => Promise<void>) =>
          new GoogleClient({
            clientId: '',
            clientSecret: '',
            refreshToken: '',
            maxRetries: 0,
            tokenProvider: {
              accessToken: async () => 'synthetic',
              authorizeRequest,
              cursorSecret: '',
            },
            fetch: async (input, request) => {
              const url = new URL(String(input));
              const q = url.searchParams.get('q');
              log.push(`${request?.method} ${url.pathname}${q ? `?q=${q}` : ''}`);
              expect(url.hostname).toBe('www.googleapis.com');
              if (url.pathname.endsWith('/calendarList/family-id'))
                return Response.json({
                  id: ownership === 'ambiguous' ? 'different-id' : 'family-id',
                  accessRole: ownership === 'reader' ? 'reader' : 'owner',
                  hidden: ownership === 'hidden',
                  dataOwner:
                    ownership === 'foreign' ? 'shared@example.invalid' : 'family@example.invalid',
                  summary: 'Family dates',
                });
              if (url.pathname.endsWith('/calendars/family-id/events')) {
                await revokeDuringRead?.();
                return Response.json({
                  items: [
                    {
                      summary: q === 'birthday' ? 'Ellis Vale’s Birthday' : 'Anniversary Lunch',
                      start: { date: '2025-09-13' },
                    },
                  ],
                });
              }
              throw new Error('Unexpected provider request');
            },
          });

        const read = () => readFamilyOccasionCalendar(repo, client, owner, now);
        expect(await read()).toEqual({ status: 'unavailable', events: [] });
        expect(log).toEqual([]);
        const revision = randomUUID();
        const choices: Choice[] = [
          { id: 'family-id', purpose: 'household' },
          { id: 'work-id', purpose: 'work_free_busy' },
          { id: 'ignored-id', purpose: 'ignore' },
          { id: 'school-id', purpose: 'school' },
        ];
        expect(await repo.saveHousehold(owner, connectionId, null, { revision, choices })).toBe(
          true,
        );
        const result = await read();
        expect(result).toMatchObject({
          status: 'available',
          events: [
            { summary: 'Ellis Vale’s Birthday', start: '2025-09-13' },
            { summary: 'Anniversary Lunch', start: '2025-09-13' },
          ],
        });
        const acceptedLog = [
          'GET /calendar/v3/users/me/calendarList/family-id',
          'GET /calendar/v3/calendars/family-id/events?q=birthday',
          'GET /calendar/v3/users/me/calendarList/family-id',
          'GET /calendar/v3/calendars/family-id/events?q=anniversary',
          'GET /calendar/v3/users/me/calendarList/family-id',
        ];
        expect(log.splice(0)).toEqual(acceptedLog);
        for (const denied of ['reader', 'ambiguous', 'hidden', 'foreign'] as const) {
          ownership = denied;
          expect(await read()).toEqual({ status: 'unavailable', events: [] });
          expect(log.splice(0)).toEqual([acceptedLog[0]]);
        }
        ownership = 'owner';
        const revokedRevision = randomUUID();
        revokeDuringRead = async () => {
          expect(
            await repo.saveHousehold(owner, connectionId, revision, {
              revision: revokedRevision,
              choices: [{ id: 'family-id', purpose: 'ignore' }],
            }),
          ).toBe(true);
        };
        expect(await read()).toEqual({ status: 'unavailable', events: [] });
        expect(log.splice(0)).toEqual(acceptedLog.slice(0, 2));
        revokeDuringRead = undefined;
        expect(await read()).toEqual({ status: 'unavailable', events: [] });
        expect(log).toEqual([]);
        const reselectedRevision = randomUUID();
        expect(
          await repo.saveHousehold(owner, connectionId, revokedRevision, {
            revision: reselectedRevision,
            choices,
          }),
        ).toBe(true);
        if (!state.connection) throw new Error('Missing synthetic credential');
        await put({ ...state, connection: { ...state.connection, id: randomUUID() } });
        expect(await read()).toEqual({ status: 'unavailable', events: [] });
        expect(log).toEqual([]);
        console.log(
          `C5_CALENDAR_SCOPE ${JSON.stringify({
            driver,
            approvedProviderRequests: acceptedLog,
            deniedMetadataOnly: ['reader', 'ambiguous', 'hidden', 'foreign'],
            revokedDuringRead: 'second keyword blocked and first result discarded',
            replacedConnectionProviderRequests: 0,
            phoneSnapshotSeeded: true,
            phoneClaims: 0,
          })}`,
        );
      } finally {
        if (db) {
          await db
            .delete(googleCalendarConnections)
            .where(eq(googleCalendarConnections.agentId, owner));
          await db.$client.end();
        }
        if (store) await disposeStore(store);
      }
    },
    45_000,
  );
}
