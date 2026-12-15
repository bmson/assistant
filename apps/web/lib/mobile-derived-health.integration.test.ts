import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseFirestoreEmbeddingSpace, resetConfigForTest } from '@assistant/config';
import {
  initializeG2Activation,
  readyG2Activation,
  recoverG2Activation,
} from '@assistant/config/g2-activation';
import {
  createInstallationStore,
  FirestoreMaintenanceRepository,
  FirestoreOwnerAuthRepository,
  FirestorePrivacyErasureRepository,
  FirestorePrivacyExportRepository,
  FirestoreSettingsRepository,
  firestoreDerivedHealth,
  type InstallationStore,
  ownerSecretVerifier,
} from '@assistant/firestore';
import {
  type DerivedHealthRecord,
  type DerivedHealthRepository,
  EMPTY_ONLY_MIGRATION_TABLES,
  type MigrationBundle,
  migrationExclusionsWithEmptyTables,
  type PrivacyErasureRepository,
  validateMigrationBundle,
} from '@assistant/persistence';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET, POST, PUT } from '@/app/api/mobile/v1/derived-health/route';
import { ownerAuthService } from '@/lib/owner-auth/runtime';
import { createIsolatedTestDatabase } from '../../../scripts/isolated-test-database.fixture.js';

const fixture = vi.hoisted(() => ({
  db: undefined as Awaited<ReturnType<typeof createIsolatedTestDatabase>>['db'] | undefined,
  repository: undefined as DerivedHealthRepository | undefined,
  store: undefined as InstallationStore | undefined,
  ownerId: '',
  session: false,
  sessionEpoch: null as string | null,
}));

// Normal HTTP route and mobile bearer verification, with a verified browser
// session substituted for the external browser identity provider.
vi.mock('@/auth', () => ({
  authMode: 'google',
  isAuthed: async () =>
    fixture.session
      ? { user: { email: 'owner@example.test' }, g2Activation: fixture.sessionEpoch }
      : null,
}));
vi.mock('./server', async () => ({
  getDb: () => fixture.db,
  assertPostgresInstallationOwner: (await import('@assistant/db')).assertPostgresInstallationOwner,
  getFirestoreInstallationStore: () => fixture.store,
  getDerivedHealthPorts: async (ownerId: string, authenticatedDeviceId?: string) => {
    if (ownerId !== fixture.ownerId || !fixture.repository)
      throw new Error('Invalid fixture owner');
    if (authenticatedDeviceId !== undefined) {
      if (!fixture.store) throw new Error('Missing device store');
      return {
        timeZone: 'UTC',
        repository: firestoreDerivedHealth(fixture.store, authenticatedDeviceId),
      };
    }
    return { timeZone: 'UTC', repository: fixture.repository };
  },
}));

const origin = 'http://localhost:3000';
const url = `${origin}/api/mobile/v1/derived-health`;
const start = new Date('2026-11-01T00:00:00.000Z');
const edge = new Date('2026-12-01T00:00:00.000Z');
const syntheticSteps = { kind: 'steps', count: 0 };
const syntheticWorkouts = { kind: 'workouts', count: 2, minutes: 35 };

const controls = (value: Record<string, unknown>, kind: string) =>
  (
    value.kinds as Array<{
      kind: string;
      enabled: boolean;
      revision: string | null;
      operationId: string | null;
      latest: unknown;
    }>
  ).find((item) => item.kind === kind);
const read = async (init: RequestInit) => {
  const response = await GET(new Request(url, init));
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return response.json() as Promise<Record<string, unknown>>;
};
function mutation(handler: typeof POST, method: string, init: RequestInit, body: unknown) {
  return handler(new Request(url, { ...init, method, body: JSON.stringify(body) }));
}

function pauseMutation(init: RequestInit, body: unknown, method: 'POST' | 'PUT' = 'PUT') {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const payload = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reading.resolve();
        await release.promise;
        controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const request: RequestInit & { duplex: 'half' } = {
    ...init,
    method,
    body: payload,
    duplex: 'half',
  };
  const response = (method === 'PUT' ? PUT : POST)(new Request(url, request));
  return { reading: reading.promise, release: release.resolve, response };
}

