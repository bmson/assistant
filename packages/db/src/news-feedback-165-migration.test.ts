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

const migrationsFolder = fileURLToPath(new URL('../drizzle/', import.meta.url));

it('adds 0165 to populated 0164 and replays without changing existing rows or feedback', async () => {
  const before = await mkdtemp(join(tmpdir(), 'assistant-d11-165-'));
  try {
    const journal = JSON.parse(
      await readFile(join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
    ) as {
      entries: { tag: string }[];
    };
    const index = journal.entries.findIndex(({ tag }) => tag === '0165_news_feedback');
    expect(journal.entries[index - 1]?.tag).toBe('0164_derived_health');
    expect(index).toBe(165);
    const prefix = journal.entries.slice(0, index);
    await mkdir(join(before, 'meta'));
    await writeFile(
      join(before, 'meta/_journal.json'),
      JSON.stringify({ ...journal, entries: prefix }),
    );
    await Promise.all(
      prefix.map(({ tag }) =>
        symlink(join(migrationsFolder, `${tag}.sql`), join(before, `${tag}.sql`)),
      ),
    );
    const ledgerAfter = readMigrationFiles({ migrationsFolder }).map(({ hash, folderMillis }) => ({
      hash,
      stamp: String(folderMillis),
    }));

    await withDisposableTestDatabase(
      async (sql) => {
        const owner = randomUUID();
        await sql`insert into agents (id, name, email, workspace_prefix) values
        (${owner}, 'Fixture owner', 'fixture@example.test', 'fixture')`;
        await sql`insert into news_profiles (agent_id, topics, places, feed_url)
        values (${owner}, '["Robotics"]', '["Harbor Vale"]', 'https://harbor-vale.invalid/feed.xml')`;
        await sql`insert into derived_health (agent_id, state) values (${owner}, '{}')`;
        const news = () => sql`select * from news_profiles where agent_id = ${owner}`;
        const health = () => sql`select * from derived_health where agent_id = ${owner}`;
        const ledger = () =>
          sql`select hash, created_at::text as stamp from drizzle.__drizzle_migrations order by id`;
        const previous = { news: await news(), health: await health() };
        expect(await ledger()).toEqual(ledgerAfter.slice(0, index));
        const upgrade = () => migrate(drizzle(sql), { migrationsFolder });
        await upgrade();
        expect(await ledger()).toEqual(ledgerAfter);
        expect(await sql`select * from news_feedback`).toEqual([]);
        await sql`insert into news_feedback (agent_id, rules) values (${owner}, '[]')`;
        await upgrade();
        expect(await ledger()).toEqual(ledgerAfter);
        expect({ news: await news(), health: await health() }).toEqual(previous);
        expect(await sql`select agent_id from news_feedback`).toEqual([{ agent_id: owner }]);
      },
      { migrationsFolder: before },
    );
  } finally {
    await rm(before, { recursive: true, force: true });
  }
}, 90_000);
