import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createDb,
  createPostgresScheduleRepository,
  createPostgresWeeklySignalAudit,
  createPostgresWeeklySignalCollection,
} from '@assistant/db';
import {
  createFirestoreWeeklySignalAudit,
  createFirestoreWeeklySignalCollection,
  createInstallationStore,
  decodeRecord,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import {
  type Records,
  supportedWeeklyAuditPulse,
  type WeeklyAuditReport,
  weeklyPulseAccountKey,
} from '@assistant/persistence';
import { createBasic5AuthCookie } from './basic5-browser-acceptance-support.js';

const proof = resolve(process.argv[2] ?? '');
const predecessorSource = process.env.H2_PREDECESSOR_SOURCE ?? '';
const historicalPredecessor = '178c89c9c1475ca4189d7e8a31229c06f6866238';
const candidateSchema = Number(process.env.CANDIDATE_SCHEMA ?? '162');
const pinnedPredecessors = new Map([
  [162, 'dcb8727bf161591db53ceaf3e768ccdc8f48b862'],
  [163, 'b21488f8e3100910a2296d33e87a693b4f619b12'],
  [165, '7d83a66a4d59f7cb66b8be48ecb301d7bd8f9ed6'],
  [166, '665cf0e2dee304bb5e66a536093cc665e96d490b'],
  [167, 'fd764e4e05798b7de39988924d5a5d0106cff849'],
  [168, '84e1f93e0cc23f8f82a547e4a5d110dd5a172285'],
  [169, '02a164b4c029dafba73599d29e7dc19cdb985e86'],
  [177, '6a07df4987fb4e3f98be3f2f506e174d72f5ed35'],
  [170, '8993f59aa2149495ccf4d738c91a9fc3fa23f66e'],
]);
const predecessorSchema = candidateSchema === 177 ? 170 : candidateSchema - 1;
const publicPredecessor = pinnedPredecessors.get(candidateSchema);
assert.ok(publicPredecessor);
const predecessorImage = process.env.H2_PREDECESSOR_IMAGE ?? '';
const predecessorMode = process.env.H2_PREDECESSOR_MODE ?? '';
assert.ok(candidateSchema === 162 || predecessorMode === 'rebuild-from-pinned-source');
const roles = ['agent', 'web', 'browser', 'code', 'processor', 'migration'] as const;
type Role = (typeof roles)[number];
type Driver = 'postgres' | 'firestore';
const output = (file: string, data: unknown) =>
  writeFile(join(proof, file), JSON.stringify(data, null, 2) + '\n');
const hash = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');
const shell = (file: string, args: string[], timeout = 30_000) =>
  execFileSync(file, args, { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024 }).trim();
const docker = (...args: string[]) => shell('docker', args);
const inspect = (kind: 'image' | 'container', id: string) =>
  JSON.parse(docker(kind, 'inspect', id))[0];
const images = JSON.parse(await readFile(join(proof, 'role-images.json'), 'utf8')) as {
  sourceSha: string;
  contractSha256: string;
  images: Record<Role, string>;
};
assert.equal(images.sourceSha, shell('git', ['rev-parse', 'HEAD']));
assert.equal(images.contractSha256, hash(await readFile('infra/gcp/release-contracts.json')));
assert.deepEqual(Object.keys(images.images).sort(), [...roles].sort());
assert.equal(new Set(Object.values(images.images)).size, roles.length);
function verifyImage(id: string, source: string) {
  assert.match(id, /^sha256:[a-f0-9]{64}$/);
  const metadata = inspect('image', id);
  assert.equal(metadata.Id, id);
  assert.equal(metadata.Config.Labels['org.opencontainers.image.revision'], source);
  assert.equal(metadata.Os + '/' + metadata.Architecture, 'linux/amd64');
}
for (const role of roles) verifyImage(images.images[role], images.sourceSha);
verifyImage(predecessorImage, predecessorSource);
assert.ok(['exact-saved-local-image', 'rebuild-from-pinned-source'].includes(predecessorMode));
assert.equal(
  predecessorSource,
  predecessorMode === 'exact-saved-local-image' ? historicalPredecessor : publicPredecessor,
);
const loopback = (host: string) => /^(127\.0\.0\.1|localhost)$/.test(host);
const admin = new URL(process.env.TEST_DATABASE_URL ?? '');
assert.ok(
  loopback(admin.hostname) && /^\/assistant_test$/.test(admin.pathname),
  'use a disposable local administrator URL ending in /assistant_test',
);
const emu = process.env.FIRESTORE_EMULATOR_HOST ?? '';
assert.match(emu, /^127\.0\.0\.1:\d+$/);
const packagedEmu = process.env.H2_CONTAINER_FIRESTORE_EMULATOR ?? emu;
assert.match(packagedEmu, /^127\.0\.0\.1:\d+$/);
const network = process.env.H2_PACKAGE_NETWORK ?? 'host';
assert.match(network, /^(host|container:h2-162-fixture-[a-f0-9]{12})$/);
if (network !== 'host')
  assert.equal(
    inspect('container', network.slice(10)).Config.Labels['com.assistant.fixture'],
    'synthetic-h2-162',
  );

const run = randomUUID().replaceAll('-', '').slice(0, 12);
const marker = `h2-162-${run}`;
const dbName = `assistant_h2_${run}_test`;
const localUrl = new URL(admin);
localUrl.pathname = `/${dbName}`;
const packagedUrl = new URL(localUrl);
if (network !== 'host') {
  packagedUrl.hostname = '127.0.0.1';
  packagedUrl.port = '5432';
}
const agentPort = Number(process.env.H2_PACKAGE_AGENT_PORT ?? 19161);
const webPort = Number(process.env.H2_PACKAGE_WEB_PORT ?? 19162);
assert.ok(
  [agentPort, webPort].every((port) => Number.isInteger(port) && port > 1024 && port <= 65_535),
);
assert.notEqual(agentPort, webPort);
const agentOrigin = `http://127.0.0.1:${agentPort}`;
const webOrigin = `http://127.0.0.1:${webPort}`;
const space = { provider: 'synthetic', model: 'h2-package', dimensions: 1536, revision: '1' };
const projectId = 'demo-assistant-test';
const authSecret = `synthetic-no-external-h2-${run}-auth`;
const internalSecret = `synthetic-no-external-h2-${run}-internal`;
const clockDir = await mkdtemp(join(tmpdir(), 'h2-162-clock-'));
await chmod(clockDir, 0o755);
const mounted = (path: string, target: string) => [
  '--mount',
  `type=bind,src=${resolve(path)},dst=${target},readonly`,
];
const mountGuard = mounted('scripts/deny-test-egress.mjs', '/qualification-egress.mjs');
const ownerId = randomUUID();
const fsOwner = randomUUID();
const ownerEmail = 'owner@example.test';
const account = 'pulse@example.test';
const database = createDb(localUrl.href);
const superDb = createDb(admin.href);
const store = createInstallationStore({ projectId, installationId: marker });
const owned: { id: string; name: string; image: string; closed?: boolean }[] = [];
let databaseCreated = false;
let firestoreCreated = false;

function createContainer(
  role: string,
  image: string,
  env: Record<string, string>,
  args: string[] = [],
) {
  const name = `${marker}-${role}`;
  const id = docker(
    'container',
    'create',
    '--pull=never',
    '--platform',
    'linux/amd64',
    '--name',
    name,
    '--label',
    `com.assistant.h2-162.owner=${marker}`,
    '--network',
    network,
    '--read-only',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,size=96m',
    '--pids-limit',
    '192',
    ...mountGuard,
    ...args,
    ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]),
    image,
    ...(role.startsWith('migration') ? ['pnpm', '--filter', '@assistant/db', 'migrate'] : []),
  );
  const record = { id, name, image };
  owned.push(record);
  assertOwned(record);
  return record;
}
function assertOwned(record: (typeof owned)[number]) {
  const info = inspect('container', record.id);
  assert.equal(info.Id, record.id);
  assert.equal(info.Image, record.image);
  assert.equal(info.Name, '/' + record.name);
  assert.equal(info.Config.Labels['com.assistant.h2-162.owner'], marker);
  return info;
}
async function close(record: (typeof owned)[number]) {
  if (record.closed) return;
  assertOwned(record);
  try {
    await writeFile(
      join(proof, `${record.name}.log`),
      docker('logs', '--tail', '70', record.id) + '\n',
    );
  } finally {
    docker('container', 'rm', '--force', record.id);
    assert.equal(docker('ps', '-aq', '--filter', `id=${record.id}`), '');
    record.closed = true;
  }
}
const baseEnv = {
  ASSISTANT_TEST_NO_EXTERNAL_CREDENTIALS: '1',
  NODE_OPTIONS: '--import=/qualification-egress.mjs',
  DATABASE_URL: packagedUrl.href,
};
async function migrate(stage: string, image: string, source: string) {
  const record = createContainer(`migration-${stage}`, image, baseEnv);
  try {
    const log = shell('docker', ['start', '--attach', record.id], 330_000);
    await writeFile(join(proof, `${stage}-migration.log`), log + '\n');
    const info = assertOwned(record);
    assert.equal(info.State.Status, 'exited');
    assert.equal(info.State.ExitCode, 0);
    await output(`${stage}-migration.json`, {
      stage,
      source,
      imageId: image,
      containerId: record.id,
      database: dbName,
      command: info.Config.Cmd,
      exitCode: 0,
    });
  } finally {
    await close(record);
  }
}
async function setClock(value: string) {
  const path = join(clockDir, 'clock');
  const milliseconds = String(Date.parse(value));
  assert.match(milliseconds, /^\d{13}$/);
  const file = await open(path, 'r+').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return open(path, 'wx+', 0o644);
  });
  try {
    // Keep the inode stable for Docker Desktop's shared filesystem.
    const result = await file.write(milliseconds, 0, 'ascii');
    assert.equal(result.bytesWritten, milliseconds.length);
  } finally {
    await file.close();
  }
}
async function request(origin: string, path: string, options?: RequestInit) {
  const response = await fetch(origin + path, { ...options, signal: AbortSignal.timeout(35_000) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} ${response.status}: ${text.slice(0, 300)}`);
  return text;
}
async function ready(origin: string, path: string) {
  let error: unknown;
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const state = JSON.parse(await request(origin, path));
      assert.equal(state.ready, true);
      return state;
    } catch (failure) {
      error = failure;
      await delay(400);
    }
  }
  throw error;
}
async function startPair(driver: Driver, generation: number) {
  const schema = driver === 'postgres' ? String(candidateSchema) : '1';
  const env = {
    ...baseEnv,
    NODE_OPTIONS: '--import=/qualification-egress.mjs --import=/qualification-provider.mjs',
    PERSISTENCE_DRIVER: driver,
    QUEUE_DRIVER: 'inert',
    INTERNAL_AUTH_MODE: 'shared-secret',
    INTERNAL_API_SECRET: internalSecret,
    OTEL_EXPORTER: 'none',
    ASSISTANT_MODULES: 'calendar,feeds',
    ASSISTANT_EMAIL: account,
    OWNER_EMAIL: ownerEmail,
    OWNER_AUTH_MODE: 'google',
    AUTH_GOOGLE_ID: 'h2-package-auth',
    AUTH_GOOGLE_SECRET: 'h2-synthetic-web-secret',
    AUTH_SECRET: authSecret,
    AUTH_URL: webOrigin,
    AUTH_TRUST_HOST: 'true',
    AUTH_LOCALHOST_BYPASS: 'false',
    AUTH_DEV_BYPASS: 'false',
    WEB_APP_PREVIEW_ENABLED: 'false',
    MOBILE_API_TOKEN: 'h2-synthetic-mobile-token',
    GOOGLE_OAUTH_CLIENT_ID: 'h2-package-client',
    BOT_GOOGLE_REFRESH_TOKEN: 'h2-package-refresh',
    H2_EVENT_START: eventStart,
    ASSISTANT_WORKSPACE_ID: marker,
    GCP_PROJECT: projectId,
    FIRESTORE_AGENT_ID: fsOwner,
    FIRESTORE_EMBEDDING_SPACE: JSON.stringify(space),
    FIRESTORE_EMULATOR_HOST: packagedEmu,
    FIRESTORE_DATABASE_ID: '(default)',
    AGENT_URL: agentOrigin,
    PUBLIC_URL: webOrigin,
    ASSISTANT_RELEASE_SCHEMA_DRIVER: driver,
    ASSISTANT_RELEASE_SCHEMA_MIN: schema,
    ASSISTANT_RELEASE_SCHEMA_MAX: schema,
    ASSISTANT_RELEASE_SCHEMA_VERSION: schema,
    ASSISTANT_RELEASE_API_CONTRACT: '3',
  };
  const mounts = [
    ...mounted(clockDir, '/qualification'),
    ...mounted('infra/ci/weekly-audit-0162-preload.mjs', '/qualification-provider.mjs'),
  ];
  const agent = createContainer(
    `${driver}-agent-${generation}`,
    images.images.agent,
    {
      ...env,
      PORT: String(agentPort),
      H2_FAKE_CLOCK: '1',
      NODE_ENV: 'development',
      ASSISTANT_RELEASE_WEB_API_MIN: '3',
      ASSISTANT_RELEASE_WEB_API_MAX: '3',
    },
    mounts,
  );
  const web = createContainer(
    `${driver}-web-${generation}`,
    images.images.web,
    {
      ...env,
      PORT: String(webPort),
      HOSTNAME: '0.0.0.0',
      ASSISTANT_RELEASE_AGENT_API_MIN: '3',
      ASSISTANT_RELEASE_AGENT_API_MAX: '3',
    },
    mounts,
  );
  docker('start', agent.id);
  docker('start', web.id);
  const [agentReady, webReady] = await Promise.all([
    ready(agentOrigin, '/ready'),
    ready(webOrigin, '/api/ready'),
  ]);
  await output(`${driver}-roles-${generation}.json`, {
    driver,
    generation,
    schema,
    agent,
    web,
    agentReady,
    webReady,
  });
  return { agent, web };
}
const pgSql = (statement: string) => database.$client.unsafe(statement);
function siteCookie(id: string) {
  return createBasic5AuthCookie({
    email: ownerEmail,
    subject: id,
    secret: authSecret,
    formSessionScope: randomUUID(),
  }).then(({ name, value }) => `${name}=${value}`);
}
const manifestDriver = (driver: Driver) => (driver === 'postgres' ? String(candidateSchema) : '1');
async function verifyManifests() {
  for (const driver of ['postgres', 'firestore'] as const) {
    const manifestPath = join(
      proof,
      `schema-${candidateSchema}-${driver}-local-image-manifest.json`,
    );
    shell('node', ['infra/gcp/release-manifest.mjs', 'validate', manifestPath]);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(manifest.storageDriver, driver);
    const schema = Number(manifestDriver(driver));
    assert.equal(manifest.schemaVersion, schema);
    assert.deepEqual(manifest.selected, roles.slice(0, 5));
    for (const role of roles.slice(0, 5)) {
      const component = manifest.components[role];
      const api = role === 'agent' || role === 'web' ? 3 : 1;
      assert.equal(component.digest, images.images[role]);
      assert.equal(component.apiContract, api);
      assert.deepEqual(component.peerApi, { min: api, max: api });
      assert.deepEqual(component.schema, { min: schema, max: schema });
    }
  }
}

// PostgreSQL leases use the database wall clock while the agent reads the
// synthetic clock. A completed historical week keeps the two fences valid.
const minute = 60_000;
const day = 24 * 60 * minute;
const time = new Date();
const midnight = Date.UTC(time.getUTCFullYear(), time.getUTCMonth(), time.getUTCDate());
const mondayThisWeek = midnight - ((time.getUTCDay() + 6) % 7) * day + 9 * 60 * minute;
const due = mondayThisWeek < time.getTime() ? mondayThisWeek : mondayThisWeek - 7 * day;
const weekStart = due - 7 * day - 9 * 60 * minute;
const iso = (at: number) => new Date(at).toISOString();
const firstClock = iso(weekStart - 2 * 60 * minute);
const monday = iso(due);
const eventAt = weekStart + day + 20 * 60 * minute;
const eventStart = iso(eventAt);
const priorAt = iso(time.getTime() - 60 * minute);
const priorDeliveryAt = iso(weekStart - 2 * day);
const priorMoment = randomUUID();
const linked = randomUUID();
const unlinked = randomUUID();
const journal = JSON.parse(await readFile('packages/db/drizzle/meta/_journal.json', 'utf8'));
const expected = await Promise.all(
  journal.entries.map(async ({ idx, tag, when }: { idx: number; tag: string; when: number }) => ({
    id: idx + 1,
    hash: hash(await readFile(`packages/db/drizzle/${tag}.sql`)),
    when: String(when),
  })),
);
const ledger = () =>
  pgSql('select id,hash,created_at::text as "when" from drizzle.__drizzle_migrations order by id');
const prior = () =>
  pgSql(`select jsonb_build_object(
  'settings',(select to_jsonb(p) from notification_prefs p where agent_id='${ownerId}'),
  'news',(select to_jsonb(p) from news_profiles p where agent_id='${ownerId}'),
  ${
    candidateSchema === 166
      ? `
    'derivedHealth',(select to_jsonb(p) from derived_health p where agent_id='${ownerId}'),
    'newsFeedback',(select to_jsonb(p) from news_feedback p where agent_id='${ownerId}'),
  `
      : ''
  }
  'moment',(select to_jsonb(p) from proactive_moments p where id='${priorMoment}'),
  'holds',(select jsonb_agg(to_jsonb(p) order by id) from proactive_pings p where id in ('${linked}','${unlinked}'))) as value`);
const api = (path: string, body?: object) =>
  request(agentOrigin, path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${internalSecret}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).then((text) => JSON.parse(text));

async function readWeeklyArticle(cookie: string, report: WeeklyAuditReport) {
  const page = await request(webOrigin, '/improvements/weekly', { headers: { Cookie: cookie } });
  const article = page.match(/<article[\s\S]*?<\/article>/)?.[0];
  assert.ok(article);
  const text = article
    .replaceAll(/<!--[\s\S]*?-->/g, '')
    .replaceAll(/<[^>]+>/g, ' ')
    .replaceAll(/\s+/g, ' ');
  for (const label of [
    `Week of ${report.startDate}`,
    '1 verified',
    '1 intentionally quiet',
    '0 confirmed misses',
  ])
    assert.ok(text.includes(label), text);
  assert.doesNotMatch(article, /<button[\s>]/);
  return article;
}

async function runWeek(driver: Driver, repeat?: () => Promise<void>) {
  const fs = driver === 'firestore';
  const owner = fs ? fsOwner : ownerId;
  const schedules = fs
    ? new FirestoreScheduleRepository(store)
    : createPostgresScheduleRepository(database);
  const collection = fs
    ? createFirestoreWeeklySignalCollection(store)
    : createPostgresWeeklySignalCollection(database);
  const reports = fs
    ? createFirestoreWeeklySignalAudit(store)
    : createPostgresWeeklySignalAudit(database);
  const pulse = await schedules.ensure({
    agentId: owner,
    name: 'pulse',
    cron: '*/20 * * * *',
    nextRunAt: new Date(firstClock),
    taskTemplate: { type: 'scheduled', job: 'pulse.check' },
  });
  const binding = supportedWeeklyAuditPulse(pulse);
  assert.ok(binding);
  const key = weeklyPulseAccountKey(account, 'h2-package-client', 'h2-package-refresh');
  assert.ok(key);
  const grant = {
    ...binding,
    revision: randomUUID(),
    accountId: key,
    calendarId: account,
    timeZone: 'UTC',
    enrolledAt: firstClock,
  };
  assert.equal(await collection.change(owner, null, grant, new Date(firstClock)), true);
  const authority = await collection.current(owner);
  assert.ok(authority);
  await setClock(firstClock);
  const first = await startPair(driver, 1);
  const ticks: object[] = [];
  const processed = new Set<string>();
  let filingTask = '';
  async function sweep(at: string) {
    await setClock(at);
    const scheduled = await api('/internal/sweep');
    const tasks = fs
      ? (await store.collection('tasks').where('agentId', '==', owner).get()).docs.map((doc) =>
          decodeRecord<Records['tasks']>(doc.data()),
        )
      : await pgSql(`select id,trigger,status from tasks where agent_id='${owner}'`);
    await output(`${driver}-sweep-progress.json`, {
      at,
      scheduled,
      ticks,
      tasks: tasks.map(({ id, status, trigger }) => ({ id, status, trigger })),
    });
    for (const task of tasks) {
      const trigger = task.trigger as { payload?: { job?: string } };
      const job = trigger?.payload?.job;
      if (
        !job ||
        !['audit.collect_calendar', 'pulse.check', 'audit.weekly_missed_signals'].includes(job) ||
        processed.has(task.id) ||
        task.status !== 'pending'
      )
        continue;
      const result = await api('/internal/tasks/execute', { taskId: task.id });
      assert.equal(result.outcome, 'done', JSON.stringify({ job, result }));
      processed.add(task.id);
      ticks.push({ at, job, taskId: task.id, result });
      if (job === 'audit.weekly_missed_signals') filingTask = task.id;
    }
  }
  for (const at of [
    firstClock,
    iso(eventAt - 100 * minute),
    iso(eventAt - 80 * minute),
    iso(eventAt - 60 * minute),
    iso(eventAt - 40 * minute),
    iso(eventAt - 20 * minute),
    monday,
  ])
    await sweep(at);
  const evidence = await collection.read(
    owner,
    authority,
    new Date(firstClock),
    new Date(monday),
    new Date(monday),
  );
  await output(`${driver}-collection-progress.json`, { evidence, ticks });
  assert.ok(
    evidence.some((row) => row.kind === 'calendar' && row.facts.some((fact) => fact.eligible)),
  );
  const saved = await reports.listReports(owner, key);
  assert.equal(saved.length, 1);
  const [report] = saved;
  assert.ok(report && filingTask);
  assert.equal(report.startDate, iso(weekStart).slice(0, 10));
  assert.deepEqual(
    [report.eligible, report.delivered, report.quiet, report.misses, report.unresolved],
    [1, 0, 1, 0, 0],
  );
  await output(`${driver}-filed.json`, {
    report,
    ticks,
    filingTask,
    agentImage: first.agent.image,
    evidence,
  });
  const warmArticle = await readWeeklyArticle(await siteCookie(owner), report);
  await writeFile(join(proof, `${driver}-warm-signed-in-report.html`), warmArticle);
  await close(first.web);
  await close(first.agent);
  await repeat?.();
  const second = await startPair(driver, 2);
  const replay = await api('/internal/tasks/execute', { taskId: filingTask });
  assert.equal(replay.outcome, 'not_claimable');
  await api('/internal/sweep');
  assert.deepEqual(await reports.listReports(owner, key), saved);
  const cookie = await siteCookie(owner);
  const article = await readWeeklyArticle(cookie, report);
  assert.equal(article, warmArticle);
  const pref = JSON.parse(
    await request(webOrigin, '/api/mobile/v1/settings/pulse-kinds', {
      headers: { Authorization: 'Bearer h2-synthetic-mobile-token' },
    }),
  );
  assert.equal(pref.kinds.find((kind: { id: string }) => kind.id === 'event-lead').enabled, false);
  {
    const settings = await request(webOrigin, '/settings', { headers: { Cookie: cookie } });
    assert.match(settings, /Harbor Vale/);
    assert.match(settings, /Robotics/);
    assert.match(settings, /href="\/improvements\/weekly"/);
    if (!fs) {
      const activity = await request(webOrigin, '/tasks', { headers: { Cookie: cookie } });
      const holds = activity.match(
        /<section aria-labelledby="pulse-phone-holds"[\s\S]*?<\/section>/,
      )?.[0];
      assert.ok(holds && /Quiet hours/i.test(holds) && /Upcoming events/i.test(holds));
      await writeFile(join(proof, 'postgres-linked-hold-activity.html'), holds);
    }
    await output(`${driver}-news-readback.json`, {
      signedIn: true,
      topics: ['Robotics'],
      places: ['Harbor Vale'],
    });
  }
  await writeFile(join(proof, `${driver}-signed-in-report.html`), article);
  await output(`${driver}-restart-readback.json`, {
    replay,
    count: saved.length,
    report,
    agentImage: second.agent.image,
    webImage: second.web.image,
    eventLeadDisabled: true,
    readPath: '/improvements/weekly',
    previewEnabled: false,
    matchesWarmRead: true,
  });
  await close(second.web);
  await close(second.agent);
}

const failures: string[] = [];
try {
  await verifyManifests();
  assert.equal(expected.length, candidateSchema + 1);
  assert.equal(
    expected.at(-1)?.hash,
    new Map([
      [162, '3688f0148f33803e69c6d45a063c76e58dea346da644df64923ee3f6846983d0'],
      [163, '9fb98398bef56dde80ca41395f2d843ec559d41cadd333df37cd326ddba5adc8'],
      [165, '8abcb4ab072c94f51af8647dab95b6b1561608159dc4e2f7066f9f818634d7e9'],
      [166, '6719b0785e074c712847d9c04993a3551aa3f467b1405bb26b2c3ea3e42f274b'],
      [167, 'ad5c1f19be44eb5b16156ae181be4a4cdb6cd0cca3344b270105d00618ba2f3a'],
      [168, '4b2c0ac68eec288873da170ec8fea48ce94367823e4d03b16e8a3f4eaadccd15'],
      [169, 'b76ccf5ad4a077ebb41d656688be13ddf9341ec45da3d4980913eee723efe1ec'],
      [177, '2db9e0894262a1e358e15d049a0b105b072d73f481eec51b30d03d2a5d2cca11'],
      [170, '856ccb494da765438de3b8f9a79efad65ef6fb05657fb99414d51a8829d2074b'],
    ]).get(candidateSchema),
  );
  await superDb.$client.unsafe(`create database "${dbName}"`);
  databaseCreated = true;
  await superDb.$client.unsafe(`comment on database "${dbName}" is '${marker}'`);
  await migrate('predecessor', predecessorImage, predecessorSource);
  assert.deepEqual([...(await ledger())], expected.slice(0, predecessorSchema + 1));
  if (candidateSchema === 165) {
    assert.equal(Number((await pgSql('select count(*) from derived_health'))[0]?.count), 0);
    assert.equal(
      (await pgSql("select to_regclass('public.news_feedback') as relation"))[0]?.relation,
      null,
    );
  }
  await pgSql(`
    insert into agents(id,name,email,workspace_prefix,timezone,locale,signature)
      values('${ownerId}','Synthetic H2 Owner','${ownerEmail}','${marker}','UTC','en-US','Synthetic');
    insert into notification_prefs(agent_id,disabled_pulse_kinds,quiet_start_min,quiet_end_min,ambient_daily_cap)
      values('${ownerId}',array['event-lead'],1320,420,5);
    insert into news_profiles(agent_id,topics,places,feed_url,revision,source_authority)
      values('${ownerId}','["Robotics"]','["Harbor Vale"]','https://harbor-vale.invalid/feed.xml',
      '${randomUUID()}','${hash('synthetic-h2-news')}');
    insert into proactive_moments(id,agent_id,kind,moment_key,summary,pinged,delivered_at)
      values('${priorMoment}','${ownerId}','event-lead','qualification:prior:event','Prior synthetic event',false,'${priorDeliveryAt}');
    insert into proactive_pings(id,agent_id,urgency,channel,delivered,reason,created_at,pulse_moment_id) values
      ('${linked}','${ownerId}','ambient','out-of-band',false,'quiet-hours','${priorAt}','${priorMoment}'),
      ('${unlinked}','${ownerId}','ambient','out-of-band',false,'daily-cap','${priorAt}',null);
  `);
  if (candidateSchema === 166) {
    assert.equal(
      (await pgSql("select to_regclass('public.payroll_sources') as relation"))[0]?.relation,
      null,
    );
    await pgSql(`
      insert into derived_health(agent_id,state) values('${ownerId}','{"fixture":"Harbor Vale"}');
      insert into news_feedback(agent_id,rules) values('${ownerId}','[]');
    `);
  }
  const priorCommitmentId = randomUUID();
  const priorCommitmentChat = randomUUID();
  const priorCommitment = () =>
    pgSql(
      `select id,title,status,due_at::text,updated_at::text from commitments where id='${priorCommitmentId}'`,
    );
  if (candidateSchema >= 169) {
    await pgSql(`
      insert into conversations(id,agent_id,channel,trust)
        values('${priorCommitmentChat}','${ownerId}','chat','owner');
      insert into commitments(id,agent_id,conversation_id,kind,title,confidence,content_hash,status,due_at,updated_at)
        values('${priorCommitmentId}','${ownerId}','${priorCommitmentChat}','promise','Synthetic commitment',1,
          'commitment-upgrade-fixture','open','${monday}','${priorAt}');
    `);
  }
  const commitmentBefore = candidateSchema >= 169 ? [...(await priorCommitment())] : undefined;
  async function assertCommitmentUpgrade() {
    if (!commitmentBefore) return;
    assert.equal(commitmentBefore.length, 1);
    assert.deepEqual([...(await priorCommitment())], commitmentBefore);
    const [saved] = await pgSql(
      `select notification_resolve_receipt as receipt from commitments where id='${priorCommitmentId}'`,
    );
    assert.equal(saved?.receipt, null);
    if (candidateSchema === 170)
      assert.equal(
        Number((await pgSql('select count(*) from commitment_snooze_receipts'))[0]?.count),
        0,
      );
  }
  const baseline = [...(await prior())];
  await output(`postgres-0${predecessorSchema}-populated.json`, {
    ledger: expected.slice(0, predecessorSchema + 1),
    baseline,
    predecessorMode,
  });
  const expectedPrior = structuredClone(baseline);
  if (candidateSchema === 177) {
    const settings = expectedPrior[0]?.value.settings;
    assert.ok(settings);
    Object.assign(settings, {
      sleep_start_min: null,
      sleep_end_min: null,
      wind_down_enabled: false,
      short_night_enabled: false,
    });
  }
  await migrate('upgrade', images.images.migration, images.sourceSha);
  assert.deepEqual([...(await ledger())], expected);
  await assertCommitmentUpgrade();
  const upgradedPrior = [...(await prior())];
  assert.deepEqual(upgradedPrior, expectedPrior);
  assert.equal(Number((await pgSql('select count(*) from weekly_signal_evidence'))[0]?.count), 0);
  if (candidateSchema === 165) {
    assert.equal(Number((await pgSql('select count(*) from derived_health'))[0]?.count), 0);
    assert.equal(Number((await pgSql('select count(*) from news_feedback'))[0]?.count), 0);
  }
  const payrollRows = () =>
    pgSql('select to_jsonb(p) as value from payroll_sources p order by agent_id');
  let payrollBaseline: Awaited<ReturnType<typeof payrollRows>> | undefined;
  if (candidateSchema === 166) {
    assert.deepEqual([...(await payrollRows())], []);
    await pgSql(
      `insert into payroll_sources(agent_id,state) values('${ownerId}','{"grant":null,"records":{}}')`,
    );
    payrollBaseline = await payrollRows();
    assert.equal(payrollBaseline.length, 1);
  }
  await output(`postgres-0${candidateSchema}-upgrade.json`, {
    ledger: expected,
    baselineVerified: true,
    readback: upgradedPrior,
  });
  await runWeek('postgres', async () => {
    await migrate('repeat', images.images.migration, images.sourceSha);
    assert.deepEqual([...(await ledger())], expected);
    await assertCommitmentUpgrade();
    const repeatedPrior = [...(await prior())];
    assert.deepEqual(repeatedPrior, expectedPrior);
    if (payrollBaseline) assert.deepEqual([...(await payrollRows())], [...payrollBaseline]);
    await output('postgres-ledger-repeat.json', {
      counts: [predecessorSchema + 1, candidateSchema + 1, candidateSchema + 1],
      ledger: expected,
      priorRecordsPreserved: true,
      prior: baseline,
      readback: repeatedPrior,
    });
  });
  firestoreCreated = true;
  await store.doc('agents', fsOwner).set({
    id: fsOwner,
    name: 'Synthetic H2 Owner',
    email: ownerEmail,
    timezone: 'UTC',
    locale: 'en-US',
    signature: 'Synthetic',
    createdAt: new Date(firstClock),
    updatedAt: new Date(firstClock),
  });
  await store.doc('notificationPrefs', fsOwner).set({
    agentId: fsOwner,
    disabledPulseKinds: ['event-lead'],
    ambientDailyCap: 5,
    quietStartMin: 1320,
    quietEndMin: 420,
    createdAt: new Date(firstClock),
    updatedAt: new Date(firstClock),
  });
  await store.doc('newsProfiles', fsOwner).set({
    agentId: fsOwner,
    topics: ['Robotics'],
    places: ['Harbor Vale'],
    feedUrl: 'https://harbor-vale.invalid/feed.xml',
    revision: randomUUID(),
    sourceAuthority: hash('synthetic-h2-news'),
  });
  await runWeek('firestore');
} finally {
  for (const record of owned.toReversed()) {
    try {
      await close(record);
    } catch (error) {
      failures.push(String(error));
    }
  }
  try {
    if (firestoreCreated) await store.db.recursiveDelete(store.root);
    await store.db.terminate();
  } catch (error) {
    failures.push(String(error));
  }
  try {
    await database.$client.end();
    if (databaseCreated) {
      const [row] = await superDb.$client.unsafe(
        `select shobj_description(oid,'pg_database') as marker from pg_database where datname='${dbName}'`,
      );
      assert.equal(row?.marker, marker);
      await superDb.$client.unsafe(`drop database "${dbName}" with (force)`);
    }
    await superDb.$client.end();
  } catch (error) {
    failures.push(String(error));
  }
  await rm(clockDir, { recursive: true, force: true });
  await output('owned-closure.json', { marker, database: dbName, owned, failures });
}
if (failures.length) throw new Error(failures.join('\n'));
