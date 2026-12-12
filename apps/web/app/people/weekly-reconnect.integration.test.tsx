import { resetConfigForTest } from '@assistant/config';
import { buildReconnectBatch, type WeeklyReconnectCommand } from '@assistant/persistence';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { POST } from '@/app/api/people/weekly-reconnect/route';
import { getRelationshipCadence } from '@/lib/server';
import { proxy } from '@/proxy';
import { cadenceFixtureMailbox as mailbox } from '../../../../packages/tools/test-fixtures/c8-relationship-cadence.js';
import { createWeeklyReconnectFixture } from '../../../../packages/tools/test-fixtures/d10-weekly-reconnect.js';
import PeoplePage from './page';

const session = vi.hoisted(() => vi.fn());
vi.mock('@/auth', () => ({ isAuthed: session, requireOwner: session }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const origin = 'http://localhost:3000';
const endpoint = '/api/people/weekly-reconnect';
const week = '2026-03-08';
const sunday = Date.parse('2026-03-08T17:00:00.000Z');
const day = 86_400_000;

const post = (body: unknown, source = origin) =>
  POST(
    new Request(origin + endpoint, {
      method: 'POST',
      headers: { origin: source, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

// The web's relationship cadence reads Firestore only (PostgreSQL retirement 2b).
// The PostgreSQL branches left in this file go in stage 4.
const drivers: readonly ('postgres' | 'firestore')[] = ['firestore'];
for (const driver of drivers) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `reads back signed-in reconnect decisions on ${driver}`,
    async () => {
      const fixture = await createWeeklyReconnectFixture(driver);
      const { agentId, installationId, people, persisted, activity, write } = fixture;
      const [accept, snooze, never, fourth, unknown] = people;
      if (!accept || !snooze || !never || !fourth || !unknown)
        throw new Error('Missing fictional people');
      const board = async () =>
        renderToStaticMarkup(await PeoplePage({ searchParams: Promise.resolve({}) }))
          .split('Weekly reconnect suggestions')[1]
          ?.split('</section>')[0];
      try {
        for (const [key, value] of Object.entries({
          PERSISTENCE_DRIVER: driver,
          AUTH_URL: origin,
          OWNER_EMAIL: 'owner@example.test',
          ASSISTANT_MODULES: 'google',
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
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(sunday - day);
        await write({ timezone: 'America/Los_Angeles', weeklyReconnect: null });

        const through = await proxy(new NextRequest(origin + endpoint, { method: 'POST' }));
        expect(through.headers.get('x-middleware-next')).toBe('1');
        const consent = { kind: 'consent', enabled: true, version: 0 };
        expect((await post(consent, 'https://example.test')).status).toBe(403);
        session.mockResolvedValueOnce(null);
        expect((await post(consent)).status).toBe(401);
        expect((await persisted()).enabledSince).toBeNull();
        expect(await board()).toContain('Turn on weekly suggestions');
        expect((await post(consent)).status).toBe(200);
        expect((await post(consent)).status).toBe(200);
        expect((await persisted()).consentVersion).toBe(1);

        const repo = await getRelationshipCadence();
        for (const [index, person] of people.entries()) {
          expect(
            await repo.savePreference(
              person.id,
              {
                mailbox,
                sender: person.emails[0] as string,
                closenessTier: 'close',
                reconnectEveryDays: 30,
              },
              null,
            ),
          ).toBe(true);
          if (person !== unknown)
            await fixture.admitMail(person, new Date(sunday - (60 - index) * day));
        }
        vi.setSystemTime(sunday);
        const state = await persisted();
        const batch = buildReconnectBatch(
          state,
          await repo.read(new Date()),
          'synthetic-scheduled-occurrence',
        );
        expect(batch.suggestions.map(({ personId }) => personId)).toEqual([
          accept.id,
          snooze.id,
          never.id,
        ]);
        await write({ weeklyReconnect: { ...state, batch } });
        expect(await board()).toContain('Last observed email was 60 days ago');
        expect(await board()).toContain('Your reconnect interval is 30 days');
        expect(await board()).not.toContain(unknown.name);
        expect(await board()).not.toContain('@example.test');
        expect(await board()).not.toContain('Fixture subject');
        expect(await board()).toContain(
          `aria-label="Accept reconnect suggestion for ${accept.name}"`,
        );

        const before = await activity();
        const answer = (
          personId: string,
          decision: Extract<WeeklyReconnectCommand, { kind: 'decision' }>['decision'],
        ) => ({
          kind: 'decision' as const,
          personId,
          week,
          version: 0,
          decision,
        });
        const acceptCommand = answer(accept.id, 'accepted');
        expect((await post({ ...acceptCommand, agentId: fourth.id })).status).toBe(400);
        session.mockResolvedValueOnce(null);
        expect((await post(acceptCommand)).status).toBe(401);
        expect((await persisted()).batch?.suggestions[0]?.status).toBe('pending');
        const [accepted, duplicate] = await Promise.all([post(acceptCommand), post(acceptCommand)]);
        expect([accepted.status, duplicate.status]).toEqual([200, 200]);
        expect(await duplicate.json()).toEqual(await accepted.json());
        expect((await post(answer(accept.id, 'never'))).status).toBe(409);
        expect(await board()).toContain('Accepted');

        const snoozeCommand = answer(snooze.id, 'snoozed');
        expect((await post(snoozeCommand)).status).toBe(200);
        const wake = new Date(sunday + day).toISOString();
        vi.setSystemTime(sunday + 60_000);
        expect((await post(snoozeCommand)).status).toBe(200);
        expect(await board()).toContain('Snoozed until');
        expect(await board()).not.toContain(`Snooze reconnect suggestion for ${snooze.name}`);
        const neverCommand = answer(never.id, 'never');
        expect((await post(neverCommand)).status).toBe(200);
        expect((await post(neverCommand)).status).toBe(200);
        expect(await board()).toContain('Excluded from future suggestions');

        const canonical = await persisted();
        expect(canonical.never).toEqual([never.id]);
        expect(
          canonical.batch?.suggestions.map(({ status, version, snoozedUntil }) => ({
            status,
            version,
            snoozedUntil,
          })),
        ).toEqual([
          { status: 'accepted', version: 1, snoozedUntil: null },
          { status: 'snoozed', version: 1, snoozedUntil: wake },
          { status: 'never', version: 1, snoozedUntil: null },
        ]);
        const reopened = await fixture.reopen((repository) => repository.readWeekly(new Date()));
        expect(reopened.week).toBe(week);
        expect(reopened.suggestions).toMatchObject([
          {
            personId: accept.id,
            elapsedDays: 60,
            reconnectEveryDays: 30,
            status: 'accepted',
            actionable: false,
          },
          { personId: snooze.id, status: 'snoozed', snoozedUntil: wake, actionable: false },
          { personId: never.id, status: 'never', actionable: false },
        ]);
        expect(
          await fixture.reopen((repository) => repository.updateWeekly(acceptCommand, new Date())),
        ).toEqual({ ok: true, view: reopened });
        expect(await activity()).toEqual(before);
        vi.setSystemTime(sunday + day);
        expect(await board()).toContain(`Snooze reconnect suggestion for ${snooze.name}`);
        await fixture.updateEmails(snooze.id, []);
        expect(await board()).not.toContain(snooze.name);
        expect((await post({ ...snoozeCommand, decision: 'accepted', version: 1 })).status).toBe(
          409,
        );
        expect((await post({ kind: 'consent', enabled: false, version: 1 })).status).toBe(200);
        expect(await board()).toContain('Turn on weekly suggestions');
        expect(
          await fixture.reopen((repository) => repository.readWeekly(new Date())),
        ).toMatchObject({
          enabled: false,
          week: null,
          suggestions: [],
        });
        expect((await post(acceptCommand)).status).toBe(409);
        expect((await persisted()).never).toEqual([never.id]);
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        resetConfigForTest();
        session.mockReset();
        await fixture.dispose();
      }
    },
    60_000,
  );
}
