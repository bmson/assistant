import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resetConfigForTest } from '@assistant/config';
import {
  createFirestoreGoogleCalendarConnectionRepository,
  createInstallationStore,
  prepareRestoredFirestoreHouseholdAttribution,
} from '@assistant/firestore';
import {
  GOOGLE_CALENDAR_READ_SCOPE,
  type GoogleCalendarConnectionRepository,
} from '@assistant/persistence';
import { expect, it, vi } from 'vitest';

const run = promisify(execFile);
const b2Root = process.env.C6_B2_REHEARSAL_ROOT;
const family = 'family@example.test';
const work = 'work@example.test';
const projectId = 'demo-assistant-test';
const fixtureKey = 'a'.repeat(64);

it.skipIf(!b2Root).each(['postgres', 'firestore'] as const)(
  'rehearses the source-bound B2 picker and OAuth lifecycle alongside C6 on %s',
  async (driver) => {
    if (!b2Root) throw new Error('Set C6_B2_REHEARSAL_ROOT to the qualified B2 source archive');
    const url = process.env.TEST_DATABASE_URL;
    if (
      !process.env.ASSISTANT_TEST_TARGET_TOKEN ||
      !url ||
      !new URL(url).pathname.endsWith('_test')
    )
      throw new Error('Expected the isolated test runner');
    if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? ''))
      throw new Error('Expected a local Firestore emulator');
    const installationId = `c6-compat-${randomUUID()}`;
    const store =
      driver === 'firestore' ? createInstallationStore({ projectId, installationId }) : null;
    const {
      assertPostgresInstallationOwner,
      createDb,
      createPostgresGoogleCalendarConnectionRepository,
      prepareRestoredHouseholdAttribution,
    } = await import('@assistant/db');
    const db = store ? null : createDb(url);
    const owner = db ? await assertPostgresInstallationOwner(db) : randomUUID();
    const baseRecords = async () => {
      if (store) {
        const snapshots = await store.db.getAll(
          store.doc('googleCalendarConnections', owner),
          store.doc('googleHouseholdCalendarChoices', owner),
        );
        return snapshots.map((record) => ({ data: record.data(), version: record.updateTime }));
      }
      if (!db) throw new Error('Expected a PostgreSQL fixture');
      return Array.from(
        await db.$client`
        select c.state::text as oauth, c.xmin::text as oauth_version,
          b.settings::text as picker, b.xmin::text as picker_version
        from google_calendar_connections c
        join google_household_calendar_choices b using (agent_id)
        where c.agent_id = ${owner}
      `,
      );
    };
    if (!store && !db) throw new Error('Expected a fixture store');
    const repo = db
      ? createPostgresGoogleCalendarConnectionRepository(db)
      : store && createFirestoreGoogleCalendarConnectionRepository(store);
    if (!repo) throw new Error('Expected a fixture repository');
    vi.stubEnv('MCP_ENC_KEY', fixtureKey);
    resetConfigForTest();
    try {
      const script = join(b2Root, 'c6-qualification.ts');
      await copyFile(new URL('./fixtures/c6-b2-rehearsal.source.txt', import.meta.url), script);
      const old = async (action: string, callbackState = '') => {
        const { stdout } = await run(
          process.execPath,
          [
            join(b2Root, 'node_modules/tsx/dist/cli.mjs'),
            script,
            driver,
            owner,
            action,
            callbackState,
          ],
          {
            cwd: b2Root,
            env: {
              ...process.env,
              GCP_PROJECT: projectId,
              ASSISTANT_WORKSPACE_ID: installationId,
            },
            timeout: 25_000,
          },
        );
        return JSON.parse(stdout);
      };
      await repo.disconnect(owner);
      const connectionId = await seedConnection(repo, owner);
      const selectionRevision = randomUUID();
      expect(
        await repo.saveHousehold(owner, connectionId, null, {
          revision: selectionRevision,
          choices: [
            { id: family, purpose: 'household' },
            { id: work, purpose: 'work_free_busy' },
          ],
        }),
      ).toBe(true);
      const base = await repo.get(owner);
      const physicalBase = await baseRecords();
      const contact = randomUUID();
      const setRole = async (expected: string) => {
        const revision = randomUUID();
        expect(
          await repo.saveHouseholdRole?.(
            owner,
            connectionId,
            expected,
            revision,
            contact,
            'caregiver',
          ),
        ).toBe(true);
        return revision;
      };
      const activeRevision = await setRole(selectionRevision);
      expect(await repo.get(owner)).toStrictEqual(base);
      expect(await baseRecords()).toStrictEqual(physicalBase);
      expect((await repo.getHousehold?.(owner))?.household?.revision).toBe(activeRevision);
      expect(await old('picker')).toEqual({
        revision: selectionRevision,
        ready: 'ready',
        preview: true,
        calls: [`detail:${family}`, `busy:${work}`],
      });
      expect(await old('refresh')).toEqual({ refreshed: true, connectionId });
      for (const action of ['deny', 'wrong-account']) {
        expect(await old(action)).toMatchObject({
          first: { accepted: false },
          replay: { accepted: false },
          id: connectionId,
        });
        expect((await repo.getHousehold?.(owner))?.household?.revision).toBe(activeRevision);
      }
      expect(await old('upgrade')).toMatchObject({
        first: { accepted: true },
        replay: { accepted: false },
        id: connectionId,
      });
      expect((await repo.getHousehold?.(owner))?.household?.revision).toBe(activeRevision);
      const pending = await old('start');
      if (db) await prepareRestoredHouseholdAttribution(db, owner);
      if (store) await prepareRestoredFirestoreHouseholdAttribution(store, owner);
      expect((await repo.get(owner))?.connection?.accessTokenEncrypted).toBeNull();
      expect((await repo.get(owner))?.flow?.outcome).toBe('superseded');
      expect((await repo.getHousehold?.(owner))?.household?.revision).toBe(selectionRevision);
      expect(await old('resume', pending.state)).toEqual({ accepted: false });
      expect(await old('refresh')).toEqual({ refreshed: true, connectionId });
      expect((await repo.getHousehold?.(owner))?.household?.revision).toBe(selectionRevision);
      await setRole(selectionRevision);
      const edited = await old('edit');
      expect(edited.revision).not.toBe(selectionRevision);
      expect((await repo.getHousehold?.(owner))?.household?.revision).toBe(edited.revision);
      await setRole(edited.revision);
      const reconnected = await old('reconnect');
      expect(reconnected).toMatchObject({ first: { accepted: true }, replay: { accepted: false } });
      expect(reconnected.id).not.toBe(connectionId);
      const reconnectedBase = (await repo.get(owner))?.household;
      expect((await repo.getHousehold?.(owner))?.household).toEqual(reconnectedBase);
      expect(reconnectedBase?.revision).toBe(edited.revision);

      // Save a fresh preference before detaching this generation.
      expect(
        await repo.saveHousehold(
          owner,
          reconnected.id,
          edited.revision,
          {
            revision: randomUUID(),
            choices: [{ id: family, purpose: 'household' }],
            roles: [{ contactId: contact, role: 'caregiver' }],
          },
          true,
        ),
      ).toBe(true);
      expect(await old('disconnect')).toEqual({ disconnected: true });
      expect((await repo.getHousehold?.(owner))?.household).toBeUndefined();
      const replacement = await old('replace');
      expect(replacement).toMatchObject({ first: { accepted: true }, replay: { accepted: false } });
      expect(replacement.id).not.toBe(reconnected.id);
      expect((await repo.getHousehold?.(owner))?.household).toBeUndefined();
      expect((await repo.get(owner))?.connection?.account.subject).toBe('different-owner-account');
    } finally {
      if (db) await repo.disconnect(owner);
      vi.unstubAllEnvs();
      resetConfigForTest();
      await store?.db.recursiveDelete(store.root);
      await store?.db.terminate();
      await db?.$client.end();
    }
  },
  180_000,
);

