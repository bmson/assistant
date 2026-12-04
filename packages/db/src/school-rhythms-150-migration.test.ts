import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { expect, it } from 'vitest';
import { emailIngestFixture } from '../../persistence/src/signal-test-scenarios.js';
import { withDisposableTestDatabase } from './disposable-test-database.js';
import { createPostgresGoogleCalendarConnectionRepository } from './google-calendar-connection-repository.js';
import { createPostgresHouseholdCalendarConsentRepository } from './household-calendar-consent.js';
import { createPostgresHouseholdHandoffRepository } from './household-handoffs.js';
import { createPostgresHomeWeatherRepository } from './owner-context-repository.js';
import { createPostgresSavedPlacesRepository } from './saved-places.js';
import * as schema from './schema.js';
import { createPostgresSchoolRhythmRepository } from './school-rhythms.js';
import { createPostgresSignalRepository } from './signals.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const migrations = join(packageRoot, 'drizzle');
const journal = JSON.parse(await readFile(join(migrations, 'meta/_journal.json'), 'utf8')) as {
  entries: Array<{ idx: number; tag: string; when: number }>;
};
const migration150Hash = '31b6db0a103729d278dc14fce48c66ebb4a0c98f43cb58946534eda5467d587b';

it('applies the frozen tail through 154 on populated 150 and preserves earlier records on repeat', async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'assistant-school-149-to-150-'));
  try {
    const next = journal.entries[150];
    expect(next).toMatchObject({ idx: 150, tag: '0150_school_rhythms', when: 1795720739402 });
    const hash = createHash('sha256')
      .update(await readFile(join(migrations, `${next?.tag}.sql`)))
      .digest('hex');
    expect(hash).toBe(migration150Hash);
    const entries = journal.entries.slice(0, 150);
    expect(entries.at(-1)?.tag).toBe('0149_household_calendar_consents');
    await mkdir(join(prefix, 'meta'));
    await writeFile(join(prefix, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
    await Promise.all(
      entries.map(({ tag }) => symlink(join(migrations, `${tag}.sql`), join(prefix, `${tag}.sql`))),
    );
    await withDisposableTestDatabase(
      async (client) => {
        const owner = randomUUID();
        const activeChild = randomUUID();
        const clearedChild = randomUUID();
        const connectionId = randomUUID();
        const selectionRevision = randomUUID();
        const attributionRevision = randomUUID();
        const calendarId = 'school@example.test';
        const now = '2026-11-26T17:00:00Z';
        const db = drizzle(client, { schema });
        const b2 = createPostgresGoogleCalendarConnectionRepository(db);
        const g4 = createPostgresHouseholdCalendarConsentRepository(db);
        const d3 = createPostgresHouseholdHandoffRepository(db);
        const school = createPostgresSchoolRhythmRepository(db);
        // Insert only columns installed in this historical prefix. The current
        // Drizzle table would also emit defaults for columns added after 0154.
        await client`insert into agents (id, name, email, workspace_prefix)
          values (${owner}, 'Fixture Owner', 'owner@example.test', 'fixture')`;
        await db.insert(schema.googleCalendarConnections).values({
          agentId: owner,
          state: {
            version: 1,
            ownerId: owner,
            revision: 4,
            adopted: true,
            flow: null,
            connection: {
              id: connectionId,
              credentialVersion: 2,
              refreshLease: null,
              status: 'connected',
              account: { subject: 'fixture-owner', email: 'owner@example.test' },
              scopes: ['openid', 'email', 'https://www.googleapis.com/auth/calendar.readonly'],
              connectedAt: now,
              refreshTokenEncrypted: 'sealed-fixture',
              accessTokenEncrypted: null,
              accessTokenExpiresAt: null,
            },
          },
        });
        await db.insert(schema.googleHouseholdCalendarChoices).values({
          agentId: owner,
          settings: {
            connectionId,
            revision: selectionRevision,
            choices: [{ id: calendarId, purpose: 'school' }],
          },
        });
        await db.insert(schema.googleHouseholdAttribution).values({
          agentId: owner,
          settings: {
            version: 1,
            ownerId: owner,
            state: 'active',
            connectionId,
            selectionRevision,
            revision: attributionRevision,
            rules: [],
            roles: [
              { contactId: activeChild, role: 'child' },
              { contactId: clearedChild, role: 'child' },
            ],
          },
        });
        const invited = 'other-adult@example.test';
        const consent = {
          revision: randomUUID(),
          invitation: { id: randomUUID(), email: invited },
          participant: {
            generation: randomUUID(),
            subject: 'fixture-adult',
            email: invited,
            sealedRefreshToken: 'sealed-fixture-adult',
            grant: {
              calendarId: 'other@example.test',
              label: 'Fixture adult',
              audience: 'owner_settings' as const,
              audienceEmail: 'owner@example.test',
              visibility: 'busy' as const,
            },
            consumerGrants: {
              agenda: {
                calendarId: 'other@example.test',
                label: 'Fixture agenda',
                audienceEmail: 'owner@example.test',
                visibility: 'busy' as const,
              },
              briefing: null,
            },
          },
        };
        const appointment = {
          calendarId,
          eventId: 'fixture-appointment',
          subjectId: activeChild,
          start: now,
          end: '2026-11-26T17:30:00Z',
          destination: '100 Fixture Ave',
        };
        const handoff = {
          agentId: owner,
          revision: randomUUID(),
          plan: {
            id: randomUUID(),
            connectionId,
            ownerContactId: owner,
            recipientId: randomUUID(),
            recipientEmail: invited,
            recipientPhone: '+12025550102',
            ownerCalendarIds: [calendarId],
            ownerOrigin: '200 Fixture Ave',
            keeps: appointment,
            currentlyCovers: { ...appointment, eventId: 'fixture-second' },
            availabilityStart: now,
            availabilityEnd: '2026-11-26T19:00:00Z',
            sharing: { googleSubject: 'fixture-adult', tripOrigin: '300 Fixture Ave' },
          },
        };
        expect(await g4.replace(owner, null, consent)).toBe(true);
        expect(await d3.change(null, handoff)).toBe(true);
        const signals = createPostgresSignalRepository(db);
        const mail = emailIngestFixture(
          owner,
          'Invoice SYN-150: USD 42.15 is due on November 28, 2026.',
          new Date(now),
        );
        await db.insert(schema.emailIngest).values(mail);
        const signal = await signals.record({
          agentId: owner,
          emailIngestId: mail.id,
          at: new Date(now),
          subjectPersonIds: ['fixture-owner'],
        });
        const weather = createPostgresHomeWeatherRepository(db);
        const home = {
          revision: randomUUID(),
          city: 'Fixture Bay',
          lat: 38.5,
          lng: -120.5,
          enabled: true,
        };
        expect(await weather.setHomeWeather(owner, home)).toBe(true);
        const places = createPostgresSavedPlacesRepository(db);
        const place = {
          id: randomUUID(),
          revision: randomUUID(),
          details: {
            category: 'school' as const,
            label: 'Fixture School',
            address: '100 Fixture Ave',
          },
        };
        expect(
          await places.change(owner, { ...place, generation: null, expectedRevision: null }),
        ).toBe(true);
        const occasion = randomUUID();
        await client`insert into contacts (id,name,trust,relationship)
          values (${activeChild},'Fixture Child','known','child')`;
        await client`insert into occasions (id,agent_id,contact_id,kind,month,day,owner_confirmed,deceased)
          values (${occasion},${owner},${activeChild},'birthday',4,9,true,true)`;
        const readOccasion = () => client`select * from occasions where id=${occasion}`;
        const readPrior = () =>
          Promise.all([
            b2.get(owner),
            b2.getHousehold?.(owner),
            g4.read(owner),
            d3.read(owner),
            signals.get(owner, signal.id),
            weather.getHomeWeather(owner),
            places.list(owner),
            readOccasion(),
          ]);
        const prior = await readPrior();
        expect(prior.slice(2)).toEqual([
          consent,
          handoff,
          signal,
          home,
          { generation: null, places: [place] },
          [expect.objectContaining({ owner_confirmed: true, deceased: true })],
        ]);
        const ledger = () =>
          client<
            { hash: string; at: string }[]
          >`select hash, created_at::text as at from drizzle.__drizzle_migrations order by id`;
        const before = [...(await ledger())];
        expect(before).toHaveLength(150);
        expect(
          (await client`select to_regclass('public.school_rhythms') as school`)[0]?.school,
        ).toBeNull();

        await symlink(
          join(migrations, '0150_school_rhythms.sql'),
          join(prefix, '0150_school_rhythms.sql'),
        );
        await writeFile(
          join(prefix, 'meta/_journal.json'),
          JSON.stringify({ ...journal, entries: journal.entries.slice(0, 151) }),
        );
        await migrate(db, { migrationsFolder: prefix });
        const predecessor = [...before, { hash: migration150Hash, at: '1795720739402' }];
        expect(await ledger()).toEqual(predecessor);
        expect(await readPrior()).toEqual(prior);
        expect(await school.read(owner, activeChild)).toBeNull();
        expect(await db.select().from(schema.schoolRhythms)).toEqual([]);

        const active = {
          ownerId: owner,
          childId: activeChild,
          revision: randomUUID(),
          schoolId: randomUUID(),
          settings: {
            schoolName: 'Fixture School',
            calendarId,
            placeId: null,
            timeZone: 'America/Los_Angeles',
            weekdays: [1, 2, 3, 4, 5],
            careStart: '08:00',
            dismissal: '14:30',
            careEnd: '17:00',
            adjustments: [],
          },
          permission: {
            provider: 'google' as const,
            calendarId,
            connectionId,
            selectionRevision,
            attributionRevision,
          },
        };
        expect(await school.change(null, active)).toBe(true);
        const second = {
          ...active,
          childId: clearedChild,
          revision: randomUUID(),
          schoolId: randomUUID(),
        };
        const cleared = {
          ...second,
          revision: randomUUID(),
          schoolId: null,
          settings: null,
          permission: null,
        };
        expect(await school.change(null, second)).toBe(true);
        expect(await school.change(second.revision, cleared)).toBe(true);
        const rows = [
          ...(await client`select *, xmin::text as row_version from school_rhythms order by id`),
        ];

        expect(
          (await client`select to_regclass('public.commitment_digest_mentions') as receipts`)[0]
            ?.receipts,
        ).toBeNull();
        const upgraded = [
          ...predecessor,
          {
            hash: '6ae218468f39523cb9081d2e5d553a5d5a67e48e470897f9b7020e4ff5362ab4',
            at: '1795748687154',
          },
          {
            hash: 'd39f313f6fd29ab38138a23d0cfe71a545dff6d86343fd08f22cc6e57a4094ad',
            at: '1795749565065',
          },
          {
            hash: '4df4b8ac44b5075af58a53c5b6af193ff475f45e18773c432c2fa5a00a083127',
            at: '1795753810167',
          },
          {
            hash: 'efa0ad11fb096da78472d962e1447b45f6e9559971c6786566382dec8401eed7',
            at: '1795755321865',
          },
        ];
        // Keep this historical fixture on the same four forward migrations on every later head.
        const entriesThrough154 = journal.entries.slice(0, 155);
        expect(entriesThrough154.at(-1)?.tag).toBe('0154_calendar_change_digests');
        await Promise.all(
          entriesThrough154
            .slice(151)
            .map(({ tag }) => symlink(join(migrations, `${tag}.sql`), join(prefix, `${tag}.sql`))),
        );
        await writeFile(
          join(prefix, 'meta/_journal.json'),
          JSON.stringify({ ...journal, entries: entriesThrough154 }),
        );
        await migrate(db, { migrationsFolder: prefix });
        expect(await ledger()).toEqual(upgraded);
        const receipt = {
          id: 'fixture-delivery-receipt',
          agentId: owner,
          momentKey: 'rsvp-pending:first:fixture-invitation',
          messageId: 'fixture-saved-message',
          deliveredAt: new Date(now),
        };
        await db.insert(schema.commitmentDigestMentions).values(receipt);

        await migrate(db, { migrationsFolder: prefix });
        expect(await ledger()).toEqual(upgraded);
        expect(await db.select().from(schema.commitmentDigestMentions)).toEqual([receipt]);
        expect(await readPrior()).toEqual(prior);
        expect(await school.read(owner, activeChild)).toEqual(active);
        expect(await school.read(owner, clearedChild)).toEqual(cleared);
        expect(
          await client`select *, xmin::text as row_version from school_rhythms order by id`,
        ).toEqual(rows);
        expect(await school.change(second.revision, second)).toBe(false);
      },
      { migrationsFolder: prefix },
    );
  } finally {
    await rm(prefix, { recursive: true, force: true });
  }
}, 120_000);
