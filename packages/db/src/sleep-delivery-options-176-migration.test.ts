import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { expect, it } from 'vitest';
import { withDisposableTestDatabase } from './disposable-test-database.js';
import * as schema from './schema.js';
import { createPostgresSettingsRepository } from './settings-repository.js';

const folder = fileURLToPath(new URL('../drizzle/', import.meta.url));

it('adds two default-off sleep options to a populated 0175 installation and preserves edits on repeat', async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'assistant-sleep-175-176-'));
  try {
    const journal = JSON.parse(await readFile(join(folder, 'meta/_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    const entries = journal.entries.slice(0, 176);
    expect(entries.at(-1)).toMatchObject({ idx: 175, tag: '0175_relationship_text_receipt' });
    expect(journal.entries[176]?.tag).toBe('0176_sleep_delivery_options');
    await mkdir(join(prefix, 'meta'));
    await writeFile(join(prefix, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
    await Promise.all(
      entries.map(({ tag }) => symlink(join(folder, `${tag}.sql`), join(prefix, `${tag}.sql`))),
    );

    await withDisposableTestDatabase(
      async (sql) => {
        const owner = randomUUID();
        await sql`insert into agents (id, name, email, workspace_prefix)
        values (${owner}, 'Fixture', 'fixture@example.invalid', 'synthetic')`;
        await sql`insert into notification_prefs
        (agent_id, quiet_start_min, quiet_end_min, sleep_start_min, sleep_end_min,
         ambient_daily_cap, disabled_pulse_kinds)
        values (${owner}, 480, 540, 1320, 420, 3, array['weather-impact'])`;

        const person = randomUUID();
        const receipt = {
          revision: 2,
          confirmed: {
            receiptKey: 'a'.repeat(64),
            numberBinding: 'b'.repeat(64),
            occurredAt: '2026-08-24T12:00:00.000Z',
          },
          exclusions: [{ receiptKey: 'c'.repeat(64), decision: 'withdrawn' }],
        };
        await sql`insert into contacts (id, name, trust, relationship_text_receipt)
          values (${person}, 'Synthetic contact', 'known', ${JSON.stringify(receipt)}::jsonb)`;
        const readReceipt = async () =>
          (await sql`select relationship_text_receipt from contacts where id = ${person}`)[0]
            ?.relationship_text_receipt;
        expect(await readReceipt()).toEqual(receipt);

        const read = async () =>
          (await sql`select * from notification_prefs where agent_id = ${owner}`)[0];
        const ledger = () => sql`
        select hash, created_at::text as "createdAt" from drizzle.__drizzle_migrations order by id`;
        const prior = await read();
        const priorLedger = await ledger();
        const db = drizzle(sql, { schema });
        const settings = createPostgresSettingsRepository(db);
        // This witness qualifies D12 on its exact successor schema.
        const through176 = journal.entries.slice(0, 177);
        const migration = through176[176];
        if (!migration) throw new Error('Missing D12 migration');
        await symlink(join(folder, `${migration.tag}.sql`), join(prefix, `${migration.tag}.sql`));
        await writeFile(
          join(prefix, 'meta/_journal.json'),
          JSON.stringify({
            ...journal,
            entries: through176,
          }),
        );
        await migrate(db, { migrationsFolder: prefix });

        expect(await read()).toEqual({
          ...prior,
          wind_down_enabled: false,
          short_night_enabled: false,
        });
        expect(await readReceipt()).toEqual(receipt);
        const upgraded = await ledger();
        expect(upgraded.slice(0, priorLedger.length)).toEqual(priorLedger);
        expect(upgraded).toHaveLength(priorLedger.length + 1);
        const expected = readMigrationFiles({ migrationsFolder: prefix })[176];
        expect(upgraded.at(-1)).toEqual({
          hash: expected?.hash,
          createdAt: String(expected?.folderMillis),
        });
        await expect(
          settings.updateSleepWindow(owner, {
            sleepStartMin: 1320,
            sleepEndMin: 420,
            windDownEnabled: true,
            shortNightEnabled: true,
          }),
        ).resolves.toBe(true);
        const saved = await read();
        await migrate(db, { migrationsFolder: prefix });
        expect(await ledger()).toEqual(upgraded);
        expect(await read()).toEqual(saved);
        expect(await readReceipt()).toEqual(receipt);
        await expect(
          createPostgresSettingsRepository(db).getNotificationPrefs(owner),
        ).resolves.toMatchObject({
          sleepStartMin: 1320,
          sleepEndMin: 420,
          windDownEnabled: true,
          shortNightEnabled: true,
        });
      },
      { migrationsFolder: prefix },
    );
  } finally {
    await rm(prefix, { recursive: true, force: true });
  }
}, 90_000);
