import { randomUUID } from 'node:crypto';
import {
  getChatConversationView,
  recordOwnerForegroundWithRepository,
} from '@assistant/application';
import { resetConfigForTest } from '@assistant/config';
import { type ModelRouter, runBriefing, runDueSchedules } from '@assistant/core';
import { maybeFireWakeBrief } from '@assistant/core/workflow/schedules';
import {
  agents,
  contacts,
  createPostgresExecutionPersistence,
  createPostgresScheduleRepository,
  createPostgresSchoolRhythmRepository,
  type Db,
  messages,
  readPostgresSavedBriefing,
  schedules,
  tasks,
  watches,
  watchFires,
} from '@assistant/db';
import {
  createFirestoreExecutionPersistence,
  createFirestoreSchoolRhythmRepository,
  createFirestoreWeeklyCarePlanRepository,
  FirestoreApplicationChatPersistence,
  FirestoreScheduleRepository,
  firestoreSavedPulseDeliveryClaims,
  readFirestoreSavedBriefing,
} from '@assistant/firestore';
import {
  type BriefingSchoolPickup,
  commitmentDueMomentKey,
  DAILY_BRIEFING,
  isContactIdentityRevision,
  momentReceiptId,
  type SchoolRhythmRecord,
} from '@assistant/persistence';
import { GoogleApiError } from '@assistant/tools/modules/google';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import {
  briefingSchoolDate,
  observeSchoolDismissalDay,
  readSchoolDismissalDay,
} from './school-dismissal.js';

const schoolZone = 'America/New_York';
const ownerZone = 'America/Los_Angeles';
const calendarId = 'exact-school@example.test';
const schoolDate = '2026-11-23';
const wakeAt = new Date('2026-11-23T14:30:00Z');
const space = { provider: 'synthetic', model: 'school-morning', dimensions: 1536, revision: '1' };

function schoolRecord(
  ownerId: string,
  childId: string,
  connectionId: string,
  selectionRevision: string,
  attributionRevision: string,
): SchoolRhythmRecord {
  return {
    ownerId,
    childId,
    schoolId: randomUUID(),
    revision: randomUUID(),
    permission: {
      provider: 'google',
      calendarId,
      connectionId,
      selectionRevision,
      attributionRevision,
    },
    settings: {
      schoolName: 'Fixture school',
      calendarId,
      placeId: null,
      timeZone: schoolZone,
      weekdays: [1, 2, 3, 4, 5],
      careStart: '08:00',
      dismissal: '15:00',
      careEnd: '17:00',
      adjustments: [],
    },
  };
}

it('uses the school-local date at the occurrence and rejects a worker crossing that date', () => {
  const first = new Date('2026-11-23T14:58:00Z');
  const after = new Date('2026-11-23T15:01:00Z');
  expect(briefingSchoolDate('Asia/Tokyo', first, first)).toBe('2026-11-23');
  expect(briefingSchoolDate('Asia/Tokyo', first, after)).toBeNull();
  expect(briefingSchoolDate('Asia/Tokyo', after, after)).toBe('2026-11-24');
  expect(briefingSchoolDate(ownerZone, first, after)).toBe('2026-11-23');
});

