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

it('adds 0159 to populated 0158 with inactive defaults and no changes on repeat', async () => {
  const work = await mkdtemp(join(tmpdir(), 'assistant-b7-159-'));
  try {
    const journal = JSON.parse(
      await readFile(join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
    ) as {
      entries: { tag: string; when: number }[];
    };
    async function prefix(last: number) {
      const directory = join(work, String(last));
      await mkdir(join(directory, 'meta'), { recursive: true });
      const entries = journal.entries.slice(0, last + 1);
      await writeFile(
        join(directory, 'meta/_journal.json'),
        JSON.stringify({ ...journal, entries }),
      );
      await Promise.all(
        entries.map(({ tag }) =>
          symlink(join(migrationsFolder, `${tag}.sql`), join(directory, `${tag}.sql`)),
        ),
      );
      return directory;
    }

    const [beforeFolder, afterFolder] = await Promise.all([prefix(158), prefix(159)]);
    const expected = readMigrationFiles({ migrationsFolder: afterFolder }).map(
      ({ hash, folderMillis }) => ({ hash, stamp: String(folderMillis) }),
    );
    expect(expected[158]?.hash).toBe(
      '55c893f92e04bf8d80aca21a4d031b6bc35a6cb7f08799843132810a1ff4e1aa',
    );
    expect(expected[159]?.hash).toBe(
      '6698cebcbdcfd80641ef0be8d3e4fa9416886ce87e42615375336cb635745000',
    );

    await withDisposableTestDatabase(
      async (sql) => {
        const owner = randomUUID();
        const contact = randomUUID();
        await sql`insert into agents (id, name, email, workspace_prefix)
        values (${owner}, 'Fixture owner', 'fixture@example.test', 'fixture')`;
        await sql`insert into contacts (id, name, trust) values (${contact}, 'Fixture person', 'known')`;
        await sql`insert into occasions (agent_id, contact_id, kind, month, day, lead_days,
        preparation_reminder_occurrence, owner_confirmed)
        values (${owner}, ${contact}, 'birthday', 1, 2, 7, '2031-01-02', true)`;
        const retained = () => sql`select
        (select to_jsonb(a) from agents a where a.id = ${owner}) as owner,
        (select to_jsonb(o) from occasions o where o.contact_id = ${contact}) as occasion`;
        const ledger = () => sql`select hash, created_at::text as stamp
        from drizzle.__drizzle_migrations order by id`;
        const before = await retained();
        expect(before[0]?.occasion).toMatchObject({
          preparation_reminder_occurrence: '2031-01-02',
        });
        expect(await ledger()).toEqual(expected.slice(0, 159));
        const upgrade = () => migrate(drizzle(sql), { migrationsFolder: afterFolder });
        await upgrade();
        expect(await ledger()).toEqual(expected);
        expect(await retained()).toEqual(before);
        expect(await sql`select * from news_profiles`).toHaveLength(0);
        await sql`insert into news_profiles (agent_id) values (${owner})`;
        const blank = await sql`select * from news_profiles where agent_id = ${owner}`;
        expect(blank[0]).toMatchObject({
          topics: [],
          places: [],
          feed_url: null,
          source_authority: null,
        });
        await upgrade();
        expect(await ledger()).toEqual(expected);
        expect(await retained()).toEqual(before);
        expect(await sql`select * from news_profiles where agent_id = ${owner}`).toEqual(blank);
      },
      { migrationsFolder: beforeFolder },
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}, 90_000);
