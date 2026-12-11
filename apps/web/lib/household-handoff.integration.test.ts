import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createHouseholdCalendarConsentService } from '@assistant/application/household-calendar-consent';
import { updateSavedPlace } from '@assistant/application/saved-places';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import {
  createFirestoreExecutionPersistence,
  createFirestoreGoogleCalendarConnectionRepository,
  createFirestoreHouseholdCalendarConsentRepository,
  createFirestoreHouseholdHandoffRepository,
  createFirestoreSavedPlacesRepository,
  FirestoreScheduleRepository,
  readFirestoreSavedBriefing,
} from '@assistant/firestore';
import type { ProfileContact } from '@assistant/persistence';
import { GOOGLE_CALENDAR_READ_SCOPE } from '@assistant/persistence';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { POST as decideApproval } from '@/app/api/mobile/v1/approvals/[id]/route';
import { PUT as saveCalendarSetup } from '@/app/api/mobile/v1/connections/google-calendar/household/route';
import { POST as decideSuggestion } from '@/app/api/mobile/v1/suggestions/[id]/route';
import {
  GET as sharePage,
  POST as startShare,
} from '@/app/api/oauth/google-calendar/callback/route';
import { changeHouseholdHandoff } from '@/app/settings/household-handoff-action';
import { clearMapsTokenCache, mapKitCredentials } from '../../../packages/core/src/maps/apple.js';
import { encryptStoredCredential } from '../../../packages/core/src/mcp-secrets.js';
import { runBriefing } from '../../../packages/core/src/workflow/briefing.js';
import type { ExecutorDeps } from '../../../packages/core/src/workflow/executor/types.js';
import { executeTask } from '../../../packages/core/src/workflow/executor.js';
import {
  maybeFireWakeBrief,
  upsertSchedule,
} from '../../../packages/core/src/workflow/schedules.js';
import {
  createSuggestion,
  listOpenSuggestions,
} from '../../../packages/core/src/workflow/suggestions.js';
import { ToolDispatcher } from '../../../packages/tools/src/dispatcher.js';
import { householdHandoffReader } from '../../../packages/tools/src/google/household-handoff.js';
import { selectedHouseholdAgendaReader } from '../../../packages/tools/src/google/personal-calendar-account.js';
import { ToolRegistry } from '../../../packages/tools/src/registry.js';
import { registerSmsTools } from '../../../packages/tools/src/twilio/sms.js';
import { getDb, getFirestoreInstallationStore, householdHandoffSettingsView } from './server';

