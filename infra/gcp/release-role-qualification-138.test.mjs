import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const workflow = await readFile(
  new URL('../../.github/workflows/memory-witness-schema-135-qualification.yml', import.meta.url),
  'utf8',
);
const title = 'qualifies the schema 161 migration image, runtime readiness, and Pulse preferences';
const selectedFile = 'packages/db/src/memory-witness-135-role-qualification.test.ts';
const qualification = await readFile(new URL(`../../${selectedFile}`, import.meta.url), 'utf8');

test('package qualification accepts the current journal and runs the populated upgrade for adjacent packages', async () => {
  const journal = JSON.parse(
    await readFile(new URL('../../packages/db/drizzle/meta/_journal.json', import.meta.url)),
  );
  const buildSelector = workflow.match(/\.entries\[-1\]\.idx \| select\(([^)]+)\)/);
  assert.ok(buildSelector);
  const selected = Array.from(buildSelector[1].matchAll(/\. == (\d+)/g), (match) =>
    Number(match[1]),
  );
  assert.equal(buildSelector[1], selected.map((schema) => `. == ${schema}`).join(' or '));
  assert.deepEqual(
    selected.filter((schema) => schema <= 170),
    [161, 162, 163, 165, 166, 167, 168, 169, 170],
  );
  assert.equal(selected.at(-1), journal.entries.at(-1).idx);
  assert.ok(workflow.includes('name: Memory witness package qualification'));
  assert.match(workflow, /id: schema161_populated_test\s+if: needs.build.outputs.schema == '161'/);
  const adjacentGuard = workflow.match(/name: Qualify the populated upgrade[^\n]+\s+if: ([^\n]+)/);
  assert.ok(adjacentGuard);
  const qualified = Array.from(
    adjacentGuard[1].matchAll(/needs\.build\.outputs\.schema == '(\d+)'/g),
    (match) => Number(match[1]),
  );
  assert.equal(
    adjacentGuard[1],
    qualified.map((schema) => `needs.build.outputs.schema == '${schema}'`).join(' || '),
  );
  assert.deepEqual(
    qualified,
    selected.filter((schema) => schema !== 161),
  );
  assert.match(
    workflow,
    /ref: b21488f8e3100910a2296d33e87a693b4f619b12\s+path: \.qualification-0162/,
  );
  assert.match(
    workflow,
    /ref: 7d83a66a4d59f7cb66b8be48ecb301d7bd8f9ed6\s+path: \.qualification-0164/,
  );
  assert.match(
    workflow,
    /ref: 8993f59aa2149495ccf4d738c91a9fc3fa23f66e\s+path: \.qualification-0169/,
  );
  assert.ok(workflow.includes("assert component['schema']=={'min':schema,'max':schema}"));
  assert.ok(workflow.includes('for driver in postgres firestore'));
  assert.ok(workflow.includes(`title='${title}'`));
  assert.ok(qualification.includes(`'${title}'`));
  assert.ok(workflow.includes(`pnpm test ${selectedFile}`));
  assert.ok(workflow.includes(`'fileSuffix':'${selectedFile}'`));
  assert.ok(workflow.includes("report.get('numTotalTests')==1"));
  assert.ok(workflow.includes("report.get('numPendingTests')==0"));
  assert.ok(workflow.includes('if not ok: raise SystemExit'));
  assert.ok(workflow.includes('steps.schema161_populated_test.outcome'));
  assert.ok(!workflow.includes('schema-135-local-image-manifest.json'));
  assert.ok(workflow.includes('schema-${CANDIDATE_SCHEMA}-${driver}-local-image-manifest.json'));
});

