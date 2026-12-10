import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { emptyHouseholdMailConsent, shippingLeadRevision } from '@assistant/persistence';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { expect, it, vi } from 'vitest';
import { saveLeaveTrip } from '../../application/src/leave-trip.js';
import { createNewsProfileService } from '../../application/src/news-profile.js';
import {
  mailMoment,
  persistNextPulseMoment,
  postgresPulseRepository,
} from '../../core/src/proactive/pulse.js';
import { runBriefing } from '../../core/src/workflow/briefing.js';
import { emailIngestFixture } from '../../persistence/src/signal-test-scenarios.js';
import { createPostgresApplicationChatPersistence } from './application-chat-repository.js';
import { createPostgresEmailSyncRepository } from './email-sync-repository.js';
import { createPostgresFamilyOccasionWriter } from './family-occasion-review.js';
import { createPostgresGoogleCalendarConnectionRepository } from './google-calendar-connection-repository.js';
import { createPostgresHouseholdHandoffRepository } from './household-handoffs.js';
import { createPostgresHouseholdMailConsentRepository } from './household-mail-consent.js';
import { createPostgresLeaveTripRepository, postgresLeaveTripAuthority } from './leave-trips.js';
import {
  qualifyMemoryWitnessRoleImages,
  runMemoryWitnessMigrationImage,
} from './memory-witness-role-qualification.js';
import { createPostgresNewsProfileRepository } from './news-profile-repository.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { createPostgresPulseMailFeedbackRepository } from './pulse-mail-feedback-repository.js';
import { createPostgresSavedPlacesRepository } from './saved-places.js';
import * as schema from './schema.js';
import { createPostgresSchoolRhythmRepository } from './school-rhythms.js';
import { createPostgresSignalRepository } from './signals.js';
import { allocateTestTarget, assertAllocatedTestTarget } from './test-target.js';
import { createPostgresWeeklyCarePlanRepository } from './weekly-care-plans.js';

const folder = fileURLToPath(new URL('../drizzle/', import.meta.url));
const journal = JSON.parse(await readFile(join(folder, 'meta/_journal.json'), 'utf8'));
const imagesReceipt = process.env.ASSISTANT_MEMORY_WITNESS_IMAGE_RECEIPT;
const localSourceProof = process.env.ASSISTANT_SCHEMA161_SOURCE_PROOF === '1';
const predecessorReceipt = process.env.ASSISTANT_SCHEMA158_IMAGE_RECEIPT;
const predecessorImage = {
  sourceSha: '72510bdc52420a23e4cdb8d415de6343e56744ec',
  contractSha256: '34a8f8c81761537fdc4fe9b2d7b27efbef7e756cf4663beb816af9ccaca5ac61',
};

async function migrateCandidate(databaseUrl: string) {
  if (imagesReceipt) return runMemoryWitnessMigrationImage(imagesReceipt, databaseUrl);
  await promisify(execFile)('pnpm', ['exec', 'tsx', 'src/migrate.ts'], {
    cwd: join(folder, '..'),
    timeout: 60_000,
    env: { ...process.env, DATABASE_URL: databaseUrl, TEST_DATABASE_URL: databaseUrl },
  });
}

async function extendPopulatedPrefix(
  client: ReturnType<typeof postgres>,
  directory: string,
  index: number,
  tag: string,
) {
  expect(journal.entries[index]?.tag).toBe(tag);
  await writeFile(join(directory, tag + '.sql'), await readFile(join(folder, tag + '.sql')));
  await writeFile(
    join(directory, 'meta/_journal.json'),
    JSON.stringify({ ...journal, entries: journal.entries.slice(0, index + 1) }),
  );
  await bounded(
    tag + ' prefix construction',
    90_000,
    migrate(drizzle(client), { migrationsFolder: directory }),
  );
}

