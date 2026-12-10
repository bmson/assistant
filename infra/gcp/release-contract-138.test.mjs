import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createManifest, validateManifest } from './release-manifest.mjs';
import { deriveSchemaVersion } from './release-schema-version.mjs';

const contract = JSON.parse(await readFile(new URL('./release-contracts.json', import.meta.url)));
const journal = JSON.parse(
  await readFile(new URL('../../packages/db/drizzle/meta/_journal.json', import.meta.url)),
);
const candidateSchema = journal.entries.at(-1).idx;
const oldContract = JSON.parse(
  await readFile(new URL('./fixtures/release-contracts.schema137.json', import.meta.url)),
);
const roles = ['agent', 'web', 'browser', 'code', 'processor'];
function manifest(driver, version, selected = roles) {
  return createManifest({
    release: `schema-${candidateSchema}-fixture`,
    imageRoot: 'registry/test',
    selected,
    digests: Object.fromEntries(roles.map((role) => [role, `sha256:${'a'.repeat(64)}`])),
    contract,
    storageDriver: driver,
    schemaVersion: version,
  });
}

test('candidate images declare the exact journal schema for every role', () => {
  assert.equal(deriveSchemaVersion('postgres', journal, contract), candidateSchema);
  assert.equal(deriveSchemaVersion('firestore', journal, contract), 1);
  assert.deepEqual(
    journal.entries.slice(142, 171).map(({ tag }) => tag),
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
      '0154_calendar_change_digests',
      '0155_occasion_reminders',
      '0156_leave_trips',
      '0157_pulse_mail_feedback',
      '0158_birthday_preparation_receipt',
      '0159_news_profile',
      '0160_proactive_ping_pulse_origin',
      '0161_pulse_kind_preferences',
      '0162_weekly_signal_evidence',
      '0163_pulse_card_ratings',
      '0164_derived_health',
      '0165_news_feedback',
      '0166_payroll_sources',
      '0167_relationship_cadence',
      '0168_weekly_reconnect',
      '0169_commitment_notification_resolution',
      '0170_commitment_notification_snooze',
    ],
  );
  assert.equal(validateManifest(manifest('postgres', candidateSchema)), true);
  assert.equal(validateManifest(manifest('firestore', 1)), true);
  for (const role of roles) {
    const api = role === 'agent' || role === 'web' ? 3 : 1;
    assert.equal(contract.components[role].apiContract, api);
    assert.deepEqual(contract.components[role].peerApi, { min: api, max: api });
    assert.deepEqual(contract.components[role].schema.postgres, {
      min: candidateSchema,
      max: candidateSchema,
    });
    assert.deepEqual(contract.components[role].schema.firestore, { min: 1, max: 1 });
    const priorSchemas = journal.entries.slice(142, -1).map(({ idx }) => idx);
    for (const other of [...priorSchemas, candidateSchema + 1]) {
      assert.throws(() => validateManifest(manifest('postgres', other, [role])), /incompatible/);
    }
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

test('schema 154 adds only the calendar digest table to frozen schema 153', async () => {
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const [previous, current, sql] = await Promise.all([
    readFile(new URL('meta/0153_snapshot.json', drizzle)),
    readFile(new URL('meta/0154_snapshot.json', drizzle)),
    readFile(new URL('0154_calendar_change_digests.sql', drizzle)),
  ]);
  const prefix = { ...journal, entries: journal.entries.slice(0, 154) };
  assert.equal(
    hash(JSON.stringify(prefix)),
    '1b49cff35a5292ba5d588a85f3be30bb35bb4f256b503f2f7c10c213f83e3934',
  );
  assert.equal(hash(previous), '6899253ed68fc95461b51e0ece43cef75f0ab12d1f66292d0326d40c70911ef6');
  assert.equal(hash(current), '92d7ed4ece195b31619cb15368aed15729a73737729b402a4709263d0a68c861');
  assert.equal(hash(sql), 'efa0ad11fb096da78472d962e1447b45f6e9559971c6786566382dec8401eed7');
  const parent = JSON.parse(previous);
  const child = JSON.parse(current);
  assert.equal(child.prevId, parent.id);
  assert.ok(child.tables['public.calendar_change_digests']);
  delete child.tables['public.calendar_change_digests'];
  assert.deepEqual({ ...child, id: parent.id, prevId: parent.prevId }, parent);
});

test('schema 155 preserves the frozen 154 journal and changes only occasions', async () => {
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const [previous, current, sql] = await Promise.all([
    readFile(new URL('meta/0154_snapshot.json', drizzle)),
    readFile(new URL('meta/0155_snapshot.json', drizzle)),
    readFile(new URL('0155_occasion_reminders.sql', drizzle)),
  ]);
  const prefix = { ...journal, entries: journal.entries.slice(0, 155) };
  assert.equal(
    hash(JSON.stringify(prefix)),
    '08282a665863c56b39f90f871ab6dbafa40111d4161790578b5498fb0548b947',
  );
  assert.equal(hash(previous), '92d7ed4ece195b31619cb15368aed15729a73737729b402a4709263d0a68c861');
  assert.equal(hash(current), '102b7914a8bfafb1e5d73fb897b6d12d2891eda2dfea98108c64e09b3df74e7f');
  assert.equal(hash(sql), '6046672659e20fdd67a622a6405fbfdfc6c9611cf16abed2bb6d0aa00a4fdca9');
  const parent = JSON.parse(previous);
  const child = JSON.parse(current);
  assert.equal(child.prevId, parent.id);
  const table = child.tables['public.occasions'];
  for (const name of [
    'shipping_lead_days',
    'ship_reminder_occurrence',
    'wish_reminder_occurrence',
  ]) {
    assert.equal(table.columns[name]?.notNull, false);
    delete table.columns[name];
  }
  assert.ok(table.checkConstraints.occasions_shipping_lead_check);
  delete table.checkConstraints.occasions_shipping_lead_check;
  assert.deepEqual({ ...child, id: parent.id, prevId: parent.prevId }, parent);
});

test('schema 156 appends only leave_trips to the frozen 155 migration prefix', async () => {
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const prefix = { ...journal, entries: journal.entries.slice(0, 156) };
  assert.equal(
    hash(JSON.stringify(prefix)),
    '11136683e4c1f8a10c0b32fe1c0651decd7a5f95ce2b8a45c0f2041b35dce1cf',
  );
  assert.deepEqual(journal.entries[156], {
    idx: 156,
    version: '7',
    when: 1795763903698,
    tag: '0156_leave_trips',
    breakpoints: true,
  });
  const paths = [
    ...prefix.entries.map(({ tag }) => `${tag}.sql`),
    ...(await readdir(new URL('meta/', drizzle)))
      .filter((name) => /^\d{4}_snapshot\.json$/.test(name) && Number(name.slice(0, 4)) <= 155)
      .map((name) => `meta/${name}`),
  ].sort();
  assert.equal(paths.length, 302);
  const frozen = await Promise.all(
    paths.map(async (path) => {
      const digest = hash(await readFile(new URL(path, drizzle)));
      return `packages/db/drizzle/${path}\0${digest}\n`;
    }),
  );
  assert.equal(
    hash(frozen.join('')),
    '7b55adbb9b227b9040cc6eef360a5bf8e6e086ef23e3d428b33dbc535ee2d16f',
  );
  const [previous, current, sql] = await Promise.all([
    readFile(new URL('meta/0155_snapshot.json', drizzle)),
    readFile(new URL('meta/0156_snapshot.json', drizzle)),
    readFile(new URL('0156_leave_trips.sql', drizzle)),
  ]);
  assert.equal(hash(current), '4846adc7101e60470c88c1dd34d5bff927dd81ca543cff04b10aa44ca7283252');
  assert.equal(hash(sql), 'f57fc7d44df2707ca08b5ce99f3e0ec574722bde3ec685df50f90cd877a88b4f');
  const parent = JSON.parse(previous);
  const child = JSON.parse(current);
  assert.equal(child.prevId, parent.id);
  assert.ok(child.tables['public.leave_trips']);
  delete child.tables['public.leave_trips'];
  assert.deepEqual({ ...child, id: parent.id, prevId: parent.prevId }, parent);
});

test('schema 157 adds feedback to the frozen schema 156 migration prefix', async () => {
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const prefix = { ...journal, entries: journal.entries.slice(0, 157) };
  assert.equal(
    hash(JSON.stringify(prefix)),
    '00983c3dd113e8b4a148757f290dd7d9b49f36e6e985a3f1339c8d842d9a5254',
  );
  assert.equal(journal.entries.slice(0, 158).length, 158);
  assert.deepEqual(journal.entries[157], {
    idx: 157,
    version: '7',
    when: 1795768399035,
    tag: '0157_pulse_mail_feedback',
    breakpoints: true,
  });
  const paths = [
    ...prefix.entries.map(({ tag }) => `${tag}.sql`),
    ...(await readdir(new URL('meta/', drizzle)))
      .filter((name) => /^\d{4}_snapshot\.json$/.test(name) && Number(name.slice(0, 4)) <= 156)
      .map((name) => `meta/${name}`),
  ].sort();
  assert.equal(paths.length, 304);
  const frozen = await Promise.all(
    paths.map(
      async (path) =>
        `packages/db/drizzle/${path}\0${hash(await readFile(new URL(path, drizzle)))}\n`,
    ),
  );
  assert.equal(
    hash(frozen.join('')),
    'c4c33ed1cbf2ea07cf719cd364d6e2b7948296fe28ff8d3be7238ea9128ed047',
  );

  const [previous, current, sql] = await Promise.all([
    readFile(new URL('meta/0156_snapshot.json', drizzle)),
    readFile(new URL('meta/0157_snapshot.json', drizzle)),
    readFile(new URL('0157_pulse_mail_feedback.sql', drizzle)),
  ]);
  assert.equal(hash(current), '0e039dd377e083a0c3c1d019526e263b7f9c76a69efe7001b3d4c6b49bf52437');
  assert.equal(hash(sql), 'd2a0bed198116af1eb1768a2013370a56228624673e6b7b7db10237067be9c6e');
  const parent = JSON.parse(previous);
  const child = JSON.parse(current);
  assert.equal(child.prevId, parent.id);
  assert.ok(child.tables['public.pulse_mail_feedback']);
  delete child.tables['public.pulse_mail_feedback'];
  assert.deepEqual({ ...child, id: parent.id, prevId: parent.prevId }, parent);
});

test('schema 158 appends only the preparation receipt to frozen 157 migrations', async () => {
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const prefix = { ...journal, entries: journal.entries.slice(0, 158) };
  assert.equal(
    hash(JSON.stringify(prefix)),
    '201362abdc0f1b44518c11700f495190fd0065db1ce5d139e25096d4c9438e8e',
  );
  assert.equal(journal.entries.slice(0, 159).length, 159);
  assert.deepEqual(journal.entries[158], {
    idx: 158,
    version: '7',
    when: 1795772937420,
    tag: '0158_birthday_preparation_receipt',
    breakpoints: true,
  });
  const paths = [
    ...prefix.entries.map(({ tag }) => `${tag}.sql`),
    ...(await readdir(new URL('meta/', drizzle)))
      .filter((name) => /^\d{4}_snapshot\.json$/.test(name) && Number(name.slice(0, 4)) <= 157)
      .map((name) => `meta/${name}`),
  ].sort();
  assert.equal(paths.length, 306);
  const frozen = await Promise.all(
    paths.map(
      async (path) =>
        `packages/db/drizzle/${path}\0${hash(await readFile(new URL(path, drizzle)))}\n`,
    ),
  );
  assert.equal(
    hash(frozen.join('')),
    '6c3ab69aa5f1fa0281949a611cca5c59b725027d872e246e5efd47352520a397',
  );
  const [previous, current, sql] = await Promise.all([
    readFile(new URL('meta/0157_snapshot.json', drizzle)),
    readFile(new URL('meta/0158_snapshot.json', drizzle)),
    readFile(new URL('0158_birthday_preparation_receipt.sql', drizzle)),
  ]);
  assert.equal(hash(current), '83bc5022e51bbab049ae197ea9c30df14ff6d1199c7ed4c7a33d57aea36a47b0');
  assert.equal(hash(sql), '55c893f92e04bf8d80aca21a4d031b6bc35a6cb7f08799843132810a1ff4e1aa');
  const parent = JSON.parse(previous);
  const child = JSON.parse(current);
  assert.equal(child.prevId, parent.id);
  const columns = child.tables['public.occasions'].columns;
  assert.deepEqual(columns.preparation_reminder_occurrence, {
    name: 'preparation_reminder_occurrence',
    type: 'text',
    primaryKey: false,
    notNull: false,
  });
  delete columns.preparation_reminder_occurrence;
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

test('schema 159 preserves the canonical 0158 prefix and adds only news profiles', async () => {
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const [parent, child, sql] = await Promise.all([
    readFile(new URL('meta/0158_snapshot.json', drizzle)),
    readFile(new URL('meta/0159_snapshot.json', drizzle)),
    readFile(new URL('0159_news_profile.sql', drizzle)),
  ]);
  assert.equal(
    hash(JSON.stringify({ ...journal, entries: journal.entries.slice(0, 160) }, null, 2)),
    'c04a3d37cb7d73ee024f1387efee3839ff78a8feec67287cfc9f60947c9da8ba',
  );
  assert.equal(hash(child), 'c001f0f84a1f4c529eb41c4f9b95747f9502bd11ea822b412d8f1cdb7e9f4395');
  assert.equal(hash(sql), '6698cebcbdcfd80641ef0be8d3e4fa9416886ce87e42615375336cb635745000');
  const previous = JSON.parse(parent);
  const current = JSON.parse(child);
  assert.equal(current.prevId, previous.id);
  assert.ok(current.tables['public.news_profiles']);
  delete current.tables['public.news_profiles'];
  assert.deepEqual({ ...current, id: previous.id, prevId: previous.prevId }, previous);
});

test('schema 160 adds only the frozen nullable Pulse moment association', async () => {
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const [parent, child, sql] = await Promise.all([
    readFile(new URL('meta/0159_snapshot.json', drizzle)),
    readFile(new URL('meta/0160_snapshot.json', drizzle)),
    readFile(new URL('0160_proactive_ping_pulse_origin.sql', drizzle)),
  ]);
  assert.equal(hash(child), '58fa2dcff76ed93b05444fa19dd8c8b6332c57d5b6959ff1a7e739a0575dcd6c');
  assert.equal(hash(sql), '79cd2a82a74dbe2199fafb0efcafce612df35eb03d7e86533a5b017449357925');
  assert.equal(journal.entries[160].when, 1795776343960);
  const previous = JSON.parse(parent);
  const current = JSON.parse(child);
  assert.equal(current.prevId, previous.id);
  assert.deepEqual(current.tables['public.proactive_pings'].columns.pulse_moment_id, {
    name: 'pulse_moment_id',
    type: 'uuid',
    primaryKey: false,
    notNull: false,
  });
  delete current.tables['public.proactive_pings'].columns.pulse_moment_id;
  assert.deepEqual({ ...current, id: previous.id, prevId: previous.prevId }, previous);
});

test('schema 161 appends only the frozen Pulse kind preference', async () => {
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const [parent, child, sql] = await Promise.all([
    readFile(new URL('meta/0160_snapshot.json', drizzle)),
    readFile(new URL('meta/0161_snapshot.json', drizzle)),
    readFile(new URL('0161_pulse_kind_preferences.sql', drizzle)),
  ]);
  assert.equal(hash(child), 'f881eb1eba3bdd6af018dc6a8c5a1bb65de414419b2a6cea5aee32d07e111682');
  assert.equal(hash(sql), '0c94c7d2433155a2264f5195fda3bae883fe3e762a26906d5f0dbf607bc10887');
  assert.equal(
    hash(JSON.stringify({ ...journal, entries: journal.entries.slice(0, 162) }, null, 2)),
    '8d990eff7161c661ffdfbbea71660af0ff34447311ef743e94a64175ee6303db',
  );
  assert.equal(
    hash(JSON.stringify({ ...journal, entries: journal.entries.slice(0, 161) }, null, 2)),
    'ea322e883a2cd6dd7d84ecb0272253ebd2c9658481e2bfbb9c56f121674d766a',
  );
  assert.deepEqual(journal.entries[161], {
    idx: 161,
    version: '7',
    when: 1795778303562,
    tag: '0161_pulse_kind_preferences',
    breakpoints: true,
  });
  const previous = JSON.parse(parent);
  const current = JSON.parse(child);
  assert.equal(current.prevId, previous.id);
  assert.deepEqual(current.tables['public.notification_prefs'].columns.disabled_pulse_kinds, {
    name: 'disabled_pulse_kinds',
    type: 'text[]',
    primaryKey: false,
    notNull: false,
  });
  delete current.tables['public.notification_prefs'].columns.disabled_pulse_kinds;
  assert.deepEqual({ ...current, id: previous.id, prevId: previous.prevId }, previous);
});

test('schema 162 preserves the preference prefix and adds weekly signal evidence', async () => {
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const hash = (source) => createHash('sha256').update(source).digest('hex');
  const [parent, child, sql] = await Promise.all([
    readFile(new URL('meta/0161_snapshot.json', drizzle)),
    readFile(new URL('meta/0162_snapshot.json', drizzle)),
    readFile(new URL('0162_weekly_signal_evidence.sql', drizzle)),
  ]);
  assert.equal(hash(child), '5ccb3dbe1c74c8dda3e279f7d21e7d72870c5b3a381c537d45f7e4617666128e');
  assert.equal(hash(sql), '3688f0148f33803e69c6d45a063c76e58dea346da644df64923ee3f6846983d0');
  assert.equal(
    hash(JSON.stringify({ ...journal, entries: journal.entries.slice(0, 163) }, null, 2) + '\n'),
    '6f6c4654104d225a570d14b65381d00ff177ed9ccb40a69ad3c1cb837f094366',
  );
  assert.deepEqual(journal.entries[162], {
    idx: 162,
    version: '7',
    when: 1795778760983,
    tag: '0162_weekly_signal_evidence',
    breakpoints: true,
  });
  const previous = JSON.parse(parent);
  const current = JSON.parse(child);
  assert.equal(current.prevId, previous.id);
  assert.ok(current.tables['public.weekly_signal_evidence']);
  delete current.tables['public.weekly_signal_evidence'];
  assert.deepEqual({ ...current, id: previous.id, prevId: previous.prevId }, previous);
});

test('schema 163 adds the card rating table to the frozen weekly audit schema', async () => {
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const [parent, child, sql, journalBytes] = await Promise.all([
    readFile(new URL('meta/0162_snapshot.json', drizzle)),
    readFile(new URL('meta/0163_snapshot.json', drizzle)),
    readFile(new URL('0163_pulse_card_ratings.sql', drizzle)),
    readFile(new URL('meta/_journal.json', drizzle)),
  ]);
  assert.equal(hash(child), 'bd06ea1e0a1f6916c8cf00267feac30a91a254ef98031b993932eb60b3fd6099');
  assert.equal(hash(sql), '9fb98398bef56dde80ca41395f2d843ec559d41cadd333df37cd326ddba5adc8');
  assert.equal(
    hash(
      JSON.stringify(
        { ...JSON.parse(journalBytes), entries: journal.entries.slice(0, 164) },
        null,
        2,
      ) + '\n',
    ),
    '8c2a79dcbc6f41ddf45a0a1e4c6bd482f8007819724cc6c1f6388696dbe74ead',
  );
  assert.deepEqual(journal.entries[163], {
    idx: 163,
    version: '7',
    when: 1795784399726,
    tag: '0163_pulse_card_ratings',
    breakpoints: true,
  });
  const previous = JSON.parse(parent);
  const current = JSON.parse(child);
  assert.equal(current.prevId, previous.id);
  assert.ok(current.tables['public.pulse_card_ratings']);
  delete current.tables['public.pulse_card_ratings'];
  assert.deepEqual({ ...current, id: previous.id, prevId: previous.prevId }, previous);
});

test('schemas 164 and 165 preserve the frozen ledger and each add exactly one table', async () => {
  const drizzle = new URL('../../packages/db/drizzle/', import.meta.url);
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const frozen = [
    {
      tag: '0164_derived_health',
      table: 'derived_health',
      sql: '5bc4591f6a206db2a91bb84a59326db418a5951188ec711ccc9e84258dccf72f',
      snapshot: '269493ba2d67f219dcf18b8aa1903baf8a9b57436b7c91fb09dd32108763ffdc',
    },
    {
      tag: '0165_news_feedback',
      table: 'news_feedback',
      sql: '8abcb4ab072c94f51af8647dab95b6b1561608159dc4e2f7066f9f818634d7e9',
      snapshot: '3fe0273913b73cf63a4192cc9bfecbf71a4a9f710ca7cbacbf91bf973fd8afc4',
    },
  ];
  assert.equal(
    hash(JSON.stringify({ ...journal, entries: journal.entries.slice(0, 166) }, null, 2) + '\n'),
    '7460076cf125f6d3d47eecfb032898a4eac34c81474a591b67a60577cae04ba0',
  );
  for (const [index, pin] of frozen.entries()) {
    const schema = 164 + index;
    const [parent, child, sql] = await Promise.all([
      readFile(new URL(`meta/0${schema - 1}_snapshot.json`, drizzle)),
      readFile(new URL(`meta/0${schema}_snapshot.json`, drizzle)),
      readFile(new URL(`${pin.tag}.sql`, drizzle)),
    ]);
    assert.equal(journal.entries[schema].tag, pin.tag);
    assert.equal(hash(child), pin.snapshot);
    assert.equal(hash(sql), pin.sql);
    const previous = JSON.parse(parent);
    const current = JSON.parse(child);
    assert.equal(current.prevId, previous.id);
    assert.ok(current.tables[`public.${pin.table}`]);
    delete current.tables[`public.${pin.table}`];
    assert.deepEqual({ ...current, id: previous.id, prevId: previous.prevId }, previous);
  }
});

test('the candidate schema rejects mixed and undeclared pairs', () => {
  for (const role of ['agent', 'web']) {
    const mixed = manifest('postgres', candidateSchema, ['agent', 'web']);
    mixed.components[role].schema = { min: candidateSchema - 1, max: candidateSchema - 1 };
    assert.throws(
      () => validateManifest(mixed),
      new RegExp(`incompatible with postgres schema ${candidateSchema}`),
    );

    const undeclared = manifest('postgres', candidateSchema, ['agent', 'web']);
    undeclared.components[role].schema = {};
    assert.throws(() => validateManifest(undeclared), /lacks a declared postgres schema range/);
    undeclared.components[role].schema = { min: candidateSchema, max: candidateSchema };
    delete undeclared.components[role].apiContract;
    assert.throws(() => validateManifest(undeclared), /lacks a declared service API contract/);
  }
  const webOnly = manifest('postgres', candidateSchema, ['web']);
  assert.throws(() => validateManifest(webOnly), /requires proven live-agent/);
  assert.throws(
    () =>
      validateManifest(webOnly, {
        liveAgentApi: 3,
        liveAgentSchemaMin: 156,
        liveAgentSchemaMax: 156,
      }),
    /incompatible with the live agent schema/,
  );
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
      `schema-${candidateSchema}-preflight`,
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
  const incompatibleSchemas = [
    ...journal.entries.slice(147, -1).map(({ idx }) => idx),
    candidateSchema + 1,
    undefined,
  ];
  for (const other of incompatibleSchemas) {
    for (const [agentSchema, webSchema] of [
      [other, candidateSchema],
      [candidateSchema, other],
    ]) {
      const closed = preflight('postgres', agentSchema, webSchema, 3, 3);
      assert.equal(closed.status, 1, closed.stderr);
      assert.match(
        closed.stderr,
        new RegExp(`does not declare compatibility with postgres schema ${candidateSchema}`),
      );
    }
  }
  const accepted = preflight('postgres', candidateSchema, candidateSchema, 3, 3);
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