const identity = vi.hoisted(() => ({
  claims: { sub: 'fixture-adult', email: 'sam@example.test', email_verified: true, nonce: '' },
}));
vi.mock('@assistant/application/household-handoff', async (original) => {
  const actual = await original<typeof import('@assistant/application/household-handoff')>();
  return {
    ...actual,
    createHouseholdHandoffSettings: (
      input: Parameters<typeof actual.createHouseholdHandoffSettings>[0],
    ) =>
      actual.createHouseholdHandoffSettings({
        ...input,
        verifyIdentity: async () => identity.claims,
      }),
  };
});
vi.mock('@/auth', () => ({ requireOwner: vi.fn(), isAuthed: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const site = 'https://assistant.example.test';
const bearer = 'synthetic-d3-owner';
const callback = `${site}/api/oauth/google-calendar/callback`;
const household = `${site}/api/mobile/v1/connections/google-calendar/household`;
const NOW = new Date('2030-11-19T14:00:00Z');
const family = 'family@example.test';
const work = 'work@example.test';
const ownerEmail = 'owner@example.test';
const adultEmail = 'sam@example.test';
const phone = '+12025550101';
const clinic = '100 Fixture Studio Way';
const school = '200 Fixture School Way';
const ownerOrigin = '300 Fixture Road';
const adultOrigin = '400 Fixture Road';
const venue = 'Fixture Park';
const venueAddress = '700 Fixture Park Road';
const outdoorTitle = 'Outdoor concert at the park';
const concertStart = '2030-11-21T14:00:00Z';

function mobile(url: string, body: object, method = 'POST', calendarVersion = '4') {
  return new Request(url, {
    method,
    headers: {
      authorization: `Bearer ${bearer}`,
      'content-type': 'application/json',
      'x-assistant-household-calendar-version': calendarVersion,
    },
    body: JSON.stringify(body),
  });
}

describe.each(['postgres', 'firestore'] as const)('normal household handoff on %s', (driver) => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    try {
      await cleanup?.();
    } finally {
      vi.unstubAllEnvs();
      resetConfigForTest();
    }
  });

  const enabled =
    driver === 'firestore'
      ? /^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '')
      : !!process.env.ASSISTANT_TEST_TARGET_TOKEN;

  it.skipIf(!enabled)(
    'requires the adult’s own grant and rechecks the ordinary approved text',
    async () => {
      const realNow = new Date();
      const syntheticOwner = randomUUID();
      const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      for (const [name, value] of Object.entries({
        ASSISTANT_MODULES: 'calendar',
        PERSISTENCE_DRIVER: driver,
        MOBILE_API_TOKEN: bearer,
        GOOGLE_OAUTH_CLIENT_ID: 'fixture-client',
        GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-secret',
        GOOGLE_CALENDAR_OAUTH_CALLBACK_URL: callback,
        MCP_ENC_KEY: 'c'.repeat(64),
        FIRESTORE_AGENT_ID: syntheticOwner,
        GCP_PROJECT: 'demo-assistant-test',
        ASSISTANT_WORKSPACE_ID: `d3-${syntheticOwner}`,
        FIRESTORE_DATABASE_ID: '(default)',
        FIRESTORE_EMBEDDING_SPACE:
          '{"provider":"openai","model":"text-embedding-3-small","dimensions":1536,"revision":"1"}',
        GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED: 'true',
        QUEUE_DRIVER: 'local',
        CANARY_ENABLED: 'false',
        RESTORE_REHEARSAL: 'false',
        MAPKIT_TEAM_ID: 'fixture-team',
        MAPKIT_KEY_ID: 'fixture-key',
        MAPKIT_PRIVATE_KEY: Buffer.from(
          privateKey.export({ type: 'pkcs8', format: 'pem' }),
        ).toString('base64'),
      }))
        vi.stubEnv(name, value);
      resetConfigForTest();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW);

      const pg = await import('@assistant/db');
      const { and, eq, inArray } = await import('drizzle-orm');
      const store = driver === 'firestore' ? getFirestoreInstallationStore() : null;
      const db = store
        ? (new Proxy(
            {},
            {
              get: () => {
                throw new Error('Unexpected SQL access');
              },
            },
          ) as ReturnType<typeof getDb>)
        : getDb();
      const owner = store ? syntheticOwner : await pg.assertPostgresInstallationOwner(db);
      const contactIds: string[] = [];
      const venueId = randomUUID();
      if (store) {
        await store.doc('agents', owner).set({
          id: owner,
          name: 'Fixture Assistant',
          email: 'assistant@example.test',
          timezone: 'America/Los_Angeles',
        });
        cleanup = async () => {
          await store.db.recursiveDelete(store.root);
          await store.db.terminate();
        };
      } else {
        const agentFilter = eq(pg.agents.id, owner);
        const connectionFilter = eq(pg.googleCalendarConnections.agentId, owner);
        const choicesFilter = eq(pg.googleHouseholdCalendarChoices.agentId, owner);
        const attributionFilter = eq(pg.googleHouseholdAttribution.agentId, owner);
        const handoffFilter = eq(pg.householdHandoffs.agentId, owner);
        const briefingSchedule = and(
          eq(pg.schedules.agentId, owner),
          eq(pg.schedules.name, 'daily-briefing'),
        );
        const [
          [agent],
          [previousConnection],
          [previousChoices],
          [previousAttribution],
          [previousSchedule],
          [previousPlan],
        ] = await Promise.all([
          db.select({ timezone: pg.agents.timezone }).from(pg.agents).where(agentFilter),
          db.select().from(pg.googleCalendarConnections).where(connectionFilter),
          db.select().from(pg.googleHouseholdCalendarChoices).where(choicesFilter),
          db.select().from(pg.googleHouseholdAttribution).where(attributionFilter),
          db.select().from(pg.schedules).where(briefingSchedule),
          db.select().from(pg.householdHandoffs).where(handoffFilter),
        ]);
        cleanup = async () => {
          await db.transaction(async (tx) => {
            await tx.delete(pg.savedPlaces).where(eq(pg.savedPlaces.id, venueId));
            await tx.delete(pg.householdHandoffs).where(handoffFilter);
            if (previousPlan) await tx.insert(pg.householdHandoffs).values(previousPlan);
            await tx.delete(pg.googleCalendarConnections).where(connectionFilter);
            if (previousConnection)
              await tx.insert(pg.googleCalendarConnections).values(previousConnection);
            if (previousChoices)
              await tx.insert(pg.googleHouseholdCalendarChoices).values(previousChoices);
            if (previousAttribution)
              await tx.insert(pg.googleHouseholdAttribution).values(previousAttribution);
            if (previousSchedule)
              await tx
                .update(pg.schedules)
                .set(previousSchedule)
                .where(eq(pg.schedules.id, previousSchedule.id));
            else await tx.delete(pg.schedules).where(briefingSchedule);
            if (contactIds.length)
              await tx.delete(pg.contacts).where(inArray(pg.contacts.id, contactIds));
            if (agent) await tx.update(pg.agents).set(agent).where(agentFilter);
          });
        };
        await db
          .update(pg.agents)
          .set({ timezone: 'America/Los_Angeles' })
          .where(eq(pg.agents.id, owner));
      }
      const calendar = store
        ? createFirestoreGoogleCalendarConnectionRepository(store)
        : pg.createPostgresGoogleCalendarConnectionRepository(db);
      const handoffs = store
        ? createFirestoreHouseholdHandoffRepository(store)
        : pg.createPostgresHouseholdHandoffRepository(db);
      const persistence = store
        ? createFirestoreExecutionPersistence(store, owner, {
            provider: 'openai',
            model: 'text-embedding-3-small',
            dimensions: 1536,
            revision: '1',
          })
        : pg.createPostgresExecutionPersistence(db);
      const connectionId = randomUUID();
      const stateHash = 'a'.repeat(64);
      await calendar.disconnect(owner);
      await calendar.begin(owner, {
        id: connectionId,
        stateHash,
        nonce: 'fixture',
        verifierEncrypted: 'opaque',
        expiresAt: new Date(+NOW + 60_000).toISOString(),
        outcome: 'pending',
      });
      const claimed = await calendar.consume(owner, connectionId, stateHash, NOW);
      if (!claimed) throw new Error('Missing setup claim');
      await calendar.finish(
        owner,
        connectionId,
        claimed.revision,
        'connected',
        {
          id: connectionId,
          account: { subject: 'fixture-owner', email: ownerEmail },
          scopes: ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE],
          status: 'connected',
          credentialVersion: 0,
          refreshLease: null,
          connectedAt: NOW.toISOString(),
          refreshTokenEncrypted: encryptStoredCredential('fixture-refresh'),
          accessTokenEncrypted: encryptStoredCredential('fixture-access'),
          accessTokenExpiresAt: new Date(+NOW + 3600_000).toISOString(),
        },
        NOW,
      );

      const people = [
        { name: 'Owner', relationship: 'owner', trust: 'owner', emails: [ownerEmail], phones: [] },
        {
          name: 'Sam',
          relationship: 'spouse',
          trust: 'known',
          emails: [adultEmail],
          phones: [phone],
        },
        { name: 'D3 Child A', relationship: 'child', trust: 'known', emails: [], phones: [] },
        { name: 'D3 Child B', relationship: 'child', trust: 'known', emails: [], phones: [] },
      ].map(
        (person): ProfileContact => ({
          ...person,
          id: randomUUID(),
          aliases: [],
          notes: '',
          identityAuthority: 'owner',
          createdAt: NOW,
          updatedAt: NOW,
        }),
      );
      const [ownerContact, spouse, childA, childB] = people;
      if (!ownerContact || !spouse || !childA || !childB)
        throw new Error('Missing fixture contacts');
      if (store) {
        for (const person of people)
          await store.doc('contacts', person.id).set({ ...person, agentId: owner });
      } else {
        await db.insert(pg.contacts).values(people);
        contactIds.push(...people.map(({ id }) => id));
      }
      let busy = false;
      let cancelled = false;
      let venueForecasts = 0;
      type RequestStage =
        | 'owner-busy'
        | 'adult-busy'
        | 'maps-token'
        | 'owner-directions'
        | 'adult-directions';
      const providerRequests: RequestStage[] = [];
      let afterRequest: ((stage: RequestStage) => Promise<void>) | undefined;
      async function providerRequest(stage: RequestStage) {
        providerRequests.push(stage);
        await afterRequest?.(stage);
      }
      vi.stubGlobal('fetch', async (value: string, init: RequestInit) => {
        const url = new URL(value);
        if (url.hostname === 'api.open-meteo.com') {
          expect(url.searchParams.get('latitude')).toBe('1');
          expect(url.searchParams.get('longitude')).toBe('2');
          venueForecasts++;
          return Response.json({
            timezone: 'UTC',
            hourly_units: { temperature_2m: '°C' },
            hourly: {
              time: [Date.parse(concertStart) / 1000],
              temperature_2m: [17],
              weather_code: [0],
            },
          });
        }
        if (url.origin === 'https://maps-api.apple.com') {
          if (url.pathname === '/v1/token') {
            await providerRequest('maps-token');
            return Response.json({ accessToken: 'fixture-maps-token' });
          }
          if (url.pathname === '/v1/geocode') {
            expect(url.searchParams.get('q')).toBe(venueAddress);
            return Response.json({
              results: [
                {
                  formattedAddressLines: [venueAddress],
                  structuredAddress: { subThoroughfare: '700', thoroughfare: 'Fixture Park Road' },
                  coordinate: { latitude: 1, longitude: 2 },
                },
              ],
            });
          }
          expect(url.pathname).toBe('/v1/directions');
          const origin = url.searchParams.get('origin');
          const destination = url.searchParams.get('destination');
          expect([ownerOrigin, adultOrigin]).toContain(origin);
          expect(destination).toBe(origin === adultOrigin ? school : clinic);
          await providerRequest(origin === adultOrigin ? 'adult-directions' : 'owner-directions');
          return Response.json({
            origin: { coordinate: { latitude: 1, longitude: 1 }, name: origin },
            destination: { coordinate: { latitude: 2, longitude: 2 }, name: destination },
            routes: [
              {
                transportType: 'Automobile',
                durationSeconds: destination === school ? 1200 : 600,
                distanceMeters: 2000,
              },
            ],
          });
        }
        if (url.href === 'https://oauth2.googleapis.com/token') {
          expect(String(init.body)).toContain('code_verifier=');
          return Response.json({
            access_token: 'discarded-fixture-token',
            token_type: 'Bearer',
            id_token: 'scripted-fixture-proof',
          });
        }
        expect(url.origin).toBe('https://www.googleapis.com');
        expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-access');
        if (url.pathname.endsWith('/calendarList'))
          return Response.json({
            items: [
              { id: family, summary: 'Family', accessRole: 'owner', dataOwner: ownerEmail },
              { id: work, summary: 'Work', accessRole: 'reader' },
            ],
          });
        if (url.pathname.endsWith('/freeBusy')) {
          const { items, timeMin, timeMax } = JSON.parse(String(init.body)) as {
            items: { id: string }[];
            timeMin: string;
            timeMax: string;
          };
          expect(timeMin).toBe('2030-11-19T22:30:00.000Z');
          expect(timeMax).toBe('2030-11-20T00:00:00.000Z');
          expect(items).toHaveLength(1);
          const requested = items[0]?.id;
          expect([work, adultEmail]).toContain(requested);
          await providerRequest(requested === adultEmail ? 'adult-busy' : 'owner-busy');
          return Response.json({
            calendars: {
              [String(requested)]: {
                busy:
                  requested === adultEmail && busy
                    ? [{ start: '2030-11-19T22:55:00Z', end: '2030-11-19T23:20:00Z' }]
                    : [],
              },
            },
          });
        }
        expect(decodeURIComponent(url.pathname.split('/').at(-2) ?? '')).toBe(family);
        return Response.json({
          items: [
            {
              id: 'clinic',
              status: 'confirmed',
              summary: 'D3 Child A – Orthodontist',
              location: clinic,
              start: { dateTime: '2030-11-19T22:50:00Z' },
              end: { dateTime: '2030-11-19T23:20:00Z' },
            },
            {
              id: 'school',
              status: cancelled ? 'cancelled' : 'confirmed',
              summary: 'D3 Child B – School conference',
              location: school,
              start: { dateTime: '2030-11-19T23:10:00Z' },
              end: { dateTime: '2030-11-19T23:30:00Z' },
            },
          ],
        });
      });
      const selected = await saveCalendarSetup(
        mobile(
          household,
          {
            connectionId,
            choices: [
              { id: family, purpose: 'household' },
              { id: work, purpose: 'work_free_busy' },
            ],
          },
          'PUT',
        ),
      );
      expect(selected.status).toBe(200);
      let revision = (await selected.json()).revision;
      async function confirmRoles() {
        for (const [person, role] of [
          [ownerContact, 'owner'],
          [spouse, 'spouse'],
          [childA, 'child'],
          [childB, 'child'],
        ] as const) {
          const result = await saveCalendarSetup(
            mobile(household, { connectionId, revision, contactId: person.id, role }, 'PUT'),
          );
          expect(result.status).toBe(200);
          revision = (await result.json()).revision;
        }
      }
      await confirmRoles();
      const fakeSend = vi.fn(async () => ({ sid: 'SM-fixture-receipt' }));
      const expectedBody =
        'Hi Sam, can you take D3 Child B to D3 Child B – School conference at 3:10 PM?';
      const registry = registerSmsTools(new ToolRegistry(), {
        ownerPhone: '+12025550102',
        sender: { send: fakeSend },
      });
      const handoffReader = householdHandoffReader({
        config: loadConfig(),
        persistence,
        repository: handoffs,
      });
      const deps: ExecutorDeps = {
        db,
        persistence,
        router: {
          object: async () => ({ ok: true, object: { lead: 'Two appointments overlap.' } }),
        } as unknown as ExecutorDeps['router'],
        dispatcher: new ToolDispatcher(
          db,
          registry,
          persistence.toolExecution,
          persistence.costs,
          persistence.approvals,
          persistence.approvalPolicies,
        ),
        householdAgendaReader: selectedHouseholdAgendaReader(loadConfig(), persistence),
        householdHandoffReader: handoffReader,
      };
      async function readMorning(wake = false, jobDeps = deps) {
        const task = wake
          ? await (async () => {
              const agent = await persistence.executionContext.getAgent(owner);
              if (!agent) throw new Error('No owner for the wake schedule');
              const schedules = store
                ? new FirestoreScheduleRepository(store)
                : pg.createPostgresScheduleRepository(db);
              const schedule = await upsertSchedule(schedules, {
                agentId: owner,
                name: 'daily-briefing',
                cron: '45 7 * * *',
                timezone: agent.timezone,
                taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
                enabled: true,
              });
              // The PostgreSQL installation owner is shared with earlier files, and
              // `ensure` keeps an existing seeded row as it is. Cleanup restores it.
              if (!schedule.enabled)
                expect(await schedules.setOwnerEnabled(owner, schedule.id, true)).toBe(true);
              expect(await maybeFireWakeBrief(schedules, agent, NOW)).toBe(true);
              expect(await maybeFireWakeBrief(schedules, agent, NOW)).toBe(false);
              const event = `schedule:${schedule.id}:wake:2030-11-19`;
              // The shared runner can have older due work from other cases.
              const matchingId: unknown = store
                ? (
                    await store.collection('tasks').where('externalEventId', '==', event).get()
                  ).docs[0]?.get('id')
                : (
                    await db
                      .select({ id: pg.tasks.id })
                      .from(pg.tasks)
                      .where(and(eq(pg.tasks.agentId, owner), eq(pg.tasks.externalEventId, event)))
                  )[0]?.id;
              const task =
                typeof matchingId === 'string' ? await persistence.tasks.getTask(matchingId) : null;
              if (!task) throw new Error('Wake did not schedule the briefing');
              return task;
            })()
          : (
              await persistence.tasks.createTask({
                agentId: owner,
                type: 'scheduled',
                trust: 'assistant',
                trigger: { source: 'schedule', payload: { job: 'briefing.compose' } },
              })
            ).task;
        expect(await executeTask(jobDeps, task.id)).toMatchObject({ outcome: 'done' });
        const receipt = store
          ? await readFirestoreSavedBriefing(store, owner, task.id)
          : await pg.readPostgresSavedBriefing(db, owner, task.id);
        if (!receipt) throw new Error('No morning briefing receipt');
        const message = store
          ? (await store.doc('messages', receipt.messageId).get()).data()
          : (
              await db
                .select({ text: pg.messages.text, parts: pg.messages.parts })
                .from(pg.messages)
                .where(eq(pg.messages.id, receipt.messageId))
            )[0];
        if (!message) throw new Error('Missing saved morning briefing');
        return {
          text: String(message.text),
          parts: message.parts as Record<string, unknown>[],
          id: receipt.messageId,
          taskId: task.id,
        };
      }
      async function morning(wake = false) {
        return (await readMorning(wake)).parts.find(({ type }) => type === 'suggestion');
      }
      async function configure(startingAddress = ownerOrigin) {
        const view = await householdHandoffSettingsView();
        expect(view?.appointments).toHaveLength(2);
        expect(view?.adults).toEqual([
          { id: JSON.stringify([spouse.id, phone]), name: 'Sam', phone },
        ]);
        if (view?.plan) {
          const remove = new FormData();
          remove.set('remove', 'yes');
          remove.set('revision', view.plan.revision);
          expect(await changeHouseholdHandoff('', remove)).toBe('');
        }
        const form = new FormData();
        for (const [key, value] of Object.entries({
          keeps: JSON.stringify([family, 'clinic']),
          currentlyCovers: JSON.stringify([family, 'school']),
          ownerOrigin: startingAddress,
          recipient: JSON.stringify([spouse.id, phone]),
          confirmOwner: 'yes',
        }))
          form.set(key, value);
        expect(await changeHouseholdHandoff('', form)).toBe('');
        const plan = (await householdHandoffSettingsView())?.plan;
        if (!plan) throw new Error('Expected configured driving plan');
        expect(plan.sharing).toBe(false);
        expect((await handoffs.read(owner))?.plan).toMatchObject({
          ownerContactId: ownerContact.id,
          ownerOrigin: startingAddress,
          recipientId: spouse.id,
          recipientPhone: phone,
          keeps: { calendarId: family, eventId: 'clinic', subjectId: childA.id },
          currentlyCovers: { calendarId: family, eventId: 'school', subjectId: childB.id },
          ownerCalendarIds: [work],
          sharing: null,
        });
        return plan.invitation;
      }
      async function share(
        invite: string,
        decision: 'share' | 'revoke',
        email = adultEmail,
        startingAddress = adultOrigin,
      ) {
        const invitation = new URL(invite);
        expect((await sharePage(new Request(invitation))).status).toBe(200);
        const input = new URLSearchParams({
          handoffOwner: invitation.searchParams.get('handoffOwner') ?? '',
          invite: invitation.searchParams.get('invite') ?? '',
          decision,
          origin: startingAddress,
        });
        const started = await startShare(
          new Request(callback, { method: 'POST', headers: { origin: site }, body: input }),
        );
        expect(started.status).toBe(303);
        const auth = new URL(started.headers.get('location') ?? '');
        expect(auth.origin).toBe('https://accounts.google.com');
        identity.claims = {
          sub: 'fixture-adult',
          email,
          email_verified: true,
          nonce: auth.searchParams.get('nonce') ?? '',
        };
        const target = `${callback}?${new URLSearchParams({ state: auth.searchParams.get('state') ?? '', code: 'scripted-code' })}`;
        const cookie = started.headers.get('set-cookie')?.split(';')[0] ?? '';
        return sharePage(new Request(target, { headers: { cookie } }));
      }
      const withheld = await configure();
      expect((await share(withheld, 'share', ownerEmail)).status).toBe(400);
      expect(await morning()).toBeUndefined();
      expect(providerRequests).toEqual([]);
      async function invalidateDuring<T>(
        stage: RequestStage,
        run: () => Promise<T>,
        invalidate: () => Promise<void>,
      ) {
        clearMapsTokenCache();
        providerRequests.length = 0;
        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        afterRequest = async (request) => {
          if (request !== stage) return;
          reached.resolve();
          await release.promise;
        };
        const running = run();
        try {
          await Promise.race([
            reached.promise,
            running.then(() => {
              throw new Error(`Request did not reach ${stage}`);
            }),
          ]);
          await invalidate();
        } finally {
          afterRequest = undefined;
          release.resolve();
        }
        const result = await running;
        const expected = ['owner-busy'];
        if (stage !== 'owner-busy') expected.push('adult-busy');
        if (stage === 'maps-token') {
          expect(
            providerRequests.filter((request) => request === 'maps-token').length,
          ).toBeGreaterThan(0);
        }
        expect(providerRequests.filter((request) => request !== 'maps-token')).toEqual(expected);
        return result;
      }
      const revokeDuring = <T>(stage: RequestStage, invite: string, run: () => Promise<T>) =>
        invalidateDuring(stage, run, async () => {
          expect((await share(invite, 'revoke')).status).toBe(200);
        });
      const reviseC6 = async () => {
        const changed = await saveCalendarSetup(
          mobile(household, { connectionId, revision, contactId: childA.id, role: 'child' }, 'PUT'),
        );
        expect(changed.status).toBe(200);
        const updated = (await changed.json()).revision;
        expect(updated).not.toBe(revision);
        revision = updated;
      };
      async function selectOwnerCalendar(purpose: 'ignore' | 'work_free_busy') {
        const base = (await calendar.get(owner))?.household;
        if (!base) throw new Error('No B2 selection');
        const changed = await saveCalendarSetup(
          mobile(
            household,
            {
              connectionId,
              revision: base.revision,
              choices: [
                { id: family, purpose: 'household' },
                { id: work, purpose },
              ],
            },
            'PUT',
            '2',
          ),
        );
        expect(changed.status, await changed.clone().text()).toBe(200);
        const saved = (await calendar.get(owner))?.household;
        expect(saved?.choices).toEqual([
          { id: family, purpose: 'household' },
          { id: work, purpose },
        ]);
        expect(saved?.revision).not.toBe(base.revision);
        expect((await calendar.getHousehold?.(owner))?.household?.roles).toBeUndefined();
        return saved?.revision;
      }
      async function restoreSelection() {
        revision = await selectOwnerCalendar('work_free_busy');
        await confirmRoles();
      }
      async function replacePlan(priorLink: string) {
        const newLink = await configure('500 Replacement Fixture Road');
        expect(newLink).not.toBe(priorLink);
        expect((await sharePage(new Request(priorLink))).status).toBe(400);
        expect((await share(newLink, 'share')).status).toBe(200);
      }
      const c6Invite = await configure();
      expect((await share(c6Invite, 'share')).status).toBe(200);
      expect(await invalidateDuring('maps-token', () => morning(), reviseC6)).toBeUndefined();
      expect((await householdHandoffSettingsView())?.plan?.sharing).toBe(true);
      expect(fakeSend).not.toHaveBeenCalled();
      const races = ['owner-busy', 'adult-busy', 'maps-token'] as const;
      for (const stage of races) {
        const invite = await configure();
        expect((await share(invite, 'share')).status).toBe(200);
        expect(await revokeDuring(stage, invite, () => morning())).toBeUndefined();
        expect(fakeSend).not.toHaveBeenCalled();
      }
      const updateConsent = async (invite: string) => {
        const origin = '600 Revised Participant Fixture Road';
        expect((await share(invite, 'share', adultEmail, origin)).status).toBe(200);
        expect((await handoffs.read(owner))?.plan?.sharing).toMatchObject({
          googleSubject: 'fixture-adult',
          tripOrigin: origin,
        });
      };
      const consentInvite = await configure();
      expect((await share(consentInvite, 'share')).status).toBe(200);
      expect(
        await invalidateDuring(
          'maps-token',
          () => morning(),
          () => updateConsent(consentInvite),
        ),
      ).toBeUndefined();

      const selectedInvite = await configure();
      expect((await share(selectedInvite, 'share')).status).toBe(200);
      expect(
        await invalidateDuring(
          'owner-busy',
          () => morning(),
          async () => {
            await selectOwnerCalendar('ignore');
          },
        ),
      ).toBeUndefined();
      await restoreSelection();
      const planInvite = await configure();
      expect((await share(planInvite, 'share')).status).toBe(200);
      expect(
        await invalidateDuring(
          'adult-busy',
          () => morning(),
          () => replacePlan(planInvite),
        ),
      ).toBeUndefined();
      expect(fakeSend).not.toHaveBeenCalled();

      const places = store
        ? createFirestoreSavedPlacesRepository(store)
        : pg.createPostgresSavedPlacesRepository(db);
      const placeSnapshot = await places.list(owner);
      expect(
        await updateSavedPlace(places, owner, {
          id: venueId,
          expectedRevision: null,
          revision: randomUUID(),
          generation: placeSnapshot.generation,
          details: { category: 'venue', label: venue, address: venueAddress },
        }),
      ).toHaveProperty('snapshot');
      const savedBriefings = new Set<string>();
      const suggestionStore = persistence.suggestions ?? db;
      const previouslyPending = 'Legacy participant availability must stay private';
      const legacy = await createSuggestion(suggestionStore, {
        agentId: owner,
        sourceRef: `household-handoff:${'0'.repeat(64)}`,
        origin: 'household_handoff',
        summary: previouslyPending,
        proposedAction: 'Review the household handoff text.',
        now: NOW,
      });
      expect(legacy?.status).toBe('pending');
      async function pendingHandoffs() {
        return (await listOpenSuggestions(suggestionStore, owner, { now: NOW, limit: 100 })).filter(
          ({ origin }) => origin === 'household_handoff',
        ).length;
      }
      const calendarGrantRepository = store
        ? createFirestoreHouseholdCalendarConsentRepository(store)
        : pg.createPostgresHouseholdCalendarConsentRepository(db);
      const shareCalendar = {
        id: 'g4-owned-calendar@example.test',
        summary: 'Synthetic G4 calendar',
        accessRole: 'owner',
        dataOwner: adultEmail,
      };
      const g4Busy = [{ start: '2030-11-19T19:00:00Z', end: '2030-11-19T19:10:00Z' }];
      let g4Nonce = '';
      const g4 = createHouseholdCalendarConsentService({
        ownerId: owner,
        authority: 'synthetic-coexistence',
        ownerEmail: 'owner@example.test',
        assistantEmail: 'assistant@example.test',
        repository: calendarGrantRepository,
        oauth: {
          clientId: 'fixture-g4-client',
          clientSecret: 'fixture-g4-secret',
          callbackUrl: callback,
        },
        sealKey: 'c'.repeat(64),
        verifyIdentity: async () => ({
          email: adultEmail,
          email_verified: true,
          sub: 'fixture-adult',
          nonce: g4Nonce,
        }),
        fetcher: async (input) => {
          const url = new URL(String(input));
          if (url.hostname === 'oauth2.googleapis.com')
            return Response.json({
              access_token: 'fixture-g4-access',
              token_type: 'Bearer',
              refresh_token: 'fixture-g4-refresh',
              id_token: 'fixture-g4-identity',
              scope: `openid email ${GOOGLE_CALENDAR_READ_SCOPE}`,
            });
          if (url.pathname.endsWith('/users/me/calendarList'))
            return Response.json({ items: [shareCalendar] });
          if (url.pathname.includes('/users/me/calendarList/')) return Response.json(shareCalendar);
          if (url.pathname.endsWith('/freeBusy'))
            return Response.json({ calendars: { [shareCalendar.id]: { busy: g4Busy } } });
          throw new Error('Unexpected G4 fixture request');
        },
      });
      await g4.invite(adultEmail);
      const g4Invite = (await g4.ownerSettings()).invitation;
      if (!g4Invite) throw new Error('Missing G4 fixture invitation');
      const g4Attempt = await g4.begin(new URL(g4Invite).searchParams.get('invite') ?? '');
      const g4Query = new URL(g4Attempt.url).searchParams;
      g4Nonce = g4Query.get('nonce') ?? '';
      const g4Session = await g4.finish(
        g4Attempt.attempt,
        new URLSearchParams({ state: g4Query.get('state') ?? '', code: 'fixture-g4-code' }),
      );
      const g4Settings = await g4.participantSettings(g4Session);
      await g4.save(g4Session, g4Settings.revision, 'busy', shareCalendar.id, 'briefing');
      deps.householdCalendarLink = ({ use, timeMin, timeMax }) =>
        g4.consumerLink(use, { timeMin, timeMax });
      function g4Reference(parts: Record<string, unknown>[]) {
        const card = parts.find(({ type }) => type === 'data-card')?.data as
          | { householdCalendarLink?: string }
          | undefined;
        if (!card?.householdCalendarLink) throw new Error('No saved G4 briefing link');
        const reference = new URL(card.householdCalendarLink).searchParams.get('ref');
        if (!reference) throw new Error('No G4 consumer reference');
        return reference;
      }

      for (const permission of [
        'both',
        'withdraw-weather',
        'withdraw-driving',
        'withdraw-at-commit',
      ] as const) {
        const invitation = await configure();
        expect((await share(invitation, 'share')).status).toBe(200);
        let sourceAuthorized = true;
        const beforeForecast = venueForecasts;
        const beforePending = await pendingHandoffs();
        let commitWithdrawal = false;
        let phrasingCalls = 0;
        const jobDeps: ExecutorDeps = {
          ...deps,
          householdHandoffReader: async (...args: Parameters<typeof handoffReader>) => {
            const handoff = await handoffReader(...args);
            if (!handoff || permission !== 'withdraw-at-commit') return handoff;
            return {
              ...handoff,
              isPublicationCurrent: async () => {
                const current = await handoff.isPublicationCurrent();
                expect(current).toBe(true);
                expect(commitWithdrawal).toBe(false);
                // Withdraw after the producer's final successful read. Only
                // the storage transaction can fence this revision now.
                expect((await share(invitation, 'revoke')).status).toBe(200);
                commitWithdrawal = true;
                return current;
              },
            };
          },
          outdoorVenue: { places, credentials: mapKitCredentials(loadConfig()) },
          outdoorCalendarReader: async ({ timeMin, timeMax, agentId }) => {
            expect(agentId).toBe(owner);
            expect(+timeMax - +timeMin).toBe(72 * 3600_000);
            return {
              complete: true,
              events: [
                {
                  calendar: 'Owner-selected calendar',
                  summary: outdoorTitle,
                  location: venue,
                  allDay: false,
                  start: concertStart,
                  end: '2030-11-21T15:00:00Z',
                  isAuthorized: async () => sourceAuthorized,
                },
              ],
            };
          },
          router: {
            object: async (_lane: unknown, { prompt }: { prompt: string }) => {
              phrasingCalls += 1;
              expect(prompt).not.toContain(outdoorTitle);
              expect(prompt).not.toContain(previouslyPending);
              expect(prompt).not.toContain('Sam’s calendar');
              expect(prompt).not.toContain('feasible driving split');
              expect(prompt).not.toContain(expectedBody);
              expect(venueForecasts).toBe(beforeForecast + 1);
              if (permission === 'withdraw-weather') sourceAuthorized = false;
              if (permission === 'withdraw-driving')
                expect((await share(invitation, 'revoke')).status).toBe(200);
              return { ok: true, object: { lead: 'A driving split is ready to review.' } };
            },
          } as unknown as ExecutorDeps['router'],
        };
        const saved = await readMorning(false, jobDeps);
        savedBriefings.add(saved.id);
        expect(JSON.stringify(saved)).not.toContain(previouslyPending);
        expect(JSON.stringify(saved)).not.toContain(expectedBody);
        expect(commitWithdrawal).toBe(permission === 'withdraw-at-commit');
        const card = JSON.stringify(saved.parts.find(({ type }) => type === 'data-card'));
        for (const visible of [card, saved.text]) {
          if (permission !== 'withdraw-weather') {
            expect(visible).toContain(outdoorTitle);
            expect(visible).toContain('17 °C');
          } else {
            expect(visible).toContain('Outdoor calendar coverage is incomplete');
            for (const withheld of [outdoorTitle, venue, '17 °C'])
              expect(visible).not.toContain(withheld);
          }
          expect(visible).not.toContain(venueAddress);
        }
        const suggestion = saved.parts.find(({ type }) => type === 'suggestion');
        if (permission === 'withdraw-driving' || permission === 'withdraw-at-commit') {
          expect(suggestion).toBeUndefined();
          expect(await pendingHandoffs()).toBe(beforePending);
          const g4Readback = await g4.openConsumer('briefing', g4Reference(saved.parts));
          expect(g4Readback).toEqual({ visibility: 'busy', rows: g4Busy });
          for (const detail of ['Sam’s calendar', '20 min drive', 'A driving split is ready'])
            expect(JSON.stringify(saved)).not.toContain(detail);
        } else {
          expect(await pendingHandoffs()).toBe(beforePending + 1);
          expect(suggestion).toMatchObject({
            actionLabel: 'Text Sam',
            contextCard: { title: 'Household driving' },
          });
        }
        const afterPending = await pendingHandoffs();
        const afterForecast = venueForecasts;
        const retry = await runBriefing(jobDeps, {
          taskId: saved.taskId,
          agentId: owner,
          now: NOW,
        });
        expect(retry.outcome).toEqual({ kind: 'delivered', messageId: saved.id });
        expect(await pendingHandoffs()).toBe(afterPending);
        expect(venueForecasts).toBe(afterForecast);
        expect(phrasingCalls).toBe(1);
        if (permission === 'both') {
          const id = String(suggestion?.suggestionId);
          const accepted = await decideSuggestion(
            mobile(`${site}/api/mobile/v1/suggestions/${id}`, { decision: 'accepted' }),
            { params: Promise.resolve({ id }) },
          );
          expect(accepted.status).toBe(200);
          const { taskId } = await accepted.json();
          await expect(executeTask(deps, taskId)).resolves.toMatchObject({ outcome: 'parked' });
          const inbox = await persistence.approvals.listInbox(owner, { now: realNow });
          expect(
            inbox.pending.some(({ approval }) => approval.summary.includes(expectedBody)),
          ).toBe(true);
        }
        expect(fakeSend).not.toHaveBeenCalled();
      }
      expect(savedBriefings.size).toBe(4);

      for (const scenario of [
        ...races,
        'revoked',
        'consent-updated',
        'c6-revised',
        'selection-revised',
        'plan-replaced',
        'cancelled',
        'busy',
        'edited',
        'owner-denied',
        'success',
      ] as const) {
        const invite = await configure();
        expect((await share(invite, 'share')).status).toBe(200);
        expect((await householdHandoffSettingsView())?.plan?.sharing).toBe(true);
        const briefing = await readMorning(scenario === 'success');
        const suggested = briefing.parts.find(({ type }) => type === 'suggestion');
        const g4Ref = g4Reference(briefing.parts);
        if (scenario === 'success') {
          expect(await g4.openConsumer('briefing', g4Ref)).toEqual({
            visibility: 'busy',
            rows: g4Busy,
          });
        }
        expect(suggested).toMatchObject({
          actionLabel: 'Text Sam',
          summary: expect.stringMatching(/2:30.*4:00/),
          contextCard: {
            details: expect.arrayContaining([
              { label: 'You', value: expect.stringMatching(/D3 Child A.*10 min drive/) },
              { label: 'Sam', value: expect.stringMatching(/D3 Child B.*20 min drive/) },
            ]),
          },
        });
        const suggestionId = String(suggested?.suggestionId);
        const suggestionResponse = await decideSuggestion(
          mobile(`${site}/api/mobile/v1/suggestions/${suggestionId}`, { decision: 'accepted' }),
          { params: Promise.resolve({ id: suggestionId }) },
        );
        expect(suggestionResponse.status).toBe(200);
        const { taskId } = await suggestionResponse.json();
        const prepare = await executeTask(deps, taskId);
        expect(prepare.outcome, prepare.detail).toBe('parked');
        const task = await persistence.tasks.getTask(taskId);
        const pending = (task?.state as { pendingApprovals?: { approvalId: string }[] })
          ?.pendingApprovals?.[0];
        if (!pending) throw new Error('No durable text approval');
        const approvals = await persistence.approvals.listInbox(owner, { now: realNow });
        const review = approvals.pending.find(({ approval }) => approval.id === pending.approvalId);
        const displayedSummary = `Send SMS to ${phone}: "${expectedBody}"`;
        expect(review).toMatchObject({
          toolName: 'sms.send',
          approval: { taskId, status: 'pending', summary: displayedSummary },
        });
        expect(fakeSend).not.toHaveBeenCalled();
        const remember = await decideApproval(
          mobile(`${site}/api/mobile/v1/approvals/${pending.approvalId}`, { action: 'remember' }),
          { params: Promise.resolve({ id: pending.approvalId }) },
        );
        expect(remember.status).toBe(409);

        if (scenario === 'revoked') {
          expect((await share(invite, 'revoke')).status).toBe(200);
          expect((await householdHandoffSettingsView())?.plan?.sharing).toBe(false);
          expect(await g4.consumerActive('briefing', g4Ref)).toBe(true);
        }
        if (scenario === 'success') {
          const g4Before = await g4.participantSettings(g4Session);
          await g4.save(g4Session, g4Before.revision, 'off', null, 'all');
          const g4Readback = await g4.openConsumer('briefing', g4Ref);
          expect(g4Readback).toEqual({ visibility: 'off', rows: [] });
          expect((await householdHandoffSettingsView())?.plan?.sharing).toBe(true);
        }
        if (scenario === 'cancelled') cancelled = true;
        if (scenario === 'busy') busy = true;
        const id = pending.approvalId;
        const response = await decideApproval(
          mobile(
            `${site}/api/mobile/v1/approvals/${id}`,
            scenario === 'edited'
              ? { action: 'edit', payload: { to: '+12025550188', body: 'Different draft' } }
              : { decision: scenario === 'owner-denied' ? 'denied' : 'approved' },
          ),
          { params: Promise.resolve({ id }) },
        );
        expect(response.status).toBe(200);
        expect(fakeSend).not.toHaveBeenCalled();
        const reopened = await persistence.approvals.listInbox(owner, { now: realNow });
        expect(reopened.resolved.find(({ approval }) => approval.id === id)).toMatchObject({
          toolName: 'sms.send',
          approval: {
            taskId,
            summary: displayedSummary,
            status: scenario === 'owner-denied' ? 'denied' : 'approved',
            edited: scenario === 'edited',
          },
        });
        const execute = () => executeTask(deps, taskId);
        if (scenario === 'owner-denied') {
          await execute();
          expect(fakeSend).not.toHaveBeenCalled();
          expect(await executeTask(deps, taskId)).toMatchObject({ outcome: 'not_claimable' });
          continue;
        }
        const delivery =
          scenario === 'consent-updated'
            ? await invalidateDuring('maps-token', execute, () => updateConsent(invite))
            : scenario === 'c6-revised'
              ? await invalidateDuring('maps-token', execute, reviseC6)
              : scenario === 'selection-revised'
                ? await invalidateDuring('owner-busy', execute, async () => {
                    await selectOwnerCalendar('ignore');
                  })
                : scenario === 'plan-replaced'
                  ? await invalidateDuring('adult-busy', execute, () => replacePlan(invite))
                  : scenario === 'owner-busy' ||
                      scenario === 'adult-busy' ||
                      scenario === 'maps-token'
                    ? await revokeDuring(scenario, invite, execute)
                    : await execute();
        if (scenario === 'selection-revised') await restoreSelection();
        expect(delivery.outcome, delivery.detail).toBe(
          scenario === 'success' ? 'done' : 'needs_attention',
        );
        expect(await executeTask(deps, taskId)).toMatchObject({ outcome: 'not_claimable' });
        expect(fakeSend).toHaveBeenCalledTimes(scenario === 'success' ? 1 : 0);
        cancelled = false;
        busy = false;
      }
      expect(fakeSend).toHaveBeenCalledExactlyOnceWith(phone, expectedBody);
    },
    120_000,
  );
});
