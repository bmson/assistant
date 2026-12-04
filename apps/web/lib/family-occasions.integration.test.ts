import { createHash, randomUUID } from 'node:crypto';
import type { FamilyOccasionReview } from '@assistant/application/profile';
import {
  createInstallationStore,
  FirestoreBriefingRepository,
  FirestoreOccasionToolRepository,
  FirestoreProfilePeopleReadRepository,
} from '@assistant/firestore';
import { NextRequest } from 'next/server';
import { expect, it, vi } from 'vitest';
import {
  briefingLifeContext,
  createPostgresFamilyOccasionFixture,
  createPostgresFamilyOccasionWriter,
  createPostgresProfilePeopleReadRepository,
} from '../../../packages/tools/test-fixtures/c5-family-occasion.js';
import { POST } from '../app/api/people/family-occasions/route.js';
import { proxy } from '../proxy.js';

const context = vi.hoisted(() => ({
  owner: vi.fn(),
  config: vi.fn(),
  db: vi.fn(),
  store: vi.fn(),
  assertOwner: vi.fn(),
  calendar: vi.fn(),
  phone: vi.fn(),
}));
vi.mock('@/auth', () => ({ isAuthed: context.owner }));
vi.mock('@assistant/config', async (load) => ({
  ...(await load<typeof import('@assistant/config')>()),
  loadConfig: context.config,
  validateAgentPersistenceConfig: () => [],
}));
vi.mock('@/lib/server', () => ({
  getDb: context.db,
  getFirestoreInstallationStore: context.store,
  assertPostgresInstallationOwner: context.assertOwner,
  getFamilyOccasionCalendarClaims: context.calendar,
  getPhoneCalendarPorts: context.phone,
  createPostgresFamilyOccasionWriter,
  createPostgresProfilePeopleReadRepository,
}));

const origin = 'http://localhost';
const endpoint = '/api/people/family-occasions';
const now = new Date('2026-09-10T12:00:00Z');
const host = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const vcard = [
  'BEGIN:VCARD',
  'VERSION:3.0',
  'FN:Avery Quinn',
  'item1.EMAIL;TYPE=INTERNET:child@example.invalid',
  'BDAY:2009-09-12',
  'END:VCARD',
].join('\r\n');

