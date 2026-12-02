import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createManifest, validateManifest } from './release-manifest.mjs';
import { deriveSchemaVersion } from './release-schema-version.mjs';

const contract = JSON.parse(await readFile(new URL('./release-contracts.json', import.meta.url)));
const journal = JSON.parse(
  await readFile(new URL('../../packages/db/drizzle/meta/_journal.json', import.meta.url)),
);
const oldContract = JSON.parse(
  await readFile(new URL('./fixtures/release-contracts.schema137.json', import.meta.url)),
);
const roles = ['agent', 'web', 'browser', 'code', 'processor'];
function manifest(driver, version, selected = roles) {
  return createManifest({
    release: 'schema-153-household-mail-fixture',
    imageRoot: 'registry/test',
    selected,
    digests: Object.fromEntries(roles.map((role) => [role, `sha256:${'a'.repeat(64)}`])),
    contract,
    storageDriver: driver,
    schemaVersion: version,
  });
}

test('candidate images declare exact schema 153 for the household mail migration', () => {
  assert.equal(deriveSchemaVersion('postgres', journal, contract), 153);
  assert.equal(deriveSchemaVersion('firestore', journal, contract), 1);
  assert.deepEqual(
    journal.entries.slice(-12).map(({ tag }) => tag),
    [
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
    ],
  );
  assert.equal(validateManifest(manifest('postgres', 153)), true);
  assert.equal(validateManifest(manifest('firestore', 1)), true);
  for (const role of roles) {
    assert.deepEqual(contract.components[role].schema.postgres, { min: 153, max: 153 });
    assert.deepEqual(contract.components[role].schema.firestore, { min: 1, max: 1 });
    for (const prior of [142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 154])
      assert.throws(() => validateManifest(manifest('postgres', prior, [role])), /incompatible/);
  }
});

test('schema 149 extends the frozen canonical journal and snapshot', async () => {
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const [previous, current, sql] = await Promise.all([
    readFile(new URL('meta/0148_snapshot.json', drizzle)),
    readFile(new URL('meta/0149_snapshot.json', drizzle)),
    readFile(new URL('0149_household_calendar_consents.sql', drizzle)),
  ]);
  const prefix = { ...journal, entries: journal.entries.slice(0, 149) };
  assert.equal(
    hash(JSON.stringify(prefix)),
    '5ba0ec8d835717dc1a5436f3b9ed458f3d2fb07548dbf14fef8cab2109c0fdeb',
  );
  assert.equal(hash(previous), 'c10cab7f49108a7b20c7908940b088b9fbc688a74bc75014b05e87d05f68deb2');
  assert.equal(hash(current), 'ff5f3c011374c723023321ed9dce182b843ceb7e89c81a7eff823a85f08f435b');
  assert.equal(hash(sql), 'da4c673462cd000abfc387a60774870e91c1d8adb21a2c5149ca14ac2fb0749d');
  assert.equal(JSON.parse(current).prevId, JSON.parse(previous).id);
});

test('schema 150 extends the frozen Calendar consent prefix', async () => {
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const [previous, current, sql] = await Promise.all([
    readFile(new URL('meta/0149_snapshot.json', drizzle)),
    readFile(new URL('meta/0150_snapshot.json', drizzle)),
    readFile(new URL('0150_school_rhythms.sql', drizzle)),
  ]);
  const prefix = { ...journal, entries: journal.entries.slice(0, 150) };
  assert.equal(
    hash(JSON.stringify(prefix)),
    'bad8105be17912652997a09d988c0fa30a2293582328688388a2224bed286fbc',
  );
  assert.equal(hash(previous), 'ff5f3c011374c723023321ed9dce182b843ceb7e89c81a7eff823a85f08f435b');
  assert.equal(hash(current), '8f665d7c25ea85a8dc52e567c1167cd12b50a5267128c895e688e7f171219854');
  assert.equal(hash(sql), '31b6db0a103729d278dc14fce48c66ebb4a0c98f43cb58946534eda5467d587b');
  assert.equal(JSON.parse(current).prevId, JSON.parse(previous).id);
});