async function seedConnection(repo: GoogleCalendarConnectionRepository, owner: string) {
  const { encryptStoredCredential } = await import('@assistant/core/mcp-secrets');
  const id = randomUUID();
  const now = new Date('2026-11-26T10:00:00Z');
  const scopes = ['openid', 'email', GOOGLE_CALENDAR_READ_SCOPE];
  await repo.begin(owner, {
    id,
    stateHash: fixtureKey,
    nonce: 'fixture',
    verifierEncrypted: 'fixture',
    expiresAt: new Date(+now + 60_000).toISOString(),
    outcome: 'pending',
  });
  const claim = await repo.consume(owner, id, fixtureKey, now);
  if (!claim) throw new Error('Expected a synthetic OAuth claim');
  expect(
    await repo.finish(
      owner,
      id,
      claim.revision,
      'connected',
      {
        id,
        status: 'connected',
        account: { subject: 'fixture-subject', email: 'personal@example.test' },
        credentialVersion: 0,
        refreshLease: null,
        connectedAt: now.toISOString(),
        accessTokenEncrypted: encryptStoredCredential('fixture-access'),
        accessTokenExpiresAt: new Date(+now + 60_000).toISOString(),
        refreshTokenEncrypted: encryptStoredCredential('fixture-refresh'),
        scopes,
      },
      now,
    ),
  ).toBe(true);
  return id;
}
