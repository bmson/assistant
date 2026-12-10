import { randomUUID } from 'node:crypto';
import { resetConfigForTest } from '@assistant/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/mobile/v1/today/route';
import { getDb, getFirestoreInstallationStore, getPhoneCalendarPorts } from './server';

const calendar = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('@/auth', () => ({ isAuthed: async () => false }));
vi.mock('@/lib/server', async (original) => {
  const server = await original<typeof import('@/lib/server')>();
  return {
    ...server,
    getTodayPorts: async (ownerId: string) => ({
      ...(await server.getTodayPorts(ownerId)),
      googleCalendar: (window: unknown) => calendar.read(ownerId, window),
    }),
  };
});

const zone = 'America/Los_Angeles';
const start = '2026-03-08T08:00:00.000Z';
const end = '2026-03-09T07:00:00.000Z';
const token = 'synthetic-today-bearer';

describe.each(['postgres', 'firestore'] as const)('signed-in Today on %s', (driver) => {
  const enabled =
    driver === 'postgres'
      ? !!process.env.ASSISTANT_TEST_TARGET_TOKEN
      : /^(?:127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetConfigForTest();
  });

  it.skipIf(!enabled)(
    'reopens across owner-local midnight, preserves partial data and clears withdrawn sources',
    async () => {
      const fixtureOwner = randomUUID();
      for (const [key, value] of Object.entries({
        MOBILE_API_TOKEN: token,
        PERSISTENCE_DRIVER: driver,
        FIRESTORE_AGENT_ID: fixtureOwner,
        GCP_PROJECT: 'demo-assistant-test',
        ASSISTANT_WORKSPACE_ID: `e7-today-${fixtureOwner}`,
        FIRESTORE_DATABASE_ID: '(default)',
        FIRESTORE_EMBEDDING_SPACE:
          '{"provider":"openai","model":"text-embedding-3-small","dimensions":1536,"revision":"1"}',
        QUEUE_DRIVER: 'local',
        CANARY_ENABLED: 'false',
        RESTORE_REHEARSAL: 'false',
      }))
        vi.stubEnv(key, value);
      resetConfigForTest();

      const {
        agents,
        assertPostgresInstallationOwner,
        commitments,
        contacts,
        conversations,
        occasions,
      } = await import('@assistant/db');
      const { eq } = await import('drizzle-orm');
      const db = driver === 'postgres' ? getDb() : null;
      const store = driver === 'firestore' ? getFirestoreInstallationStore() : null;
      const ownerId = db ? await assertPostgresInstallationOwner(db) : fixtureOwner;
      const previousZone = db
        ? (
            await db
              .select({ timezone: agents.timezone })
              .from(agents)
              .where(eq(agents.id, ownerId))
          )[0]?.timezone
        : undefined;
      const person = { id: randomUUID(), name: 'Alex Rivera', trust: 'known' };
      const hidden = { id: randomUUID(), name: 'Synthetic contact', trust: 'known' };
      const conversation = { id: randomUUID(), agentId: ownerId, channel: 'chat', metadata: {} };
      const open = {
        agentId: ownerId,
        conversationId: conversation.id,
        kind: 'promise',
        status: 'open',
        title: 'Return the library guide',
        nextAction: '',
        snoozedUntil: null,
        resolvedAt: null,
      };
      const itms = [
        { dueAt: new Date(start), title: 'At opening midnight' },
        { dueAt: new Date(end), title: 'At following midnight' },
        { dueAt: null, title: 'Undated' },
        { dueAt: new Date(start), status: 'resolved', title: 'Closed' },
        ...Array.from({ length: 52 }, () => ({ dueAt: null, title: 'Newer undated item' })),
      ].map((entry, index) => ({
        ...open,
        ...entry,
        id: randomUUID(),
        contentHash: randomUUID(),
        updatedAt: new Date(Date.parse(start) + index * 1000),
      }));
      const baseOccasion = {
        agentId: ownerId,
        contactId: person.id,
        kind: 'birthday',
        month: 3,
        day: 8,
        year: null,
        recurrence: 'annual',
        originTrust: 'known',
        quarantined: false,
        ownerConfirmed: true,
      };
      const saved = [
        { ...baseOccasion, label: 'Confirmed birthday' },
        {
          ...baseOccasion,
          contactId: hidden.id,
          label: 'Unconfirmed birthday',
          ownerConfirmed: false,
        },
        {
          ...baseOccasion,
          label: 'Quarantined anniversary',
          kind: 'anniversary',
          quarantined: true,
        },
      ].map((row) => ({ ...row, id: randomUUID() }));
      const read = (credential = token) =>
        GET(
          new Request('https://example.test/api/mobile/v1/today', {
            headers: { authorization: `Bearer ${credential}` },
          }),
        );
      try {
        if (db) {
          await db.update(agents).set({ timezone: zone }).where(eq(agents.id, ownerId));
          await db.insert(contacts).values(person);
          await db.insert(conversations).values(conversation);
          await db.insert(commitments).values(itms);
          await db.insert(contacts).values(hidden);
          await db.insert(occasions).values(saved);
        }
        if (store) {
          await store.doc('agents', ownerId).set({
            id: ownerId,
            name: 'Synthetic owner',
            timezone: zone,
            locale: 'en',
            signature: '',
            email: 'owner@example.test',
            createdAt: new Date(0),
            updatedAt: new Date(0),
          });
          await store.doc('contacts', person.id).set(person);
          await store.doc('contacts', hidden.id).set(hidden);
          await store.doc('conversations', conversation.id).set(conversation);
          const batch = store.db.batch();
          for (const item of itms) batch.set(store.doc('commitments', item.id), item);
          for (const item of saved) batch.set(store.doc('occasions', item.id), item);
          await batch.commit();
        }
        calendar.read.mockReset().mockImplementation(async (_id, window: { day: string }) =>
          window.day === '2026-03-08'
            ? {
                state: 'partial',
                rows: [
                  {
                    id: 'busy',
                    title: 'Busy',
                    calendar: 'Work',
                    allDay: false,
                    start: '2026-03-08T11:00:00Z',
                    end: '2026-03-08T12:00:00Z',
                  },
                ],
              }
            : { state: 'complete', rows: [] },
        );
        expect((await read('wrong-bearer')).status).toBe(401);
        expect(calendar.read).not.toHaveBeenCalled();
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(Date.parse(start) - 1));
        expect(await (await read()).json()).toMatchObject({
          day: '2026-03-07',
          timeZone: zone,
          nextRefreshAt: start,
          googleCalendar: { state: 'complete', rows: [] },
          phoneCalendar: { state: 'not_configured', rows: [] },
          occasions: { state: 'complete', rows: [] },
          commitments: { state: 'complete', rows: [] },
        });

        vi.setSystemTime(new Date(start));
        const phone = (await getPhoneCalendarPorts()).cache.phoneCalendarSharing;
        if (!phone) throw new Error('Missing sharing repository');
        const calendars = [
          { id: 'fixture-family', name: 'Shared family', purpose: 'commitments' as const },
        ];
        const enabledShare = await phone.apply(
          ownerId,
          {
            command: 'enable',
            publisherId: 'fixture-phone',
            expectedGeneration: 0,
            mutationId: 'e7-today-enable',
            consentVersion: 1,
            calendars,
          },
          new Date(),
        );
        expect(enabledShare.ok).toBe(true);
        expect(
          (
            await phone.apply(
              ownerId,
              {
                command: 'snapshot',
                publisherId: 'fixture-phone',
                expectedGeneration: enabledShare.state.generation,
                snapshot: {
                  timeZone: zone,
                  timeMin: start,
                  timeMax: end,
                  capturedAt: start,
                  selectionRevision: enabledShare.state.generation,
                  complete: true,
                  truncated: false,
                  calendars,
                  sourceAvailability: [
                    { calendarId: 'fixture-family', status: 'available', complete: true },
                  ],
                  events: [
                    {
                      eventId: 'fixture-event',
                      calendarId: 'fixture-family',
                      summary: 'Shared appointment',
                      location: 'Private fixture location',
                      start: '2026-03-08T10:00:00Z',
                      end: '2026-03-08T10:30:00Z',
                      allDay: false,
                      blocksTime: true,
                    },
                  ],
                },
              },
              new Date(),
            )
          ).ok,
        ).toBe(true);
        const response = await read();
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toContain('no-store');
        const current = await response.json();
        expect(current).toMatchObject({
          day: '2026-03-08',
          timeZone: zone,
          nextRefreshAt: end,
          googleCalendar: { state: 'partial', rows: [{ title: 'Busy' }] },
          phoneCalendar: { state: 'complete', rows: [{ title: 'Shared appointment' }] },
          occasions: { state: 'complete', rows: [{ label: 'Confirmed birthday' }] },
          commitments: { state: 'complete', rows: [{ title: 'At opening midnight' }] },
        });
        expect(JSON.stringify(current)).not.toContain('Private fixture location');
        expect(calendar.read).toHaveBeenLastCalledWith(
          ownerId,
          expect.objectContaining({ timeMin: start, timeMax: end }),
        );

        calendar.read
          .mockImplementationOnce(async () => {
            expect(
              (
                await phone.apply(
                  ownerId,
                  {
                    command: 'revoke',
                    publisherId: 'fixture-phone',
                    expectedGeneration: enabledShare.state.generation,
                  },
                  new Date(),
                )
              ).ok,
            ).toBe(true);
            throw new Error('Calendar permission withdrawn');
          })
          .mockRejectedValue(new Error('Calendar permission withdrawn'));
        expect(await (await read()).json()).toMatchObject({
          googleCalendar: { state: 'unavailable', rows: [] },
          phoneCalendar: { state: 'not_configured', rows: [] },
          occasions: { rows: [{ label: 'Confirmed birthday' }] },
          commitments: { rows: [{ title: 'At opening midnight' }] },
        });

        vi.setSystemTime(new Date(end));
        expect(await (await read()).json()).toMatchObject({
          day: '2026-03-09',
          commitments: { state: 'complete', rows: [{ title: 'At following midnight' }] },
          occasions: { state: 'complete', rows: [] },
        });

        vi.setSystemTime(new Date(Date.parse(end) - 1));
        calendar.read
          .mockResolvedValue({ state: 'complete', rows: [] })
          .mockImplementationOnce(async () => {
            vi.setSystemTime(new Date(end));
            return {
              state: 'complete',
              rows: [
                {
                  title: 'Previous calendar day',
                  id: 'previous',
                  calendar: 'Synthetic',
                  allDay: true,
                  start: '2026-03-08',
                  end: '2026-03-09',
                },
              ],
            };
          });
        expect(await (await read()).json()).toMatchObject({
          day: '2026-03-09',
          googleCalendar: { state: 'complete', rows: [] },
          commitments: { state: 'complete', rows: [{ title: 'At following midnight' }] },
        });
        for (const hour of ['08', '09']) {
          vi.setSystemTime(new Date(`2026-11-01T${hour}:30:00Z`));
          expect(await (await read()).json()).toMatchObject({
            day: '2026-11-01',
            timeZone: zone,
            nextRefreshAt: '2026-11-02T08:00:00.000Z',
            googleCalendar: { state: 'complete', rows: [] },
          });
        }
      } finally {
        vi.useRealTimers();
        if (db) {
          await db.delete(commitments).where(eq(commitments.conversationId, conversation.id));
          await db.delete(conversations).where(eq(conversations.id, conversation.id));
          const { inArray } = await import('drizzle-orm');
          await db.delete(occasions).where(
            inArray(
              occasions.id,
              saved.map(({ id }) => id),
            ),
          );
          await db.delete(contacts).where(inArray(contacts.id, [person.id, hidden.id]));
          if (previousZone)
            await db.update(agents).set({ timezone: previousZone }).where(eq(agents.id, ownerId));
        }
        if (store) {
          await store.db.recursiveDelete(store.root);
          await store.db.terminate();
        }
      }
    },
    45_000,
  );
});
