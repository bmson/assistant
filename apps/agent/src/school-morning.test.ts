import { randomUUID } from 'node:crypto';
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
  FirestoreScheduleRepository,
  readFirestoreSavedBriefing,
} from '@assistant/firestore';
import {
  type BriefingSchoolPickup,
  DAILY_BRIEFING,
  isContactIdentityRevision,
  type SchoolRhythmRecord,
} from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createIsolatedTestDatabase } from './isolated-test-database.fixture.js';
import { briefingSchoolDate, readSchoolDismissalDay } from './school-dismissal.js';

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

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(driver === 'firestore' && !process.env.FIRESTORE_EMULATOR_HOST)(
    `saves one pickup across concurrent wakes and keeps unrelated news after withdrawal on ${driver}`,
    async () => {
      let now = wakeAt;
      const store = driver === 'firestore' ? emulatorStore(() => now) : null;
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
        const fakeWording = vi.fn(async () => ({ ok: true, object: { lead: 'News for today.' } }));
        const notifyOwner = vi.fn(async () => undefined);
        const briefing = persistence.briefing;
        const deps = {
          db,
          router: { object: fakeWording } as unknown as ModelRouter,
          persistence,
          notifyOwner,
          schoolPickupReader: vi.fn(async () => [source(schoolDate)]),
        };
        if (store && !briefing) throw new Error('Missing Firestore briefing reads');
        // Cron and wake claim the same row. Two simultaneous wakes produce one task.
        const results = await Promise.all([
          maybeFireWakeBrief(repo, { id: ownerId, timezone: ownerZone }, now),
          maybeFireWakeBrief(repo, { id: ownerId, timezone: ownerZone }, now),
        ]);
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await maybeFireWakeBrief(repo, { id: ownerId, timezone: ownerZone }, now)).toBe(
          false,
        );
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
        const reads = deps.schoolPickupReader.mock.calls.length;
        expect((await runBriefing(deps, opts)).outcome).toEqual({
          kind: 'delivered',
          messageId: published.messageId,
        });
        expect(deps.schoolPickupReader).toHaveBeenCalledTimes(reads);
        expect(fakeWording).not.toHaveBeenCalled();
        expect(notifyOwner).not.toHaveBeenCalled();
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
        // A watch hit remains eligible for delivery without a ranked model lead.
        expect(fakeWording).not.toHaveBeenCalled();
        expect(notifyOwner).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
        if (store) await disposeStore(store);
        await sql?.close();
      }
    },
    120_000,
  );
}