test('schema 151 appends only the frozen owner delivery receipt', async () => {
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const [previous, current, sql] = await Promise.all([
    readFile(new URL('meta/0150_snapshot.json', drizzle)),
    readFile(new URL('meta/0151_snapshot.json', drizzle)),
    readFile(new URL('0151_commitment_digest_mentions.sql', drizzle)),
  ]);
  assert.equal(hash(current), '1feae14c4f6befa3d72ee1d23c9faaadf16300d61ec4942fa6e8feca42382902');
  assert.equal(hash(sql), '6ae218468f39523cb9081d2e5d553a5d5a67e48e470897f9b7020e4ff5362ab4');
  assert.equal(JSON.parse(current).prevId, JSON.parse(previous).id);
  assert.deepEqual(journal.entries.slice(151, 152), [
    {
      idx: 151,
      version: '7',
      when: 1795748687154,
      tag: '0151_commitment_digest_mentions',
      breakpoints: true,
    },
  ]);
});

test('schema 152 extends the immutable 151 journal and snapshot', async () => {
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const [previous, current, sql] = await Promise.all([
    readFile(new URL('meta/0151_snapshot.json', drizzle)),
    readFile(new URL('meta/0152_snapshot.json', drizzle)),
    readFile(new URL('0152_weekly_care_plans.sql', drizzle)),
  ]);
  const prefix = { ...journal, entries: journal.entries.slice(0, 152) };
  assert.equal(
    hash(JSON.stringify(prefix)),
    'd2e6eb4f9ac5d9c4838935f1fab6433e1469ed6ffbe92d877837ab3c239a24af',
  );
  assert.equal(hash(previous), '1feae14c4f6befa3d72ee1d23c9faaadf16300d61ec4942fa6e8feca42382902');
  assert.equal(hash(current), 'f0cb83f4ed21c865b14053441b43597d77a903a263ac46c37a01085cacdc5a6e');
  assert.equal(hash(sql), 'd39f313f6fd29ab38138a23d0cfe71a545dff6d86343fd08f22cc6e57a4094ad');
  assert.equal(JSON.parse(current).prevId, JSON.parse(previous).id);
});

test('schema 153 adds only the separate mail table to frozen schema 152', async () => {
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const [previous, current, sql] = await Promise.all([
    readFile(new URL('meta/0152_snapshot.json', drizzle)),
    readFile(new URL('meta/0153_snapshot.json', drizzle)),
    readFile(new URL('0153_household_mail_consents.sql', drizzle)),
  ]);
  const prefix = { ...journal, entries: journal.entries.slice(0, 153) };
  assert.equal(
    hash(JSON.stringify(prefix)),
    'fd568dc81d8c6e1ba5503280de5fbcf0730df025ff7f37715a017aaaa8bc3d37',
  );
  assert.equal(hash(previous), 'f0cb83f4ed21c865b14053441b43597d77a903a263ac46c37a01085cacdc5a6e');
  assert.equal(hash(current), '6899253ed68fc95461b51e0ece43cef75f0ab12d1f66292d0326d40c70911ef6');
  assert.equal(hash(sql), '4df4b8ac44b5075af58a53c5b6af193ff475f45e18773c432c2fa5a00a083127');
  const parent = JSON.parse(previous);
  const child = JSON.parse(current);
  assert.equal(child.prevId, parent.id);
  assert.ok(child.tables['public.household_mail_consents']);
  delete child.tables['public.household_mail_consents'];
  assert.deepEqual({ ...child, id: parent.id, prevId: parent.prevId }, parent);
});

test('each mixed Firestore pair fails even though both images read schema 1', () => {
  for (const role of ['agent', 'web']) {
    const current = manifest('firestore', 1, ['agent', 'web']);
    const { apiContract, peerApi } = oldContract.components[role];
    Object.assign(current.components[role], { apiContract, peerApi });
    assert.throws(() => validateManifest(current), /API contracts are incompatible/);
  }
  const webOnly = manifest('firestore', 1, ['web']);
  assert.throws(() => validateManifest(webOnly), /requires proven live-agent/);
  const liveAgent = { liveAgentSchemaMin: 1, liveAgentSchemaMax: 1 };
  for (const api of [1, 2]) {
    assert.throws(
      () => validateManifest(webOnly, { ...liveAgent, liveAgentApi: api }),
      /incompatible with the live agent API contract/,
    );
  }
  assert.equal(validateManifest(webOnly, { ...liveAgent, liveAgentApi: 3 }), true);
});