function post(body: unknown, source = origin) {
  return POST(
    new Request(origin + endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: source },
      body: JSON.stringify(body),
    }),
  );
}

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !/^(localhost|127\.0\.0\.1):\d+$/.test(host))(
    `reviews, explicitly confirms, reloads and feeds the briefing on ${driver}`,
    async () => {
      const pg = driver === 'postgres' ? await createPostgresFamilyOccasionFixture() : null;
      const store = pg
        ? null
        : createInstallationStore({
            projectId: 'demo-assistant-test',
            installationId: `c5-${randomUUID()}`,
          });
      const agentId = pg?.agentId ?? randomUUID();
      const [ownerId, daughterId, cousinId] = [randomUUID(), randomUUID(), randomUUID()];
      const people = [
        {
          id: ownerId,
          name: 'Synthetic Owner',
          trust: 'owner',
          relationship: '',
          emails: [],
          aliases: [],
        },
        {
          id: daughterId,
          name: 'Avery Quinn',
          trust: 'known',
          relationship: 'daughter',
          emails: ['child@example.invalid'],
          aliases: ['Avery Junior'],
        },
        {
          id: cousinId,
          name: 'Avery Quinn',
          trust: 'known',
          relationship: 'cousin',
          emails: [],
          aliases: [],
        },
      ];
      const facts = [
        [daughterId, 'Birthday for Avery Junior: September 12, 2009.', false],
        [daughterId, 'Avery Quinn was born on 2009-09-28.', true],
        [cousinId, 'Avery Quinn is deceased.', false],
      ] as const;
      const baseOccasion = {
        contactId: daughterId,
        agentId,
        kind: 'birthday' as const,
        month: 9,
        notes: '',
        label: '',
        leadDays: 7,
        year: null,
        recurrence: 'annual' as const,
        source: 'synthetic-legacy',
        originTrust: 'assistant',
        quarantined: false,
        ownerConfirmed: false,
      };
      const legacy = [12, 14, 28].map((day) => ({
        ...baseOccasion,
        day,
        id: randomUUID(),
        quarantined: day === 28,
        createdAt: now,
        updatedAt: now,
      }));
      const named = {
        ...baseOccasion,
        id: randomUUID(),
        contactId: ownerId,
        kind: 'anniversary' as const,
        day: 25,
        label: 'Studio opening',
        ownerConfirmed: true,
        createdAt: now,
        updatedAt: now,
      };
      const formerFamilyDate = {
        ...named,
        id: randomUUID(),
        day: 11,
        label: '',
        ownerConfirmed: false,
      };
      try {
        await pg?.seed(people, [...legacy, named, formerFamilyDate]);
        if (store) {
          await store.doc('agents', agentId).set({ id: agentId });
          await Promise.all(
            people.map((person) =>
              store.doc('contacts', person.id).set({
                ...person,
                phones: [],
                notes: '',
                createdAt: now,
                updatedAt: now,
              }),
            ),
          );
          await Promise.all(
            [...legacy, named, formerFamilyDate].map((row) =>
              store.doc('occasions', row.id).set(row),
            ),
          );
        }
        for (const [subjectContactId, content, quarantined] of facts) {
          const row = {
            id: randomUUID(),
            agentId,
            subjectContactId,
            content,
            quarantined,
            kind: 'fact',
            category: 'knowledge',
            ownerConfirmed: !quarantined,
            originTrust: quarantined ? 'unknown' : 'owner',
            createdAt: now,
            expiresAt: null,
            contentHash: createHash('sha256').update(content).digest('hex'),
            confidence: '1',
            importance: 1,
            pinned: false,
          };
          await pg?.seedFact(row);
          if (store) await store.doc('memories', row.id).set(row);
        }

        context.config.mockReturnValue({
          PERSISTENCE_DRIVER: driver,
          FIRESTORE_AGENT_ID: agentId,
          AUTH_URL: origin,
          ASSISTANT_MODULES: 'minimal',
          GOOGLE_OAUTH_CLIENT_ID: '',
          GOOGLE_OAUTH_CLIENT_SECRET: '',
          BOT_GOOGLE_REFRESH_TOKEN: '',
          ASSISTANT_EMAIL: 'assistant@example.invalid',
        });
        context.owner.mockResolvedValue({});
        context.db.mockImplementation(() => {
          if (!pg) throw new Error('Firestore route reached PostgreSQL');
          return pg.db;
        });
        context.store.mockReturnValue(store);
        context.assertOwner.mockResolvedValue(agentId);
        context.calendar.mockClear();
        context.phone.mockClear();
        context.calendar.mockResolvedValue({ events: [], status: 'unavailable' });
        context.phone.mockResolvedValue({
          agentId,
          cache: {
            cacheGet: async () => ({
              result: {
                events: [
                  {
                    summary: 'Avery Quinn’s Birthday',
                    calendarId: 'phone-shared',
                    start: '2025-09-17',
                  },
                  { summary: 'Anniversary Lunch', calendarId: 'phone-owner', start: '2025-09-18' },
                ],
              },
            }),
          },
        });

        const readBrief = async () => {
          const inputs = pg
            ? { occasions: await pg.briefingOccasions() }
            : await new FirestoreBriefingRepository(store as NonNullable<typeof store>).inputs(
                agentId,
                {
                  now,
                  since: new Date('2026-09-09T12:00:00Z'),
                  attentionLimit: 1,
                  pendingLimit: 1,
                  goalLimit: 1,
                  watchLimit: 1,
                },
              );
          return briefingLifeContext(inputs, now, 'UTC').occasions;
        };
        const review = async (): Promise<FamilyOccasionReview> => {
          const response = await post({ action: 'review', vcard });
          expect(response.status, await response.clone().text()).toBe(200);
          return (await response.json()).review;
        };
        const confirm = (row: FamilyOccasionReview['rows'][number], day: number) =>
          post({
            action: 'confirm',
            contactId: row.person.id,
            kind: row.kind,
            month: '9',
            day: String(day),
            expected: row.expected,
            deceased: row.deceased,
          });

        context.owner.mockResolvedValueOnce(null);
        expect((await post({ action: 'review', includeCalendar: true })).status).toBe(401);
        expect(context.calendar).not.toHaveBeenCalled();
        expect((await post({ action: 'review' }, 'https://another.example')).status).toBe(403);
        if (store) {
          expect(proxy(new NextRequest(origin + endpoint, { method: 'POST' })).status).toBe(200);
          expect(proxy(new NextRequest(origin + endpoint)).status).toBe(405);
        }
        const proposed = await review();
        expect(await readBrief()).toEqual([]);
        const daughter = proposed.rows.find(({ person }) => person.id === daughterId);
        const cousin = proposed.rows.find(({ person }) => person.id === cousinId);
        const anniversary = proposed.rows.find(({ person }) => person.id === ownerId);
        if (!daughter || !cousin || !anniversary) throw new Error('Synthetic roster is incomplete');
        expect(daughter.candidates).toEqual([
          { month: 9, day: 12, sources: ['People', 'Memory', 'Contacts'], details: [] },
          { month: 9, day: 14, sources: ['People'], details: [] },
        ]);
        expect(cousin.deceased).toBe(true);
        expect(cousin.candidates).toEqual([]);
        expect(proposed.unresolved).toEqual([]);
        expect(anniversary.candidates).toEqual([
          { month: 9, day: 11, sources: ['People'], details: [] },
        ]);
        expect((await confirm(anniversary, named.day)).status).toBe(409);
        expect(context.calendar).not.toHaveBeenCalled();
        const unavailable = await post({ action: 'review', vcard, includeCalendar: true });
        expect(await unavailable.json()).toMatchObject({
          review: proposed,
          calendar: 'unavailable',
        });
        expect(context.calendar).toHaveBeenCalledExactlyOnceWith(agentId);
        expect(context.phone).not.toHaveBeenCalled();

        const accepted = await confirm(daughter, 12);
        expect(accepted.status, await accepted.clone().text()).toBe(200);
        const receipt = await accepted.json();
        expect(receipt).toMatchObject({ id: legacy[0]?.id, month: 9, day: 12, deceased: false });
        expect(await (await confirm(daughter, 12)).json()).toEqual(receipt);
        expect((await confirm(daughter, 14)).status).toBe(409);
        expect((await confirm(cousin, 15)).status).toBe(200);
        expect((await confirm(anniversary, 13)).status).toBe(200);
        const read = pg
          ? createPostgresProfilePeopleReadRepository(pg.db, agentId)
          : new FirestoreProfilePeopleReadRepository(store as NonNullable<typeof store>, agentId);
        const ownerOccasions = await read.listOccasions(ownerId);
        expect(ownerOccasions).toHaveLength(2);
        expect(ownerOccasions).toContainEqual(
          expect.objectContaining({
            id: named.id,
            day: named.day,
            label: named.label,
            ownerConfirmed: true,
          }),
        );
        expect(ownerOccasions).not.toContainEqual(
          expect.objectContaining({ id: formerFamilyDate.id }),
        );

        if (pg)
          expect(
            await pg.saveOccasion({ ...baseOccasion, day: 14, source: 'occasions.save' }),
          ).toMatchObject({ saved: false, occasion: { id: receipt.id, day: 12 } });
        if (store)
          expect(
            await new FirestoreOccasionToolRepository(store, agentId).save({
              subject: 'Avery Junior',
              ...baseOccasion,
              day: 14,
              source: 'occasions.save',
            }),
          ).toEqual({ saved: false });
        const reloaded = await review();
        expect(
          reloaded.rows.map(({ person, saved, alreadyConfirmed, deceased }) => [
            person.id,
            saved.map(({ day, confirmed }) => [day, confirmed]),
            alreadyConfirmed,
            deceased,
          ]),
        ).toEqual(
          expect.arrayContaining([
            [daughterId, [[12, true]], true, false],
            [cousinId, [[15, true]], true, true],
            [ownerId, [[13, true]], true, false],
          ]),
        );
        expect((await readBrief()).map(({ title }) => title)).toEqual([
          'Avery Quinn — birthday',
          'Synthetic Owner — anniversary',
        ]);
        const shipping = reloaded.rows.find(({ person }) => person.id === daughterId)?.shipping;
        expect(shipping).toMatchObject({ occasionId: receipt.id, leadDays: null });
        expect(
          reloaded.rows.find(({ person }) => person.id === cousinId)?.shipping,
        ).toBeUndefined();
        const saveLead = (shippingLeadDays: number | null, expected = shipping?.expected) =>
          post({
            action: 'shipping-lead',
            contactId: daughterId,
            occasionId: receipt.id,
            expected,
            shippingLeadDays,
          });
        expect((await saveLead(0)).status).toBe(400);
        const shipResponse = await saveLead(14);
        expect(shipResponse.status, await shipResponse.clone().text()).toBe(200);
        const shipReceipt = await shipResponse.json();
        expect(shipReceipt).toMatchObject({ id: receipt.id, shippingLeadDays: 14 });
        const fresh = await review();
        expect(fresh.rows.find(({ person }) => person.id === daughterId)?.shipping).toEqual({
          occasionId: receipt.id,
          leadDays: 14,
          expected: shipReceipt.expected,
        });
        expect((await saveLead(10)).status).toBe(409);
        expect((await saveLead(null, shipReceipt.expected)).status).toBe(200);
        expect(
          (await review()).rows.find(({ person }) => person.id === daughterId)?.shipping,
        ).toMatchObject({ occasionId: receipt.id, leadDays: null });
        console.log(
          'D6_SHIPPING_READBACK',
          JSON.stringify({ driver, id: receipt.id, saved: 14, cleared: null }),
        );
        console.log(
          `C5_EVIDENCE ${JSON.stringify({
            driver,
            seed: 'synthetic',
            receipt,
            birthdays: 2,
            anniversaries: 1,
            briefing: ['daughter:birthday', 'owner:anniversary'],
            staleConfirmStatus: 409,
            sameDateNamedConflict: 409,
            namedAnniversaryPreserved: named.id,
          })}`,
        );
      } finally {
        if (store) {
          await store.db.recursiveDelete(store.root);
          await store.db.terminate();
        }
        await pg?.dispose([ownerId, daughterId, cousinId]);
      }
    },
    45_000,
  );
}
