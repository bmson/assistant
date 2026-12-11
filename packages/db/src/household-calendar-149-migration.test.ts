import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { expect, it } from 'vitest';
import { withDisposableTestDatabase } from './disposable-test-database.js';

it('appends schema 149 to populated 148 and preserves B2 and C6 on reapplication', async () => {
  const source = fileURLToPath(new URL('../drizzle/', import.meta.url));
  const journal: { entries: { idx: number; tag: string; when: number }[] } = JSON.parse(
    await readFile(join(source, 'meta/_journal.json'), 'utf8'),
  );
  const entries = journal.entries.filter(({ idx }) => idx <= 149);
  const next = entries.at(-1);
  if (next?.tag !== '0149_household_calendar_consents') throw new Error('Expected frozen 0149.');
  const folder = await mkdtemp(join(tmpdir(), 'assistant-g4-148-to-149-'));
  const selectThrough = (index: number) =>
    writeFile(
      join(folder, 'meta/_journal.json'),
      JSON.stringify({ ...journal, entries: entries.filter(({ idx }) => idx <= index) }),
    );
  try {
    await mkdir(join(folder, 'meta'));
    await Promise.all(
      entries.map(({ tag }) => copyFile(join(source, `${tag}.sql`), join(folder, `${tag}.sql`))),
    );
    await selectThrough(148);
    await withDisposableTestDatabase(
      async (client) => {
        const owner = randomUUID();
        const connectionId = randomUUID();
        const choices = {
          connectionId,
          revision: randomUUID(),
          choices: [{ id: 'family@example.test', purpose: 'household' }],
        };
        const attribution = {
          version: 1,
          ownerId: owner,
          connectionId,
          selectionRevision: choices.revision,
          revision: randomUUID(),
          state: 'review_required',
          rules: [],
        };
        await client`INSERT INTO agents (id, name, email, workspace_prefix)
        VALUES (${owner}, 'Synthetic owner', 'g4-owner@example.test', 'synthetic-g4')`;
        await client`INSERT INTO google_calendar_connections (agent_id, state)
        VALUES (${owner}, '{"version":1}'::jsonb)`;
        await client`INSERT INTO google_household_calendar_choices (agent_id, settings)
        VALUES (${owner}, ${JSON.stringify(choices)}::text::jsonb)`;
        await client`INSERT INTO google_household_attribution (agent_id, settings)
        VALUES (${owner}, ${JSON.stringify(attribution)}::text::jsonb)`;
        const ledger = () =>
          client`SELECT hash, created_at::text AS "at" FROM drizzle.__drizzle_migrations ORDER BY id`;
        const before = await ledger();
        expect(before).toHaveLength(149);
        const hash = createHash('sha256')
          .update(await readFile(join(folder, `${next.tag}.sql`)))
          .digest('hex');
        await selectThrough(149);
        await migrate(drizzle(client), { migrationsFolder: folder });
        expect(await client`SELECT state FROM household_calendar_consents`).toEqual([]);
        const state = { revision: randomUUID(), invitation: null, participant: null };
        await client`INSERT INTO household_calendar_consents (agent_id, state)
        VALUES (${owner}, ${JSON.stringify(state)}::text::jsonb)`;
        await migrate(drizzle(client), { migrationsFolder: folder });
        expect(await ledger()).toEqual([...before, { hash, at: String(next.when) }]);
        expect(await client`SELECT settings FROM google_household_calendar_choices`).toEqual([
          { settings: choices },
        ]);
        expect(await client`SELECT settings FROM google_household_attribution`).toEqual([
          { settings: attribution },
        ]);
        expect(await client`SELECT state FROM household_calendar_consents`).toEqual([{ state }]);
      },
      { migrationsFolder: folder },
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 60_000);
