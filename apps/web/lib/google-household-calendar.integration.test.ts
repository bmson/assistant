import { randomUUID } from 'node:crypto';
import { loadConfig, resetConfigForTest } from '@assistant/config';
import {
  createFirestoreGoogleCalendarConnectionRepository,
  prepareRestoredFirestoreHouseholdAttribution,
} from '@assistant/firestore';
import {
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionRepository,
} from '@assistant/persistence';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET, PUT } from '@/app/api/mobile/v1/connections/google-calendar/household/route';
import { GET as readPerson } from '@/app/api/mobile/v1/people/[id]/route';
import { detectPersonalReadRequest } from '../../../packages/core/src/workflow/read-intent.js';
import { responseCardsForFinal } from '../../../packages/core/src/workflow/response-cards.js';
import { registerAccountAwareCalendarTools } from '../../../packages/tools/src/google/calendar-connection.js';
import { GoogleClient } from '../../../packages/tools/src/google/client.js';
import { personalCalendarAccountResolver } from '../../../packages/tools/src/google/personal-calendar-account.js';
import { ToolRegistry } from '../../../packages/tools/src/registry.js';
import type { ToolContext } from '../../../packages/tools/src/types.js';
import { getDb, getFirestoreInstallationStore, getGoogleHouseholdCalendarService } from './server';

vi.mock('@/auth', () => ({ isAuthed: vi.fn() }));

const base = 'https://assistant.example.test/api/mobile/v1/connections/google-calendar/household';
const token = 'synthetic-household-phone-bearer';
const calendarAccessToken = 'synthetic-personal-calendar-access';
// The person agenda route reads Firestore only since PostgreSQL retirement stage 2b.
// The PostgreSQL branches left in this test go in stage 4.
const types: readonly ('postgres' | 'firestore')[] = ['firestore'];

