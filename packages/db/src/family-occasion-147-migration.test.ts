import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type HouseholdHandoffPlan, householdHandoffRecord } from '@assistant/persistence';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { expect, it } from 'vitest';
import { emailIngestFixture } from '../../persistence/src/signal-test-scenarios.js';
import { withDisposableTestDatabase } from './disposable-test-database.js';
import { createPostgresGoogleCalendarConnectionRepository } from './google-calendar-connection-repository.js';
import { createPostgresHouseholdHandoffRepository } from './household-handoffs.js';
import { createPostgresHomeWeatherRepository } from './owner-context-repository.js';
import { createPostgresSavedPlacesRepository } from './saved-places.js';
import * as schema from './schema.js';
import { createPostgresSignalRepository } from './signals.js';

const migrationsFolder = fileURLToPath(new URL('../drizzle/', import.meta.url));
const journal: { entries: { idx: number; tag: string; when: number }[] } = JSON.parse(
  await readFile(join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
);

it('upgrades a populated 0146 household through 0148, preserving each prior ledger and record', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'assistant-c5-146-to-147-'));
  const entries = journal.entries.filter(({ idx }) => idx <= 148);
  expect(entries.slice(-7).map(({ tag }) => tag)).toEqual([
    '0142_signal_store',
    '0143_google_household_calendar_choices',
    '0144_home_weather',
    '0145_saved_places',
    '0146_household_handoffs',
    '0147_family_occasion_deceased',
    '0148_google_household_attribution',
  ]);
  const selectThrough = (index: number) =>
    writeFile(
      join(folder, 'meta/_journal.json'),
      JSON.stringify({
        ...journal,
        entries: entries.filter(({ idx }) => idx <= index),
      }),
    );
  try {
    await mkdir(join(folder, 'meta'));
    await Promise.all(
      entries.map(({ tag }) =>
        copyFile(join(migrationsFolder, `${tag}.sql`), join(folder, `${tag}.sql`)),
      ),
    );
    await selectThrough(146);
    await withDisposableTestDatabase(
      async (client) => {
        const db = drizzle(client, { schema });
        const owner = randomUUID();
        const ownerContactId = randomUUID();
        const relative = randomUUID();
        const birthdayId = randomUUID();
        const observed = new Date('2026-10-08T12:00:00Z');
        await client`insert into agents (id, name, email, workspace_prefix)
        values (${owner}, 'Synthetic owner', 'c5-owner@example.test', 'synthetic')`;
        await client`insert into contacts (id, name, trust, relationship) values
        (${ownerContactId}, 'Example Owner', 'owner', ''),
        (${relative}, 'Wren Vale', 'known', 'niece')`;
        // A real predecessor row cannot refer to the new column.
        await client`insert into occasions (id, agent_id, contact_id, kind, month, day, owner_confirmed)
        values (${birthdayId}, ${owner}, ${relative}, 'birthday', 4, 9, true)`;

        const signals = createPostgresSignalRepository(db);
        const mail = emailIngestFixture(
          owner,
          'Invoice C5-SYN-104: USD 42.15 is due on October 23, 2026.',
          observed,
        );
        await db.insert(schema.emailIngest).values(mail);
        const signal = await signals.record({
          agentId: owner,
          emailIngestId: mail.id,
          at: observed,
          subjectPersonIds: ['synthetic-owner'],
        });
        const connectionId = randomUUID();
        const state = {
          version: 1,
          adopted: true,
          ownerId: owner,
          revision: 1,
          flow: null,
          connection: {
            id: connectionId,
            credentialVersion: 0,
            scopes: [],
            status: 'connected',
            account: { subject: 'synthetic-subject', email: 'c5-family@example.test' },
            connectedAt: observed.toISOString(),
            refreshTokenEncrypted: 'fixture',
            accessTokenEncrypted: null,
            accessTokenExpiresAt: null,
            refreshLease: null,
          },
        };
        await client`insert into google_calendar_connections (agent_id, state)
        values (${owner}, ${JSON.stringify(state)}::text::jsonb)`;
        const calendar = createPostgresGoogleCalendarConnectionRepository(db);
        const household = {
          revision: randomUUID(),
          choices: [
            { id: 'family@example.test', purpose: 'household' as const },
            { id: 'work@example.test', purpose: 'work_free_busy' as const },
          ],
        };
        expect(await calendar.saveHousehold(owner, connectionId, null, household)).toBe(true);

        const weather = createPostgresHomeWeatherRepository(db);
        const home = {
          city: 'Juniper Bay',
          enabled: true,
          revision: randomUUID(),
          lat: 38.5,
          lng: -120.5,
        };
        expect(await weather.setHomeWeather(owner, home)).toBe(true);
        const places = createPostgresSavedPlacesRepository(db);
        const place = {
          id: randomUUID(),
          revision: randomUUID(),
          details: { category: 'school' as const, label: 'Oak School', address: '1 Example Lane' },
        };
        expect(
          await places.change(owner, { ...place, generation: null, expectedRevision: null }),
        ).toBe(true);
        const start = '2026-10-08T16:00:00Z';
        const end = '2026-10-08T17:00:00Z';
        const appointment = {
          calendarId: 'family@example.test',
          eventId: 'appointment-a',
          subjectId: relative,
          start,
          end,
          destination: 'Oak Center',
        };
        const plan: HouseholdHandoffPlan = {
          id: randomUUID(),
          connectionId,
          ownerContactId,
          recipientId: relative,
          recipientEmail: 'c5-recipient@example.test',
          recipientPhone: '+12025550102',
          ownerCalendarIds: [appointment.calendarId],
          ownerOrigin: 'Juniper Bay',
          keeps: appointment,
          currentlyCovers: { ...appointment, eventId: 'appointment-b' },
          availabilityStart: start,
          availabilityEnd: end,
          sharing: { googleSubject: 'synthetic-recipient', tripOrigin: 'Example Park' },
        };
        const handoff = householdHandoffRecord.parse({
          agentId: owner,
          revision: randomUUID(),
          plan,
        });
        const handoffs = createPostgresHouseholdHandoffRepository(db);
        expect(await handoffs.change(null, handoff)).toBe(true);
        const ledger = () =>
          client`select hash, created_at::text as "at" from drizzle.__drizzle_migrations order by id`;
        const before = await ledger();
        expect(before).toHaveLength(147);
        const placesBefore = await places.list(owner);

        const migration = entries.find(({ idx }) => idx === 147);
        if (!migration) throw new Error('Missing C5 migration');
        const hash = createHash('sha256')
          .update(await readFile(join(folder, `${migration.tag}.sql`)))
          .digest('hex');
        const expectedLedger = [...before, { hash, at: String(migration.when) }];
        await selectThrough(147);
        for (const pass of ['upgrade', 'repeat'] as const) {
          await migrate(db, { migrationsFolder: folder });
          expect(await ledger()).toEqual(expectedLedger);
          expect(await signals.get(owner, signal.id)).toEqual(signal);
          expect((await calendar.get(owner))?.household).toEqual(household);
          expect(await weather.getHomeWeather(owner)).toEqual(home);
          expect(await places.list(owner)).toEqual(placesBefore);
          expect(await handoffs.read(owner)).toEqual(handoff);
          const [birthday] = await client`select id, owner_confirmed, deceased from occasions
          where id = ${birthdayId}`;
          expect(birthday).toEqual({ id: birthdayId, owner_confirmed: true, deceased: false });
          console.log(
            `C5_147_MIGRATION ${JSON.stringify({
              pass,
              previousEntries: before.length,
              entries: expectedLedger.length,
              hash,
              retained: [
                'signal',
                'household calendar choices',
                'enabled Home',
                'saved place',
                'D3 plan',
                'confirmed legacy birthday',
              ],
              legacyDeceased: birthday?.deceased,
            })}`,
          );
        }
        const checkpoint = async () => {
          const rows = await client`select
            (select to_jsonb(g) from google_calendar_connections g where g.agent_id = ${owner}) as oauth,
            (select to_jsonb(p) from google_household_calendar_choices p where p.agent_id = ${owner}) as picker,
            (select to_jsonb(a) from agents a where a.id = ${owner}) as agent,
            (select to_jsonb(h) from household_handoffs h where h.agent_id = ${owner}) as handoff,
            (select to_jsonb(b) from occasions b where b.id = ${birthdayId}) as birthday`;
          return [rows[0], await signals.get(owner, signal.id), await places.list(owner)];
        };
        // A populated C5 row carries the explicit new value before the C6 upgrade.
        await client`update occasions set deceased = true where id = ${birthdayId}`;
        const preserved147 = await checkpoint();
        const c6 = entries.find(({ idx }) => idx === 148);
        expect(c6).toMatchObject({
          idx: 148,
          tag: '0148_google_household_attribution',
          when: 1795717725181,
        });
        const c6Hash = createHash('sha256')
          .update(await readFile(join(folder, `${c6?.tag}.sql`)))
          .digest('hex');
        expect(c6Hash).toBe('3de6874868e0c2ccd2f6f699b65dec63d15c00205a9eed3460ed7e74e35e17d5');
        await selectThrough(148);
        await migrate(db, { migrationsFolder: folder });
        expect(await ledger()).toEqual([...expectedLedger, { hash: c6Hash, at: String(c6?.when) }]);
        expect(await checkpoint()).toEqual(preserved147);
        expect(await db.select().from(schema.googleHouseholdAttribution)).toEqual([]);
        const revision = randomUUID();
        expect(
          await calendar.saveHouseholdRole?.(
            owner,
            connectionId,
            household.revision,
            revision,
            relative,
            'relative',
          ),
        ).toBe(true);
        const stored = await db.select().from(schema.googleHouseholdAttribution);
        expect(stored).toHaveLength(1);
        await migrate(db, { migrationsFolder: folder });
        expect(await ledger()).toEqual([...expectedLedger, { hash: c6Hash, at: String(c6?.when) }]);
        expect(await checkpoint()).toEqual(preserved147);
        expect(await db.select().from(schema.googleHouseholdAttribution)).toEqual(stored);
      },
      { migrationsFolder: folder },
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 90_000);