it('rejects ready legacy PostgreSQL authority on the Firestore-only route', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g2-legacy-route-'));
  try {
    vi.stubEnv('PERSISTENCE_DRIVER', 'postgres');
    vi.stubEnv('DATABASE_URL', 'postgres://fixture@127.0.0.1:5432/synthetic');
    vi.stubEnv('G2_SELF_HOSTED_ENABLED', 'true');
    vi.stubEnv('G2_SYNTHETIC_SANDBOX', undefined);
    vi.stubEnv('G2_ACTIVATION_DIRECTORY', join(root, 'legacy'));
    vi.stubEnv('K_SERVICE', undefined);
    resetConfigForTest();
    initializeG2Activation(loadConfig());
    fixture.session = true;
    fixture.sessionEpoch = readyG2Activation(loadConfig());
    expect(fixture.sessionEpoch).not.toBeNull();
    for (const [handler, method] of [
      [GET, 'GET'],
      [POST, 'POST'],
      [PUT, 'PUT'],
    ] as const) {
      expect((await handler(new Request(url, { method, headers: { origin } }))).status).toBe(404);
    }
  } finally {
    fixture.session = false;
    fixture.sessionEpoch = null;
    vi.unstubAllEnvs();
    resetConfigForTest();
    await rm(root, { recursive: true, force: true });
  }
});