async function bounded<T>(name: string, ms: number, operation: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`${name} exceeded ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function dropOwnedDatabase(
  admin: ReturnType<typeof postgres>,
  target: ReturnType<typeof allocateTestTarget>,
): Promise<{ ownershipMarkerVerified: boolean; dropped: boolean; absenceVerified: true }> {
  const rows = await admin<{ databaseName: string; marker: string | null }[]>`
    SELECT datname AS "databaseName",shobj_description(oid,'pg_database') AS marker
    FROM pg_database WHERE datname=${target.databaseName}`;
  if (rows.length && rows[0]?.marker !== `assistant-test-target:${target.token}`)
    throw new Error('Refusing to drop an unowned migration qualification database.');
  const dropped = rows.length > 0;
  if (dropped) await admin.unsafe(`DROP DATABASE "${target.databaseName}" WITH (FORCE)`);
  const remaining = await admin<{ databaseName: string }[]>`
    SELECT datname AS "databaseName" FROM pg_database WHERE datname=${target.databaseName}`;
  if (remaining.length)
    throw new Error('Owned migration qualification database remains after DROP.');
  return {
    ownershipMarkerVerified: rows.length > 0,
    dropped,
    absenceVerified: true,
  };
}

it.skipIf(!imagesReceipt && !localSourceProof && !predecessorReceipt)(
  imagesReceipt
    ? 'qualifies the schema 161 migration image, runtime readiness, and Pulse preferences'
    : 'preserves a populated schema 160 installation through two source migrator runs at 161',
  async () => {
    if (imagesReceipt && !process.env.ASSISTANT_MEMORY_WITNESS_EXPECTED_SOURCE_SHA)
      throw new Error('Candidate image qualification requires the expected candidate source SHA.');
    if (predecessorReceipt && !imagesReceipt)
      throw new Error('Exact predecessor qualification also requires a candidate image receipt.');
    assertAllocatedTestTarget({
      databaseUrl: process.env.DATABASE_URL,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
    });
    const target = allocateTestTarget(process.env.DATABASE_URL);
    const adminUrl = new URL(target.databaseUrl);
    adminUrl.pathname = '/postgres';
    const admin = postgres(adminUrl.toString(), {
      max: 1,
      connect_timeout: 10,
      onnotice: () => {},
    });
    let prefixDir: string | undefined;
    let created = false;
    let client: ReturnType<typeof postgres> | undefined;
    let primaryError: unknown;
    let databaseClosure:
      | {
          ownershipMarkerVerified: boolean;
          dropped: boolean;
          absenceVerified: true;
        }
      | undefined;
    try {
      await admin`SET statement_timeout = '15s'`;
      prefixDir = await mkdtemp(join(tmpdir(), 'assistant-memory-witness-role-161-'));
      await admin.unsafe(`CREATE DATABASE "${target.databaseName}"`);
      created = true;
      await admin.unsafe(
        `COMMENT ON DATABASE "${target.databaseName}" IS 'assistant-test-target:${target.token}'`,
      );
      client = postgres(target.databaseUrl, {
        max: 1,
        connect_timeout: 10,
        onnotice: () => {},
      });
      await client`SET statement_timeout = '30s'`;

      // Keep the original 0134 witnesses while building the populated predecessor one schema at a time.
      const forwardEntries = journal.entries.slice(135);
      expect(forwardEntries.map((entry: { tag: string }) => entry.tag)).toEqual([
        '0135_memory_write_witness',
        '0136_google_calendar_connections',
        '0137_estimated_cost_approval',
        '0138_mcp_oauth_state',
        '0139_research_assignment_state',
        '0140_cost_event_accounted_at',
        '0141_bill_email_evidence',
        '0142_signal_store',
        '0143_google_household_calendar_choices',
        '0144_home_weather',
        '0145_saved_places',
        '0146_household_handoffs',
        '0147_family_occasion_deceased',
        '0148_google_household_attribution',
        '0149_household_calendar_consents',
        '0150_school_rhythms',
        '0151_commitment_digest_mentions',
        '0152_weekly_care_plans',
        '0153_household_mail_consents',
        '0154_calendar_change_digests',
        '0155_occasion_reminders',
        '0156_leave_trips',
        '0157_pulse_mail_feedback',
        '0158_birthday_preparation_receipt',
        '0159_news_profile',
        '0160_proactive_ping_pulse_origin',
        '0161_pulse_kind_preferences',
      ]);
      const expectedForwardLedger = await Promise.all(
        forwardEntries.map(async (entry: { tag: string; when: number }) => ({
          hash: createHash('sha256')
            .update(await readFile(join(folder, `${entry.tag}.sql`)))
            .digest('hex'),
          createdAt: String(entry.when),
        })),
      );
      const prefixEntries = journal.entries.slice(0, 135);
      expect(prefixEntries).toHaveLength(135);
      expect(prefixEntries.at(-1)?.tag).toBe('0134_owner_memory_creation');
      await mkdir(join(prefixDir, 'meta'));
      await writeFile(
        join(prefixDir, 'meta/_journal.json'),
        JSON.stringify({ ...journal, entries: prefixEntries }),
      );
      for (const entry of prefixEntries)
        await writeFile(
          join(prefixDir, `${entry.tag}.sql`),
          await readFile(join(folder, `${entry.tag}.sql`)),
        );
      await bounded(
        'populated 0134 prefix construction',
        90_000,
        migrate(drizzle(client), { migrationsFolder: prefixDir }),
      );

      const owner = randomUUID();
      const legacyMemoryId = randomUUID();
      const legacyReservationId = randomUUID();
      const legacyCostEventId = randomUUID();
      const legacyMcpId = randomUUID();
      const legacyContent = 'Legacy owner corrected note at migration 0134';
      const contentHash = createHash('sha256').update(legacyContent).digest('hex');
      const priorContentHash = 'a'.repeat(64);
      const ownerCorrection = {
        version: 1,
        correctedByOwner: true,
        priorContentHash,
        currentContentHash: contentHash,
        correctedAt: '2026-11-01T00:00:00.000Z',
      };
      await client`INSERT INTO agents (id,name,email,workspace_prefix,timezone,locale,signature) VALUES (${owner},'Synthetic role qualification owner',${`${owner}@memory-witness.invalid`},${`workspace/${owner}`},'America/Los_Angeles','is','Synthetic owner signature')`;
      // drizzle(client) installs transparent JSON serializers. Bind serialized
      // fixtures as text so both this client and the later fresh client agree.
      await client`
      INSERT INTO memories
        (id,agent_id,category,kind,content,content_hash,source,owner_confirmed,pinned,origin_trust,owner_correction)
      VALUES
        (${legacyMemoryId},${owner},'knowledge','fact',${legacyContent},${contentHash},'manual',true,true,'owner',${JSON.stringify(ownerCorrection)}::text::jsonb)
    `;
      const [preMigrationColumn] = await client`
      SELECT count(*)::int AS count FROM information_schema.columns
      WHERE table_schema='public' AND table_name='memories' AND column_name='memory_write_witness'`;
      expect(preMigrationColumn?.count).toBe(0);
      await client`
        INSERT INTO cost_reservations (id,source,estimated_usd,status,unknown_reason)
        VALUES (${legacyReservationId},'model',0.125001,'unknown','synthetic pre-migration outcome')`;
      await client`
        INSERT INTO cost_events (id,source,usd)
        VALUES (${legacyCostEventId},'model',0.123000)`;
      await client`
        INSERT INTO mcp_connections (id,agent_id,name,endpoint,status,bearer_token_encrypted)
        VALUES (${legacyMcpId},${owner},'Fixture MCP','https://mcp.invalid/', 'ready','sealed-fixture')`;
      const previousEntries = journal.entries.slice(0, 152);
      expect(previousEntries.at(-1)?.tag).toBe('0151_commitment_digest_mentions');
      for (const entry of previousEntries.slice(prefixEntries.length))
        await writeFile(
          join(prefixDir, `${entry.tag}.sql`),
          await readFile(join(folder, `${entry.tag}.sql`)),
        );
      await writeFile(
        join(prefixDir, 'meta/_journal.json'),
        JSON.stringify({ ...journal, entries: previousEntries }),
      );
      await bounded(
        'populated 0151 prefix construction',
        90_000,
        migrate(drizzle(client), { migrationsFolder: prefixDir }),
      );
      const predecessor = drizzle(client, { schema });
      const firstForward = expectedForwardLedger[0];
      if (!firstForward) throw new Error('Schema 161 forward migration tail is missing.');
      const [legacyHome] = await client`
        SELECT home_weather AS choice, home_weather IS NULL AS "isSqlNull"
        FROM agents WHERE id=${owner}`;
      expect(legacyHome).toEqual({ choice: null, isSqlNull: true });
      const [legacySavedPlaces] = await client`
        SELECT count(*)::int AS count FROM saved_places WHERE agent_id=${owner}`;
      expect(legacySavedPlaces?.count).toBe(0);
      const [calendarTable] = await client`
        SELECT to_regclass('public.google_calendar_connections')::text AS "tableName"`;
      expect(calendarTable?.tableName).toBe('google_calendar_connections');
      const childId = randomUUID();
      const connectionId = randomUUID();
      const calendarState = {
        version: 1,
        adopted: true,
        ownerId: owner,
        revision: 0,
        connection: {
          id: connectionId,
          credentialVersion: 2,
          refreshLease: null,
          status: 'connected',
          account: { subject: 'fixture-owner', email: 'owner@example.test' },
          scopes: ['openid', 'email', 'https://www.googleapis.com/auth/calendar.readonly'],
          connectedAt: '2026-11-19T12:00:00Z',
          refreshTokenEncrypted: 'sealed-fixture',
          accessTokenEncrypted: null,
          accessTokenExpiresAt: null,
        },
        flow: null,
      };
      await client`INSERT INTO google_calendar_connections (agent_id,state) VALUES (${owner},${JSON.stringify(calendarState)}::text::jsonb)`;
      const householdSettings = {
        connectionId,
        revision: randomUUID(),
        choices: [
          { id: 'family@example.test', purpose: 'household' },
          { id: 'school@example.test', purpose: 'school' },
        ],
      };
      await client`
        INSERT INTO google_household_calendar_choices (agent_id, settings)
        VALUES (${owner}, ${JSON.stringify(householdSettings)}::text::jsonb)`;
      const [originalAttribution] = await client`
        SELECT count(*)::int AS count FROM google_household_attribution WHERE agent_id = ${owner}`;
      expect(originalAttribution?.count).toBe(0);
      const attributionSettings = {
        version: 1,
        ownerId: owner,
        connectionId: householdSettings.connectionId,
        selectionRevision: householdSettings.revision,
        revision: randomUUID(),
        state: 'active',
        rules: [],
        roles: [{ contactId: childId, role: 'child' }],
      };
      await client`
        INSERT INTO google_household_attribution (agent_id, settings)
        VALUES (${owner}, ${JSON.stringify(attributionSettings)}::text::jsonb)`;
      const [originalConsent] = await client`
        SELECT count(*)::int AS count FROM household_calendar_consents WHERE agent_id = ${owner}`;
      expect(originalConsent?.count).toBe(0);
      const consent = {
        revision: randomUUID(),
        recoveryEpoch: randomUUID(),
        invitation: null,
        participant: null,
      };
      await client`
        INSERT INTO household_calendar_consents (agent_id, state)
        VALUES (${owner}, ${JSON.stringify(consent)}::text::jsonb)`;
      const home = {
        revision: randomUUID(),
        city: 'Example City',
        lat: 38.5,
        lng: -120.5,
        enabled: true,
      };
      await client`UPDATE agents SET home_weather = ${JSON.stringify(home)}::text::jsonb WHERE id = ${owner}`;
      const place = {
        id: randomUUID(),
        revision: randomUUID(),
        details: { category: 'school', label: 'Example School', address: '1 Example Lane' },
      };
      await client`
        INSERT INTO saved_places (id, agent_id, revision, details)
        VALUES (${place.id}, ${owner}, ${place.revision}, ${JSON.stringify(place.details)}::text::jsonb)`;
      const beforeHandoffs = createPostgresHouseholdHandoffRepository(predecessor);
      expect(await beforeHandoffs.read(owner)).toBeNull();
      const handoff = { agentId: owner, revision: randomUUID(), plan: null };
      expect(await beforeHandoffs.change(null, handoff)).toBe(true);
      const observed = new Date('2026-11-19T12:00:00Z');
      const mail = emailIngestFixture(
        owner,
        'Invoice SYN-104: USD 42.15 is due on November 23, 2026.',
        observed,
      );
      await predecessor.insert(schema.emailIngest).values(mail);
      const signal = await createPostgresSignalRepository(predecessor).record({
        agentId: owner,
        emailIngestId: mail.id,
        at: observed,
        subjectPersonIds: ['fixture-owner'],
      });
      const ledger = (connection: ReturnType<typeof postgres>) => connection`
        SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY created_at,id`;
      const previousLedger = [...(await ledger(client))];
      expect(previousLedger.slice(prefixEntries.length)).toEqual(
        expectedForwardLedger.slice(0, previousEntries.length - prefixEntries.length),
      );
      const forwardEntry = (tag: string) => {
        const index = forwardEntries.findIndex((entry: { tag: string }) => entry.tag === tag);
        const value = expectedForwardLedger[index];
        if (!value) throw new Error(`Missing forward migration ${tag}`);
        return value;
      };
      const careMigration = forwardEntry('0152_weekly_care_plans');
      expect(careMigration).toEqual({
        hash: 'd39f313f6fd29ab38138a23d0cfe71a545dff6d86343fd08f22cc6e57a4094ad',
        createdAt: '1795749565065',
      });
      const mailMigration = forwardEntry('0153_household_mail_consents');
      expect(mailMigration).toEqual({
        hash: '4df4b8ac44b5075af58a53c5b6af193ff475f45e18773c432c2fa5a00a083127',
        createdAt: '1795753810167',
      });
      const careLedger = [...previousLedger, careMigration];
      const mailLedger = [...careLedger, mailMigration];
      const calendarDigestMigration = forwardEntry('0154_calendar_change_digests');
      expect(calendarDigestMigration).toEqual({
        hash: 'efa0ad11fb096da78472d962e1447b45f6e9559971c6786566382dec8401eed7',
        createdAt: '1795755321865',
      });
      const calendarDigestLedger = [...mailLedger, calendarDigestMigration];
      const occasionReminderMigration = forwardEntry('0155_occasion_reminders');
      expect(occasionReminderMigration).toEqual({
        hash: '6046672659e20fdd67a622a6405fbfdfc6c9611cf16abed2bb6d0aa00a4fdca9',
        createdAt: '1795760031103',
      });
      const occasionReminderLedger = [...calendarDigestLedger, occasionReminderMigration];
      const leaveTripMigration = forwardEntry('0156_leave_trips');
      expect(leaveTripMigration).toEqual({
        hash: 'f57fc7d44df2707ca08b5ce99f3e0ec574722bde3ec685df50f90cd877a88b4f',
        createdAt: '1795763903698',
      });
      const feedbackMigration = forwardEntry('0157_pulse_mail_feedback');
      expect(feedbackMigration).toEqual({
        hash: 'd2a0bed198116af1eb1768a2013370a56228624673e6b7b7db10237067be9c6e',
        createdAt: '1795768399035',
      });
      const preparationMigration = forwardEntry('0158_birthday_preparation_receipt');
      expect(preparationMigration).toEqual({
        hash: '55c893f92e04bf8d80aca21a4d031b6bc35a6cb7f08799843132810a1ff4e1aa',
        createdAt: '1795772937420',
      });
      const expectedLedger = [
        ...occasionReminderLedger,
        leaveTripMigration,
        feedbackMigration,
        preparationMigration,
        forwardEntry('0159_news_profile'),
        forwardEntry('0160_proactive_ping_pulse_origin'),
        forwardEntry('0161_pulse_kind_preferences'),
      ];
      const [previousCarePlanTable] =
        await client`SELECT to_regclass('public.weekly_care_plans') AS entry`;
      expect(previousCarePlanTable?.entry).toBeNull();
      const schools = createPostgresSchoolRhythmRepository(predecessor);
      const [legacySchools] =
        await client`SELECT count(*)::int AS count FROM school_rhythms WHERE agent_id=${owner}`;
      expect(legacySchools?.count).toBe(0);
      const calendarId = 'school@example.test';
      const school = {
        ownerId: owner,
        childId,
        revision: randomUUID(),
        schoolId: randomUUID(),
        settings: {
          schoolName: 'Fixture School',
          calendarId,
          placeId: place.id,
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
          connectionId: householdSettings.connectionId,
          selectionRevision: householdSettings.revision,
          attributionRevision: attributionSettings.revision,
        },
      };
      expect(await schools.change(null, school)).toBe(true);
      const secondSchool = {
        ...school,
        childId: randomUUID(),
        schoolId: randomUUID(),
        revision: randomUUID(),
      };
      const clearedSchool = {
        ...secondSchool,
        revision: randomUUID(),
        schoolId: null,
        settings: null,
        permission: null,
      };
      expect(await schools.change(null, secondSchool)).toBe(true);
      expect(await schools.change(secondSchool.revision, clearedSchool)).toBe(true);
      const digest = {
        id: 'fixture-commitment-digest',
        momentKey: 'commitment-digest:fixture',
        messageId: 'fixture-briefing-message',
        agentId: owner,
        deliveredAt: observed,
      };
      const moments = [
        { kind: 'event-lead', momentKey: 'event-lead:fixture', summary: 'Synthetic event' },
        {
          kind: 'commitment-due',
          momentKey: 'commitment:fixture',
          summary: 'Due within six hours',
        },
      ].map((moment) => ({
        id: randomUUID(),
        ...moment,
        agentId: owner,
        deliveredAt: observed,
        pinged: false,
      }));
      await predecessor.insert(schema.commitmentDigestMentions).values(digest);
      await predecessor.insert(schema.proactiveMoments).values(moments);
      await extendPopulatedPrefix(client, prefixDir, 152, '0152_weekly_care_plans');
      expect([...(await ledger(client))]).toEqual(careLedger);
      const [carePlanTable] =
        await client`SELECT to_regclass('public.weekly_care_plans')::text AS entry`;
      expect(carePlanTable?.entry).toBe('weekly_care_plans');
      const care = {
        ownerId: owner,
        childId,
        weekStart: '2026-11-23',
        schoolRevision: school.revision,
        revision: randomUUID(),
        expiresAt: '2026-11-30T08:00:00.000Z',
        days: [
          { date: '2026-11-26', kind: 'exempt' as const },
          { date: '2026-11-27', kind: 'confirmed' as const, camp: null, ownerCare: null },
        ],
      };
      const careRepository = createPostgresWeeklyCarePlanRepository(drizzle(client, { schema }));
      expect(await careRepository.read(owner, childId, care.weekStart)).toBeNull();
      expect(await careRepository.change(null, care)).toBe(true);
      const [previousMailTable] =
        await client`SELECT to_regclass('public.household_mail_consents') AS entry`;
      expect(previousMailTable?.entry).toBeNull();
      await extendPopulatedPrefix(client, prefixDir, 153, '0153_household_mail_consents');
      expect([...(await ledger(client))]).toEqual(mailLedger);
      const mailRepository = createPostgresHouseholdMailConsentRepository(
        drizzle(client, { schema }),
      );
      expect(await mailRepository.read(owner)).toBeNull();
      const mailState = emptyHouseholdMailConsent(randomUUID());
      expect(await mailRepository.replace(owner, null, mailState)).toBe(true);
      const [beforeDigest] =
        await client`SELECT to_regclass('public.calendar_change_digests') AS entry`;
      expect(beforeDigest?.entry).toBeNull();
      await extendPopulatedPrefix(client, prefixDir, 154, '0154_calendar_change_digests');
      expect([...(await ledger(client))]).toEqual(calendarDigestLedger);
      const upgraded = drizzle(client, { schema });
      expect(await upgraded.select().from(schema.calendarChangeDigests)).toEqual([]);
      const digestRepository = createPostgresGoogleCalendarConnectionRepository(upgraded, true);
      if (!digestRepository.readCalendarDigest || !digestRepository.commitCalendarDigest)
        throw new Error('The calendar digest preview repository is unavailable.');
      const initial = await digestRepository.readCalendarDigest(owner);
      if (!initial) throw new Error('The fixture owner has no eligible calendar selection.');
      expect(initial.state).toEqual({ baseline: [], changes: [] });
      expect(initial.authority.sourceId).toBe(connectionId);
      const firstEvent = {
        title: 'Fixture calendar visit',
        start: '2026-11-21T12:00:00Z',
        end: '2026-11-21T13:00:00Z',
        location: null,
      };
      const occurrence = {
        sourceId: connectionId,
        calendarId: 'family@example.test',
        occurrenceId: 'fixture-visit',
        providerEventId: 'fixture-visit',
        updatedAt: observed.getTime(),
        revision: 'first',
        event: firstEvent,
      };
      const observation = {
        authority: initial.authority,
        erasureFence: initial.erasureFence,
        observedAt: observed.getTime(),
        occurrences: [occurrence],
        revokedCalendarIds: [],
      };
      expect(await digestRepository.commitCalendarDigest(owner, observation)).toBe(true);
      const later = observed.getTime() + 60_000;
      const movedEvent = {
        ...firstEvent,
        start: '2026-11-21T13:00:00Z',
        end: '2026-11-21T14:00:00Z',
      };
      expect(
        await digestRepository.commitCalendarDigest(owner, {
          ...observation,
          observedAt: later,
          occurrences: [{ ...occurrence, updatedAt: later, revision: 'second', event: movedEvent }],
        }),
      ).toBe(true);
      const savedDigest = await digestRepository.readCalendarDigest(owner);
      expect(savedDigest?.state.changes).toHaveLength(1);
      expect(savedDigest?.state.changes[0]).toMatchObject({
        previous: firstEvent,
        current: movedEvent,
      });
      const birthdayId = randomUUID();
      await client`INSERT INTO contacts (id, name, trust, relationship)
        VALUES (${childId}, 'Synthetic birthday contact', 'known', 'child')`;
      await client`INSERT INTO occasions (id, agent_id, contact_id, kind, month, day, lead_days, owner_confirmed)
        VALUES (${birthdayId}, ${owner}, ${childId}, 'birthday', 12, 15, 7, true)`;
      const [birthdayBefore] = await client`
        SELECT to_jsonb(o) AS record FROM occasions o WHERE id=${birthdayId}`;
      expect(birthdayBefore?.record).toMatchObject({ id: birthdayId, lead_days: 7 });
      expect(birthdayBefore?.record).not.toHaveProperty('shipping_lead_days');
      await extendPopulatedPrefix(client, prefixDir, 155, '0155_occasion_reminders');
      expect([...(await ledger(client))]).toEqual(occasionReminderLedger);
      const [predecessorTripTable] =
        await client`SELECT to_regclass('public.leave_trips') AS entry`;
      expect(predecessorTripTable?.entry).toBeNull();
      const [birthdayAfter] = await client`
        SELECT to_jsonb(o) AS record FROM occasions o WHERE id=${birthdayId}`;
      expect(birthdayAfter?.record).toEqual({
        ...birthdayBefore?.record,
        shipping_lead_days: null,
        ship_reminder_occurrence: null,
        wish_reminder_occurrence: null,
      });
      const birthdayReceipts = {
        shipReminderOccurrence: '2037-12-15',
        wishReminderOccurrence: '2037-12-15',
      };
      // The current ORM knows about 0158, which does not exist on this prefix yet.
      await client`UPDATE occasions SET shipping_lead_days=14,
        ship_reminder_occurrence=${birthdayReceipts.shipReminderOccurrence},
        wish_reminder_occurrence=${birthdayReceipts.wishReminderOccurrence}
        WHERE id=${birthdayId}`;
      const readPriorBirthday = async (db: ReturnType<typeof postgres>) =>
        (
          await db`
        SELECT to_jsonb(o) - 'preparation_reminder_occurrence' AS record
        FROM occasions o WHERE id=${birthdayId}`
        )[0]?.record;
      const birthdayWithLead = await readPriorBirthday(client);
      expect(birthdayWithLead).toMatchObject({ id: birthdayId, shipping_lead_days: 14 });
      // Give the 0155 owner both confirmed endpoints and a selected Calendar.
      // Their existence must create no route consent when 0156 is applied.
      const origin = {
        id: randomUUID(),
        revision: randomUUID(),
        details: { category: 'work', label: 'Fixture Studio', address: '12 Example Road' },
      };
      await client`
        INSERT INTO saved_places (id, agent_id, revision, details)
        VALUES (${origin.id}, ${owner}, ${origin.revision}, ${JSON.stringify(origin.details)}::text::jsonb)`;
      const selectedAt155 = await client`
        SELECT settings FROM google_household_calendar_choices WHERE agent_id = ${owner}`;
      expect(selectedAt155).toEqual([{ settings: householdSettings }]);
      const rawLedger = (connection: ReturnType<typeof postgres>) => connection`
        SELECT id, hash, created_at::text AS "createdAt"
        FROM drizzle.__drizzle_migrations ORDER BY id`;
      const raw155Ledger = [...(await rawLedger(client))];
      expect(raw155Ledger).toHaveLength(156);
      const oldChat = randomUUID();
      const oldTask = randomUUID();
      const oldCall = randomUUID();
      await client`INSERT INTO conversations (id,agent_id,channel,trust)
        VALUES (${oldChat},${owner},'chat','owner')`;
      await client`INSERT INTO tasks (id,agent_id,conversation_id,type,status)
        VALUES (${oldTask},${owner},${oldChat},'chat_turn','waiting_approval')`;
      await client`INSERT INTO tool_calls (id,task_id,step,tool_name,risk)
        VALUES (${oldCall},${oldTask},0,'fixture.send','approval')`;
      await client`INSERT INTO approvals (task_id,tool_call_id,short_code,summary,expires_at)
        VALUES (${oldTask},${oldCall},'A156','Synthetic prior approval','2037-05-01T18:00:00Z')`;
      const approvalRow = (db: ReturnType<typeof postgres>) => db`
        SELECT to_jsonb(a) AS approval FROM approvals a WHERE a.task_id = ${oldTask}`;
      const oldApproval = await approvalRow(client);
      expect(oldApproval).toHaveLength(1);

      await extendPopulatedPrefix(client, prefixDir, 156, '0156_leave_trips');
      const first156Ledger = [...(await rawLedger(client))];
      expect(first156Ledger).toHaveLength(157);
      expect(first156Ledger.slice(0, -1)).toEqual(raw155Ledger);
      expect(first156Ledger.at(-1)).toMatchObject(leaveTripMigration ?? {});
      expect(await approvalRow(client)).toEqual(oldApproval);
      const [preFeedbackTable] =
        await client`SELECT to_regclass('public.pulse_mail_feedback') AS entry`;
      expect(preFeedbackTable?.entry).toBeNull();

      const priorDb = drizzle(client, { schema });
      const tripRepo = createPostgresLeaveTripRepository(priorDb);
      const legacyTrip = await tripRepo.read(owner);
      expect(legacyTrip).toEqual({ generation: null, record: null });
      expect(await priorDb.select().from(schema.leaveTrips)).toEqual([]);
      expect(await readPriorBirthday(client)).toEqual(birthdayWithLead);

      const approvedAt = new Date('2026-12-02T20:00:00.000Z');
      const event = {
        calendarId: householdSettings.choices[0]?.id ?? '',
        eventId: 'fixture-in-person-occurrence',
        title: 'Fictional workshop',
        start: '2026-12-02T21:10:00.000Z',
        end: '2026-12-02T22:10:00.000Z',
        originalStart: null,
        uid: 'fixture-in-person-occurrence@example.test',
        location: place.details.label,
        venueZone: 'America/Chicago',
      };
      const ports = {
        agentId: owner,
        trips: tripRepo,
        places: createPostgresSavedPlacesRepository(priorDb),
        calendar: async (agentId: string, ref: { calendarId: string; eventId: string }) =>
          agentId === owner && ref.calendarId === event.calendarId && ref.eventId === event.eventId
            ? {
                connectionId,
                subject: calendarState.connection.account.subject,
                selectionRevision: householdSettings.revision,
                event,
              }
            : null,
      };
      const setup = {
        calendarId: event.calendarId,
        eventId: event.eventId,
        expectedStart: event.start,
        expectedLocation: event.location,
        expectedVenueZone: event.venueZone,
        origin: { id: origin.id, revision: origin.revision },
        destination: { id: place.id, revision: place.revision },
        departureZone: 'America/Denver',
        destinationZone: 'America/Chicago',
        approved: true,
        expectedGrantId: null,
      };
      expect(await saveLeaveTrip(ports, { ...setup, approved: false }, approvedAt)).toHaveProperty(
        'error',
      );
      expect(
        await saveLeaveTrip(
          ports,
          {
            ...setup,
            destination: { ...setup.destination, revision: randomUUID() },
          },
          approvedAt,
        ),
      ).toHaveProperty('error');
      expect(await tripRepo.read(owner)).toEqual(legacyTrip);
      const approved = await saveLeaveTrip(ports, setup, approvedAt);
      if (!approved.record) throw new Error(approved.error);
      const approvedTrip = approved.record;
      expect(approvedTrip).toMatchObject({
        status: 'checking',
        plan: {
          occurrence: event,
          origin: setup.origin,
          destination: setup.destination,
          selectionRevision: householdSettings.revision,
          approvedAt: approvedAt.toISOString(),
        },
      });
      expect(await tripRepo.read(owner)).toEqual({ generation: null, record: approvedTrip });

      const feedbackAt = new Date('2037-05-01T12:00:00.000Z');
      const providerMessageId = randomUUID();
      const channelMessageId = `gmail:${providerMessageId}`;
      const sourceMessageId = randomUUID();
      const source = {
        agentId: owner,
        conversationId: oldChat,
        channelMessageId,
        mailbox: 'owner@example.test',
        providerMessageId,
        providerThreadId: randomUUID(),
        providerReceivedAt: new Date('2037-04-30T12:00:00.000Z'),
        fromEmail: 'sender@example.test',
        fromName: 'Synthetic sender',
        subject: 'Synthetic deliverable',
        contentTrust: 'known',
        authenticated: true,
        category: 'personal',
        importance: 5,
        actionable: true,
        reason: 'Synthetic fixture',
        dates: [],
        pipelineStage: 'complete',
        scoreStatus: 'prepared',
        cardCandidate: false,
        messagePersisted: true,
      } as const;
      await client`INSERT INTO messages (id,conversation_id,channel_message_id,role,origin,text)
        VALUES (${sourceMessageId},${oldChat},${channelMessageId},'user','known_contact','Synthetic source mail')`;
      await createPostgresEmailSyncRepository(priorDb, owner).recordIngest(source);
      const witnesses = (db: ReturnType<typeof postgres>) => db`SELECT
        (SELECT to_jsonb(m) FROM messages m WHERE id=${sourceMessageId}) AS source_message,
        (SELECT to_jsonb(e) FROM email_ingest e WHERE channel_message_id=${channelMessageId}) AS mail,
        (SELECT to_jsonb(a) FROM approvals a WHERE task_id=${oldTask}) AS approval,
        (SELECT to_jsonb(t) FROM leave_trips t WHERE agent_id=${owner}) AS trip,
        (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM saved_places p WHERE agent_id=${owner}) AS places,
        (SELECT to_jsonb(c) FROM google_household_calendar_choices c WHERE agent_id=${owner}) AS calendar,
        (SELECT to_jsonb(o) - 'preparation_reminder_occurrence' FROM occasions o WHERE id=${birthdayId}) AS reminder,
        (SELECT to_jsonb(d) FROM calendar_change_digests d WHERE agent_id=${owner}) AS digest`;
      const beforeFeedbackUpgrade = await witnesses(client);
      for (const witness of Object.values(beforeFeedbackUpgrade[0] ?? {}))
        expect(witness).not.toBeNull();
      expect(Object.keys(beforeFeedbackUpgrade[0] ?? {})).toHaveLength(8);
      await extendPopulatedPrefix(client, prefixDir, 157, '0157_pulse_mail_feedback');
      const first157Ledger = [...(await rawLedger(client))];
      expect(first157Ledger).toHaveLength(158);
      expect(first157Ledger.slice(0, -1)).toEqual(first156Ledger);
      expect(first157Ledger.at(-1)).toMatchObject(feedbackMigration ?? {});
      expect(await witnesses(client)).toEqual(beforeFeedbackUpgrade);
      const candidateDb = drizzle(client, { schema });
      expect(await candidateDb.select().from(schema.pulseMailFeedback)).toEqual([]);
      const chat = createPostgresApplicationChatPersistence(candidateDb);
      await chat.getOrCreatePrimaryConversation(owner);
      // The current admission code reads the nullable preference. Historical
      // schema 0157 had no such column. Supply its legacy default for this
      // connection only, without changing the populated migration prefix.
      const feedbackClient = client;
      await feedbackClient`CREATE TEMP VIEW notification_prefs AS
        SELECT prefs.*, NULL::text[] AS disabled_pulse_kinds FROM public.notification_prefs prefs`;
      const delivered = await persistNextPulseMoment(postgresPulseRepository(candidateDb), {
        agentId: owner,
        timeZone: 'UTC',
        now: feedbackAt,
        observationFence: null,
        dailyCap: 5,
        candidates: [
          {
            ...mailMoment(source, 'UTC', feedbackAt),
            emailSource: {
              channelMessageId,
              providerMessageId,
              threadId: source.providerThreadId,
              obligationVersion: 0,
            },
          },
        ],
      }).finally(async () => {
        await feedbackClient`DROP VIEW pg_temp.notification_prefs`;
      });
      if (!delivered.notice) throw new Error('The synthetic Pulse mail card was not delivered.');
      const { conversationId, messageId, momentId } = delivered.notice;
      const delivery = { agentId: owner, conversationId, messageId };
      const [savedCard] = (await chat.listMessagesByIds(owner, conversationId, [messageId])) ?? [];
      expect(savedCard?.parts).toContainEqual(
        expect.objectContaining({
          type: 'data-card',
          data: expect.objectContaining({
            id: `mail-action:${channelMessageId}`,
            pulseMailSource: channelMessageId,
          }),
        }),
      );
      const feedback = createPostgresPulseMailFeedbackRepository(candidateDb);
      expect(await feedback.feedback(delivery)).toEqual({ feedback: null });
      const choice = { reason: 'already_knew', operationId: randomUUID() } as const;
      const receipt = await feedback.feedback(delivery, choice);
      expect(receipt).toEqual({ feedback: { ...choice, savedAt: expect.any(Date) } });
      const beforePreparation = await witnesses(client);
      expect(beforePreparation).toEqual(beforeFeedbackUpgrade);
      const [previousPreparationColumn] = await client`
        SELECT count(*)::int AS count FROM information_schema.columns
        WHERE table_schema='public' AND table_name='occasions'
          AND column_name='preparation_reminder_occurrence'`;
      expect(previousPreparationColumn?.count).toBe(0);
      if (predecessorReceipt) {
        await client.end({ timeout: 5 });
        client = undefined;
        await runMemoryWitnessMigrationImage(
          predecessorReceipt,
          target.databaseUrl,
          predecessorImage,
        );
        client = postgres(target.databaseUrl, { max: 1, connect_timeout: 10, onnotice: () => {} });
        await client`SET statement_timeout = '15s'`;
      } else {
        await extendPopulatedPrefix(client, prefixDir, 158, '0158_birthday_preparation_receipt');
      }
      const first158Ledger = [...(await rawLedger(client))];
      expect(first158Ledger).toHaveLength(159);
      expect(first158Ledger.slice(0, -1)).toEqual(first157Ledger);
      expect(first158Ledger.at(-1)).toMatchObject(preparationMigration ?? {});
      expect(await witnesses(client)).toEqual(beforePreparation);
      const upgraded158 = drizzle(client, { schema });
      const [blankPreparation] = await upgraded158
        .select()
        .from(schema.occasions)
        .where(eq(schema.occasions.id, birthdayId));
      expect(blankPreparation).toMatchObject({
        id: birthdayId,
        preparationReminderOccurrence: null,
        ...birthdayReceipts,
      });
      const now = new Date('2038-12-14T15:45:00.000Z');
      const scheduleId = randomUUID();
      const occurrenceId = `schedule:${scheduleId}:${now.toISOString()}`;
      const trigger = {
        source: 'schedule',
        externalEventId: occurrenceId,
        payload: { schedule: 'daily-briefing', job: 'briefing.compose', scheduleId, occurrenceId },
      };
      const [briefingTask] = await upgraded158
        .insert(schema.tasks)
        .values({
          agentId: owner,
          type: 'scheduled',
          trust: 'assistant',
          trigger,
        })
        .returning({ id: schema.tasks.id });
      if (!briefingTask) throw new Error('The synthetic briefing task is missing.');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now);
      const result = await runBriefing(
        {
          db: upgraded158,
          router: {
            object: async () => ({
              ok: true,
              modelId: 'fixture',
              object: { lead: 'Fixture briefing' },
            }),
          } as unknown as Parameters<typeof runBriefing>[0]['router'],
        },
        { agentId: owner, now, taskId: briefingTask.id, trigger },
      ).finally(() => vi.useRealTimers());
      if (result.outcome?.kind !== 'delivered')
        throw new Error('Birthday preparation was not saved.');
      const preparationMessageId = result.outcome.messageId;
      const [preparationMessage] = await upgraded158
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, preparationMessageId));
      expect(preparationMessage?.text).toContain('Get a birthday card ready if you’d like.');
      const [savedPreparation] = await upgraded158
        .select()
        .from(schema.occasions)
        .where(eq(schema.occasions.id, birthdayId));
      expect(savedPreparation).toEqual({
        ...blankPreparation,
        preparationReminderOccurrence: '2038-12-15',
      });
      expect(
        (await client`select to_regclass('public.news_profiles') as relation`)[0]?.relation,
      ).toBeNull();
      await extendPopulatedPrefix(client, prefixDir, 159, '0159_news_profile');
      const first159Ledger = [...(await rawLedger(client))];
      expect(first159Ledger).toHaveLength(160);
      expect(first159Ledger.slice(0, -1)).toEqual(first158Ledger);
      expect(first159Ledger.at(-1)).toEqual({ id: 160, ...forwardEntry('0159_news_profile') });
      const legacyPingId = randomUUID();
      await client`
        INSERT INTO proactive_pings (id, agent_id, urgency, channel, delivered, reason)
        VALUES (${legacyPingId}, ${owner}, 'ambient', 'legacy-fixture', false, 'quiet-hours')`;
      const sourceUrl = 'https://harbor-vale.invalid/feed.xml';
      const transport = vi.fn(async () => ({
        status: 200,
        headers: { contentType: 'application/rss+xml', contentEncoding: '' },
        body: (async function* () {
          yield Buffer.from(
            '<rss><channel><item><title>Harbor Robotics Fair</title></item></channel></rss>',
          );
        })(),
        cancel() {},
      }));
      const newsService = (connection: ReturnType<typeof postgres>) =>
        createNewsProfileService({
          agentId: owner,
          repository: createPostgresNewsProfileRepository(drizzle(connection, { schema })),
          authority: async () => ({ secret: 'synthetic-qualification-key', scope: ['b7-fixture'] }),
          fetchPublic: transport,
        });
      const news = newsService(client);
      const inactiveNews = await news.view();
      expect(inactiveNews).toMatchObject({
        topics: [],
        places: [],
        feedUrl: null,
        revision: null,
        enabled: false,
      });
      expect(await news.read(randomUUID())).toEqual({ kind: 'inactive' });
      expect(transport).not.toHaveBeenCalled();
      expect(
        await news.edit(null, {
          kind: 'save',
          topics: ['Robotics'],
          places: ['Harbor Vale'],
          feedUrl: sourceUrl,
        }),
      ).toBe(true);
      expect(await news.edit((await news.view()).revision, { kind: 'enable' })).toBe(true);
      const enabledNews = await news.view();
      if (!enabledNews.revision) throw new Error('Enabled fixture has no revision.');
      expect(await news.read(enabledNews.revision)).toEqual({
        kind: 'read',
        source: sourceUrl,
        items: [{ title: 'Harbor Robotics Fair', url: null }],
      });
      expect(transport).toHaveBeenCalledExactlyOnceWith(
        sourceUrl,
        expect.any(AbortSignal),
        expect.any(Object),
      );
      await extendPopulatedPrefix(client, prefixDir, 160, '0160_proactive_ping_pulse_origin');
      const first160Ledger = [...(await rawLedger(client))];
      expect(first160Ledger).toHaveLength(161);
      expect(first160Ledger.slice(0, -1)).toEqual(first159Ledger);
      expect(first160Ledger.at(-1)).toEqual({
        id: 161,
        ...forwardEntry('0160_proactive_ping_pulse_origin'),
      });
      expect(await newsService(client).view()).toEqual(enabledNews);
      const [firstBirthdayReadback] = await drizzle(client, { schema })
        .select()
        .from(schema.occasions)
        .where(eq(schema.occasions.id, birthdayId));
      expect(firstBirthdayReadback).toEqual(savedPreparation);
      const readLegacyPing = async (connection: ReturnType<typeof postgres>) =>
        (
          await connection`
          SELECT id, agent_id AS "agentId", reason, delivered, pulse_moment_id AS "pulseMomentId"
          FROM proactive_pings WHERE id=${legacyPingId}`
        )[0];
      const legacyPing = await readLegacyPing(client);
      expect(legacyPing).toEqual({
        id: legacyPingId,
        agentId: owner,
        reason: 'quiet-hours',
        delivered: false,
        pulseMomentId: null,
      });
      await client`
        INSERT INTO notification_prefs (agent_id, quiet_start_min, quiet_end_min, ambient_daily_cap)
        VALUES (${owner}, 1320, 420, 5)
        ON CONFLICT (agent_id) DO UPDATE
          SET quiet_start_min=1320, quiet_end_min=420, ambient_daily_cap=5`;
      await client.end({ timeout: 5 });
      client = undefined;

      await migrateCandidate(target.databaseUrl);
      client = postgres(target.databaseUrl, { max: 1, connect_timeout: 10, onnotice: () => {} });
      await client`SET statement_timeout = '15s'`;
      const first161Ledger = [...(await rawLedger(client))];
      expect(first161Ledger).toHaveLength(162);
      expect(first161Ledger.slice(0, -1)).toEqual(first160Ledger);
      expect(first161Ledger.at(-1)).toEqual({
        id: 162,
        ...forwardEntry('0161_pulse_kind_preferences'),
      });
      const readPreferences = async (connection: ReturnType<typeof postgres>) =>
        (
          await connection`
          SELECT quiet_start_min AS "quietStartMin", quiet_end_min AS "quietEndMin",
                 ambient_daily_cap AS "ambientDailyCap", disabled_pulse_kinds AS "disabledPulseKinds"
          FROM notification_prefs WHERE agent_id=${owner}`
        )[0];
      const legacyPreferences = await readPreferences(client);
      expect(legacyPreferences).toEqual({
        quietStartMin: 1320,
        quietEndMin: 420,
        ambientDailyCap: 5,
        disabledPulseKinds: null,
      });
      await client`
        UPDATE notification_prefs SET disabled_pulse_kinds=ARRAY['calendar-cancelled']::text[]
        WHERE agent_id=${owner}`;
      const savedOffPreferences = await readPreferences(client);
      expect(savedOffPreferences).toEqual({
        ...legacyPreferences,
        disabledPulseKinds: ['calendar-cancelled'],
      });
      await client.end({ timeout: 5 });
      client = undefined;

      await migrateCandidate(target.databaseUrl);
      client = postgres(target.databaseUrl, { max: 1, connect_timeout: 10, onnotice: () => {} });
      await client`SET statement_timeout = '15s'`;
      const repeatLedger = [...(await rawLedger(client))];
      expect(repeatLedger).toEqual(first161Ledger);
      expect(await readPreferences(client)).toEqual(savedOffPreferences);
      expect(await readLegacyPing(client)).toEqual(legacyPing);
      const reopenedNews = newsService(client);
      const reopenedEnabledNews = await reopenedNews.view();
      expect(reopenedEnabledNews).toEqual(enabledNews);
      expect(await reopenedNews.read(enabledNews.revision)).toEqual({
        kind: 'read',
        source: sourceUrl,
        items: [{ title: 'Harbor Robotics Fair', url: null }],
      });
      expect(transport).toHaveBeenCalledTimes(2);
      expect(await reopenedNews.edit(enabledNews.revision, { kind: 'disable' })).toBe(true);
      const revokedNews = await reopenedNews.view();
      expect(revokedNews).toMatchObject({ feedUrl: sourceUrl, enabled: false });
      expect(await reopenedNews.read(enabledNews.revision)).toEqual({ kind: 'inactive' });
      expect(transport).toHaveBeenCalledTimes(2);
      const reopenedWitnesses = await witnesses(client);
      expect(reopenedWitnesses).toEqual(beforeFeedbackUpgrade);
      const forwardLedger = await client`
        SELECT hash,created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations
        WHERE created_at >= ${firstForward.createdAt}
        ORDER BY created_at,id`;
      expect([...forwardLedger]).toEqual(expectedForwardLedger);
      expect([...(await ledger(client))]).toEqual(expectedLedger);
      const reopened = drizzle(client, { schema });
      const reopenedFeedback =
        await createPostgresPulseMailFeedbackRepository(reopened).feedback(delivery);
      expect(reopenedFeedback).toEqual(receipt);
      expect(await reopened.select().from(schema.pulseMailFeedback)).toEqual([
        expect.objectContaining({
          ...choice,
          agentId: owner,
          messageId,
          cardId: `mail-action:${channelMessageId}`,
        }),
      ]);
      const [reopenedCard] =
        (await createPostgresApplicationChatPersistence(reopened).listMessagesByIds(
          owner,
          conversationId,
          [messageId],
        )) ?? [];
      expect(reopenedCard).toEqual(savedCard);
      const reopenedTrip = await createPostgresLeaveTripRepository(reopened).read(owner);
      expect(reopenedTrip).toEqual({ generation: null, record: approvedTrip });
      const reopenedRouteAuthority = await reopened.transaction(async (tx) => {
        await lockPostgresPrivacyObservationFence(tx, owner);
        return postgresLeaveTripAuthority(
          tx as unknown as typeof reopened,
          owner,
          approvedTrip.plan,
        );
      });
      expect(reopenedRouteAuthority).toBe(true);
      const [reopenedBirthday] = await reopened
        .select()
        .from(schema.occasions)
        .where(eq(schema.occasions.id, birthdayId));
      if (!reopenedBirthday) throw new Error('The birthday did not survive the repeat migration.');
      expect(reopenedBirthday).toEqual(savedPreparation);
      const [reopenedPreparationMessage] = await reopened
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.id, preparationMessageId));
      expect(reopenedPreparationMessage).toEqual(preparationMessage);
      const shippingLead = {
        kind: 'birthday' as const,
        contactId: childId,
        occasionId: birthdayId,
        shippingLeadDays: 14,
      };
      expect(
        await createPostgresFamilyOccasionWriter(reopened, owner).confirmFamilyOccasion({
          ...shippingLead,
          expected: shippingLeadRevision(reopenedBirthday),
          shippingLeadDays: null,
        }),
      ).toMatchObject({ id: birthdayId, shippingLeadDays: null });
      const [clearedBirthday] = await reopened
        .select()
        .from(schema.occasions)
        .where(eq(schema.occasions.id, birthdayId));
      if (!clearedBirthday) throw new Error('The cleared birthday did not reopen.');
      expect(clearedBirthday).toMatchObject({
        id: birthdayId,
        shippingLeadDays: null,
        leadDays: 7,
        ...birthdayReceipts,
      });
      expect(
        await createPostgresFamilyOccasionWriter(reopened, owner).confirmFamilyOccasion({
          ...shippingLead,
          expected: shippingLeadRevision(clearedBirthday),
        }),
      ).toMatchObject({ id: birthdayId, shippingLeadDays: 14 });
      const careAfter = await createPostgresWeeklyCarePlanRepository(reopened).read(
        owner,
        childId,
        care.weekStart,
      );
      expect(careAfter).toEqual(care);
      const mailAfter = await createPostgresHouseholdMailConsentRepository(reopened).read(owner);
      expect(mailAfter).toEqual(mailState);
      const calendarDigestAfter = await createPostgresGoogleCalendarConnectionRepository(
        reopened,
        true,
      ).readCalendarDigest?.(owner);
      expect(calendarDigestAfter).toEqual(savedDigest);
      const digestAfter = await reopened.select().from(schema.commitmentDigestMentions);
      const momentsAfter = await reopened.select().from(schema.proactiveMoments);
      expect(digestAfter).toEqual([digest]);
      expect(momentsAfter).toHaveLength(moments.length + 1);
      expect(momentsAfter).toContainEqual(
        expect.objectContaining({ id: momentId, momentKey: `mail-action:${channelMessageId}` }),
      );
      expect(momentsAfter).toEqual(expect.arrayContaining(moments));
      const reopenedSchools = createPostgresSchoolRhythmRepository(reopened);
      const schoolAfter = await reopenedSchools.read(owner, school.childId);
      const clearedSchoolAfter = await reopenedSchools.read(owner, clearedSchool.childId);
      const signalAfter = await createPostgresSignalRepository(reopened).get(owner, signal.id);
      const handoffAfter = await createPostgresHouseholdHandoffRepository(reopened).read(owner);
      expect(schoolAfter).toEqual(school);
      expect(clearedSchoolAfter).toEqual(clearedSchool);
      expect(signalAfter).toEqual(signal);
      expect(handoffAfter).toEqual(handoff);
      const [homeAfter] =
        await client`SELECT home_weather AS settings FROM agents WHERE id = ${owner}`;
      expect(homeAfter?.settings).toEqual(home);
      const placesAfter =
        await client`SELECT id, revision, details FROM saved_places WHERE agent_id = ${owner}`;
      expect([...placesAfter]).toHaveLength(2);
      expect([...placesAfter]).toEqual(expect.arrayContaining([place, origin]));
      const [attributionAfter] = await client`
        SELECT settings FROM google_household_attribution WHERE agent_id = ${owner}`;
      expect(attributionAfter?.settings).toEqual(attributionSettings);
      const [calendarAfter] =
        await client`SELECT state FROM google_calendar_connections WHERE agent_id=${owner}`;
      expect(calendarAfter?.state).toEqual(calendarState);
      const [householdAfter] = await client`
        SELECT settings FROM google_household_calendar_choices WHERE agent_id = ${owner}`;
      expect(householdAfter?.settings).toEqual(householdSettings);
      const [consentAfter] = await client`
        SELECT state FROM household_calendar_consents WHERE agent_id = ${owner}`;
      expect(consentAfter?.state).toEqual(consent);
      const budgetTables = await client`
        SELECT table_name AS "tableName" FROM information_schema.tables
        WHERE table_schema='public' AND table_name LIKE 'estimated_cost_%'
        ORDER BY table_name`;
      expect(budgetTables.map((row) => row.tableName)).toEqual([
        'estimated_cost_baselines',
        'estimated_cost_decisions',
        'estimated_cost_grants',
        'estimated_cost_quote_requests',
        'estimated_cost_requests',
      ]);
      const [legacyReservation] = await client`
        SELECT status,estimated_usd::text AS "estimatedUsd",reservation_kind AS "kind",
          cost_grant_id AS "grantId",unknown_reason AS "unknownReason"
        FROM cost_reservations WHERE id=${legacyReservationId}`;
      expect(legacyReservation).toEqual({
        status: 'unknown',
        estimatedUsd: '0.125001',
        kind: 'attempt',
        grantId: null,
        unknownReason: 'synthetic pre-migration outcome',
      });
      const [legacyCostEvent] = await client`
        SELECT usd::text,accounted_at AS "accountedAt"
        FROM cost_events WHERE id=${legacyCostEventId}`;
      expect(legacyCostEvent).toEqual({ usd: '0.123000', accountedAt: null });
      const [costAccountingColumn] = await client`
        SELECT is_nullable AS nullable, data_type AS type
        FROM information_schema.columns WHERE table_schema='public'
          AND table_name='cost_events' AND column_name='accounted_at'`;
      expect(costAccountingColumn).toEqual({ nullable: 'YES', type: 'timestamp with time zone' });
      const [billEvidence] = await client`
        SELECT is_nullable AS nullable, data_type AS type,
               to_regclass('public.email_ingest_bill_identity_idx') IS NOT NULL AS indexed
        FROM information_schema.columns WHERE table_schema='public'
          AND table_name='email_ingest' AND column_name='bill_evidence'`;
      expect(billEvidence).toEqual({ nullable: 'YES', type: 'jsonb', indexed: true });
      const [signalStore] = await client`
        SELECT to_regclass('public.signals')::text AS "tableName",
               to_regclass('public.signals_agent_kind_at_idx') IS NOT NULL AS indexed`;
      expect(signalStore).toEqual({ tableName: 'signals', indexed: true });
      const [legacyMcpConnection] = await client`
        SELECT status, enabled, bearer_token_encrypted AS "bearerTokenEncrypted", oauth_state AS "oauthState"
        FROM mcp_connections WHERE id=${legacyMcpId} AND agent_id=${owner}`;
      expect(legacyMcpConnection).toEqual({
        status: 'ready',
        enabled: true,
        bearerTokenEncrypted: 'sealed-fixture',
        oauthState: null,
      });
      const [legacyAfter] = await client`
      SELECT content,content_hash AS "contentHash",owner_correction AS "ownerCorrection",
        memory_write_witness IS NULL AS "witnessIsSqlNull"
      FROM memories WHERE id=${legacyMemoryId} AND agent_id=${owner}`;
      expect(legacyAfter).toEqual({
        content: legacyContent,
        contentHash,
        ownerCorrection,
        witnessIsSqlNull: true,
      });
      await client.end({ timeout: 5 });
      client = undefined;

      if (imagesReceipt)
        await qualifyMemoryWitnessRoleImages({
          imageReceiptPath: imagesReceipt,
          databaseUrl: target.databaseUrl,
          ownerId: owner,
          legacyMemoryId,
          legacyContent,
        });
      const proofDirectory = process.env.ASSISTANT_MEMORY_WITNESS_PROOF_DIR;
      if (proofDirectory) {
        await writeFile(
          join(proofDirectory, 'schema-161-forward-upgrade.json'),
          `${JSON.stringify(
            {
              prefixLastMigration: prefixEntries.at(-1)?.tag,
              forwardMigrations: forwardEntries.map((entry: { tag: string }) => entry.tag),
              appliedForwardLedger: [...forwardLedger],
              calendarTable: calendarTable?.tableName,
              calendarStateReadback: calendarAfter?.state,
              householdChoicesReadback: householdAfter?.settings,
              attributionReadback: attributionAfter?.settings,
              calendarConsentReadback: consentAfter?.state,
              householdHandoffReadback: handoffAfter,
              sourceSignalReadback: signalAfter,
              migrationMode: imagesReceipt ? 'image' : 'source',
              previousSchema: '0160_proactive_ping_pulse_origin',
              predecessorMode: 'source-prefix',
              historical0158PredecessorMode: predecessorReceipt ? 'exact-image' : 'source-prefix',
              predecessorSource: predecessorReceipt ? predecessorImage.sourceSha : null,
              previousLedger: first160Ledger,
              legacyPreferences,
              savedOffPreferences,
              first159Ledger,
              first160Ledger,
              first161Ledger,
              inactiveNews,
              enabledNews,
              reopenedEnabledNews,
              firstBirthdayReadback,
              legacyPing,
              revokedNews,
              first158Ledger,
              first157Ledger,
              blankPreparation,
              savedPreparation,
              reopenedPreparationMessage,
              priorWitnesses: beforeFeedbackUpgrade,
              reopenedWitnesses,
              pulseDelivery: { ...delivery, momentId, channelMessageId },
              reopenedFeedback,
              reopenedCard,
              first156Ledger,
              repeatLedger,
              selectedCalendarAt155: selectedAt155,
              legacyTripReadback: legacyTrip,
              routePermissionAndTripReadback: reopenedTrip,
              reopenedRouteAuthority,
              householdMailLedger: mailLedger,
              existingBirthdayReadback: birthdayAfter?.record,
              shippingLeadAfterRepeat: reopenedBirthday.shippingLeadDays,
              birthdayReceiptsAfterRepeat: {
                shipReminderOccurrence: reopenedBirthday.shipReminderOccurrence,
                wishReminderOccurrence: reopenedBirthday.wishReminderOccurrence,
              },
              shippingLeadCleared: true,
              weeklyCareLedger: careLedger,
              calendarDigestReadback: calendarDigestAfter,
              schoolAndCommitmentLedger: previousLedger,
              householdMailConsentReadback: mailAfter,
              upgradedLedger: expectedLedger,
              weeklyCarePlanReadback: careAfter,
              commitmentDigestReadback: digestAfter,
              eventAndCommitmentReadback: momentsAfter,
              legacySchoolSettingsStartEmpty: legacySchools?.count === 0,
              schoolSettingsReadback: schoolAfter,
              clearedSchoolSettingsReadback: clearedSchoolAfter,
              enabledHomeReadback: homeAfter?.settings,
              savedPlaceReadback: [...placesAfter],
              estimatedCostTables: budgetTables.map((row) => row.tableName),
              historicalUnknownReservationReadback: legacyReservation,
              legacyCostEventReadback: legacyCostEvent,
              legacySavedPlacesStartEmpty: legacySavedPlaces?.count === 0,
              legacyHomeWeatherStartsUnconfigured: legacyHome?.isSqlNull,
              legacyMcpRecordPreserved: legacyMcpConnection?.oauthState === null,
              legacyMemoryWitnessRemainsSqlNull: legacyAfter?.witnessIsSqlNull,
            },
            null,
            2,
          )}\n`,
          { mode: 0o600 },
        );
      }
    } catch (error) {
      primaryError = error;
    }

    const cleanupErrors: unknown[] = [];
    try {
      if (client) await client.end({ timeout: 5 });
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      databaseClosure = await bounded(
        'owned fixture database drop and absence check',
        30_000,
        dropOwnedDatabase(admin, target),
      );
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      await admin.end({ timeout: 5 });
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      if (prefixDir)
        await bounded(
          'temporary migration directory cleanup',
          10_000,
          rm(prefixDir, { recursive: true, force: true }),
        );
    } catch (error) {
      cleanupErrors.push(error);
    }
    const proofDirectory = process.env.ASSISTANT_MEMORY_WITNESS_PROOF_DIR;
    if (proofDirectory) {
      try {
        await writeFile(
          join(proofDirectory, 'fixture-cleanup.json'),
          `${JSON.stringify(
            {
              createAcknowledged: created,
              ownershipMarkerVerified: databaseClosure?.ownershipMarkerVerified ?? null,
              dropped: databaseClosure?.dropped ?? null,
              absenceVerified: databaseClosure?.absenceVerified ?? null,
              cleanupErrorCount: cleanupErrors.length,
            },
            null,
            2,
          )}\n`,
          { mode: 0o600 },
        );
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (primaryError && cleanupErrors.length)
      throw new AggregateError(
        [primaryError, ...cleanupErrors],
        'Memory witness role qualification and cleanup failed.',
      );
    if (primaryError) throw primaryError;
    if (cleanupErrors.length)
      throw new AggregateError(cleanupErrors, 'Memory witness role qualification cleanup failed.');
  },
  // Budget: 90s prefix migration + 45s fixture DDL + 90s legacy row setup
  // + 15s post-migration readback + 2 x 95s migration-image passes (10s
  // create, 5s inspect, 45s attach, 5s exit inspect, 30s cleanup) + 40s
  // runtime image starts + 45s readiness + 80s runtime-container cleanup
  // (10s logs and 30s exact close per role) + 300s for at most 20 host SQL
  // statements at the helper's 15s statement timeout + 50s fixture
  // drop/client close/temp cleanup = 945s; reserve 15s diagnostics margin.
  // The optional local predecessor image replaces the bounded source prefix
  // pass at 0158 and remains subject to the same overall test deadline.
  960_000,
);