test('forward qualification retains populated data through the 0135 to 0161 tail', () => {
  assert.ok(qualification.includes('journal.entries.slice(0, 135)'));
  assert.ok(qualification.includes("toBe('0134_owner_memory_creation')"));
  assert.ok(qualification.includes('journal.entries.slice(135)'));
  for (const migration of [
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
  ])
    assert.ok(qualification.includes(migration));
  assert.equal(qualification.split('await migrateCandidate(target.databaseUrl)').length - 1, 2);
  assert.ok(qualification.includes('runMemoryWitnessMigrationImage(imagesReceipt, databaseUrl)'));
  assert.ok(qualification.includes("toBe('0151_commitment_digest_mentions')"));
  assert.ok(
    qualification.includes(
      "await extendPopulatedPrefix(client, prefixDir, 152, '0152_weekly_care_plans')",
    ),
  );
  assert.ok(qualification.includes('expect(careAfter).toEqual(care)'));
  assert.ok(qualification.includes('expect(mailAfter).toEqual(mailState)'));
  assert.ok(qualification.includes('expect(calendarDigestAfter).toEqual(savedDigest)'));
  assert.ok(qualification.includes('expect([...forwardLedger]).toEqual(expectedForwardLedger)'));
  assert.ok(qualification.includes('expect([...(await ledger(client))]).toEqual(expectedLedger)'));
  assert.ok(
    qualification.includes('createPostgresHouseholdHandoffRepository(reopened).read(owner)'),
  );
  assert.ok(qualification.includes('expect(handoffAfter).toEqual(handoff)'));
  assert.ok(qualification.includes('expect(homeAfter?.settings).toEqual(home)'));
  assert.ok(qualification.includes('expect([...placesAfter]).toHaveLength(2)'));
  assert.ok(
    qualification.includes(
      'expect([...placesAfter]).toEqual(expect.arrayContaining([place, origin]))',
    ),
  );
  assert.ok(
    qualification.includes('createPostgresSignalRepository(reopened).get(owner, signal.id)'),
  );
  assert.ok(qualification.includes('expect(signalAfter).toEqual(signal)'));
  assert.ok(qualification.includes("to_regclass('public.google_calendar_connections')"));
  assert.ok(qualification.includes('expect(calendarAfter?.state).toEqual(calendarState)'));
  assert.ok(qualification.includes('expect(legacyReservation).toEqual({'));
  assert.ok(
    qualification.includes(
      "expect(legacyCostEvent).toEqual({ usd: '0.123000', accountedAt: null })",
    ),
  );
  assert.ok(
    qualification.includes(
      "expect(costAccountingColumn).toEqual({ nullable: 'YES', type: 'timestamp with time zone' })",
    ),
  );
  assert.ok(
    qualification.includes(
      "expect(billEvidence).toEqual({ nullable: 'YES', type: 'jsonb', indexed: true })",
    ),
  );
  assert.ok(qualification.includes("'estimated_cost_grants'"));
  assert.ok(qualification.includes("'estimated_cost_quote_requests'"));
  assert.ok(qualification.includes('witnessIsSqlNull: true'));
  assert.ok(qualification.includes('legacySavedPlacesStartEmpty: legacySavedPlaces?.count === 0'));
  assert.ok(qualification.includes('legacyHomeWeatherStartsUnconfigured: legacyHome?.isSqlNull'));
  assert.ok(qualification.includes('expect(legacyMcpConnection).toEqual({'));
  assert.ok(qualification.includes('oauthState: null'));
  assert.ok(
    qualification.includes('expect(attributionAfter?.settings).toEqual(attributionSettings)'),
  );
  assert.ok(qualification.includes('calendarConsentReadback: consentAfter?.state'));
  assert.ok(qualification.includes('schoolSettingsReadback: schoolAfter'));
  assert.ok(qualification.includes('clearedSchoolSettingsReadback: clearedSchoolAfter'));
  assert.ok(qualification.includes('householdMailConsentReadback: mailAfter'));
  assert.ok(qualification.includes('await qualifyMemoryWitnessRoleImages('));
  assert.ok(qualification.includes("previousSchema: '0160_proactive_ping_pulse_origin'"));
  assert.ok(qualification.includes('expect(first157Ledger.slice(0, -1)).toEqual(first156Ledger)'));
  assert.ok(qualification.includes('expect(first160Ledger.slice(0, -1)).toEqual(first159Ledger)'));
  assert.ok(qualification.includes('expect(reopenedEnabledNews).toEqual(enabledNews)'));
  assert.ok(qualification.includes('expect(firstBirthdayReadback).toEqual(savedPreparation)'));
  assert.ok(qualification.includes('expect(first161Ledger.slice(0, -1)).toEqual(first160Ledger)'));
  assert.ok(qualification.includes('expect(repeatLedger).toEqual(first161Ledger)'));
  assert.ok(qualification.includes('expect(await readLegacyPing(client)).toEqual(legacyPing)'));
  assert.ok(
    qualification.includes('expect(legacyTrip).toEqual({ generation: null, record: null })'),
  );
  assert.ok(qualification.includes('routePermissionAndTripReadback: reopenedTrip'));
  assert.ok(qualification.includes('expect(reopenedBirthday).toEqual(savedPreparation)'));
  assert.ok(qualification.includes('birthdayReceiptsAfterRepeat: {'));
  assert.ok(qualification.includes('schema-161-forward-upgrade.json'));
});

test('adjacent image proof preserves the source fallback and requires separately pinned predecessor input', () => {
  assert.ok(!workflow.includes('ASSISTANT_SCHEMA158_IMAGE_RECEIPT'));
  assert.match(
    qualification,
    /runMemoryWitnessMigrationImage\(\s*predecessorReceipt,\s*target\.databaseUrl,\s*predecessorImage,?\s*\)/,
  );
  assert.ok(
    qualification.includes(
      "historical0158PredecessorMode: predecessorReceipt ? 'exact-image' : 'source-prefix'",
    ),
  );
  assert.ok(qualification.includes('await saveLeaveTrip(ports, setup, approvedAt)'));
  assert.ok(qualification.includes('expect(reopenedWitnesses).toEqual(beforeFeedbackUpgrade)'));
  assert.ok(qualification.includes('expect(reopenedFeedback).toEqual(receipt)'));
  assert.ok(qualification.includes('expect(reopenedCard).toEqual(savedCard)'));
  assert.ok(qualification.includes('expect(first158Ledger.slice(0, -1)).toEqual(first157Ledger)'));
  assert.ok(qualification.includes('preparationReminderOccurrence: null'));
  assert.ok(
    qualification.includes('expect(reopenedPreparationMessage).toEqual(preparationMessage)'),
  );
  assert.ok(qualification.includes('expect(reopenedBirthday).toEqual(savedPreparation)'));
});