it('uses the current single-day revision and withholds cancellations, incomplete reads and elapsed pickups', async () => {
  const record = schoolRecord(randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID());
  const event = {
    id: 'occurrence',
    status: 'confirmed',
    etag: '"v1"',
    summary: 'School-wide early dismissal — pickup 1:00 PM',
    start: { date: schoolDate },
    end: { date: '2026-11-24' },
  };
  const api = vi
    .fn()
    .mockResolvedValueOnce({ items: [event] })
    .mockResolvedValueOnce({
      items: [{ ...event, etag: '"v2"', summary: 'School-wide early dismissal — pickup 2:00 PM' }],
    })
    .mockResolvedValueOnce({ items: [event, { id: event.id, status: 'cancelled' }] })
    .mockResolvedValueOnce({ items: [event], nextPageToken: 'incomplete' })
    .mockResolvedValueOnce({ items: [event] });
  const read = (now = wakeAt) =>
    readSchoolDismissalDay(
      { api },
      record,
      'Fixture child',
      record.ownerId,
      schoolDate,
      now,
      async () => {},
    );
  expect(await read()).toMatchObject({
    occurrences: [{ date: schoolDate, pickupAt: '2026-11-23T18:00:00.000Z', revision: '"v1"' }],
  });
  expect(await read()).toMatchObject({
    occurrences: [{ date: schoolDate, pickupAt: '2026-11-23T19:00:00.000Z', revision: '"v2"' }],
  });
  expect(await read()).toBeNull();
  expect(await read()).toBeNull();
  expect(await read(new Date('2026-11-23T18:00:00Z'))).toBeNull();
  for (const [url] of api.mock.calls) {
    const query = new URL(url);
    expect(query.pathname).toBe(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`);
    expect(query.searchParams.get('showDeleted')).toBe('true');
    expect(query.searchParams.get('timeMin')).toBe('2026-11-23T05:00:00.000Z');
    expect(query.searchParams.get('timeMax')).toBe('2026-11-24T05:00:00.000Z');
  }
});

it('only treats visible attributable dismissal evidence as a provider contradiction', async () => {
  const record = schoolRecord(randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID());
  const visible = {
    id: 'visible-dismissal',
    status: 'confirmed',
    etag: '"fixture"',
    summary: 'School-wide early dismissal — pickup 1:00 PM',
    start: { date: schoolDate },
    end: { date: '2026-11-24' },
  };
  const api = vi
    .fn()
    .mockResolvedValueOnce({ items: [] })
    .mockResolvedValueOnce({
      items: [
        { id: 'anonymous-tombstone', status: 'cancelled' },
        { id: 'unrelated-tombstone', status: 'cancelled', summary: 'Library event' },
        { ...visible, visibility: 'private' },
      ],
    })
    .mockResolvedValueOnce({ items: [{ ...visible, status: 'cancelled' }] })
    .mockResolvedValueOnce({ items: [visible, { id: visible.id, status: 'cancelled' }] })
    .mockResolvedValueOnce({ items: [], nextPageToken: 'unseen' })
    .mockRejectedValueOnce(
      new GoogleApiError(403, 'Fixture access denied', 'https://www.googleapis.com'),
    )
    .mockRejectedValueOnce(new GoogleApiError(503, 'Fixture outage', 'https://www.googleapis.com'));
  const read = () =>
    observeSchoolDismissalDay(
      { api },
      record,
      'Fixture child',
      record.ownerId,
      schoolDate,
      wakeAt,
      async () => {},
    );
  expect(await read()).toEqual({ state: 'absent' });
  expect(await read()).toEqual({ state: 'absent' });
  expect(await read()).toEqual({ state: 'blocked' });
  expect(await read()).toEqual({ state: 'blocked' });
  expect(await read()).toEqual({ state: 'blocked' });
  expect(await read()).toEqual({ state: 'blocked' });
  expect(await read()).toEqual({ state: 'unavailable' });
});

for (const driver of ['postgres', 'firestore', 'firestore-ranked'] as const) {
  it.skipIf(driver !== 'postgres' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `saves one pickup across concurrent wakes and keeps unrelated news after withdrawal on ${driver}`,
    async () => {
      let now = wakeAt;
      const ranked = driver === 'firestore-ranked';
      const store = driver !== 'postgres' ? emulatorStore(() => now) : null;
      if (ranked) {
        vi.stubEnv('PROACTIVE_PULSE_RANKING_DEDUPE_V2_ENABLED', 'true');
        resetConfigForTest();
      }
      const sql = store ? null : await createIsolatedTestDatabase();
      const db = sql?.db ?? ({} as Db);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now);
      try {
        const owner = store
          ? { id: randomUUID(), timezone: ownerZone, name: 'Owner', email: 'owner@example.test' }
          : (await db.select().from(agents))[0];
        if (!owner) throw new Error('Missing test owner');
        if (store) await store.doc('agents', owner.id).set(owner);
        else {
          await db.update(agents).set({ timezone: ownerZone }).where(eq(agents.id, owner.id));
          await db.update(schedules).set({ enabled: false });
        }
        const ownerId = owner.id;
        const persistence = store
          ? createFirestoreExecutionPersistence(store, ownerId, space)
          : createPostgresExecutionPersistence(db);
        const connection = persistence.googleCalendarConnection;
        const schoolRhythm = store
          ? createFirestoreSchoolRhythmRepository(store)
          : createPostgresSchoolRhythmRepository(db);
        if (!connection?.saveHouseholdRole) throw new Error('Missing household repository');
        const repo = store
          ? new FirestoreScheduleRepository(store)
          : createPostgresScheduleRepository(db);
        const daily = await repo.ensure({
          agentId: ownerId,
          name: DAILY_BRIEFING,
          cron: '45 7 * * *',
          taskTemplate: { type: 'scheduled', job: 'briefing.compose' },
          nextRunAt: null,
        });
        await repo.setOwnerEnabled(ownerId, daily.id, true);
        await runDueSchedules(repo, ownerZone, { now });

        const childId = randomUUID();
        const contact = {
          id: childId,
          name: 'Fixture child',
          relationship: 'child',
          identityAuthority: 'owner' as const,
          trust: 'known' as const,
          notes: '',
          aliases: [],
          emails: [],
          phones: [],
        };
        if (store) await store.doc('contacts', childId).set({ ...contact, agentId: ownerId });
        else await db.insert(contacts).values(contact);
        const child = (await persistence.listHouseholdCalendarContacts?.(ownerId))?.find(
          ({ id }) => id === childId,
        );
        if (
          !child ||
          !('identityRevision' in child) ||
          !isContactIdentityRevision(child.identityRevision)
        )
          throw new Error('Missing child revision');
        const connectionId = randomUUID();
        const hash = 'a'.repeat(64);
        await connection.begin(ownerId, {
          id: connectionId,
          nonce: 'fixture',
          verifierEncrypted: 'fixture',
          stateHash: hash,
          expiresAt: new Date(+now + 60_000).toISOString(),
          outcome: 'pending',
        });
        const pending = await connection.consume(ownerId, connectionId, hash, now);
        if (!pending) throw new Error('Missing pending grant');
        expect(
          await connection.finish(
            ownerId,
            connectionId,
            pending.revision,
            'connected',
            {
              id: connectionId,
              credentialVersion: 0,
              refreshLease: null,
              status: 'connected',
              account: { subject: 'synthetic', email: 'owner@example.test' },
              refreshTokenEncrypted: 'fixture',
              accessTokenEncrypted: 'fixture',
              scopes: ['openid', 'email', 'https://www.googleapis.com/auth/calendar.readonly'],
              connectedAt: now.toISOString(),
              accessTokenExpiresAt: new Date(+now + 60_000).toISOString(),
            },
            now,
          ),
        ).toBe(true);
        const selectionRevision = randomUUID();
        const attributionRevision = randomUUID();
        expect(
          await connection.saveHousehold(ownerId, connectionId, null, {
            revision: selectionRevision,
            choices: [{ id: calendarId, purpose: 'school' }],
          }),
        ).toBe(true);
        expect(
          await connection.saveHouseholdRole(
            ownerId,
            connectionId,
            selectionRevision,
            attributionRevision,
            childId,
            'child',
          ),
        ).toBe(true);
        const school = schoolRecord(
          ownerId,
          childId,
          connectionId,
          selectionRevision,
          attributionRevision,
        );
        expect(await schoolRhythm.change(null, school)).toBe(true);
        const source = (date: string): BriefingSchoolPickup => ({
          ownerId,
          childId,
          childRevision: child.identityRevision as string,
          childLabel: contact.name,
          schoolId: school.schoolId ?? '',
          schoolRevision: school.revision,
          timeZone: schoolZone,
          date,
          pickupAt: `${date}T18:00:00.000Z`,
          expiresAt: new Date(+now + 60_000),
          source: { calendarId, eventId: 'occurrence', revision: '"v2"' },
        });
        const weekStart = schoolDate;
        const careRecord = {
          ownerId,
          childId,
          weekStart,
          schoolRevision: school.revision,
          revision: randomUUID(),
          expiresAt: '2026-11-30T05:00:00.000Z',
          days: ['2026-11-23', '2026-11-24'].map((date) => ({
            date,
            kind: 'confirmed' as const,
            camp: null,
            ownerCare: null,
            ownerOutOfOffice: { start: '12:00', end: '17:00' },
          })),
        };
        if (ranked && store)
          expect(
            await createFirestoreWeeklyCarePlanRepository(store).change(null, careRecord),
          ).toBe(true);
        const promiseTitle = 'Return the borrowed library kit';
        const dueAt = new Date(+wakeAt + 30 * 60_000);
        const promiseId = randomUUID();
        if (ranked && store) {
          const conversationId = randomUUID();
          const sourceMessageId = randomUUID();
          await store.doc('conversations', conversationId).set({
            id: conversationId,
            agentId: ownerId,
            channel: 'chat',
            trust: 'owner',
            createdAt: now,
            updatedAt: now,
          });
          await store.doc('messages', sourceMessageId).set({
            id: sourceMessageId,
            conversationId,
            role: 'user',
            origin: 'owner',
            text: 'I will return the borrowed library kit today.',
            parts: [],
            hiddenAt: null,
            createdAt: now,
          });
          await store.doc('commitments', promiseId).set({
            id: promiseId,
            agentId: ownerId,
            conversationId,
            sourceMessageId,
            sourceOccurrenceKey: `v1:${ownerId}:${conversationId}:promise:${sourceMessageId}`,
            title: promiseTitle,
            kind: 'promise',
            status: 'open',
            nextAction: 'Bring the kit to the library.',
            confidence: 1,
            contentHash: 'synthetic-school-morning',
            dueAt,
            resolvedAt: null,
            snoozedUntil: null,
            createdAt: now,
            updatedAt: now,
          });
        }
        const readCare: NonNullable<Parameters<typeof runBriefing>[0]['readCare']> = async (
          request,
          recordWitness,
        ) => {
          if (request.weekStart !== weekStart) return { status: 'unverified' };
          const date = now.toISOString().slice(0, 10);
          const { days: _days, ...plan } = careRecord;
          const interval = { start: `${date}T18:00:00Z`, end: `${date}T21:00:00Z` };
          recordWitness?.({
            revision: plan.revision,
            expiresAt: new Date(+now + 60_000),
            isCurrent: async () => true,
            carePlanFences: [plan],
          });
          const day = {
            date,
            childId,
            childLabel: contact.name,
            timeZone: schoolZone,
            school: 'early-dismissal' as const,
            requiredCare: interval,
            holidays: [],
            camp: 'none' as const,
            coverage: 'uncovered' as const,
            gaps: [interval],
            extendedCare: { ownerOutOfOffice: interval },
          };
          return { status: 'assessed', days: [day, day] };
        };
        const calendarReader = async () => ({
          complete: true,
          events: Array.from({ length: 7 }, (_, index) => ({
            calendar: 'Independent calendar',
            calendarId: 'independent-calendar',
            eventId: `independent-${index}`,
            summary: `Independent appointment ${index + 1}`,
            location: 'Example studio',
            organizer: 'studio@example.test',
            attendees: Array.from(
              { length: 5 },
              (_, attendee) => `attendee-${attendee}@example.test`,
            ),
            allDay: false,
            blocksTime: true,
            status: 'confirmed',
            calendarPurpose: 'commitments' as const,
            start: new Date(+now + (90 + index * 30) * 60_000).toISOString(),
            end: new Date(+now + (105 + index * 30) * 60_000).toISOString(),
          })),
        });
        const fakeWording = vi.fn(async (_role: string, { prompt }: { prompt: string }) => ({
          ok: true,
          object: { lead: (JSON.parse(prompt) as string[]).at(-1) },
        }));
        const notifyOwner = vi.fn(async () => undefined);
        const briefing = persistence.briefing;
        const deps = {
          db,
          router: { object: fakeWording } as unknown as ModelRouter,
          persistence,
          notifyOwner,
          schoolPickupReader: vi.fn(async () =>
            ranked ? [source(schoolDate), source(schoolDate)] : [source(schoolDate)],
          ),
          ...(ranked ? { calendarReader, readCare } : {}),
        };
        if (store && !briefing) throw new Error('Missing Firestore briefing reads');
        // Cron and wake claim the same row. Two simultaneous wakes produce one task.
        const agent = { id: ownerId, timezone: ownerZone };
        const firstOpen = async () =>
          ranked
            ? (await recordOwnerForegroundWithRepository(repo, agent, now)).wakeBriefFired
            : maybeFireWakeBrief(repo, agent, now);
        const results = await Promise.all([firstOpen(), firstOpen()]);
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await firstOpen()).toBe(false);
        const wakeId = `schedule:${daily.id}:wake:${schoolDate}`;
        const lookup = store
          ? (await store.collection('tasks').where('externalEventId', '==', wakeId).get()).docs.map(
              (doc) => doc.get('id'),
            )
          : (await db.select().from(tasks).where(eq(tasks.externalEventId, wakeId))).map(
              ({ id }) => id,
            );
        expect(lookup).toHaveLength(1);
        const task = await persistence.executionContext.getTask(ownerId, lookup[0]);
        if (!task) throw new Error('Missing wake task');
        const opts = {
          agentId: ownerId,
          taskId: task.id,
          trigger: task.trigger,
        };
        const readSaved = async (id: string) => {
          const saved = store
            ? await readFirestoreSavedBriefing(store, ownerId, id)
            : await readPostgresSavedBriefing(db, ownerId, id);
          if (!saved) throw new Error('Missing task publication');
          const message = store
            ? (await store.doc('messages', saved.messageId).get()).data()
            : (await db.select().from(messages).where(eq(messages.id, saved.messageId)))[0];
          return { ...saved, message };
        };
        const runs = await Promise.all([runBriefing(deps, opts), runBriefing(deps, opts)]);
        const published = await readSaved(task.id);
        expect(runs.map(({ outcome }) => outcome)).toEqual([
          { kind: 'delivered', messageId: published.messageId },
          { kind: 'delivered', messageId: published.messageId },
        ]);
        expect(published.message?.text).toContain('1:00 PM EST');
        expect(published.message?.text).not.toContain(calendarId);
        const rankedParts = (parts: unknown) =>
          (parts as Array<{ data?: { kind: string; id?: string; title?: string } }>).flatMap(
            ({ data }) => (data?.kind === 'proactive-alert' ? [data] : []),
          );
        const readOwnerMessage = async (saved: Awaited<ReturnType<typeof readSaved>>) =>
          store
            ? (
                await getChatConversationView(
                  new FirestoreApplicationChatPersistence(store, ownerId),
                  saved.conversationId,
                  {},
                )
              )?.messages.find(({ id }) => id === saved.messageId)
            : undefined;
        const reopened = ranked ? await readOwnerMessage(published) : undefined;
        if (ranked && store) {
          expect(published.morningStackCount).toBe(7);
          expect(reopened).toBeDefined();
          const cards = rankedParts(reopened?.parts);
          expect(cards.map(({ title }) => title)).toEqual([
            'Early dismissal · pickup at 1:00 PM EST',
            'Fixture child · Care coverage needed',
            promiseTitle,
            ...Array.from({ length: 4 }, (_, index) => `Independent appointment ${index + 1}`),
          ]);
          expect(cards[0]).toMatchObject({
            schoolOccurrence: { calendarId, eventId: 'occurrence', revision: '"v2"' },
            pickupAt: `${schoolDate}T18:00:00.000Z`,
          });
          expect(cards[1]).toMatchObject({
            id: expect.stringMatching(/^morning-school-care:/),
            schoolCareOccurrence: {
              date: schoolDate,
              revision: careRecord.revision,
              endsAt: `${schoolDate}T21:00:00Z`,
            },
          });
          const pickup = cards[0]?.id;
          const care = cards[1]?.id;
          if (!pickup || !care) throw new Error('Missing ranked school logistics identities');
          expect(
            await firestoreSavedPulseDeliveryClaims(store)(ownerId, new Date(+now + 1)),
          ).toEqual(
            expect.arrayContaining([
              { kind: 'morning-school-pickup', momentKey: pickup, hasSavedNotice: true },
              { kind: 'morning-school-care', momentKey: care, hasSavedNotice: true },
            ]),
          );
          for (const key of [pickup, care]) {
            const receipt = await store
              .doc('commitmentDigestMentions', momentReceiptId(ownerId, key))
              .get();
            expect(receipt.data()).toMatchObject({
              momentKey: key,
              messageId: published.messageId,
            });
          }
          const cardJson = JSON.stringify(reopened?.parts);
          expect(cardJson).not.toMatch(
            /"title":"(?:School (?:pickup|care)|Commitments to follow through)"/,
          );
          expect(cardJson).toContain('"title":"Independent appointment 7"');
          expect(cardJson).toContain('"lead":"Independent appointment 4.');
          const promiseReceipts = await store
            ?.collection('proactiveMoments')
            .where('agentId', '==', ownerId)
            .where('momentKey', '==', commitmentDueMomentKey(promiseId, dueAt))
            .get();
          expect(promiseReceipts?.size).toBe(1);
          for (const [, { prompt }] of fakeWording.mock.calls) {
            expect(prompt).not.toMatch(/Fixture child|pickup|care coverage|appointment [5-7]/i);
          }
        }
        const reads = deps.schoolPickupReader.mock.calls.length;
        expect((await runBriefing(deps, opts)).outcome).toEqual({
          kind: 'delivered',
          messageId: published.messageId,
        });
        expect(deps.schoolPickupReader).toHaveBeenCalledTimes(reads);
        if (ranked) expect(await readOwnerMessage(published)).toEqual(reopened);
        else expect(fakeWording).not.toHaveBeenCalled();
        expect(notifyOwner).toHaveBeenCalledTimes(ranked ? 1 : 0);
        now = new Date('2026-11-23T15:45:00Z');
        vi.setSystemTime(now);
        expect(
          (await runDueSchedules(repo, ownerZone, { now })).filter(
            ({ schedule }) => schedule === DAILY_BRIEFING,
          ),
        ).toEqual([]);

        now = new Date('2026-11-24T15:45:00Z');
        vi.setSystemTime(now);
        const [fired] = (await runDueSchedules(repo, ownerZone, { now })).filter(
          ({ schedule }) => schedule === DAILY_BRIEFING,
        );
        if (!fired) throw new Error('Missing second morning task');
        const next = await persistence.executionContext.getTask(ownerId, fired.taskId);
        if (!next) throw new Error('Missing second briefing context');
        if (!store) {
          const watchId = randomUUID();
          await db.insert(watches).values({
            id: watchId,
            agentId: ownerId,
            name: 'Fixture watch',
            expiresAt: new Date(+now + 86_400_000),
          });
          await db.insert(watchFires).values({
            watchId,
            agentId: ownerId,
            triggerRef: 'fixture',
            summary: 'Unrelated news',
            createdAt: now,
          });
        }
        let checks = 0;
        const withdrawal = await runBriefing(
          {
            ...deps,
            persistence: briefing
              ? {
                  ...persistence,
                  briefing: {
                    kind: briefing.kind,
                    deliveries: (...args) => briefing.deliveries(...args),
                    async inputs(...args) {
                      return {
                        ...(await briefing.inputs(...args)),
                        watchHits: [{ name: 'Fixture watch', summary: 'Unrelated news' }],
                      };
                    },
                  },
                }
              : persistence,
            async schoolPickupReader() {
              if (++checks === 2)
                expect(
                  await connection.saveHousehold(ownerId, connectionId, selectionRevision, {
                    revision: randomUUID(),
                    choices: [{ id: calendarId, purpose: 'ignore' }],
                  }),
                ).toBe(true);
              return [source('2026-11-24')];
            },
          },
          { agentId: ownerId, taskId: next.id, trigger: next.trigger },
        );
        expect(checks).toBe(2);
        const remaining = await readSaved(next.id);
        expect(withdrawal.outcome).toEqual({ kind: 'delivered', messageId: remaining.messageId });
        expect(remaining.message?.text).toContain('Unrelated news');
        expect(remaining.message?.text).not.toContain('pickup');
        if (ranked && store) {
          const current = await readOwnerMessage(remaining);
          expect(remaining.morningStackCount).toBe(7);
          expect(rankedParts(current?.parts).map(({ title }) => title)).toEqual(
            Array.from({ length: 7 }, (_, index) => `Independent appointment ${index + 1}`),
          );
          expect(JSON.stringify(current)).not.toMatch(/Fixture child|Care coverage needed/);
          const receipts = await store
            .collection('commitmentDigestMentions')
            .where('messageId', '==', remaining.messageId)
            .get();
          expect(receipts.docs.map((receipt) => receipt.get('momentKey'))).not.toEqual(
            expect.arrayContaining([expect.stringMatching(/^morning-school-(pickup|care):/)]),
          );
          expect(JSON.stringify(current?.parts)).toContain('"lead":"Independent appointment 1"');
          expect(
            await runBriefing(deps, { agentId: ownerId, taskId: next.id, trigger: next.trigger }),
          ).toMatchObject({
            outcome: { kind: 'delivered', messageId: remaining.messageId },
            pinged: false,
          });
          expect(await readOwnerMessage(remaining)).toEqual(current);
        } else {
          // A watch hit remains eligible for delivery without a ranked model lead.
          expect(fakeWording).not.toHaveBeenCalled();
        }
        expect(notifyOwner).toHaveBeenCalledTimes(ranked ? 2 : 1);
      } finally {
        if (ranked) {
          vi.unstubAllEnvs();
          resetConfigForTest();
        }
        vi.useRealTimers();
        if (store) await disposeStore(store);
        await sql?.close();
      }
    },
    120_000,
  );
}