// The web's derived health ports reads Firestore only (PostgreSQL retirement 2b).
// The PostgreSQL branches left in this file go in stage 4.
const drivers: readonly ('postgres' | 'firestore')[] = ['firestore'];
describe.each(drivers)('G2 canonical consent on %s', (driver) => {
  const available =
    driver === 'postgres'
      ? !!process.env.ASSISTANT_TEST_TARGET_TOKEN
      : /^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '');
  let cleanup: (() => Promise<void>) | undefined;
  let authorityRoot: string | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    try {
      await cleanup?.();
    } finally {
      if (authorityRoot) await rm(authorityRoot, { recursive: true, force: true });
      vi.unstubAllEnvs();
      resetConfigForTest();
      fixture.session = false;
      fixture.sessionEpoch = null;
    }
  });

  it.skipIf(!available)(
    'correlates signed-in readback, expiry, withdrawal, erasure and restore scope',
    async () => {
      const ownerId = randomUUID();
      const sandbox = randomUUID();
      authorityRoot = await mkdtemp(join(tmpdir(), 'g2-authority-'));
      const directory = join(authorityRoot, 'activation');
      vi.stubEnv('G2_ACTIVATION_DIRECTORY', directory);
      vi.stubEnv('G2_SELF_HOSTED_ENABLED', driver === 'postgres' ? 'true' : 'false');
      vi.stubEnv('G2_SYNTHETIC_SANDBOX', driver === 'firestore' ? sandbox : undefined);
      vi.stubEnv('PERSISTENCE_DRIVER', driver);
      vi.stubEnv('AUTH_URL', origin);
      vi.stubEnv('K_SERVICE', undefined);
      vi.stubEnv('MOBILE_API_TOKEN', 'synthetic-shared-installation-key');
      let repository: DerivedHealthRepository;
      let privacy: PrivacyErasureRepository;
      let exportOwner: () => Promise<unknown>;
      let exportTransfer: (() => Promise<MigrationBundle>) | undefined;
      let loadRaw: () => Promise<unknown>;
      let runRetention: () => Promise<unknown>;
      let readGeneralStores: () => Promise<unknown>;
      let enableSuggestion: (enabled: boolean) => Promise<boolean>;
      let init: RequestInit;
      let replacement: RequestInit | undefined;
      let revokeDevice: (() => Promise<void>) | undefined;
      let pairFreshDevice: (() => Promise<RequestInit>) | undefined;
      let pairWithOldSession: (() => Promise<RequestInit>) | undefined;
      if (driver === 'postgres') {
        const installation = await createIsolatedTestDatabase();
        cleanup = installation.close;
        fixture.db = installation.db;
        vi.stubEnv('DATABASE_URL', installation.databaseUrl);
        vi.stubEnv('NODE_ENV', 'production');
        const {
          assertPostgresInstallationOwner,
          createPostgresPrivacyErasureRepository,
          createPostgresPrivacyExportRepository,
          createPostgresSettingsRepository,
          postgresDerivedHealth,
        } = await import('@assistant/db');
        const { exportWorkspaceSnapshot } = await import(
          '../../../packages/db/src/workspace-migration.js'
        );
        fixture.ownerId = await assertPostgresInstallationOwner(installation.db);
        repository = postgresDerivedHealth(installation.db);
        const settings = createPostgresSettingsRepository(installation.db);
        enableSuggestion = (shortNightEnabled) =>
          settings.updateSleepWindow(fixture.ownerId, {
            sleepStartMin: null,
            sleepEndMin: null,
            shortNightEnabled,
          });
        const { purgeExpired } = await import('../../../packages/core/src/workflow/maintenance.js');
        runRetention = () => purgeExpired(installation.db);
        privacy = createPostgresPrivacyErasureRepository(installation.db);
        exportOwner = () =>
          createPostgresPrivacyExportRepository(installation.db).exportOwnerData();
        const target = {
          projectId: 'demo-g2-transfer',
          databaseId: '(default)',
          installationId: 'synthetic-restore',
        };
        exportTransfer = async () => {
          const bundle = await exportWorkspaceSnapshot({
            databaseUrl: installation.databaseUrl,
            agentId: fixture.ownerId,
            target,
          });
          validateMigrationBundle(bundle, { sourceAgentId: fixture.ownerId, target });
          return bundle;
        };
        loadRaw = async () => {
          const [row] = await installation.db.$client<{ state: unknown }[]>`
            select state from derived_health where agent_id = ${fixture.ownerId}
          `;
          return row?.state ?? null;
        };
        readGeneralStores = () => installation.db.$client`
          select (select count(*) from messages) as messages,
                 (select count(*) from memories) as memories,
                 (select count(*) from tool_cache) as cache,
                 (select count(*) from model_calls) as model_calls
        `;
        init = { headers: { origin } };
        fixture.session = true;
        resetConfigForTest();
        initializeG2Activation(loadConfig());
      } else {
        const projectId = 'demo-g2-derived-health';
        const installationId = `g2-${ownerId}`;
        const store = createInstallationStore({ projectId, installationId });
        fixture.store = store;
        fixture.ownerId = ownerId;
        cleanup = async () => {
          await store.db.recursiveDelete(store.root);
          await store.db.terminate();
        };
        vi.stubEnv('GCP_PROJECT', projectId);
        vi.stubEnv('ASSISTANT_WORKSPACE_ID', installationId);
        vi.stubEnv('FIRESTORE_AGENT_ID', ownerId);
        vi.stubEnv('OWNER_AUTH_MODE', 'passkey');
        vi.stubEnv('AUTH_SECRET', 'synthetic-g2-test-auth-secret-32-bytes');
        vi.stubEnv('AUTH_DEV_BYPASS', 'false');
        vi.stubEnv(
          'FIRESTORE_EMBEDDING_SPACE',
          '{"provider":"openai","model":"text-embedding-3-small","dimensions":1536,"revision":"1"}',
        );
        vi.stubEnv('QUEUE_DRIVER', 'local');
        vi.stubEnv('CANARY_ENABLED', 'false');
        vi.stubEnv('RESTORE_REHEARSAL', 'false');
        repository = firestoreDerivedHealth(store);
        const settings = new FirestoreSettingsRepository(store, ownerId);
        enableSuggestion = (shortNightEnabled) =>
          settings.updateSleepWindow(ownerId, {
            sleepStartMin: null,
            sleepEndMin: null,
            shortNightEnabled,
          });
        runRetention = () =>
          new FirestoreMaintenanceRepository(
            store,
            ownerId,
            parseFirestoreEmbeddingSpace(loadConfig().FIRESTORE_EMBEDDING_SPACE),
          ).purgeExpired({
            now: new Date(),
            batch: 100,
            locationRetentionDays: 30,
            proactivePingRetentionDays: 90,
            auditRetentionDays: 30,
          });
        privacy = new FirestorePrivacyErasureRepository(store, ownerId);
        exportOwner = () => new FirestorePrivacyExportRepository(store, ownerId).exportOwnerData();
        const ref = store.doc('derivedHealth', ownerId);
        loadRaw = async () => (await ref.get()).get('state') ?? null;
        readGeneralStores = () =>
          Promise.all(
            [
              'messages',
              'memories',
              'toolCache',
              'modelCalls',
              'tasks',
              'notificationOutbox',
              'proactivePings',
              'proactiveMoments',
            ].map(async (name) =>
              (await store.collection(name).get()).docs.map((doc) => [doc.id, doc.data()]),
            ),
          );

        await store.doc('agents', ownerId).set({ id: ownerId, timezone: 'UTC' });
        const auth = new FirestoreOwnerAuthRepository(store);
        const claim = ownerSecretVerifier('claim', 'g2-synthetic-claim');
        const expiresAt = new Date(Date.now() + 600_000);
        await auth.issueClaim({ verifier: claim, grant: 'claim', expiresAt });
        const { sessionGeneration } = await auth.registerPasskey({
          challenge: { key: 'f'.repeat(64), expiresAt },
          authorization: { kind: 'claim', verifier: claim },
          passkey: {
            id: 'synthetic-device-credential',
            publicKey: 'synthetic-public-key',
            counter: 0,
            transports: ['internal'],
            deviceType: 'multiDevice',
            backedUp: false,
            label: 'Synthetic owner',
          },
          nextRecoveryVerifier: 'e'.repeat(64),
        });
        resetConfigForTest();
        initializeG2Activation(loadConfig());
        const service = ownerAuthService();
        const initialSession = service.issueSession(sessionGeneration).claims;
        async function pairedDevice(session = initialSession) {
          const token = await service.createDevice(session, 'Synthetic iPhone');
          return { headers: { authorization: `Bearer ${token}` } };
        }
        init = await pairedDevice();
        replacement = await pairedDevice();
        pairWithOldSession = () => pairedDevice();
        pairFreshDevice = () => pairedDevice(service.issueSession(sessionGeneration).claims);
        const deviceId =
          init.headers && (init.headers as { authorization: string }).authorization.split('_')[1];
        if (!deviceId) throw new Error('Missing fixture device');
        revokeDevice = () => auth.revokeDevice(deviceId, sessionGeneration);
      }
      fixture.repository = repository;
      fixture.sessionEpoch = readyG2Activation(loadConfig());
      expect(fixture.sessionEpoch).not.toBeNull();
      vi.stubEnv('K_SERVICE', 'synthetic-hosted-marker');
      resetConfigForTest();
      expect((await GET(new Request(url, init))).status).toBe(404);
      vi.stubEnv('K_SERVICE', undefined);
      resetConfigForTest();
      vi.setSystemTime(start);
      expect(
        (
          await GET(
            new Request(url, {
              headers: { authorization: 'Bearer synthetic-shared-installation-key' },
            }),
          )
        ).status,
      ).toBe(401);

      const generalStoresBefore = await readGeneralStores();
      const initial = await read(init);
      const scope = initial.scope;
      const identity = { ownerId: fixture.ownerId, scope };
      expect(initial.kinds).toEqual(
        ['sleepWake', 'steps', 'workouts'].map((kind) => ({
          kind,
          enabled: false,
          ...(kind === 'sleepWake' ? { briefingEnabled: false } : {}),
          revision: null,
          operationId: null,
          latest: null,
        })),
      );
      const enable = {
        ...identity,
        kind: 'steps',
        enabled: true,
        revision: null,
        operationId: randomUUID(),
      };
      expect(
        (await mutation(POST, 'POST', init, { ...enable, ownerId: randomUUID() })).status,
      ).toBe(409);
      const grant = await mutation(POST, 'POST', init, enable);
      expect(grant.status).toBe(200);
      const receipt = await grant.json();
      const active = await read(init);
      expect(controls(active, 'steps')).toMatchObject({ enabled: true, latest: null, ...receipt });
      expect(controls(active, 'workouts')).toMatchObject({ enabled: false, latest: null });
      const upload = {
        ...identity,
        date: '2026-11-01',
        revision: receipt.revision,
        summary: syntheticSteps,
      };
      expect(
        (
          await mutation(PUT, 'PUT', init, {
            ...upload,
            summary: { ...syntheticSteps, rawSamples: [1] },
          })
        ).status,
      ).toBe(400);
      expect(
        (await mutation(PUT, 'PUT', init, { ...upload, summary: syntheticWorkouts })).status,
      ).toBe(409);
      expect(
        (
          await mutation(PUT, 'PUT', init, {
            ...upload,
            summary: { ...syntheticSteps, count: 100_001 },
          })
        ).status,
      ).toBe(400);
      for (const [date, count] of [
        ['2026-10-30', 127],
        ['2026-10-31', 284],
      ] as const) {
        const positive = { ...upload, date, summary: { ...syntheticSteps, count } };
        expect((await mutation(PUT, 'PUT', init, positive)).status).toBe(200);
        expect(controls(await read(init), 'steps')?.latest).toMatchObject({
          date,
          summary: positive.summary,
        });
        const values = ((await loadRaw()) as DerivedHealthRecord).summaries;
        expect(values.find((entry) => entry.date === date)?.summary).toEqual(positive.summary);
      }
      expect((await mutation(PUT, 'PUT', init, upload)).status).toBe(200);
      const readZero = await read(init);
      expect(controls(readZero, 'steps')?.latest).toEqual({
        date: upload.date,
        expiresAt: edge.toISOString(),
        summary: syntheticSteps,
      });
      if (replacement) {
        expect(controls(await read(replacement), 'steps')?.enabled).toBe(false);
        expect((await mutation(PUT, 'PUT', replacement, upload)).status).toBe(409);
      }

      expect(await readGeneralStores()).toEqual(generalStoresBefore);
      const exportData = JSON.stringify(await exportOwner());
      expect(exportData).not.toContain(receipt.operationId);
      expect(exportData).not.toContain('derivedHealth');
      expect(exportData).not.toContain('sleepStartMinute');
      if (exportTransfer) {
        const bundle = await exportTransfer();
        expect(bundle.manifest.coverage.runtimeExclusions).toEqual(
          migrationExclusionsWithEmptyTables(EMPTY_ONLY_MIGRATION_TABLES),
        );
        expect(bundle.manifest.coverage.omittedTables).not.toContain('derived_health');
        expect(bundle.manifest.tables).not.toHaveProperty('derived_health');
        expect(JSON.stringify(bundle.records)).not.toContain(receipt.operationId);
        expect(
          bundle.records.some(({ collection }) => String(collection) === 'derivedHealth'),
        ).toBe(false);
      }

      vi.setSystemTime(new Date(edge.getTime() - 1));
      expect(controls(await read(init), 'steps')?.latest).toBeTruthy();
      expect((await mutation(PUT, 'PUT', init, upload)).status).toBe(200);
      vi.setSystemTime(edge);
      expect(controls(await read(init), 'steps')?.latest).toBeNull();
      expect(((await loadRaw()) as DerivedHealthRecord).summaries).toHaveLength(1);
      await runRetention();
      expect(((await loadRaw()) as DerivedHealthRecord).summaries).toEqual([]);
      expect((await mutation(PUT, 'PUT', init, upload)).status).toBe(409);
      vi.setSystemTime(new Date(edge.getTime() + 1));
      expect(controls(await read(init), 'steps')?.latest).toBeNull();

      const freshUpload = { ...upload, date: '2026-12-01' };
      const workouts = {
        ...enable,
        kind: 'workouts',
        revision: active.revision,
        operationId: randomUUID(),
      };
      const held = await mutation(POST, 'POST', init, workouts);
      expect(held.status).toBe(200);
      const workoutReceipt = await held.json();
      expect(
        (
          await mutation(PUT, 'PUT', init, {
            ...freshUpload,
            revision: workoutReceipt.revision,
            summary: syntheticWorkouts,
          })
        ).status,
      ).toBe(200);
      const staleWorkout = {
        ...freshUpload,
        revision: workoutReceipt.revision,
        summary: syntheticWorkouts,
      };
      const pendingWorkout = pauseMutation(init, staleWorkout);
      try {
        await pendingWorkout.reading;
        const abortWorkout = {
          ...workouts,
          enabled: false,
          cancelOperationId: workouts.operationId,
          operationId: randomUUID(),
        };
        expect((await mutation(POST, 'POST', init, abortWorkout)).status).toBe(200);
        expect(((await loadRaw()) as DerivedHealthRecord).summaries).toEqual([]);
      } finally {
        pendingWorkout.release();
      }
      expect((await pendingWorkout.response).status).toBe(409);
      expect(controls(await read(init), 'steps')?.enabled).toBe(true);

      const afterCancel = await read(init);
      const abortSleep = {
        ...enable,
        kind: 'sleepWake',
        enabled: false,
        revision: afterCancel.revision,
        operationId: randomUUID(),
      };
      const delayedEnable = { ...abortSleep, enabled: true, operationId: randomUUID() };
      expect(
        (
          await mutation(POST, 'POST', init, {
            ...abortSleep,
            cancelOperationId: delayedEnable.operationId,
          })
        ).status,
      ).toBe(200);
      expect((await mutation(POST, 'POST', init, delayedEnable)).status).toBe(409);
      expect(
        (await mutation(POST, 'POST', init, { ...enable, briefingEnabled: true })).status,
      ).toBe(400);
      const enableSleep = {
        ...delayedEnable,
        revision: (await read(init)).revision,
        operationId: randomUUID(),
      };
      expect((await mutation(POST, 'POST', init, enableSleep)).status).toBe(200);
      expect(controls(await read(init), 'sleepWake')).toMatchObject({
        enabled: true,
        briefingEnabled: false,
      });
      expect(
        (
          await mutation(POST, 'POST', init, {
            ...enableSleep,
            revision: (await read(init)).revision,
            operationId: randomUUID(),
            briefingEnabled: true,
          })
        ).status,
      ).toBe(200);
      const sleepGrant = controls(await read(init), 'sleepWake');
      expect(sleepGrant).toMatchObject({ enabled: true, briefingEnabled: true });
      const sleepSummary = {
        kind: 'sleepWake',
        sleepStartMinute: 1390,
        sleepEndMinute: 402,
        asleepMinutes: 325,
        wakeMinute: 402,
      };
      // The private suggestion accepts receipt at the inclusive 15-minute wake boundary.
      vi.setSystemTime(new Date('2026-12-01T06:57:00.000Z'));
      expect(
        (
          await mutation(PUT, 'PUT', init, {
            ...identity,
            revision: sleepGrant?.revision,
            date: '2026-12-01',
            summary: sleepSummary,
          })
        ).status,
      ).toBe(200);
      expect(await read(init)).not.toHaveProperty('suggestLighterDay');
      expect(await enableSuggestion(true)).toBe(true);
      const permitted = await read(init);
      expect(permitted).toMatchObject({
        suggestLighterDay: true,
        suggestionExpiresAt: '2026-12-02T00:00:00.000Z',
      });
      const inconsistentSleep = { ...sleepSummary, sleepStartMinute: 390 };
      const reportSleep = (summary: typeof sleepSummary, date = '2026-12-01') =>
        mutation(PUT, 'PUT', init, {
          ...identity,
          revision: sleepGrant?.revision,
          date,
          summary,
        });
      expect((await reportSleep(inconsistentSleep)).status).toBe(200);
      const persistedBeforeRead = await loadRaw();
      const inconsistentRead = await read(init);
      expect(inconsistentRead).not.toHaveProperty('suggestLighterDay');
      expect(controls(inconsistentRead, 'sleepWake')?.latest).toMatchObject({
        summary: inconsistentSleep,
      });
      expect(await loadRaw()).toEqual(persistedBeforeRead);
      expect((await reportSleep(sleepSummary)).status).toBe(200);
      const eligibleEpisode = await loadRaw();
      expect((eligibleEpisode as DerivedHealthRecord).summaries).toEqual([
        expect.objectContaining({
          date: '2026-12-01',
          receivedAt: '2026-12-01T06:57:00.000Z',
          summary: sleepSummary,
        }),
      ]);
      const deliveryBefore = await readGeneralStores();
      // Fresh private reads show one stable suggestion without publishing a delivery.
      expect(await read(init)).toEqual(permitted);
      vi.setSystemTime(new Date('2026-12-01T07:00:00.000Z'));
      expect((await reportSleep(sleepSummary)).status).toBe(200);
      expect(await read(init)).toEqual(permitted);
      vi.setSystemTime(new Date('2026-12-01T23:59:59.999Z'));
      expect(await read(init)).toEqual(permitted);
      expect(await loadRaw()).toEqual(eligibleEpisode);
      expect(await readGeneralStores()).toEqual(deliveryBefore);

      const controlsOnly = await GET(new Request(`${url}?view=controls`, init));
      expect(controlsOnly.status).toBe(200);
      expect(controlsOnly.headers.get('cache-control')).toBe('no-store');
      const privateFields = JSON.stringify(await controlsOnly.json());
      expect(privateFields).not.toMatch(
        /suggestLighterDay|suggestionExpiresAt|asleepMinutes|wakeMinute|"latest"/,
      );
      if (replacement) expect(await read(replacement)).not.toHaveProperty('suggestLighterDay');
      expect(await enableSuggestion(false)).toBe(true);
      expect(await read(init)).not.toHaveProperty('suggestLighterDay');
      expect(await enableSuggestion(true)).toBe(true);
      expect(await read(init)).toEqual(permitted);
      vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'));
      const nextDay = await read(init);
      expect(nextDay).not.toHaveProperty('suggestLighterDay');
      expect(nextDay).not.toHaveProperty('suggestionExpiresAt');
      expect(controls(nextDay, 'sleepWake')?.latest).toMatchObject({ summary: sleepSummary });
      // A later arrival can still be viewed privately, but cannot qualify the suggestion.
      vi.setSystemTime(new Date('2026-12-02T06:57:00.001Z'));
      expect((await reportSleep(sleepSummary, '2026-12-02')).status).toBe(200);
      const late = await read(init);
      expect(late).not.toHaveProperty('suggestLighterDay');
      expect(controls(late, 'sleepWake')?.latest).toMatchObject({
        date: '2026-12-02',
        summary: sleepSummary,
      });
      expect(await read(init)).toEqual(late);
      expect(await readGeneralStores()).toEqual(deliveryBefore);
      const accepted = controls(permitted, 'sleepWake');
      expect(accepted?.latest).toMatchObject({ summary: sleepSummary });
      expect(accepted?.latest).not.toHaveProperty('receivedAt');
      expect(
        (
          await mutation(POST, 'POST', init, {
            ...abortSleep,
            revision: (await read(init)).revision,
            operationId: randomUUID(),
          })
        ).status,
      ).toBe(200);
      expect(controls(await read(init), 'sleepWake')).toMatchObject({
        enabled: false,
        briefingEnabled: false,
        latest: null,
      });
      expect(await read(init)).not.toHaveProperty('suggestLighterDay');
      expect(await enableSuggestion(false)).toBe(true);
      vi.setSystemTime(new Date(edge.getTime() + 1));
      const reenable = {
        ...enable,
        revision: (await read(init)).revision,
        operationId: randomUUID(),
      };
      expect((await mutation(POST, 'POST', init, reenable)).status).toBe(200);
      expect((await mutation(PUT, 'PUT', init, freshUpload)).status).toBe(409);
      const reenabled = await read(init);
      const validUpload = { ...freshUpload, revision: controls(reenabled, 'steps')?.revision };
      expect((await mutation(PUT, 'PUT', init, validUpload)).status).toBe(200);

      // A new runtime reads the stable external authority. With the same
      // settings and session, the saved grant and readback survive.
      resetConfigForTest();
      expect(await read(init)).toMatchObject({ scope, revision: reenabled.revision });
      expect(controls(await read(init), 'steps')?.latest).toBeTruthy();
      vi.stubEnv('G2_ACTIVATION_DIRECTORY', join(authorityRoot, 'missing'));
      resetConfigForTest();
      expect((await GET(new Request(url, init))).status).toBe(404);
      expect(((await loadRaw()) as DerivedHealthRecord).summaries).toHaveLength(1);
      vi.stubEnv('G2_ACTIVATION_DIRECTORY', directory);
      resetConfigForTest();
      expect(controls(await read(init), 'steps')?.latest).toBeTruthy();

      const pendingErasure = pauseMutation(init, validUpload);
      try {
        await pendingErasure.reading;
        await privacy.erase();
        expect(await loadRaw()).toBeNull();
        expect((await mutation(PUT, 'PUT', init, validUpload)).status).toBe(503);
        await privacy.complete();
      } finally {
        pendingErasure.release();
      }
      expect((await pendingErasure.response).status).toBe(409);
      const erased = await read(init);
      expect(erased.scope).not.toBe(scope);
      expect(controls(erased, 'steps')?.enabled).toBe(false);
      expect((await mutation(POST, 'POST', init, enable)).status).toBe(409);
      expect((await mutation(PUT, 'PUT', init, validUpload)).status).toBe(409);
      if (revokeDevice) {
        // Establish a current grant and a committed upload so revocation is
        // the only reason the two pending requests cannot change the record.
        const recoveredGrant = await mutation(POST, 'POST', init, {
          ...enable,
          scope: erased.scope,
          revision: erased.revision,
          operationId: randomUUID(),
        });
        expect(recoveredGrant.status).toBe(200);
        const { revision } = await recoveredGrant.json();
        const recoveredUpload = { ...validUpload, scope: erased.scope, revision };
        expect((await mutation(PUT, 'PUT', init, recoveredUpload)).status).toBe(200);
        const beforeRevocation = await loadRaw();

        const pendingSummary = pauseMutation(init, {
          ...recoveredUpload,
          summary: { kind: 'steps', count: 17 },
        });
        const pendingConsent = pauseMutation(
          init,
          {
            ...enable,
            scope: erased.scope,
            revision,
            kind: 'workouts',
            operationId: randomUUID(),
          },
          'POST',
        );
        try {
          await Promise.all([pendingSummary.reading, pendingConsent.reading]);
          await revokeDevice();
        } finally {
          pendingSummary.release();
          pendingConsent.release();
        }
        expect((await pendingSummary.response).status).toBe(401);
        expect((await pendingConsent.response).status).toBe(401);
        expect(await loadRaw()).toEqual(beforeRevocation);
        expect((await GET(new Request(url, init))).status).toBe(401);

        fixture.session = true;
        const browser = { headers: { origin } };
        const browserState = await read(browser);
        expect(controls(browserState, 'steps')?.enabled).toBe(false);
        const browserGrant = await mutation(POST, 'POST', browser, {
          ...enable,
          scope: browserState.scope,
          revision: browserState.revision,
          operationId: randomUUID(),
        });
        expect(browserGrant.status).toBe(200);
        const browserReceipt = await browserGrant.json();
        expect(
          (
            await mutation(PUT, 'PUT', browser, {
              ...recoveredUpload,
              revision: browserReceipt.revision,
            })
          ).status,
        ).toBe(200);
        expect(controls(await read(browser), 'steps')).toMatchObject({
          enabled: true,
          ...browserReceipt,
          latest: { summary: syntheticSteps },
        });
      }
      const browser = { headers: { origin } };
      const beforeRestore = await read(browser);
      if (!controls(beforeRestore, 'steps')?.enabled) {
        const grant = await mutation(POST, 'POST', browser, {
          ...enable,
          scope: beforeRestore.scope,
          revision: beforeRestore.revision,
          operationId: randomUUID(),
        });
        const receipt = await grant.json();
        expect(grant.status).toBe(200);
        expect(
          (
            await mutation(PUT, 'PUT', browser, {
              ...validUpload,
              scope: beforeRestore.scope,
              revision: receipt.revision,
            })
          ).status,
        ).toBe(200);
      }
      const inherited = await read(browser);
      const copiedRecord = (await loadRaw()) as DerivedHealthRecord;
      expect(copiedRecord.summaries).toHaveLength(1);
      expect(
        (
          await mutation(POST, 'POST', browser, {
            ...enable,
            enabled: false,
            scope: inherited.scope,
            revision: inherited.revision,
            operationId: randomUUID(),
          })
        ).status,
      ).toBe(200);
      expect(controls(await read(browser), 'steps')).toMatchObject({
        enabled: false,
        latest: null,
      });
      const oldCommand = {
        ...validUpload,
        scope: inherited.scope,
        revision: controls(inherited, 'steps')?.revision,
      };
      await expect(
        recoverG2Activation(loadConfig(), async () => {
          expect((await GET(new Request(url, browser))).status).toBe(404);
          // Copy the pre-withdrawal G2 row or document into the same installation.
          await repository.transact(fixture.ownerId, () => ({ result: null, next: copiedRecord }));
          expect(await loadRaw()).toEqual(copiedRecord);
          throw new Error('synthetic restore interruption');
        }),
      ).rejects.toThrow('synthetic restore interruption');
      resetConfigForTest();
      expect((await GET(new Request(url, browser))).status).toBe(404);
      expect((await mutation(PUT, 'PUT', browser, oldCommand)).status).toBe(404);

      // Retain the same data, sessions, and configuration to model a
      // same-identity copy of the backed-up store.
      await recoverG2Activation(loadConfig(), async () => {
        expect((await GET(new Request(url, browser))).status).toBe(404);
        expect(await loadRaw()).toEqual(copiedRecord);
      });
      expect((await GET(new Request(url, browser))).status).toBe(401);
      if (replacement) expect((await GET(new Request(url, replacement))).status).toBe(401);
      if (pairWithOldSession) {
        const stalePairing = await pairWithOldSession();
        expect((await GET(new Request(url, stalePairing))).status).toBe(401);
      }

      fixture.sessionEpoch = readyG2Activation(loadConfig());
      const publisher = pairFreshDevice ? await pairFreshDevice() : browser;
      const restoredRead = await read(publisher);
      expect(restoredRead.scope).not.toBe(inherited.scope);
      expect(controls(restoredRead, 'steps')).toMatchObject({ enabled: false, latest: null });
      expect((await mutation(PUT, 'PUT', publisher, oldCommand)).status).toBe(409);
      const newGrant = await mutation(POST, 'POST', publisher, {
        ...enable,
        scope: restoredRead.scope,
        revision: restoredRead.revision,
        operationId: randomUUID(),
      });
      const newReceipt = await newGrant.json();
      expect(newGrant.status).toBe(200);
      const newRead = await read(publisher);
      expect(controls(newRead, 'steps')).toMatchObject({
        ...newReceipt,
        enabled: true,
        latest: null,
      });
      expect(
        (
          await mutation(POST, 'POST', publisher, {
            ...enable,
            enabled: false,
            scope: newRead.scope,
            revision: newRead.revision,
            operationId: randomUUID(),
          })
        ).status,
      ).toBe(200);
      expect(controls(await read(publisher), 'steps')).toMatchObject({
        enabled: false,
        latest: null,
      });
      vi.stubEnv('G2_SELF_HOSTED_ENABLED', 'false');
      vi.stubEnv('G2_SYNTHETIC_SANDBOX', undefined);
      resetConfigForTest();
      expect((await GET(new Request(url, init))).status).toBe(404);
    },
    120_000,
  );
});
