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

it('upgrades populated 0163 through empty 0164 and 0165, then repeats unchanged', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'assistant-d11-165-'));
  try {
    const journal = JSON.parse(
      await readFile(join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
    ) as { entries: { tag: string }[] };
    expect(journal.entries.slice(163, 166).map(({ tag }) => tag)).toEqual([
      '0163_pulse_card_ratings',
      '0164_derived_health',
      '0165_news_feedback',
    ]);
    const prefix = async (schema: number) => {
      const folder = join(scratch, String(schema));
      const entries = journal.entries.slice(0, schema + 1);
      await mkdir(join(folder, 'meta'), { recursive: true });
      await writeFile(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
      await Promise.all(
        entries.map(({ tag }) =>
          symlink(join(migrationsFolder, `${tag}.sql`), join(folder, `${tag}.sql`)),
        ),
      );
      return folder;
    };
    const [previous, intermediate, candidate] = await Promise.all([
      prefix(163),
      prefix(164),
      prefix(165),
    ]);
    const expected = readMigrationFiles({ migrationsFolder: candidate }).map(
      ({ hash, folderMillis }) => ({
        hash,
        stamp: String(folderMillis),
      }),
    );

    await withDisposableTestDatabase(
      async (sql) => {
        const owner = randomUUID();
        const conversation = randomUUID();
        const message = randomUUID();
        const moment = randomUUID();
        const stamp = '2026-11-27T12:00:00Z';
        await sql`insert into agents (id, name, email, workspace_prefix) values
        (${owner}, 'Fixture owner', 'fixture@example.test', 'fixture')`;
        await sql`insert into news_profiles (agent_id, topics, places, feed_url)
        values (${owner}, '["Robotics"]', '["Harbor Vale"]', 'https://harbor-vale.invalid/feed.xml')`;
        await sql`insert into conversations(id,agent_id,channel,trust)
        values (${conversation},${owner},'chat','owner')`;
        await sql`insert into messages(id,conversation_id,role,origin,text,created_at)
        values (${message},${conversation},'assistant','assistant','Fictional preserved briefing',${stamp})`;
        await sql`insert into proactive_moments(id,agent_id,kind,moment_key,delivered_at)
        values (${moment},${owner},'event-lead','event-lead:fixture',${stamp})`;
        await sql`insert into pulse_card_ratings(message_id,agent_id,moment_id,card_id,delivered_at,verdict,revision,operation_id,rated_at)
        values (${message},${owner},${moment},'event-lead:fixture',${stamp},'useful',1,${randomUUID()},${stamp})`;
        await sql`insert into weekly_signal_evidence(id,agent_id,grant_revision,observed_at,expires_at,evidence)
        values ('audit-fixture',${owner},${randomUUID()},${stamp},'2026-12-18T12:00:00Z','{"fictional":true}')`;

        const records = async () => ({
          news: await sql`select * from news_profiles where agent_id = ${owner}`,
          ratings: await sql`select * from pulse_card_ratings where agent_id = ${owner}`,
          audit: await sql`select * from weekly_signal_evidence where agent_id = ${owner}`,
          messages: await sql`select * from messages where id = ${message}`,
        });
        const ledger = () =>
          sql`select hash, created_at::text as stamp from drizzle.__drizzle_migrations order by id`;
        const health = () => sql`select * from derived_health`;
        const feedback = () => sql`select * from news_feedback`;
        const baseline = await records();
        const before = await ledger();
        expect(before).toEqual(expected.slice(0, 164));
        expect(
          (await sql`select to_regclass('public.derived_health') as relation`)[0]?.relation,
        ).toBeNull();

        await migrate(drizzle(sql), { migrationsFolder: intermediate });
        const after0164 = await ledger();
        expect(after0164).toEqual(expected.slice(0, 165));
        expect(await health()).toEqual([]);
        expect(await records()).toEqual(baseline);
        expect(
          (await sql`select to_regclass('public.news_feedback') as relation`)[0]?.relation,
        ).toBeNull();

        await migrate(drizzle(sql), { migrationsFolder: candidate });
        const after0165 = await ledger();
        expect(after0165).toEqual(expected);
        expect(await health()).toEqual([]);
        expect(await feedback()).toEqual([]);
        expect(await records()).toEqual(baseline);
        await sql`insert into news_feedback (agent_id, rules) values (${owner}, '[]')`;
        const savedFeedback = await feedback();

        await migrate(drizzle(sql), { migrationsFolder: candidate });
        const afterRepeat = await ledger();
        expect(afterRepeat).toEqual(after0165);
        expect(await records()).toEqual(baseline);
        expect(await health()).toEqual([]);
        expect(await feedback()).toEqual(savedFeedback);
        const proof = process.env.D11_UPGRADE_EVIDENCE_DIR;
        if (proof)
          await writeFile(
            join(proof, 'populated-upgrade.json'),
            JSON.stringify(
              {
                counts: [before.length, after0164.length, after0165.length, afterRepeat.length],
                appended: [after0164.at(-1), after0165.at(-1)],
                preserved: baseline,
                feedback: savedFeedback,
                derivedHealthRows: 0,
              },
              null,
              2,
            ),
          );
      },
      { migrationsFolder: previous },
    );
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}, 90_000);
