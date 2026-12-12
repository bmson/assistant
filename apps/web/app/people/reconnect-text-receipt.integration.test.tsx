import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { buildReconnectBatch } from '@assistant/persistence';
import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { POST } from '@/app/api/people/reconnect-text-receipt/route';
import { getRelationshipCadence } from '@/lib/server';
import { proxy } from '@/proxy';
import { cadenceFixtureMailbox as mailbox } from '../../../../packages/tools/test-fixtures/c8-relationship-cadence.js';
import { createWeeklyReconnectFixture } from '../../../../packages/tools/test-fixtures/d10-weekly-reconnect.js';
import PersonPage from './[id]/page';
import PeoplePage from './page';

const session = vi.hoisted(() => vi.fn());
vi.mock('@/auth', () => ({ isAuthed: session, requireOwner: session }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const origin = 'http://localhost:3000';
const endpoint = '/api/people/reconnect-text-receipt';
const sunday = Date.parse('2026-12-06T18:00:00Z');
const day = 86_400_000;
const sender = '+12025550110';

// The web's relationship cadence reads Firestore only (PostgreSQL retirement 2b).
// The PostgreSQL branches left in this file go in stage 4.
const drivers: readonly ('postgres' | 'firestore')[] = ['firestore'];
for (const driver of drivers) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `saves, reopens and withdraws synthetic text receipts in People on ${driver}`,
    async () => {
      const fixture = await createWeeklyReconnectFixture(driver);
      const [person, shared, third, fourth, unknown] = fixture.people;
      if (!person || !shared || !third || !fourth || !unknown)
        throw new Error('Missing fictional People');

      const post = (body: Record<string, unknown>, source = origin) =>
        POST(
          new Request(origin + endpoint, {
            method: 'POST',
            headers: { origin: source, 'content-type': 'application/json' },
            body: JSON.stringify({ personId: person.id, ...body }),
          }),
        );
      const detail = async (personId = person.id) =>
        renderToStaticMarkup(await PersonPage({ params: Promise.resolve({ id: personId }) }));
      const board = async () =>
        renderToStaticMarkup(await PeoplePage({ searchParams: Promise.resolve({}) }));
      const setting = async () =>
        (await (await getRelationshipCadence()).getPersonSettings(person.id, new Date()))
          ?.textReceipt;
      const receiptCommand = (action: string, choice: { receiptId: string; token: string }) => ({
        action,
        receiptId: choice.receiptId,
        token: choice.token,
      });

      try {
        for (const [key, value] of Object.entries({
          PERSISTENCE_DRIVER: driver,
          AUTH_URL: origin,
          AUTH_SECRET: 'fictional-c8-test-only-signing-key',
          WEB_APP_PREVIEW_ENABLED: 'true',
          OWNER_EMAIL: 'owner@example.test',
          ASSISTANT_MODULES: 'google',
          EMAIL_INGEST_MODE: 'direct',
          ASSISTANT_WORKSPACE_ID: fixture.installationId,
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
                FIRESTORE_AGENT_ID: fixture.agentId,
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
        vi.setSystemTime(sunday);
        await fixture.write({ timezone: 'UTC', weeklyReconnect: null });
        const through = await proxy(new NextRequest(origin + endpoint, { method: 'POST' }));
        expect(through.headers.get('x-middleware-next')).toBe('1');
        expect(
          (await post({ action: 'withdraw', revision: 0 }, 'https://example.test')).status,
        ).toBe(403);
        expect(await detail(unknown.id)).toContain('No synthetic receipt matches');
        expect((await setting())?.choices).toEqual([]);

        const target = await fixture.contact(person.id);
        if (!target) throw new Error('Missing fictional People target');
        const operationId = randomUUID();
        const b4 = await fixture.importField({
          kind: 'phone',
          contactId: person.id,
          operationId,
          selection: { value: sender, expectedContactRevision: target.identityRevision },
        });
        expect(b4).toMatchObject({ outcome: 'saved', value: sender });
        expect(await detail()).toContain('Select one synthetic inbound text receipt');
        const initial = await setting();
        const [first, second] = initial?.choices ?? [];
        if (!first || !second) throw new Error('Synthetic receipt choices unavailable');
        expect(first).toMatchObject({
          source: 'Synthetic inbound text',
          name: person.name,
          sender,
          occurredAt: '2026-10-13T12:00:00.000Z',
        });
        expect(first).not.toHaveProperty('candidate');

        await fixture.renamePerson(shared.id, person.name);
        await fixture.setPhones(shared.id, ['0012025550110']);
        expect((await setting())?.choices).toEqual([]);
        expect((await post(receiptCommand('confirm', first))).status).toBe(409);
        await fixture.setPhones(shared.id, []);
        await fixture.renamePerson(shared.id, shared.name);

        expect((await post(receiptCommand('refuse', first))).status).toBe(200);
        const refused = (await setting())?.choices[0];
        if (!refused) throw new Error('Missing refused receipt');
        expect(refused.excluded).toBe('refused');
        expect((await post(receiptCommand('confirm', refused))).status).toBe(409);
        expect((await post(receiptCommand('undo-refusal', refused))).status).toBe(200);
        expect((await setting())?.confirmed).toBeNull();
        const [fresh, competing] = (await setting())?.choices ?? [];
        if (!fresh || !competing) throw new Error('Missing competing receipt choices');
        const saved = await post(receiptCommand('confirm', fresh));
        expect(saved.status).toBe(200);
        expect(await saved.json()).toMatchObject({
          saved: true,
          view: { confirmed: { occurredAt: fresh.occurredAt, active: true } },
        });
        expect((await post(receiptCommand('confirm', competing))).status).toBe(409);
        const reopened = await setting();
        expect(reopened?.confirmed?.occurredAt).toBe(fresh.occurredAt);
        expect(await detail()).toContain('Last text you confirmed');
        expect(await detail()).toContain('October 13, 2026');
        const duplicate = reopened?.choices[0];
        if (!duplicate) throw new Error('Missing duplicate review');
        expect((await post(receiptCommand('confirm', duplicate))).status).toBe(200);
        expect((await setting())?.revision).toBe(reopened?.revision);

        const repo = await getRelationshipCadence();
        for (const [i, who] of [person, shared, third, fourth].entries()) {
          expect(
            await repo.savePreference(
              who.id,
              {
                mailbox,
                sender: who.emails[0] as string,
                closenessTier: 'close',
                reconnectEveryDays: 30,
              },
              null,
            ),
          ).toBe(true);
          await fixture.admitMail(who, new Date(sunday - (i === 0 ? 72 : 51 - i) * day));
        }
        const cadence = await repo.read(new Date());
        expect(
          cadence.people.find(({ personId }) => personId === person.id)?.lastObservedContact,
        ).toMatchObject({ sourceKind: 'message', occurredAt: fresh.occurredAt });
        const state = {
          ...(await fixture.persisted()),
          enabledSince: new Date(sunday - day).toISOString(),
        };
        const batch = buildReconnectBatch(state, cadence, 'fictional-weekly-occurrence');
        expect(batch.suggestions).toHaveLength(3);
        await fixture.write({ weeklyReconnect: { ...state, batch } });
        expect(await board()).toContain('Last text you confirmed was 54 days ago');
        expect(await board()).not.toContain(sender);

        vi.stubEnv('WEB_APP_PREVIEW_ENABLED', 'false');
        resetConfigForTest();
        expect(await detail()).toContain('Personal text history is unavailable');
        expect(await board()).not.toContain('Last text you confirmed was');
        const readOffline = await (await getRelationshipCadence()).read(new Date());
        expect(
          readOffline.people.find(({ personId }) => personId === person.id)?.lastObservedContact
            ?.sourceKind,
        ).toBe('email');
        const offline = await setting();
        expect(offline?.confirmed?.active).toBe(false);
        expect((await post({ action: 'withdraw', revision: offline?.revision })).status).toBe(200);
        expect((await setting())?.confirmed).toBeNull();
        expect(
          await fixture.importField({ kind: 'phone', contactId: person.id, operationId }),
        ).toEqual(b4);
        vi.stubEnv('WEB_APP_PREVIEW_ENABLED', 'true');
        resetConfigForTest();
        const withdrawn = (await setting())?.choices[0];
        if (!withdrawn) throw new Error('Missing withdrawn receipt');
        expect(withdrawn.excluded).toBe('withdrawn');
        expect((await post(receiptCommand('confirm', withdrawn))).status).toBe(409);

        // The ordinary source works with the rehearsal switched off.
        vi.stubEnv('WEB_APP_PREVIEW_ENABLED', 'false');
        resetConfigForTest();
        await fixture.renamePerson(shared.id, person.name);
        const other = await fixture.contact(shared.id);
        if (!other) throw new Error('Missing namesake');
        const otherNumber = '+12025550111';
        expect(
          await fixture.importField({
            kind: 'phone',
            contactId: shared.id,
            operationId: randomUUID(),
            selection: { value: otherNumber, expectedContactRevision: other.identityRevision },
          }),
        ).toMatchObject({ outcome: 'saved' });
        expect(await detail()).toContain('Record a direct text exchange');
        expect(await detail()).toContain(sender);
        expect(await detail()).not.toContain(otherNumber);
        expect(await detail(shared.id)).toContain(otherNumber);
        expect(await detail(unknown.id)).not.toContain('Record a direct text exchange');
        const ready = await setting();
        const number = ready?.report?.numbers[0];
        if (!number) throw new Error('Confirmed number is missing');
        const report = {
          action: 'report',
          revision: ready.revision,
          binding: number.binding,
          timeZone: 'UTC',
          localTime: '2026-10-10T11:30',
        };
        expect((await post({ ...report, personId: shared.id })).status).toBe(409);
        expect((await post({ ...report, timeZone: 'America/Los_Angeles' })).status).toBe(409);
        expect((await post({ ...report, localTime: '2026-12-07T12:00' })).status).toBe(409);
        await fixture.setPhones(shared.id, [otherNumber, '0012025550110']);
        expect((await post(report)).status).toBe(409);
        await fixture.setPhones(shared.id, [otherNumber]);

        const result = await post(report);
        expect(result.status).toBe(200);
        const body = await result.json();
        const occurredAt = '2026-10-10T11:30:00.000Z';
        expect(body).toMatchObject({
          saved: true,
          view: { confirmed: { occurredAt, ownerReported: true, active: true } },
        });
        expect((await post(report)).status).toBe(409);
        expect(await detail()).toContain('Text exchange you reported');
        expect(await detail()).toContain('Personal text history is unavailable');
        expect(await detail(shared.id)).not.toContain('Text exchange you reported');

        const recorded = await (await getRelationshipCadence()).read(new Date());
        expect(recorded.coverage.message).toBe('outside_permission');
        expect(
          recorded.people.find(({ personId }) => personId === person.id)?.lastObservedContact,
        ).toMatchObject({ occurredAt, ownerReported: true, sourceKind: 'message' });
        expect(
          recorded.people.find(({ personId }) => personId === shared.id)?.lastObservedContact
            ?.sourceKind,
        ).toBe('email');
        const ownerBatch = buildReconnectBatch(state, recorded, 'owner-reported-text-occurrence');
        expect(ownerBatch.suggestions).toHaveLength(3);
        expect(ownerBatch.suggestions[0]).toMatchObject({
          personId: person.id,
          ownerReported: true,
          occurredAt,
        });
        await fixture.write({ weeklyReconnect: { ...state, batch: ownerBatch } });
        expect(
          (await fixture.reopen((repository) => repository.readWeekly(new Date()))).suggestions[0],
        ).toMatchObject({ personId: person.id, ownerReported: true });
        expect(await board()).toContain('You reported a direct text exchange 57 days ago');

        await fixture.setPhones(shared.id, [otherNumber, sender]);
        expect((await setting())?.confirmed?.active).toBe(false);
        expect(await detail(shared.id)).not.toContain('Text exchange you reported');
        await fixture.setPhones(shared.id, [otherNumber]);
        expect((await setting())?.confirmed?.active).toBe(true);

        await fixture.setPhones(person.id, ['+12025550113']);
        expect((await setting())?.confirmed?.active).toBe(false);
        expect(await board()).not.toContain('You reported a direct text exchange 57 days ago');

        await fixture.setPhones(person.id, []);
        expect((await setting())?.confirmed?.active).toBe(false);
        expect(await board()).not.toContain('You reported a direct text exchange 57 days ago');
        expect((await post({ action: 'withdraw', revision: body.view.revision })).status).toBe(200);
        await fixture.setPhones(person.id, [sender]);
        const after = await setting();
        expect(after?.confirmed).toBeNull();
        expect((await post({ ...report, revision: after?.revision })).status).toBe(409);
        expect(
          await fixture.importField({ kind: 'phone', contactId: person.id, operationId }),
        ).toEqual(b4);
        expect(await detail()).toContain('Observed email');
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        resetConfigForTest();
        await fixture.dispose();
      }
    },
    30_000,
  );
}
