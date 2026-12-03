import { randomUUID } from 'node:crypto';
import { GRAPH_EXTRACTION_VERSION } from '@assistant/application/knowledge-graph';
import { getPersonDossier, personSummaryFromStoredRow } from '@assistant/application/people';
import { toPersonCardView, toPersonSummaryView } from '@assistant/application/people-view';
import {
  addPersonOccasion,
  confirmReviewedFamilyOccasion,
  mergePeople,
  type PersonOccasionInput,
  updatePersonOccasion,
} from '@assistant/application/profile';
import {
  createPostgresFamilyOccasionWriter,
  createPostgresProfilePeopleReadRepository,
} from '@assistant/db';
import {
  FirestoreProfileOccasionCommandRepository,
  FirestoreProfilePeopleReadRepository,
  getFirestoreMobilePeopleDirectory,
} from '@assistant/firestore';
import { familyOccasionRevision } from '@assistant/persistence';
import { expect, it, vi } from 'vitest';
import { disposeStore, emulatorStore } from '../../../packages/firestore/src/test-store.js';
import { createPostgresFamilyOccasionFixture } from '../../../packages/tools/test-fixtures/c5-family-occasion.js';

const now = new Date('2026-11-26T23:59:00Z');
const today = { month: 11, day: 26 };
const cases = [
  { name: 'Born Today', date: { ...today, year: 2026 }, label: '26 November · turns 0 today' },
  { name: 'Born Tomorrow', date: { month: 11, day: 27, year: 2026 }, label: null },
  {
    name: 'Turns One Ten Today',
    date: { ...today, year: 1916 },
    label: '26 November · turns 110 today',
  },
  {
    name: 'Turns One Ten Tomorrow',
    date: { month: 11, day: 27, year: 1916 },
    label: '27 November · turns 110 tomorrow',
  },
  { name: 'Turns One Eleven Today', date: { ...today, year: 1915 }, label: null },
  {
    name: 'Turns One Eleven Tomorrow',
    date: { month: 11, day: 27, year: 1915 },
    label: '27 November · tomorrow',
  },
  {
    name: 'Real Leap Birthday',
    date: { month: 2, day: 29, year: 2024 },
    label: /29 February · turns 3 /,
  },
  { name: 'Invalid Leap Birthday', date: { month: 2, day: 29, year: 2025 }, label: null },
  {
    name: 'Unknown Leap Year',
    date: { month: 2, day: 29, year: null },
    label: /^29 February · in /,
  },
  { name: 'Future Anniversary', kind: 'anniversary', date: { ...today, year: 2120 }, label: null },
  { name: 'Future Custom Occasion', kind: 'custom', date: { ...today, year: 2120 }, label: null },
] as const;
const legacyDates = [
  { ...today, year: 1915, label: '26 November · today' },
  { month: 11, day: 27, year: 2026, label: '27 November · tomorrow' },
  { ...today, year: null, label: '26 November · today' },
] as const;

function input(
  date: { month: number; day: number; year: number | null },
  kind = 'birthday',
): PersonOccasionInput {
  return {
    kind,
    month: String(date.month),
    day: String(date.day),
    year: date.year === null ? '' : String(date.year),
    label: '',
    notes: '',
    leadDays: '',
  };
}

