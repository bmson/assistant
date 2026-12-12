import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import {
  buildReconnectBatch,
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionState,
  selectedEncounterCalendarSource,
} from '@assistant/persistence';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { POST as encounterPost } from '@/app/api/people/reconnect-encounter/route';
import { POST as textPost } from '@/app/api/people/reconnect-text-receipt/route';
import { ResponseCards } from '@/app/chat/[id]/response-card';
import { getRelationshipCadence } from '@/lib/server';
import { cadenceFixtureMailbox as mailbox } from '../../../../packages/tools/test-fixtures/c8-relationship-cadence.js';
import { createWeeklyReconnectFixture } from '../../../../packages/tools/test-fixtures/d10-weekly-reconnect.js';
import PersonPage from './[id]/page';
import PeoplePage from './page';

const session = vi.hoisted(() => vi.fn());
const eventRead = vi.hoisted(() => vi.fn());
vi.mock('@/lib/server', async (original) => ({
  ...(await original<typeof import('@/lib/server')>()),
  getReconnectEncounterEvent: eventRead,
}));
vi.mock('@/auth', () => ({ isAuthed: session, requireOwner: session }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const origin = 'http://localhost:3000';
const sunday = Date.parse('2026-03-08T17:00:00.000Z');
const day = 86_400_000;

function connectFixture(
  fixture: Awaited<ReturnType<typeof createWeeklyReconnectFixture>>,
  driver: 'postgres' | 'firestore',
) {
  const { agentId, installationId } = fixture;
  for (const [key, value] of Object.entries({
    PERSISTENCE_DRIVER: driver,
    AUTH_URL: origin,
    OWNER_EMAIL: 'owner@example.test',
    ASSISTANT_MODULES: 'google',
    GOOGLE_OAUTH_CLIENT_ID: 'synthetic-client',
    GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-secret',
    GOOGLE_CALENDAR_OAUTH_CALLBACK_URL: 'https://example.test/api/oauth/google-calendar/callback',
    MCP_ENC_KEY: '01'.repeat(32),
    EMAIL_INGEST_MODE: 'direct',
    ASSISTANT_WORKSPACE_ID: installationId,
    QUEUE_DRIVER: 'local',
    CANARY_ENABLED: 'false',
    LOCATION_PING_SECRET: '',
    ASSISTANT_RELEASE_WRITES_PAUSED: 'false',
    POSTGRES_SOURCE_WRITES_FENCED: 'false',
    RESTORE_REHEARSAL: 'false',
    ...(driver === 'firestore'
      ? {
          GCP_PROJECT: 'demo-assistant-test',
          FIRESTORE_DATABASE_ID: '(default)',
          FIRESTORE_AGENT_ID: agentId,
          FIRESTORE_EMBEDDING_SPACE:
            '{"provider":"vertex","model":"example-embedding","dimensions":768,"revision":"fixture-v1"}',
          LLM_PROVIDER: 'vertex',
          VERTEX_PROJECT: 'demo-assistant-test',
          VERTEX_LOCATION: 'us-central1',
        }
      : {}),
  }))
    vi.stubEnv(key, value);
  resetConfigForTest();
  session.mockResolvedValue({ user: { email: 'owner@example.test' } });
}

// The web's relationship cadence reads Firestore only (PostgreSQL retirement 2b).
// The PostgreSQL branches left in this file go in stage 4.
const drivers: readonly ('postgres' | 'firestore')[] = ['firestore'];
for (const driver of drivers) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `confirms an exact encounter and withdraws it with Calendar unavailable on ${driver}`,
    async () => {
      const fixture = await createWeeklyReconnectFixture(driver);
      const [avery, other] = fixture.people;
      if (!avery || !other) throw new Error('Missing fictional people');
      const calendarId = 'fictional-calendar';
      const eventId = 'fictional-instance';
      const title = 'Fictional afternoon walk';
      const originDate = new Date(sunday - 40 * day);
      const originalStartTime = originDate.toISOString();
      const start = new Date(+originDate + 3_600_000).toISOString();
      const end = new Date(+originDate + 7_200_000).toISOString();
      const connectionId = randomUUID();
      const calendarState = {
        ownerId: fixture.agentId,
        adopted: true,
        version: 1,
        revision: 0,
        flow: null,
        connection: {
          id: connectionId,
          connectedAt: originalStartTime,
          credentialVersion: 0,
          account: { subject: 'fictional-actor', email: 'calendar-owner@example.test' },
          accessTokenEncrypted: null,
          accessTokenExpiresAt: null,
          refreshLease: null,
          refreshTokenEncrypted: 'fixture-only',
          status: 'connected',
          scopes: [GOOGLE_CALENDAR_READ_SCOPE],
        },
        household: { revision: randomUUID(), choices: [{ id: calendarId, purpose: 'household' }] },
      } satisfies GoogleCalendarConnectionState;
      const authority = selectedEncounterCalendarSource(
        calendarState,
        fixture.agentId,
        calendarId,
      )?.authority;
      if (!authority) throw new Error('Missing fictional calendar authority');
      const event = {
        authority,
        eventId,
        calendarId,
        originalStartTime,
        start,
        end,
        recurringEventId: 'fictional-series',
        status: 'confirmed',
        attendeeEmails: avery.emails,
      };
      const command = (body: Record<string, unknown>) =>
        encounterPost(
          new Request(origin + '/api/people/reconnect-encounter', {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
        );
      const detail = async () =>
        renderToStaticMarkup(await PersonPage({ params: Promise.resolve({ id: avery.id }) }));
      const board = async () =>
        renderToStaticMarkup(await PeoplePage({ searchParams: Promise.resolve({}) }));
      try {
        connectFixture(fixture, driver);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(sunday);
        await fixture.write({ timezone: 'UTC', weeklyReconnect: null });
        await fixture.writeCalendar(calendarState);
        eventRead.mockResolvedValue(event);
        const calendarCard = renderToStaticMarkup(
          <ResponseCards
            cards={[{ kind: 'calendar-event', title, ...event, sourceIntegrity: 'consistent' }]}
            timeZone="UTC"
          />,
        );
        expect(calendarCard).toContain('Review past encounter');
        const repo = await getRelationshipCadence();
        expect(
          await repo.savePreference(
            avery.id,
            {
              mailbox,
              sender: avery.emails[0] as string,
              closenessTier: 'close',
              reconnectEveryDays: 30,
            },
            null,
          ),
        ).toBe(true);
        await fixture.admitMail(avery, new Date(sunday - 70 * day));
        const ids = { calendarId, eventId, start, originalStartTime };
        const reviewed = await command({ action: 'review', ...ids });
        expect(reviewed.status).toBe(200);
        const { options } = await reviewed.json();
        expect(options).toHaveLength(1);
        expect(options[0]).toMatchObject({ personId: avery.id, occurredAt: start });
        expect((await repo.read(new Date())).people[0]?.lastObservedContact?.sourceKind).toBe(
          'email',
        );

        const confirmation = {
          action: 'confirm',
          ...ids,
          personId: avery.id,
          review: options[0].review,
        };
        eventRead.mockResolvedValueOnce({
          ...event,
          originalStartTime: new Date(+originDate - day).toISOString(),
        });
        expect((await command(confirmation)).status).toBe(409);
        await fixture.renamePerson(other.id, avery.name);
        await fixture.updateEmails(other.id, avery.emails);
        expect((await (await command({ action: 'review', ...ids })).json()).options).toEqual([]);
        await fixture.updateEmails(other.id, other.emails);
        await fixture.renamePerson(other.id, other.name);

        expect((await command(confirmation)).status).toBe(200);
        expect(await detail()).toContain('You confirmed meeting on');
        expect(await detail()).toContain('January 27, 2026');
        expect(await detail()).toContain('used to calculate when to reconnect');
        const current = await repo.read(new Date());
        expect(current.people[0]?.lastObservedContact).toMatchObject({
          sourceKind: 'calendar',
          occurredAt: start,
        });
        const state = {
          ...(await fixture.persisted()),
          enabledSince: new Date(sunday - day).toISOString(),
        };
        await fixture.write({
          weeklyReconnect: {
            ...state,
            batch: buildReconnectBatch(state, current, 'fictional-occurrence'),
          },
        });
        expect(await board()).toContain('You confirmed meeting 40 days ago');

        const target = await fixture.contact(avery.id);
        if (!target) throw new Error('Missing confirmed person');
        expect(
          await fixture.importField({
            kind: 'phone',
            contactId: avery.id,
            operationId: randomUUID(),
            selection: { value: '+12025550110', expectedContactRevision: target.identityRevision },
          }),
        ).toMatchObject({ outcome: 'saved' });
        const review = (await repo.getPersonSettings(avery.id))?.textReceipt;
        const selectedPhone = review?.report?.numbers[0];
        if (!selectedPhone) throw new Error('Missing selected phone binding');
        const text = (body: Record<string, unknown>) =>
          textPost(
            new Request(`${origin}/api/people/reconnect-text-receipt`, {
              method: 'POST',
              headers: { origin, 'content-type': 'application/json' },
              body: JSON.stringify({ personId: avery.id, ...body }),
            }),
          );
        const logged = await text({
          action: 'report',
          binding: selectedPhone.binding,
          revision: review.revision,
          localTime: '2026-02-04T16:00',
          timeZone: 'UTC',
        });
        expect(logged.status).toBe(200);
        expect(await detail()).toContain('Text exchange you reported');
        expect(await board()).not.toContain('You confirmed meeting 40 days ago');
        expect(
          (await text({ action: 'withdraw', revision: (await logged.json()).view.revision }))
            .status,
        ).toBe(200);
        expect(await detail()).toContain('Meeting you confirmed');
        expect(await board()).toContain('You confirmed meeting 40 days ago');

        await fixture.writeCalendar({
          ...calendarState,
          connection: { ...calendarState.connection, status: 'provider_unavailable' },
        });
        eventRead.mockResolvedValue(null);
        expect((await repo.read(new Date())).people[0]?.lastObservedContact?.sourceKind).toBe(
          'email',
        );
        expect(await board()).not.toContain('You confirmed meeting 40 days ago');
        expect(await detail()).toContain('Calendar access is unavailable');
        const hidden = await repo.getPersonSettings(avery.id, new Date());
        expect(hidden?.encounter?.state).toBe('unavailable');
        const probes = eventRead.mock.calls.length;
        expect(
          (
            await command({
              action: 'withdraw',
              personId: avery.id,
              revision: hidden?.encounter?.revision,
            })
          ).status,
        ).toBe(200);
        expect(eventRead).toHaveBeenCalledTimes(probes);
        expect(await detail()).toContain('Encounter confirmation withdrawn.');
        await fixture.writeCalendar(calendarState);
        eventRead.mockResolvedValue(event);
        expect((await command(confirmation)).status).toBe(409);
        expect((await repo.read(new Date())).people[0]?.lastObservedContact?.sourceKind).toBe(
          'email',
        );
      } finally {
        eventRead.mockReset();
        vi.useRealTimers();
        vi.unstubAllEnvs();
        resetConfigForTest();
        await fixture.writeCalendar(null);
        await fixture.dispose();
      }
    },
    30_000,
  );
}