function request(path = '', body?: object, authenticated = true, extended: boolean | '4' = false) {
  return new Request(base + path, {
    method: body ? 'PUT' : 'GET',
    headers: {
      ...(authenticated ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(extended
        ? { 'x-assistant-household-calendar-version': extended === '4' ? '4' : '2' }
        : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

const v2 = (path = '', body?: object) => request(path, body, true, true);
const v4 = (path = '', body?: object) => request(path, body, true, '4');
function rotaRequest(path = '', body?: object) {
  const input = v2(path, body);
  input.headers.set('x-assistant-household-calendar-version', '4');
  input.headers.set('x-assistant-on-call-rota-version', '1');
  return input;
}

describe.each(types)('household Calendar through mobile routes on %s', (driver) => {
  const loopbackEmulator = /^(?:127\.0\.0\.1|localhost):\d+$/.test(
    process.env.FIRESTORE_EMULATOR_HOST ?? '',
  );
  const enabled =
    driver === 'firestore' ? loopbackEmulator : !!process.env.ASSISTANT_TEST_TARGET_TOKEN;
  let cleanup: (() => Promise<unknown>) | undefined;

  afterEach(async () => {
    try {
      await cleanup?.();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      resetConfigForTest();
    }
  });

  it.skipIf(!enabled)(
    'saves, reopens and enforces choices before requesting calendar data',
    async () => {
      let owner: string = randomUUID();
      vi.stubEnv('ASSISTANT_MODULES', 'calendar');
      vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'fixture-client');
      vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'fixture-secret');
      vi.stubEnv(
        'GOOGLE_CALENDAR_OAUTH_CALLBACK_URL',
        'https://assistant.example.test/api/oauth/google-calendar/callback',
      );
      vi.stubEnv('MCP_ENC_KEY', 'a'.repeat(64));
      vi.stubEnv('GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_ENABLED', 'false');
      vi.stubEnv('MOBILE_API_TOKEN', token);
      vi.stubEnv('PERSISTENCE_DRIVER', driver);
      vi.stubEnv('FIRESTORE_AGENT_ID', owner);
      vi.stubEnv('GCP_PROJECT', 'demo-assistant-test');
      vi.stubEnv('ASSISTANT_WORKSPACE_ID', `b2-${owner}`);
      vi.stubEnv('FIRESTORE_DATABASE_ID', '(default)');
      vi.stubEnv(
        'FIRESTORE_EMBEDDING_SPACE',
        '{"provider":"openai","model":"text-embedding-3-small","dimensions":1536,"revision":"1"}',
      );
      vi.stubEnv('QUEUE_DRIVER', 'local');
      vi.stubEnv('CANARY_ENABLED', 'false');
      vi.stubEnv('RESTORE_REHEARSAL', 'false');
      resetConfigForTest();

      let repository: GoogleCalendarConnectionRepository;
      if (driver === 'postgres') {
        const {
          createPostgresGoogleCalendarConnectionRepository,
          assertPostgresInstallationOwner,
        } = await import('@assistant/db');
        const db = getDb();
        owner = await assertPostgresInstallationOwner(db);
        repository = createPostgresGoogleCalendarConnectionRepository(db);
      } else {
        const store = getFirestoreInstallationStore();
        cleanup = async () => {
          await store.db.recursiveDelete(store.root);
          await store.db.terminate();
        };
        repository = createFirestoreGoogleCalendarConnectionRepository(store);
      }
      const { encryptStoredCredential } = await import('@assistant/core/mcp-secrets');
      const connectionId = randomUUID();
      const stateHash = 'a'.repeat(64);
      const now = new Date();
      await repository.begin(owner, {
        id: connectionId,
        stateHash,
        nonce: 'synthetic',
        verifierEncrypted: 'opaque',
        expiresAt: new Date(+now + 60_000).toISOString(),
        outcome: 'pending',
      });
      const claimed = await repository.consume(owner, connectionId, stateHash, now);
      expect(claimed).not.toBeNull();
      if (!claimed) throw new Error('Unable to seed the synthetic connection');
      expect(
        await repository.finish(
          owner,
          connectionId,
          claimed.revision,
          'connected',
          {
            id: connectionId,
            credentialVersion: 0,
            refreshLease: null,
            status: 'connected',
            account: { subject: 'personal-fixture', email: 'personal@example.test' },
            refreshTokenEncrypted: encryptStoredCredential('synthetic-refresh'),
            accessTokenEncrypted: encryptStoredCredential(calendarAccessToken),
            scopes: ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE],
            connectedAt: now.toISOString(),
            accessTokenExpiresAt: new Date(+now + 3600_000).toISOString(),
          },
          now,
        ),
      ).toBe(true);

      const family = 'family@example.test';
      const work = 'work@example.test';
      const other = 'other@example.test';
      const rotaId = 'duty@example.test';
      const decoyId = 'duty-copy@example.test';
      const purposeSources = [
        {
          id: 'school@example.test',
          summary: 'Oak School',
          purpose: 'school',
          title: 'Science fair',
        },
        {
          id: 'activity@example.test',
          summary: 'Community club',
          purpose: 'activity',
          title: 'Practice',
        },
        {
          id: 'holidays@example.test',
          summary: 'Holiday calendar',
          purpose: 'holidays',
          title: 'Local holiday',
        },
      ] as const;
      let extraRoster = false;
      let omittedSource: string | undefined;
      const providerCalls: string[] = [];
      let rosterMode: 'ready' | 'truncated' | 'unavailable' = 'ready';
      let attributionEvent: { title: string; attendees: { email: string }[] } | undefined;
      let duringFamilyRead: (() => Promise<unknown>) | undefined;
      let currentFamilyOwner = 'personal@example.test';
      let rotaRoster = false;
      let rotaFeed: Record<string, unknown> = {};
      let duringRotaRead: (() => Promise<unknown>) | undefined;
      vi.stubGlobal('fetch', async (raw: string, init: RequestInit) => {
        const url = new URL(raw);
        if (url.href === 'https://oauth2.googleapis.com/token') {
          expect(String(init.body)).toContain('grant_type=refresh_token');
          return Response.json({
            access_token: calendarAccessToken,
            expires_in: 3600,
            token_type: 'Bearer',
          });
        }
        expect(url.origin).toBe('https://www.googleapis.com');
        expect(new Headers(init.headers).get('authorization')).toBe(
          `Bearer ${calendarAccessToken}`,
        );
        if (url.pathname.endsWith('/calendarList')) {
          if (url.searchParams.get('maxResults') === '1') {
            return rosterMode === 'unavailable'
              ? Response.json({ error: 'fixture' }, { status: 403 })
              : Response.json({ kind: 'calendar#calendarList' });
          }
          providerCalls.push('roster');
          expect(url.searchParams.get('minAccessRole')).toBe('freeBusyReader');
          if (rosterMode === 'unavailable')
            return Response.json({ error: 'fixture' }, { status: 403 });
          return Response.json({
            items: [
              {
                id: family,
                summary: 'Family',
                accessRole: 'owner',
                dataOwner: 'personal@example.test',
              },
              rotaRoster
                ? {
                    id: work,
                    summary: 'Work',
                    accessRole: 'owner',
                    dataOwner: 'personal@example.test',
                  }
                : { id: work, summary: 'Work', accessRole: 'reader' },
              ...(rotaRoster
                ? [rotaId, decoyId].map((id) => ({
                    id,
                    summary: 'Duty rota',
                    accessRole: 'owner',
                    dataOwner:
                      id === rotaId ? 'personal@example.test' : 'different-owner@example.test',
                    timeZone: 'America/Los_Angeles',
                  }))
                : []),
              {
                id: other,
                summary: 'Other',
                accessRole: 'owner',
                dataOwner: 'different-owner@example.test',
              },
              ...(extraRoster
                ? purposeSources
                    .filter(({ id }) => id !== omittedSource)
                    .map(({ id, summary }) => ({
                      id,
                      summary,
                      accessRole: 'owner',
                      dataOwner: 'personal@example.test',
                    }))
                : []),
            ],
            ...(rosterMode === 'truncated' ? { nextPageToken: 'fixture-page' } : {}),
          });
        }
        if (url.pathname.includes('/users/me/calendarList/')) {
          const id = decodeURIComponent(url.pathname.split('/').at(-1) ?? '');
          if (id === rotaId) {
            providerCalls.push(`authority:${id}`);
            return Response.json({
              id,
              summary: 'Duty rota',
              accessRole: 'owner',
              dataOwner: 'personal@example.test',
              timeZone: 'America/Los_Angeles',
            });
          }
          providerCalls.push(`ownership:${id}`);
          return Response.json({ id, accessRole: 'owner', dataOwner: currentFamilyOwner });
        }
        if (url.pathname.endsWith('/freeBusy')) {
          expect(init.method).toBe('POST');
          providerCalls.push(
            'busy:' +
              JSON.parse(String(init.body))
                .items.map(({ id }: { id: string }) => id)
                .join(','),
          );
          return Response.json({
            calendars: {
              [work]: {
                busy: [
                  {
                    start: '2026-11-19T20:00:00Z',
                    end: '2026-11-19T21:00:00Z',
                    summary: 'Private work title',
                  },
                ],
              },
            },
          });
        }
        const id = decodeURIComponent(url.pathname.split('/').at(-2) ?? '');
        providerCalls.push(`events:${id}`);
        if (id === rotaId || id === decoyId) {
          expect(id).toBe(rotaId);
          expect(url.searchParams.get('showDeleted')).toBe('true');
          expect(url.searchParams.get('fields')).not.toMatch(
            /summary|description|location|attendees/,
          );
          await duringRotaRead?.();
          return Response.json(rotaFeed);
        }
        await duringFamilyRead?.();
        return Response.json({
          items: [
            {
              id: 'fixture-event',
              ...(id === family && attributionEvent
                ? { attendees: attributionEvent.attendees }
                : {}),
              summary:
                (id === family ? attributionEvent?.title : undefined) ??
                purposeSources.find((source) => source.id === id)?.title ??
                (id === family ? 'Family appointment' : 'Excluded title'),
              start: { dateTime: '2026-11-19T18:00:00Z' },
              end: { dateTime: '2026-11-19T19:00:00Z' },
            },
          ],
        });
      });

      expect((await GET(request('', undefined, false))).status).toBe(401);
      expect((await PUT(request('', { connectionId, choices: [] }, false))).status).toBe(401);
      expect(providerCalls).toEqual([]);
      expect(await (await GET(request())).json()).toMatchObject({
        connectionId,
        revision: null,
        state: 'ready',
        remaining: 3,
      });
      const choices = [
        { id: family, purpose: 'household' },
        { id: work, purpose: 'work_free_busy' },
      ];
      const saved = await PUT(request('', { connectionId, choices }));
      expect(saved.status).toBe(200);
      const { revision } = await saved.json();
      const reopened = await (await GET(request())).json();
      expect(reopened).toMatchObject({
        state: 'ready',
        revision,
        remaining: 1,
        calendars: [
          { id: family, purpose: 'household' },
          { id: work, purpose: 'work_free_busy' },
          { id: other, purpose: null },
        ],
      });

      function window(currentRevision: string) {
        return (
          '?' +
          new URLSearchParams({
            connectionId,
            revision: currentRevision,
            timeMin: '2026-11-19T08:00:00Z',
            timeMax: '2026-11-20T08:00:00Z',
          })
        );
      }
      async function verifyPreview(currentRevision: string) {
        providerCalls.length = 0;
        const result = await (await GET(request(window(currentRevision)))).json();
        expect(result).toMatchObject({
          complete: true,
          rows: [
            { calendar: 'Family', title: 'Family appointment' },
            { calendar: 'Work', title: 'Busy', start: '2026-11-19T20:00:00.000Z' },
          ],
        });
        expect(JSON.stringify(result)).not.toContain('Private work title');
        expect(providerCalls).toEqual(['roster', `events:${family}`, `busy:${work}`]);
      }

      await verifyPreview(revision);
      expect(
        (
          await PUT(
            request('', {
              connectionId,
              revision,
              choices: [...choices, { id: other, purpose: 'household' }],
            }),
          )
        ).status,
      ).toBe(409);
      const withIgnore = [...choices, { id: other, purpose: 'ignore' }];
      const ignored = await (
        await PUT(request('', { connectionId, revision, choices: withIgnore }))
      ).json();
      expect(ignored).toMatchObject({ remaining: 0 });
      expect(ignored.revision).not.toBe(revision);
      expect(await (await GET(request())).json()).toMatchObject({
        remaining: 0,
        calendars: [
          { id: family, purpose: 'household' },
          { id: work, purpose: 'work_free_busy' },
          { id: other, purpose: 'ignore' },
        ],
      });
      expect((await PUT(request('', { connectionId, revision, choices }))).status).toBe(409);
      await verifyPreview(ignored.revision);

      rosterMode = 'truncated';
      expect(await (await GET(request())).json()).toMatchObject({
        state: 'incomplete',
        remaining: null,
      });
      providerCalls.length = 0;
      expect(await (await GET(request(window(ignored.revision)))).json()).toEqual({
        complete: false,
        rows: [],
      });
      expect(
        (await PUT(request('', { connectionId, revision: ignored.revision, choices }))).status,
      ).toBe(503);
      expect(providerCalls).toEqual(['roster', 'roster']);
      rosterMode = 'unavailable';
      expect((await GET(request())).status).toBe(503);
      expect((await GET(request(window(ignored.revision)))).status).toBe(503);
      rosterMode = 'ready';
      expect(await (await GET(request())).json()).toMatchObject({
        remaining: 0,
        revision: ignored.revision,
      });

      duringFamilyRead = () =>
        repository.saveHousehold(owner, connectionId, ignored.revision, {
          revision: randomUUID(),
          choices: [{ id: family, purpose: 'ignore' }],
        });
      providerCalls.length = 0;
      expect((await GET(request(window(ignored.revision)))).status).toBe(409);
      expect(providerCalls).toEqual(['roster', `events:${family}`]);
      duringFamilyRead = undefined;
      extraRoster = true;
      const starting = (await repository.get(owner))?.household?.revision;
      const baseline = await (
        await PUT(v2('', { connectionId, revision: starting, choices: withIgnore }))
      ).json();
      const stored = [...withIgnore];
      let currentRevision = baseline.revision;
      expect(baseline).toMatchObject({ remaining: 3, extendedPurposesAvailable: false });
      await verifyPreview(currentRevision);

      expect(
        (
          await PUT(
            v2('', {
              connectionId,
              revision: currentRevision,
              choices: [
                ...stored,
                { id: purposeSources[0].id, purpose: purposeSources[0].purpose },
              ],
            }),
          )
        ).status,
      ).toBe(409);

      vi.stubEnv('GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_ENABLED', 'true');
      resetConfigForTest();
      expect(await (await GET(v2())).json()).toMatchObject({
        remaining: 3,
        extendedPurposesAvailable: true,
      });
      expect(
        (
          await PUT(
            request('', {
              connectionId,
              revision: currentRevision,
              choices: [
                ...stored,
                { id: purposeSources[0].id, purpose: purposeSources[0].purpose },
              ],
            }),
          )
        ).status,
      ).toBe(409);
      for (const [index, { id, purpose }] of purposeSources.entries()) {
        expect(
          (
            await PUT(
              v2('', {
                connectionId,
                revision: currentRevision,
                choices: [...choices, { id: other, purpose }],
              }),
            )
          ).status,
        ).toBe(409);
        stored.push({ id, purpose });
        const saved = await PUT(
          v2('', { connectionId, revision: currentRevision, choices: stored }),
        );
        expect(saved.status).toBe(200);
        const next = await saved.json();
        expect(next).toMatchObject({ remaining: 2 - index });
        currentRevision = next.revision;
        const reopened = await (await GET(v2())).json();
        expect(reopened).toMatchObject({ revision: currentRevision, remaining: 2 - index });
        expect(reopened.calendars).toContainEqual(expect.objectContaining({ id, purpose }));
      }

      async function checkExtendedPreview(ids: readonly string[], complete = true) {
        providerCalls.length = 0;
        const preview = await (await GET(v2(window(currentRevision)))).json();
        expect(preview.complete).toBe(complete);
        const expectedSources = purposeSources.filter(({ id }) => ids.includes(id));
        expect(preview.rows).toMatchObject([
          { calendar: 'Family', title: 'Family appointment' },
          ...expectedSources.map(({ summary, title }) => ({
            calendar: summary,
            title,
            start: '2026-11-19T18:00:00.000Z',
            end: '2026-11-19T19:00:00.000Z',
          })),
          { calendar: 'Work', title: 'Busy', start: '2026-11-19T20:00:00.000Z' },
        ]);
        expect(JSON.stringify(preview)).not.toContain('Private work title');
        expect(providerCalls).toEqual([
          'roster',
          `events:${family}`,
          ...expectedSources.map(({ id }) => `events:${id}`),
          `busy:${work}`,
        ]);
      }

      await checkExtendedPreview(purposeSources.map(({ id }) => id));
      const preserved = (await repository.get(owner))?.household;
      expect(preserved).toEqual({ revision: currentRevision, choices: stored });
      const legacySetup = await (await GET(request())).json();
      expect(legacySetup).toMatchObject({
        state: 'incomplete',
        remaining: null,
        extendedPurposesAvailable: false,
      });
      for (const { id } of purposeSources)
        expect(legacySetup.calendars).toContainEqual(
          expect.objectContaining({ id, purpose: null }),
        );
      providerCalls.length = 0;
      const legacyPreview = await (await GET(request(window(currentRevision)))).json();
      expect(legacyPreview).toMatchObject({
        complete: false,
        rows: [
          { calendar: 'Family', title: 'Family appointment' },
          { calendar: 'Work', title: 'Busy' },
        ],
      });
      expect(providerCalls).toEqual(['roster', `events:${family}`, `busy:${work}`]);
      expect(
        (await PUT(request('', { connectionId, revision: currentRevision, choices: [] }))).status,
      ).toBe(409);
      expect(
        (await PUT(v2('', { connectionId, revision: baseline.revision, choices: [] }))).status,
      ).toBe(409);
      expect(
        (await PUT(v2('', { connectionId: randomUUID(), revision: currentRevision, choices: [] })))
          .status,
      ).toBe(409);

      rosterMode = 'unavailable';
      expect((await GET(v2())).status).toBe(503);
      expect((await repository.get(owner))?.household).toEqual(preserved);
      rosterMode = 'ready';
      omittedSource = purposeSources[0].id;
      expect(await (await GET(v2())).json()).toMatchObject({
        state: 'incomplete',
        remaining: null,
        revision: currentRevision,
      });
      await checkExtendedPreview(
        purposeSources.slice(1).map(({ id }) => id),
        false,
      );
      const partialSave = await PUT(
        v2('', {
          connectionId,
          revision: currentRevision,
          choices: stored.filter(({ id }) => id !== omittedSource),
        }),
      );
      expect(partialSave.status).toBe(200);
      currentRevision = (await partialSave.json()).revision;
      expect((await repository.get(owner))?.household?.choices).toEqual(
        expect.arrayContaining(stored),
      );
      omittedSource = undefined;

      vi.stubEnv('GOOGLE_HOUSEHOLD_EXTENDED_PURPOSES_ENABLED', 'false');
      resetConfigForTest();
      for (const [index, { id }] of purposeSources.entries()) {
        stored[withIgnore.length + index] = { id, purpose: 'ignore' };
        const result = await PUT(
          v2('', { connectionId, revision: currentRevision, choices: stored }),
        );
        expect(result.status).toBe(200);
        currentRevision = (await result.json()).revision;
        const reopened = await (await GET(v2())).json();
        expect(reopened.calendars).toContainEqual(
          expect.objectContaining({ id, purpose: 'ignore' }),
        );
        await checkExtendedPreview(purposeSources.slice(index + 1).map(({ id }) => id));
      }

      expect(await (await GET(request())).json()).toMatchObject({ remaining: 0 });
      const child = {
        id: randomUUID(),
        name: 'Fixture Child',
        emails: ['child@example.test'],
        relationship: 'child',
        trust: 'known' as const,
        identityAuthority: 'owner' as const,
      };
      const driverContact = {
        id: randomUUID(),
        name: 'Fixture Adult',
        emails: [],
        relationship: 'relative',
        trust: 'known' as const,
        identityAuthority: 'owner' as const,
      };
      const duplicate = { ...child, id: randomUUID(), relationship: '' };
      const store = driver === 'firestore' ? getFirestoreInstallationStore() : null;
      const pg = await import('@assistant/db');
      const { eq } = await import('drizzle-orm');
      const saveContact = async (person: typeof child) => {
        if (store) await store.doc('contacts', person.id).set({ ...person, agentId: owner });
        else await getDb().insert(pg.contacts).values(person);
      };
      const removeContact = async (id: string) => {
        if (store) await store.doc('contacts', id).delete();
        else await getDb().delete(pg.contacts).where(eq(pg.contacts.id, id));
      };
      await saveContact(child);
      await saveContact(driverContact);
      try {
        expect(await (await GET(v4())).json()).not.toHaveProperty('people');
        vi.stubEnv('GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED', 'true');
        resetConfigForTest();
        const baseBefore = await repository.get(owner);
        const update = async (body: object) => {
          const result = await PUT(v4('', { connectionId, revision: currentRevision, ...body }));
          expect(result.status, await result.clone().text()).toBe(200);
          const view = await result.json();
          currentRevision = view.revision;
          return view;
        };
        await update({ contactId: child.id, role: 'child' });
        await update({ contactId: driverContact.id, role: 'caregiver' });
        const attributionChoices = stored.map((choice) =>
          choice.id === family
            ? {
                ...choice,
                subjectContactIds: [child.id],
                attendeeSubjectIdentities: [{ contactId: child.id, emails: child.emails }],
                usualDriver: { subjectId: child.id, driverId: driverContact.id },
              }
            : choice,
        );
        const saved = await update({ choices: attributionChoices });
        expect(await repository.get(owner)).toEqual(baseBefore);
        expect(await (await GET(v4())).json()).toEqual(saved);
        expect(saved.calendars).toContainEqual(
          expect.objectContaining({
            id: family,
            subjectContactIds: [child.id],
            usualDriverEligible: true,
          }),
        );

        const persistence = store
          ? (await import('@assistant/firestore')).createFirestoreExecutionPersistence(
              store,
              owner,
              {
                provider: 'openai',
                model: 'text-embedding-3-small',
                dimensions: 1536,
                revision: '1',
              },
            )
          : pg.createPostgresExecutionPersistence(getDb());
        const personalAccount = personalCalendarAccountResolver(loadConfig(), persistence);
        if (!personalAccount) throw new Error('Expected the personal Calendar resolver');
        const calendarRegistry = (verifiedOwnedOnly = false) =>
          registerAccountAwareCalendarTools(
            new ToolRegistry(),
            {
              client: new GoogleClient({ clientId: '', clientSecret: '', refreshToken: '' }),
              ownerEmail: 'personal@example.test',
              botEmail: '',
              personalAccount,
              verifiedOwnedOnly,
            },
            { readOnly: true },
          );
        const tool = calendarRegistry().get('calendar.list_events')?.tool;
        const requestText = 'What does my calendar look like today?';
        const readRequest = detectPersonalReadRequest([{ role: 'user', content: requestText }], {
          now: new Date('2026-11-19T17:00:00Z'),
          timeZone: 'America/Los_Angeles',
        });
        const args = readRequest?.timeWindow;
        if (!tool || !args || !readRequest) throw new Error('Expected the ordinary Calendar read');
        async function agenda() {
          if (!tool || !args || !readRequest)
            throw new Error('Expected the ordinary Calendar read');
          providerCalls.length = 0;
          const result = await tool.execute(args, {
            agentId: owner,
            trust: 'owner',
          } as ToolContext);
          expect(providerCalls.sort()).toEqual(
            ['roster', `events:${family}`, `busy:${work}`].sort(),
          );
          expect(JSON.stringify(result)).not.toContain('Private work title');
          return JSON.stringify(
            responseCardsForFinal({
              readRequest,
              requestText,
              evidence: [{ toolName: 'calendar.list_events', args, status: 'succeeded', result }],
            }),
          );
        }
        attributionEvent = {
          title: 'Fixture Child – Practice',
          attendees: [{ email: child.emails[0] as string }],
        };
        const preview = await (await GET(v4(window(currentRevision)))).json();
        expect(preview.rows[0]).toMatchObject({
          subjectLabel: child.name,
          usualDriverLabel: driverContact.name,
        });
        expect(JSON.stringify(preview)).not.toContain(child.emails[0]);
        const attributed = await agenda();
        expect(attributed).toContain('"state":"attributed"');
        expect(attributed).toContain('"title_prefix"');
        expect(attributed).toContain('"attendee"');
        expect(attributed).toContain('"calendar"');

        // G4's protected profile retains the normal B2 selection and C6
        // attribution for the owned source. Copied and shared sources stay out.
        vi.stubEnv('GOOGLE_HOUSEHOLD_CONSENT_PREVIEW_ENABLED', 'true');
        resetConfigForTest();
        expect(await (await GET(v4())).json()).toEqual(saved);
        providerCalls.length = 0;
        const protectedPreview = await (await GET(v4(window(currentRevision)))).json();
        expect(protectedPreview.rows[0]).toMatchObject({
          subjectLabel: child.name,
          usualDriverLabel: driverContact.name,
        });
        expect(providerCalls).toEqual([
          'roster',
          `ownership:${family}`,
          `events:${family}`,
          `ownership:${family}`,
        ]);
        const protectedTool = calendarRegistry(true).get('calendar.list_events')?.tool;
        if (!protectedTool) throw new Error('Expected the protected Calendar read');
        const protectedAgenda = async () => {
          const result = await protectedTool.execute(args, {
            agentId: owner,
            trust: 'owner',
          } as ToolContext);
          return JSON.stringify(
            responseCardsForFinal({
              readRequest,
              requestText,
              evidence: [{ toolName: 'calendar.list_events', args, status: 'succeeded', result }],
            }),
          );
        };
        providerCalls.length = 0;
        expect(await protectedAgenda()).toContain('"state":"attributed"');
        expect(providerCalls).toContain(`events:${family}`);
        expect(providerCalls).not.toContain(`busy:${work}`);
        providerCalls.length = 0;
        currentFamilyOwner = 'different-owner@example.test';
        expect(await protectedAgenda()).not.toContain('Fixture Child');
        expect(providerCalls).not.toContain(`events:${family}`);
        const revokedPreview = await GET(v4(window(currentRevision)));
        expect(revokedPreview.status).toBe(503);
        expect(await revokedPreview.json()).toEqual({ state: 'unavailable' });
        expect(providerCalls).not.toContain(`events:${family}`);
        currentFamilyOwner = 'personal@example.test';
        vi.stubEnv('GOOGLE_HOUSEHOLD_CONSENT_PREVIEW_ENABLED', 'false');
        resetConfigForTest();

        await saveContact(duplicate);
        expect((await (await GET(v4(window(currentRevision)))).json()).rows[0]).toMatchObject({
          subjectLabel: 'Conflicting evidence',
        });
        expect(await agenda()).toContain('"state":"conflict"');
        await removeContact(duplicate.id);
        await update({ clearBindingsFor: [family] });
        attributionEvent = {
          title: 'Unlabelled appointment',
          attendees: [{ email: child.emails[0] as string }],
        };
        expect((await (await GET(v4(window(currentRevision)))).json()).rows[0]).toMatchObject({
          subjectLabel: 'Unknown',
        });
        expect(await agenda()).toContain('"state":"unknown"');
        expect(await repository.get(owner)).toEqual(baseBefore);

        // Exercise E7 after the C6 assertions, since withdrawing a source advances the selection revision.
        await update({ choices: attributionChoices });
        attributionEvent = {
          title: 'Fixture Child – Practice',
          attendees: [{ email: child.emails[0] as string }],
        };
        const birthday = {
          id: randomUUID(),
          agentId: owner,
          contactId: child.id,
          kind: 'birthday',
          label: 'Fixture saved birthday',
          month: 11,
          day: 22,
          recurrence: 'annual',
          originTrust: 'owner',
          ownerConfirmed: true,
          quarantined: false,
        };
        if (store) {
          await store
            .doc('agents', owner)
            .set({ id: owner, timezone: 'America/Los_Angeles' }, { merge: true });
          await store.doc('occasions', birthday.id).set(birthday);
        } else await getDb().insert(pg.occasions).values(birthday);
        async function personAgenda() {
          const url = new URL(`https://assistant.example.test/api/mobile/v1/people/${child.id}`);
          url.searchParams.set('view', 'agenda');
          url.searchParams.set('anchor', '2026-11-19T17:00:00Z');
          const response = await readPerson(
            new Request(url, { headers: { authorization: `Bearer ${token}` } }),
            { params: Promise.resolve({ id: child.id }) },
          );
          expect(response.status, await response.clone().text()).toBe(200);
          return response.json();
        }
        try {
          providerCalls.length = 0;
          const before = await personAgenda();
          expect(before).toMatchObject({
            personId: child.id,
            range: { startDay: '2026-11-19', endDay: '2026-12-02' },
            calendar: {
              state: 'complete',
              unresolved: false,
              events: [{ title: 'Fixture Child – Practice' }],
            },
            occasions: {
              state: 'complete',
              items: [{ id: birthday.id, label: birthday.label, day: '2026-11-22' }],
            },
            openItems: 'unlinked',
          });
          expect(providerCalls).toEqual(['roster', `events:${family}`]);
          expect(await personAgenda()).toEqual(before);
          await update({
            choices: stored.map((choice) =>
              choice.id === family ? { id: family, purpose: 'ignore' } : choice,
            ),
          });
          providerCalls.length = 0;
          expect(await personAgenda()).toMatchObject({
            personId: child.id,
            range: before.range,
            calendar: { state: 'unavailable', unresolved: false, events: [] },
            occasions: before.occasions,
          });
          expect(providerCalls).toEqual(['roster']);
          await update({ choices: stored });
        } finally {
          if (store) await store.doc('occasions', birthday.id).delete();
          else await getDb().delete(pg.occasions).where(eq(pg.occasions.id, birthday.id));
        }
      } finally {
        await removeContact(duplicate.id);
        await removeContact(child.id);
        await removeContact(driverContact.id);
      }

      vi.stubEnv('GOOGLE_HOUSEHOLD_ATTRIBUTION_ENABLED', 'true');
      resetConfigForTest();
      rotaRoster = true;
      const baselineRota = await (await GET(rotaRequest())).json();
      expect(baselineRota.onCallAvailable).toBe(false);
      const selection = { connectionId, revision: baselineRota.revision, onCallCalendarId: rotaId };
      expect((await PUT(rotaRequest('', selection))).status).toBe(409);
      vi.stubEnv('GOOGLE_ON_CALL_ROTA_PREVIEW_ENABLED', 'true');
      resetConfigForTest();
      const setup = await (await GET(rotaRequest())).json();
      expect(setup.calendars).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: rotaId, name: 'Duty rota', canSelectOnCall: true }),
          expect.objectContaining({ id: decoyId, name: 'Duty rota', canShowDetails: false }),
        ]),
      );
      expect(setup.calendars.find(({ id }: { id: string }) => id === decoyId)).not.toHaveProperty(
        'canSelectOnCall',
      );
      providerCalls.length = 0;
      expect((await PUT(rotaRequest('', { ...selection, onCallCalendarId: decoyId }))).status).toBe(
        409,
      );
      expect(providerCalls).toEqual(['roster']);
      expect((await PUT(rotaRequest('', { ...selection, onCallCalendarId: work }))).status).toBe(
        409,
      );
      expect(
        (
          await PUT(
            rotaRequest('', {
              connectionId,
              revision: setup.revision,
              choices: [...stored, { id: rotaId, purpose: 'on_call' }],
            }),
          )
        ).status,
      ).toBe(409);
      const confirmed = await PUT(rotaRequest('', selection));
      expect(confirmed.status).toBe(200);
      let active = (await confirmed.json()).revision;
      expect(
        (await PUT(rotaRequest('', { ...selection, revision: active, onCallCalendarId: decoyId })))
          .status,
      ).toBe(409);
      expect(await (await GET(rotaRequest())).json()).toMatchObject({
        revision: active,
        onCall: { id: rotaId, name: 'Duty rota', needsConfirmation: false },
      });
      expect((await repository.get(owner))?.household?.choices).toEqual(
        expect.arrayContaining([...stored, { id: rotaId, purpose: 'on_call' }]),
      );

      const savedBase = (await repository.get(owner))?.household;
      expect(savedBase?.revision).toBeTruthy();
      expect(await (await GET(v2())).json()).toMatchObject({
        state: 'incomplete',
        remaining: null,
      });
      expect(
        (
          await PUT(
            v2('', {
              connectionId,
              revision: savedBase?.revision,
              choices: stored,
            }),
          )
        ).status,
      ).toBe(409);
      expect((await repository.get(owner))?.household).toEqual(savedBase);
      expect(
        (
          await PUT(
            rotaRequest('', {
              ...selection,
              connectionId: randomUUID(),
              revision: active,
            }),
          )
        ).status,
      ).toBe(409);

      const zone = 'America/Los_Angeles';
      const secondary = {
        id: 'secondary-shift',
        status: 'confirmed',
        start: { dateTime: '2026-11-29T10:00:00-08:00' },
        end: { dateTime: '2026-11-29T18:00:00-08:00' },
        extendedProperties: {
          private: { assistantRota: 'shift-v1', assistantRotaDuty: 'secondary' },
        },
      };
      const primary = {
        ...secondary,
        id: 'primary-occurrence',
        recurringEventId: 'primary-series',
        originalStartTime: { dateTime: '2026-12-03T09:00:00-08:00' },
        start: { dateTime: '2026-12-03T11:00:00-08:00' },
        end: { dateTime: '2026-12-03T18:00:00-08:00' },
        extendedProperties: {
          private: { assistantRota: 'shift-v1', assistantRotaDuty: 'primary' },
        },
      };
      // Actual Sunday 18:00 Pacific triggers and their following Monday-to-Monday windows.
      const firstWeek = {
        at: new Date('2026-11-23T02:00:00Z'),
        range: { timeMin: '2026-11-23T08:00:00.000Z', timeMax: '2026-11-30T08:00:00.000Z' },
      };
      const nextWeek = {
        at: new Date('2026-11-30T02:00:00Z'),
        range: { timeMin: '2026-11-30T08:00:00.000Z', timeMax: '2026-12-07T08:00:00.000Z' },
      };
      const marker = ({ at, range }: typeof nextWeek) => ({
        id: 'coverage',
        status: 'confirmed',
        start: { dateTime: range.timeMin },
        end: { dateTime: range.timeMax },
        extendedProperties: {
          private: {
            assistantRota: 'coverage-v1',
            assistantRotaPublishedAt: new Date(+at - 60_000).toISOString(),
          },
        },
      });
      const read = (period = nextWeek) =>
        getGoogleHouseholdCalendarService().readOnCall(owner, period.range, period.at);
      const routeRead = `?onCall=1&${new URLSearchParams(nextWeek.range)}`;
      rotaFeed = { items: [marker(firstWeek), secondary] };
      providerCalls.length = 0;
      const first = await read(firstWeek);
      expect(first).toMatchObject({
        state: 'ready',
        timeZone: zone,
        window: firstWeek.range,
        binding: {
          ownerId: owner,
          calendarId: rotaId,
          accountSubject: 'personal-fixture',
          connectionId,
          revision: active,
        },
        shifts: [
          {
            duty: 'secondary',
            start: '2026-11-29T18:00:00.000Z',
            occurrenceId: JSON.stringify([rotaId, secondary.id]),
          },
        ],
      });
      expect(providerCalls).toEqual([
        `authority:${rotaId}`,
        `events:${rotaId}`,
        `authority:${rotaId}`,
      ]);
      rotaFeed = { items: [marker(nextWeek), primary] };
      const second = await read();
      const shifts = [
        {
          duty: 'primary',
          start: '2026-12-03T19:00:00.000Z',
          occurrenceId: JSON.stringify([
            rotaId,
            primary.recurringEventId,
            '2026-12-03T17:00:00.000Z',
          ]),
        },
      ];
      expect(second).toMatchObject({
        state: 'ready',
        window: nextWeek.range,
        timeZone: zone,
        shifts,
      });
      if (second.state !== 'ready') throw new Error('Expected a valid primary shift receipt');
      expect(await second.stillCurrent(nextWeek.at)).toBe(true);
      expect(await read()).toMatchObject({ state: 'ready', shifts });
      rotaFeed = { items: [marker({ at: new Date(), range: nextWeek.range }), primary] };
      const checked = await GET(rotaRequest(routeRead));
      expect(checked.headers.get('cache-control')).toBe('no-store');
      expect(await checked.json()).toMatchObject({
        state: 'ready',
        calendarId: rotaId,
        revision: active,
        window: nextWeek.range,
        timeZone: zone,
        shifts,
      });
      const cancelled = { id: primary.id, status: 'cancelled' };
      rotaFeed = { items: [marker(nextWeek), primary, cancelled] };
      expect(await read()).toMatchObject({ state: 'ready', shifts: [] });
      expect(await second.stillCurrent(nextWeek.at)).toBe(false);
      rotaFeed = { items: [primary] };
      expect(await (await GET(rotaRequest(routeRead))).json()).toEqual({ state: 'unsupported' });
      rotaFeed = {
        items: [
          {
            ...marker(nextWeek),
            extendedProperties: {
              private: {
                assistantRota: 'coverage-v1',
                assistantRotaPublishedAt: '2026-11-21T02:00:00Z',
              },
            },
          },
          primary,
        ],
      };
      expect(await read()).toEqual({ state: 'unknown' });
      rotaFeed = { items: [marker(nextWeek)], nextPageToken: 'unresolved' };
      expect(await read()).toEqual({ state: 'unknown' });
      rotaFeed = { items: [marker(nextWeek)] };
      expect(await read()).toMatchObject({ state: 'ready', shifts: [] });

      // Run the real snapshot preparation on the same record for each driver.
      if (driver === 'firestore') {
        await prepareRestoredFirestoreHouseholdAttribution(getFirestoreInstallationStore(), owner);
      } else {
        const { prepareRestoredHouseholdAttribution } = await import('@assistant/db');
        await prepareRestoredHouseholdAttribution(getDb(), owner);
      }
      expect((await repository.get(owner))?.household?.choices).toEqual(
        expect.arrayContaining([...stored, { id: rotaId, purpose: 'on_call_review_required' }]),
      );
      providerCalls.length = 0;
      expect(await read()).toEqual({ state: 'unknown' });
      expect(providerCalls).toEqual([]);
      const restoredSetup = await (await GET(rotaRequest())).json();
      expect(restoredSetup.onCall).toEqual({
        id: rotaId,
        name: 'Duty rota',
        needsConfirmation: true,
      });
      const unrelatedSave = await PUT(
        rotaRequest('', {
          connectionId,
          revision: restoredSetup.revision,
          choices: [
            ...stored,
            { id: rotaId, purpose: 'on_call' },
            { id: decoyId, purpose: 'ignore' },
          ],
        }),
      );
      expect(unrelatedSave.status).toBe(200);
      const updated = await unrelatedSave.json();
      expect(updated.onCall).toMatchObject({ needsConfirmation: true });
      providerCalls.length = 0;
      expect(await read()).toEqual({ state: 'unknown' });
      expect(providerCalls).toEqual([]);
      active = (
        await (await PUT(rotaRequest('', { ...selection, revision: updated.revision }))).json()
      ).revision;
      expect(active).toBeTruthy();
      expect(await read()).toMatchObject({ state: 'ready', shifts: [] });

      rotaFeed = { items: [marker(nextWeek), primary] };
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      duringRotaRead = async () => {
        entered.resolve();
        await resume.promise;
      };
      const pending = read();
      await entered.promise;
      vi.stubEnv('GOOGLE_ON_CALL_ROTA_PREVIEW_ENABLED', 'false');
      resetConfigForTest();
      expect(await (await GET(rotaRequest())).json()).toMatchObject({
        onCallAvailable: false,
        onCall: { id: rotaId },
      });
      providerCalls.length = 0;
      rosterMode = 'unavailable';
      try {
        const clear = await PUT(
          rotaRequest('', { connectionId, revision: active, onCallCalendarId: null }),
        );
        expect(clear.status).toBe(200);
        expect(await (await GET(rotaRequest(routeRead))).json()).toEqual({ state: 'off' });
        expect(providerCalls).toEqual([]);
      } finally {
        resume.resolve();
      }
      expect(await pending).toEqual({ state: 'unknown' });

      if (first.state !== 'ready') throw new Error('Expected a valid secondary shift receipt');
      expect(await second.stillCurrent(nextWeek.at)).toBe(false);
      rosterMode = 'ready';
      const cleared = await (await GET(rotaRequest())).json();
      expect(cleared).toMatchObject({ onCall: null, onCallAvailable: false });
      expect((await repository.get(owner))?.household?.choices).toEqual(
        expect.arrayContaining([...stored, { id: rotaId, purpose: 'ignore' }]),
      );
      attributionEvent = undefined;
      vi.stubEnv('GOOGLE_HOUSEHOLD_CONSENT_PREVIEW_ENABLED', 'true');
      resetConfigForTest();
      providerCalls.length = 0;
      const ordinary = await (await GET(rotaRequest(window(cleared.revision)))).json();
      expect(ordinary.rows).toMatchObject([
        { title: 'Family appointment' },
        { title: 'Busy', calendar: 'Work' },
      ]);
      expect(providerCalls).toContain(`busy:${work}`);
      expect(providerCalls).not.toContain(`events:${work}`);
      expect(providerCalls.every((call) => !call.includes(decoyId))).toBe(true);
      console.info(
        'B2_ROTA_RECEIPT',
        JSON.stringify({
          driver,
          selected: rotaId,
          decoy: decoyId,
          binding: first.binding,
          timeZone: first.timeZone,
          first: { window: first.window, shifts: first.shifts },
          second: { window: second.window, shifts: second.shifts },
          revoked: true,
          oldChoiceRecordPreserved: true,
        }),
      );
      await repository.disconnect(owner);
      expect((await repository.get(owner))?.household).toBeUndefined();
      expect((await GET(request())).status).toBe(503);
    },
    120_000,
  );
});