for (const driver of ['postgres', 'firestore'] as const) {
  it.skipIf(
    driver === 'firestore' &&
      !/^(localhost|127\.0\.0\.1):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? ''),
  )(`enforces C4 birthday ages on fresh People and storage reads in ${driver}`, async () => {
    vi.setSystemTime(now);
    const pg = driver === 'postgres' ? await createPostgresFamilyOccasionFixture() : null;
    const store = driver === 'firestore' ? emulatorStore(() => now) : null;
    const agentId = pg?.agentId ?? randomUUID();
    const people = [
      ...cases.map(({ name }) => name),
      ...legacyDates.map((_, index) => `Legacy Person ${index}`),
    ].map((name) => ({ id: randomUUID(), name, trust: 'known', relationship: 'daughter' }));
    const commands =
      pg?.db ?? (store && new FirestoreProfileOccasionCommandRepository(store, agentId));
    const read = pg
      ? createPostgresProfilePeopleReadRepository(pg.db, agentId)
      : store && new FirestoreProfilePeopleReadRepository(store, agentId);
    if (!commands || !read) throw new Error('Missing test driver');
    function personId(index: number): string {
      const person = people[index];
      if (!person) throw new Error('Missing birthday fixture contact');
      return person.id;
    }
    const legacy = legacyDates.map(({ label: _label, ...date }, index) => ({
      ...date,
      id: randomUUID(),
      contactId: personId(cases.length + index),
      agentId,
      kind: 'birthday' as const,
      label: '',
      leadDays: 7,
      notes: 'Owner-confirmed date',
      recurrence: 'annual' as const,
      source: 'profile',
      originTrust: 'owner',
      ownerConfirmed: true,
      quarantined: false,
      createdAt: now,
      updatedAt: now,
    }));
    try {
      await pg?.seed(people, legacy);
      if (store) {
        await store.doc('agents', agentId).set({ id: agentId });
        await Promise.all(
          people.map((person) =>
            store.doc('contacts', person.id).set({
              ...person,
              aliases: [],
              emails: [],
              phones: [],
              notes: '',
              createdAt: now,
              updatedAt: now,
            }),
          ),
        );
        await Promise.all(legacy.map((row) => store.doc('occasions', row.id).set(row)));
      }
      for (const [index, test] of cases.entries()) {
        const id = personId(index);
        const kind = 'kind' in test ? test.kind : 'birthday';
        const reject = kind === 'birthday' && test.label === null;
        const result = await addPersonOccasion(commands, id, input(test.date, kind));
        if (reject) expect(result.error, test.name).toContain('0–110');
        else expect(result, test.name).toEqual({});
        const stored = await read.listOccasions(id);
        expect(stored, test.name).toEqual(
          reject ? [] : [expect.objectContaining({ ...test.date, kind, ownerConfirmed: true })],
        );
      }

      async function labels() {
        if (store) {
          const rows = await getFirestoreMobilePeopleDirectory(
            store,
            agentId,
            now,
            GRAPH_EXTRACTION_VERSION,
          );
          return new Map(
            rows.map((row) => [
              row.contact.id,
              toPersonSummaryView(personSummaryFromStoredRow(row, now), now).birthday,
            ]),
          );
        }
        return new Map(
          await Promise.all(
            people.map(async ({ id }) => {
              const dossier = pg && (await getPersonDossier(pg.db, id, { now }));
              return [id, dossier && toPersonCardView(dossier, now).birthday] as const;
            }),
          ),
        );
      }
      const displayed = await labels();
      for (const [index, test] of [...cases, ...legacyDates].entries()) {
        const label = displayed.get(personId(index));
        if (test.label instanceof RegExp) expect(label).toMatch(test.label);
        else expect(label).toBe(test.label);
      }

      for (const row of legacy) {
        // Replay an inferred year at the same tuple and a competing day.
        for (const day of [row.day, row.day === 26 ? 27 : 26, row.day]) {
          const observation = {
            contactId: row.contactId,
            kind: row.kind,
            month: 11,
            day,
            year: 1980,
            label: '',
            notes: '',
            leadDays: 7,
          };
          if (pg)
            await pg.saveOccasion({
              ...observation,
              agentId,
              originTrust: 'owner',
              source: 'occasions.save',
            });
          else if (commands instanceof FirestoreProfileOccasionCommandRepository)
            await commands.record(observation, {
              originTrust: 'owner',
              source: 'occasions.save',
              quarantined: false,
              ownerConfirmed: false,
            });
        }
        expect(await read.listOccasions(row.contactId)).toEqual([
          expect.objectContaining({
            id: row.id,
            year: row.year,
            day: row.day,
            ownerConfirmed: true,
          }),
        ]);
      }
      expect(await labels()).toEqual(displayed);

      const [corrected] = legacy;
      if (!corrected) throw new Error('Missing legacy birthday');
      expect(
        await updatePersonOccasion(commands, corrected.id, input({ ...today, year: 1916 })),
      ).toEqual({});
      expect(await read.listOccasions(corrected.contactId)).toEqual([
        expect.objectContaining({ id: corrected.id, year: 1916, ownerConfirmed: true }),
      ]);
      const correctedLabel = (await labels()).get(corrected.contactId);
      expect(correctedLabel).toBe('26 November · turns 110 today');

      // C5 review can re-confirm the same month/day without losing a legacy
      // year the owner already confirmed, even when it can no longer yield an age.
      const [, legacyFuture] = legacy;
      if (!legacyFuture) throw new Error('Missing future legacy fixture');
      const writer = pg
        ? createPostgresFamilyOccasionWriter(pg.db, agentId)
        : commands instanceof FirestoreProfileOccasionCommandRepository
          ? commands
          : null;
      const person = await read.getContact(legacyFuture.contactId);
      if (!writer || !person) throw new Error('Missing family review fixture');
      const beforeReview = await read.listOccasions(person.id);
      const reaffirmed = await confirmReviewedFamilyOccasion(read, writer, {
        contactId: person.id,
        kind: 'birthday',
        month: '11',
        day: '27',
        deceased: false,
        expected: familyOccasionRevision(beforeReview, person.identityRevision),
      });
      expect(reaffirmed).toMatchObject({ id: legacyFuture.id, year: 2026, ownerConfirmed: true });
      expect((await labels()).get(person.id)).toBe('27 November · tomorrow');

      if (pg) {
        const source = await read.getContact(corrected.contactId);
        if (!source) throw new Error('Missing synthetic merge source');
        const targetId = personId(1); // The rejected future date left this person without a birthday.
        expect(await read.listOccasions(targetId)).toEqual([]);
        expect(
          await updatePersonOccasion(
            commands,
            corrected.id,
            input({ month: 11, day: 27, year: 1916 }),
          ),
        ).toEqual({});
        expect(await mergePeople(pg.db, source.id, targetId)).toEqual({});
        expect(await read.getContact(source.id)).toBeNull();
        expect(await read.getContact(targetId)).toMatchObject({
          id: targetId,
          aliases: [source.name],
        });
        const merged = await read.listOccasions(targetId);
        expect(merged).toEqual([
          expect.objectContaining({ id: corrected.id, day: 27, year: 1916, ownerConfirmed: true }),
        ]);
        for (const day of [26, 27]) {
          const replay = await pg.saveOccasion({
            agentId,
            contactId: targetId,
            kind: 'birthday',
            month: 11,
            day,
            year: 1981,
            originTrust: 'assistant',
            quarantined: true,
            source: 'extraction',
          });
          expect(replay).toMatchObject({ saved: false, occasion: { id: corrected.id } });
        }
        expect(await read.listOccasions(targetId)).toEqual(merged);
        expect((await labels()).get(targetId)).toBe('27 November · turns 110 tomorrow');
      }

      if (process.env.C4_AGE_READBACK === '1') {
        const readback = await Promise.all(
          people.map(async ({ name, id }) => ({
            name,
            occasions: (await read.listOccasions(id)).map(
              ({ id, kind, month, day, year, ownerConfirmed }) => ({
                id,
                kind,
                month,
                day,
                year,
                ownerConfirmed,
              }),
            ),
            initialLabel: displayed.get(id),
          })),
        );
        console.log(`C4_AGE_READBACK ${JSON.stringify({ driver, now, readback, correctedLabel })}`);
      }
    } finally {
      vi.useRealTimers();
      await pg?.dispose(people.map(({ id }) => id));
      if (store) await disposeStore(store);
    }
  });
}
