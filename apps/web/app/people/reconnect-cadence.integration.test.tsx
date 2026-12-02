import { resetConfigForTest } from '@assistant/config';
import type { RelationshipCadencePreference } from '@assistant/persistence/relationship-cadence';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { POST } from '@/app/api/people/reconnect-cadence/route';
import { getRelationshipCadence } from '@/lib/server';
import { proxy } from '@/proxy';
import {
  createCadenceFixture,
  cadenceFixtureMailbox as mailbox,
} from '../../../../packages/tools/test-fixtures/c8-relationship-cadence.js';
import PersonPage from './[id]/page';
import PeoplePage from './page';

const session = vi.hoisted(() => vi.fn());
vi.mock('@/auth', () => ({ isAuthed: session, requireOwner: session }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const origin = 'http://localhost:3000';
const endpoint = '/api/people/reconnect-cadence';
const host = process.env.FIRESTORE_EMULATOR_HOST ?? '';

function post(personId: string, choice: unknown, expected: unknown, source = origin) {
  return POST(
    new Request(origin + endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: source },
      body: JSON.stringify({ personId, choice, expected }),
    }),
  );
}

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !/^(localhost|127\.0\.0\.1):\d+$/.test(host))(
    `saves via People and renders the bounded mail-only preview on ${driver}`,
    async () => {
      const fixture = await createCadenceFixture(driver);
      const { now, people, installationId, agentId, admitMail } = fixture;
      const day = (daysAgo: number) => new Date(now.getTime() - daysAgo * 86_400_000);
      const [avery, casey, ellis, jules, robin] = people as [
        (typeof people)[number],
        (typeof people)[number],
        (typeof people)[number],
        (typeof people)[number],
        (typeof people)[number],
      ];
      const choice = (person: (typeof people)[number]): RelationshipCadencePreference => ({
        mailbox,
        sender: person.emails[0] as string,
        closenessTier: 'close',
        reconnectEveryDays: 30,
      });
      const read = async () => (await getRelationshipCadence()).read(now);
      const markup = async () =>
        renderToStaticMarkup(await PeoplePage({ searchParams: Promise.resolve({}) }));
      const preview = async () =>
        (await markup()).split('This week’s reconnects')[1]?.split('</section>')[0];
      try {
        vi.stubEnv('PERSISTENCE_DRIVER', driver);
        vi.stubEnv('AUTH_URL', origin);
        vi.stubEnv('OWNER_EMAIL', 'owner@example.test');
        vi.stubEnv('ASSISTANT_MODULES', 'google');
        vi.stubEnv('EMAIL_INGEST_MODE', 'direct');
        vi.stubEnv('ASSISTANT_WORKSPACE_ID', installationId);
        vi.stubEnv('QUEUE_DRIVER', 'local');
        vi.stubEnv('CANARY_ENABLED', 'false');
        vi.stubEnv('LOCATION_PING_SECRET', '');
        vi.stubEnv('ASSISTANT_RELEASE_WRITES_PAUSED', 'false');
        vi.stubEnv('POSTGRES_SOURCE_WRITES_FENCED', 'false');
        if (driver === 'firestore') {
          vi.stubEnv('GCP_PROJECT', 'demo-assistant-test');
          vi.stubEnv('FIRESTORE_DATABASE_ID', '(default)');
          vi.stubEnv('FIRESTORE_AGENT_ID', agentId);
          vi.stubEnv(
            'FIRESTORE_EMBEDDING_SPACE',
            '{"provider":"vertex","model":"example-embedding","dimensions":768,"revision":"fixture-v1"}',
          );
          vi.stubEnv('LLM_PROVIDER', 'vertex');
          vi.stubEnv('VERTEX_PROJECT', 'demo-assistant-test');
          vi.stubEnv('VERTEX_LOCATION', 'us-central1');
        }
        resetConfigForTest();
        session.mockResolvedValue({ user: { email: 'owner@example.test' } });

        const proxyResponse = await proxy(new NextRequest(origin + endpoint, { method: 'POST' }));
        expect(proxyResponse.headers.get('x-middleware-next')).toBe('1');
        expect(
          (await post(avery.id, choice(avery), null, 'http://other.example.test')).status,
        ).toBe(403);
        session.mockResolvedValueOnce(null);
        expect((await post(avery.id, choice(avery), null)).status).toBe(401);
        expect(
          (await post(avery.id, { ...choice(avery), mailbox: 'other@example.test' }, null)).status,
        ).toBe(409);

        expect((await read()).people).toEqual([]);
        for (const person of people)
          expect((await post(person.id, choice(person), null)).status).toBe(200);
        const detail = renderToStaticMarkup(
          await PersonPage({ params: Promise.resolve({ id: avery.id }) }),
        );
        expect(detail).toContain('Reconnect cadence');
        expect(detail).toContain('value="close" selected=""');
        expect(detail).toContain('value="30"');
        expect(detail).toContain(avery.emails[0]);
        expect(await preview()).toContain('no grounded suggestion');
        await fixture.saveUndatedExperience(robin.id, day(85));

        const averyMail = await admitMail(avery, day(60));
        await admitMail(casey, day(50));
        await admitMail(ellis, day(40));
        await admitMail(jules, day(35));
        await admitMail(robin, null);
        await admitMail(avery, day(1), { ingestMode: 'forwarded' });
        await admitMail(casey, day(1), { mailbox: 'other@example.test' });
        await admitMail(ellis, day(1), { pipelineStage: 'score_prepared' });
        await admitMail(jules, day(1), { classificationStatus: 'unknown' });
        await admitMail(robin, day(6), { category: 'bulk' });

        let listing = await preview();
        expect(listing).toContain(avery.name);
        expect(listing).toContain(casey.name);
        expect(listing).toContain(ellis.name);
        expect(listing).not.toContain(jules.name);
        expect(listing).not.toContain(robin.name);
        expect(listing).not.toContain('Fixture subject');
        expect(listing).not.toContain('@example.test');
        expect(listing?.match(/Your reconnect interval is 30 days/g)).toHaveLength(3);
        const observed = await read();
        expect(observed.coverage).toEqual({
          email: 'observed_only',
          calendar: 'outside_permission',
          message: 'outside_permission',
        });
        expect(
          observed.people.find(({ personId }) => personId === avery.id)?.lastObservedContact,
        ).toEqual({ sourceKind: 'email', sourceRef: averyMail, occurredAt: day(60).toISOString() });
        expect(observed.people.find(({ personId }) => personId === robin.id)).toMatchObject({
          lastObservedContact: null,
          evidence: 'unknown',
        });

        await admitMail(avery, day(1));
        listing = await preview();
        expect(listing).not.toContain(avery.name);
        expect(listing).toContain(jules.name);
        await fixture.updateEmails(robin.id, [...robin.emails, ...casey.emails]);
        expect(await preview()).not.toContain(casey.name);

        expect((await post(ellis.id, null, choice(ellis))).status).toBe(200);
        expect(
          (await post(ellis.id, { ...choice(ellis), reconnectEveryDays: 5 }, choice(ellis))).status,
        ).toBe(409);
        expect(await preview()).not.toContain(ellis.name);
        vi.stubEnv('EMAIL_INGEST_MODE', 'forwarded');
        resetConfigForTest();
        expect((await read()).coverage.email).toBe('outside_permission');
        expect(await preview()).toContain('no grounded suggestion');
      } finally {
        vi.unstubAllEnvs();
        resetConfigForTest();
        session.mockReset();
        await fixture.dispose();
      }
    },
    30_000,
  );
}
