import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { createFirestoreGoogleCalendarConnectionRepository } from '@assistant/firestore';
import {
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionRepository,
} from '@assistant/persistence';
import { expect, it, vi } from 'vitest';
import { GET, PUT } from '@/app/api/mobile/v1/connections/google-calendar/household/route';
import { getDb, getFirestoreInstallationStore, getSchoolRhythmService } from './server';

vi.mock('@/auth', () => ({ isAuthed: vi.fn(), requireOwner: vi.fn() }));

const bearer = 'synthetic-school-settings-bearer';
const url = 'https://assistant.example.test/api/mobile/v1/connections/google-calendar/household';
const school = 'school@example.test';
const replacement = 'other-school@example.test';
const work = 'work@example.test';

function mobile({
  body,
  child,
  careWeek,
  version = '4',
  authed = true,
}: {
  body?: object;
  child?: string;
  careWeek?: string;
  version?: string;
  authed?: boolean;
} = {}) {
  const endpoint = new URL(url);
  if (child) endpoint.searchParams.set('schoolChildId', child);
  if (careWeek) endpoint.searchParams.set('careWeek', careWeek);
  return new Request(endpoint, {
    method: body ? 'PUT' : 'GET',
    headers: {
      'x-assistant-household-calendar-version': version,
      ...(authed ? { authorization: `Bearer ${bearer}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

// The web reads Google Calendar connections, and so school rhythm, from Firestore only
// (PostgreSQL retirement 2b). The PostgreSQL branches left in this file go in stage 4.
const drivers: readonly ('postgres' | 'firestore')[] = ['firestore'];
for (const driver of drivers) {
  const enabled =
    driver === 'postgres'
      ? !!process.env.ASSISTANT_TEST_TARGET_TOKEN
      : /^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');
  it.skipIf(!enabled)(
    `reopens school settings and fences C7 evidence on ${driver}`,
    async () => {
      const fixtureOwner = randomUUID();
      for (const [key, value] of Object.entries({
        PERSISTENCE_DRIVER: driver,
        ASSISTANT_MODULES: 'calendar',
        GOOGLE_OAUTH_CLIENT_ID: 'school-fixture',
        GOOGLE_OAUTH_CLIENT_SECRET: 'school-fixture',
        GOOGLE_CALENDAR_OAUTH_CALLBACK_URL:
          'https://assistant.example.test/api/oauth/google-calendar/callback',
        MCP_ENC_KEY: 'a'.repeat(64),
        MOBILE_API_TOKEN: bearer,
        FIRESTORE_AGENT_ID: fixtureOwner,
        GCP_PROJECT: 'demo-assistant-test',
        ASSISTANT_WORKSPACE_ID: `school-${fixtureOwner}`,
        FIRESTORE_DATABASE_ID: '(default)',
        FIRESTORE_EMBEDDING_SPACE:
          '{"provider":"openai","model":"text-embedding-3-small","dimensions":1536,"revision":"1"}',
        GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED: 'true',
        GOOGLE_ON_CALL_ROTA_PREVIEW_ENABLED: 'true',
        GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_ENABLED: 'true',
        QUEUE_DRIVER: 'local',
        RESTORE_REHEARSAL: 'false',
        CANARY_ENABLED: 'false',
      }))
        vi.stubEnv(key, value);
      resetConfigForTest();
      const pg = await import('@assistant/db');
      const { eq } = await import('drizzle-orm');
      const store = driver === 'firestore' ? getFirestoreInstallationStore() : null;
      const ownerId = store ? fixtureOwner : await pg.assertPostgresInstallationOwner(getDb());
      const connection = store
        ? createFirestoreGoogleCalendarConnectionRepository(store)
        : pg.createPostgresGoogleCalendarConnectionRepository(getDb());
      const child = randomUUID();
      const otherChild = randomUUID();
      const placeId = randomUUID();
      const place = {
        id: placeId,
        agentId: ownerId,
        revision: randomUUID(),
        details: {
          category: 'school' as const,
          label: 'Synthetic school campus',
          address: '100 Fixture Ave',
        },
      };
      const childContact = {
        id: child,
        name: 'Fixture Child',
        relationship: 'child',
        identityAuthority: 'owner' as const,
        trust: 'known' as const,
        emails: [],
        phones: [],
        aliases: [],
        notes: '',
      };
      try {
        if (store) {
          await store.doc('agents', ownerId).set({ id: ownerId });
          await store.doc('contacts', child).set({ ...childContact, agentId: ownerId });
          await store.doc('savedPlaces', placeId).set(place);
        } else {
          await getDb().insert(pg.contacts).values(childContact);
          await getDb().insert(pg.savedPlaces).values(place);
        }
        await connection.disconnect(ownerId);
        const connectionId = await connectFixture(connection, ownerId);
        let providerHasSchool = true;
        const providerCalls: string[] = [];
        vi.stubGlobal('fetch', async (input: string | URL) => {
          const endpoint = new URL(input);
          providerCalls.push(endpoint.pathname);
          expect(endpoint.hostname).toBe('www.googleapis.com');
          expect(endpoint.pathname).toBe('/calendar/v3/users/me/calendarList');
          return Response.json({
            items: [
              {
                id: school,
                summary: 'Synthetic School',
                accessRole: providerHasSchool ? 'owner' : 'reader',
                dataOwner: 'owner@example.test',
              },
              {
                id: replacement,
                summary: 'Other School',
                accessRole: 'owner',
                dataOwner: 'owner@example.test',
              },
              { id: work, summary: 'Synthetic Work', accessRole: 'reader' },
            ],
          });
        });
        const checked = async (response: Response) => {
          expect(
            response.status,
            response.status === 200 ? undefined : await response.clone().text(),
          ).toBe(200);
          return response.json();
        };
        const reopen = () => GET(mobile({ child })).then(checked);
        const rebased = () => GET(mobile({ version: '2' })).then(checked);
        const select = async (selected: string) => {
          const base = await rebased();
          await checked(
            await PUT(
              mobile({
                version: '2',
                body: {
                  connectionId,
                  revision: base.revision,
                  choices: [
                    { id: school, purpose: selected === school ? 'school' : 'ignore' },
                    { id: replacement, purpose: selected === replacement ? 'school' : 'ignore' },
                    { id: work, purpose: 'work_free_busy' },
                  ],
                },
              }),
            ),
          );
        };
        const setRole = async (role: 'child' | null) => {
          const current = await connection.getHousehold?.(ownerId);
          await checked(
            await PUT(
              mobile({
                body: {
                  connectionId,
                  revision: current?.household?.revision ?? null,
                  contactId: child,
                  role,
                },
              }),
            ),
          );
        };
        const save = (
          before: { revision: string | null; authorityRevision: string | null },
          settings: object | null,
        ) =>
          PUT(
            mobile({
              body: {
                schoolChildId: child,
                expectedRevision: before.revision,
                expectedAuthority: before.authorityRevision,
                settings,
              },
            }),
          );
        const read = (
          date: string,
          source?: Parameters<ReturnType<typeof getSchoolRhythmService>['readDay']>[3],
        ) => getSchoolRhythmService().readDay(ownerId, child, date, source);
        const settings = {
          schoolName: 'Synthetic School',
          calendarId: school,
          placeId,
          weekdays: [1, 2, 3, 4, 5],
          timeZone: 'America/Los_Angeles',
          careStart: '08:00',
          dismissal: '15:00',
          careEnd: '17:00',
          adjustments: [
            { date: '2026-11-24', kind: 'early-dismissal', dismissal: '12:00' },
            { date: '2026-11-25', kind: 'closed' },
          ],
        };

        expect(await read('2026-11-23')).toEqual({
          care: { state: 'missing', revision: null },
          source: null,
        });
        expect((await GET(mobile({ child, authed: false }))).status).toBe(401);
        expect((await GET(mobile({ child, version: '2' }))).status).toBe(404);
        await select(school);
        expect(await reopen()).toMatchObject({ eligible: false, settings: null });
        await setRole('child');
        const empty = await reopen();
        expect(empty).toMatchObject({
          revision: null,
          settings: null,
          eligible: true,
          active: false,
          sources: [{ id: school }],
        });
        expect((await save(empty, { ...settings, calendarId: work })).status).toBe(409);
        expect((await save(empty, { ...settings, placeId: randomUUID() })).status).toBe(409);
        expect((await save(empty, { ...settings, timeZone: 'missing/zone' })).status).toBe(400);
        expect(
          (
            await PUT(
              mobile({
                body: {
                  schoolChildId: otherChild,
                  expectedRevision: null,
                  expectedAuthority: empty.authorityRevision,
                  settings,
                },
              }),
            )
          ).status,
        ).toBe(409);
        const priorPicker = await connection.get(ownerId);
        const priorAttribution = await connection.getHousehold?.(ownerId);
        const saved = await checked(await save(empty, settings));
        expect(await connection.get(ownerId)).toEqual(priorPicker);
        expect(await connection.getHousehold?.(ownerId)).toEqual(priorAttribution);
        expect(saved).toMatchObject({ revision: expect.any(String), settings, active: true });
        const upcoming = new Date();
        upcoming.setUTCDate(upcoming.getUTCDate() + ((8 - upcoming.getUTCDay()) % 7 || 7));
        const careWeek = upcoming.toISOString().slice(0, 10);
        upcoming.setUTCDate(upcoming.getUTCDate() + 4);
        const friday = upcoming.toISOString().slice(0, 10);
        const care = await checked(await GET(mobile({ child, careWeek })));
        expect(care).toMatchObject({
          editable: true,
          primaryDutyPolicyEnabled: true,
          days: null,
          revision: null,
          schoolRevision: saved.revision,
        });
        const confirm = {
          schoolChildId: child,
          careWeek,
          expectedRevision: null,
          schoolRevision: saved.revision,
          days: [{ date: friday, kind: 'confirmed', camp: null, ownerCare: null }],
        };
        const blockingDay = { ...confirm.days[0], primaryDutyBlocksCare: true };
        expect((await PUT(mobile({ body: { ...confirm, days: [blockingDay] } }))).status).toBe(400);
        const recorded = await checked(await PUT(mobile({ body: confirm })));
        expect(recorded.days).toEqual(confirm.days);
        expect((await GET(mobile({ child, careWeek, authed: false }))).status).toBe(401);
        expect((await PUT(mobile({ body: confirm }))).status).toBe(409);
        expect(await checked(await GET(mobile({ child, careWeek })))).toMatchObject(recorded);
        const choice = {
          ...confirm,
          expectedRevision: recorded.revision,
          days: [{ ...blockingDay, ownerCare: { start: '09:00', end: '17:00' } }],
        };
        const withDutyChoice = await checked(await PUT(mobile({ body: choice })));
        expect(withDutyChoice.days).toEqual(choice.days);
        expect(await checked(await GET(mobile({ child, careWeek })))).toMatchObject(withDutyChoice);
        const withdrawn = await checked(
          await PUT(
            mobile({
              body: {
                ...confirm,
                expectedRevision: withDutyChoice.revision,
                days: null,
              },
            }),
          ),
        );
        expect(withdrawn).toMatchObject({ days: null, revision: expect.any(String) });
        expect(withdrawn.revision).not.toBe(withDutyChoice.revision);

        expect(await reopen()).toEqual(saved);
        expect(saved.schoolId).toEqual(expect.any(String));
        expect(saved.schoolId).not.toBe(placeId);
        expect(await getSchoolRhythmService().readDay(randomUUID(), child, '2026-11-23')).toEqual({
          care: { state: 'missing', revision: null },
          source: null,
        });

        expect(await read('2026-11-23')).toMatchObject({
          care: {
            state: 'configured',
            revision: saved.revision,
            timeZone: settings.timeZone,
            permission: { calendarId: school, connectionId, provider: 'google' },
            day: { kind: 'normal', dismissal: '15:00' },
          },
        });
        expect(await read('2026-11-24')).toMatchObject({
          care: { day: { kind: 'early-dismissal', dismissal: '12:00' } },
        });
        expect(await read('2026-11-25')).toMatchObject({
          care: { day: { kind: 'closed', dismissal: null } },
        });
        const unusedSource = vi.fn();
        expect(await read('2026-11-28', unusedSource)).toMatchObject({
          care: { state: 'no-care', day: null },
        });
        expect(unusedSource).not.toHaveBeenCalled();
        expect(
          await read('2026-11-23', async (permission, guard) => {
            await guard();
            expect(permission.calendarId).toBe(school);
            return 'verified evidence';
          }),
        ).toMatchObject({ source: 'verified evidence' });

        const edited = await checked(await save(saved, { ...settings, dismissal: '14:30' }));
        expect(edited.schoolId).toBe(saved.schoolId);
        expect((await save(saved, settings)).status).toBe(409);
        expect(await reopen()).toEqual(edited);
        expect(
          await read('2026-11-23', async () => {
            await checked(await save(edited, { ...settings, careEnd: '18:00' }));
            return 'evidence for superseded settings';
          }),
        ).toEqual({ care: { state: 'unverified', revision: edited.revision }, source: null });
        const currentRhythm = await reopen();
        expect(
          await read('2026-11-23', async () => {
            await select(replacement);
            return 'must be withheld';
          }),
        ).toEqual({
          care: { state: 'unverified', revision: currentRhythm.revision },
          source: null,
        });
        const dormant = await reopen();
        expect(dormant).toMatchObject({ active: false, settings: { calendarId: school } });
        await setRole('child');
        const next = await reopen();
        expect((await save(currentRhythm, { ...settings, calendarId: replacement })).status).toBe(
          409,
        );
        await checked(await save(next, { ...settings, calendarId: replacement }));
        expect((await read('2026-11-23')).care).toMatchObject({
          state: 'configured',
          permission: { calendarId: replacement },
        });

        expect(
          await read('2026-11-23', async () => {
            await setRole(null);
            return 'must also be withheld';
          }),
        ).toMatchObject({ care: { state: 'unverified' }, source: null });
        await setRole('child');
        expect((await read('2026-11-23')).care).toMatchObject({ state: 'unverified' });
        await select(school);
        await setRole('child');
        const review = await reopen();
        const confirmed = await checked(await save(review, settings));
        expect(
          await read('2026-11-23', async () => {
            providerHasSchool = false;
            return 'revoked provider evidence';
          }),
        ).toEqual({ care: { state: 'unverified', revision: confirmed.revision }, source: null });
        await connection.disconnect(ownerId);
        const disconnected = await reopen();
        expect(disconnected).toMatchObject({
          settings,
          active: false,
          eligible: false,
          sources: [],
        });
        const cleared = await checked(await save(disconnected, null));
        expect(cleared).toMatchObject({ settings: null, active: false });
        expect(await reopen()).toEqual(cleared);
        expect(await read('2026-11-23')).toEqual({
          care: { state: 'missing', revision: cleared.revision },
          source: null,
        });
        expect(providerCalls.length).toBeGreaterThan(0);
      } finally {
        vi.unstubAllGlobals();
        if (store) {
          await store.db.recursiveDelete(store.root);
          await store.db.terminate();
        } else {
          await connection.disconnect(ownerId);
          await getDb().delete(pg.contacts).where(eq(pg.contacts.id, child));
          await getDb().delete(pg.savedPlaces).where(eq(pg.savedPlaces.id, placeId));
        }
        vi.unstubAllEnvs();
        resetConfigForTest();
      }
    },
    120_000,
  );
}

async function connectFixture(repo: GoogleCalendarConnectionRepository, owner: string) {
  const { encryptStoredCredential } = await import('@assistant/core/mcp-secrets');
  const id = randomUUID();
  const now = new Date();
  const hash = 'a'.repeat(64);
  await repo.begin(owner, {
    id,
    nonce: 'fixture',
    verifierEncrypted: 'fixture',
    stateHash: hash,
    expiresAt: new Date(+now + 60_000).toISOString(),
    outcome: 'pending',
  });
  const claim = await repo.consume(owner, id, hash, now);
  if (!claim) throw new Error('Expected synthetic OAuth flow');
  expect(
    await repo.finish(
      owner,
      id,
      claim.revision,
      'connected',
      {
        id,
        credentialVersion: 0,
        refreshLease: null,
        status: 'connected',
        account: { subject: 'fixture-school-owner', email: 'owner@example.test' },
        refreshTokenEncrypted: encryptStoredCredential('fixture-refresh'),
        accessTokenEncrypted: encryptStoredCredential('fixture-access'),
        scopes: ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE],
        connectedAt: now.toISOString(),
        accessTokenExpiresAt: new Date(+now + 3_600_000).toISOString(),
      },
      now,
    ),
  ).toBe(true);
  return id;
}