test('schema 153 rejects mixed and undeclared candidate pairs', () => {
  for (const role of ['agent', 'web']) {
    const mixed = manifest('postgres', 153, ['agent', 'web']);
    mixed.components[role].schema = { min: 144, max: 144 };
    assert.throws(() => validateManifest(mixed), /incompatible with postgres schema 153/);

    const undeclared = manifest('postgres', 153, ['agent', 'web']);
    undeclared.components[role].schema = {};
    assert.throws(() => validateManifest(undeclared), /lacks a declared postgres schema range/);
    undeclared.components[role].schema = { min: 153, max: 153 };
    delete undeclared.components[role].apiContract;
    assert.throws(() => validateManifest(undeclared), /lacks a declared service API contract/);
  }
  const webOnly = manifest('postgres', 153, ['web']);
  assert.throws(() => validateManifest(webOnly), /requires proven live-agent/);
  assert.throws(
    () =>
      validateManifest(webOnly, {
        liveAgentApi: 3,
        liveAgentSchemaMin: 143,
        liveAgentSchemaMax: 143,
      }),
    /incompatible with the live agent schema/,
  );
});

const preflightPath = fileURLToPath(new URL('./release-staged-services.sh', import.meta.url));

function preflight(driver, agentSchema, webSchema, agentApi, webApi) {
  const fixtureRevision = (schema, api, peer) =>
    JSON.stringify({
      spec: {
        containers: [
          {
            env: Object.entries({
              ASSISTANT_RELEASE_API_CONTRACT: api,
              [`ASSISTANT_RELEASE_${peer}_API_MIN`]: api,
              [`ASSISTANT_RELEASE_${peer}_API_MAX`]: api,
              ASSISTANT_RELEASE_SCHEMA_DRIVER: driver,
              ASSISTANT_RELEASE_SCHEMA_MIN: schema,
              ASSISTANT_RELEASE_SCHEMA_MAX: schema,
            }).flatMap(([name, value]) =>
              value === undefined ? [] : [{ name, value: String(value) }],
            ),
          },
        ],
      },
    });
  const executed = spawnSync(
    'bash',
    [
      '-c',
      `
    source "$1"
    release_service_json() { printf '%s' '{"status":{"traffic":[{"percent":100,"revisionName":"fixture"}]}}'; }
    release_revision_json() {
      if [[ "$1" == assistant-agent ]]; then printf '%s' "$FIXTURE_AGENT"; else printf '%s' "$FIXTURE_WEB"; fi
    }
    release_preflight_compatibility agent,web
  `,
      'schema-153-preflight',
      preflightPath,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        RELEASE_PERSISTENCE_DRIVER: driver,
        FIXTURE_AGENT: fixtureRevision(agentSchema, agentApi, 'WEB'),
        FIXTURE_WEB: fixtureRevision(webSchema, webApi, 'AGENT'),
      },
      timeout: 45_000,
    },
  );
  assert.ifError(executed.error);
  return executed;
}

test('ordinary release preflight requires both live roles to declare the target schema and peer API', () => {
  for (const [agentSchema, webSchema] of [
    [147, 153],
    [153, 147],
    [148, 153],
    [153, 148],
    [149, 153],
    [153, 149],
    [150, 153],
    [153, 150],
    [151, 153],
    [153, 151],
    [152, 153],
    [153, 152],
    [undefined, 153],
    [153, undefined],
  ]) {
    const closed = preflight('postgres', agentSchema, webSchema, 3, 3);
    assert.equal(closed.status, 1, closed.stderr);
    assert.match(closed.stderr, /does not declare compatibility with postgres schema 153/);
  }
  const accepted = preflight('postgres', 153, 153, 3, 3);
  assert.equal(accepted.status, 0, accepted.stderr);

  for (const [agentApi, webApi] of [
    [1, 3],
    [3, 1],
    [undefined, 3],
    [3, undefined],
  ]) {
    const closed = preflight('firestore', 1, 1, agentApi, webApi);
    assert.equal(closed.status, 1, closed.stderr);
    assert.match(closed.stderr, /do not prove both mixed-version combinations safe/);
  }
  const firestore = preflight('firestore', 1, 1, 3, 3);
  assert.equal(firestore.status, 0, firestore.stderr);
});
