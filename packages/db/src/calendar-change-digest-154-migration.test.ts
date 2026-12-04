import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { expect, it } from 'vitest';
import { withDisposableTestDatabase } from './disposable-test-database.js';

const directory = fileURLToPath(new URL('../drizzle/', import.meta.url));

it('adds D2 state over populated schema 153 and repeats without changing existing state', async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'assistant-d2-153-154-'));
  try {
    const journal = JSON.parse(await readFile(join(directory, 'meta/_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    const entries = journal.entries.slice(0, 154);
    expect(entries.at(-1)?.tag).toBe('0153_household_mail_consents');
    expect(journal.entries[154]?.tag).toBe('0154_calendar_change_digests');
    await mkdir(join(prefix, 'meta'));
    await writeFile(join(prefix, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
    await Promise.all(
      entries.map(({ tag }) => symlink(join(directory, `${tag}.sql`), join(prefix, `${tag}.sql`))),
    );
    const through154 = journal.entries.slice(0, 155);
    const target = await mkdtemp(join(prefix, 'target-154-'));
    await mkdir(join(target, 'meta'));
    await writeFile(
      join(target, 'meta/_journal.json'),
      JSON.stringify({ ...journal, entries: through154 }),
    );
    await Promise.all(
      through154.map(({ tag }) =>
        symlink(join(directory, `${tag}.sql`), join(target, `${tag}.sql`)),
      ),
    );
    await withDisposableTestDatabase(
      async (client) => {
        const owner = randomUUID();
        const providerId = randomUUID();
        const scheduleId = randomUUID();
        await client`insert into agents (id, name, email, workspace_prefix)
        values (${owner}, 'Synthetic Owner', 'd2-fixture@example.test', 'fixture')`;
        await client`insert into google_calendar_connections (agent_id, state)
        values (${owner}, ${JSON.stringify({ fixture: providerId })}::jsonb)`;
        await client`insert into household_mail_consents (agent_id, state)
        values (${owner}, '{"fixture":"consent"}'::jsonb)`;
        await client`insert into schedules (id, agent_id, name, enabled, cron, task_template)
        values (${scheduleId}, ${owner}, 'pulse', false, '*/23 * * * *', '{"job":"pulse.check"}'::jsonb)`;
        const original = await client`select s.enabled, s.cron, c.state as calendar, m.state as mail
        from schedules s join google_calendar_connections c on c.agent_id = s.agent_id
        join household_mail_consents m on m.agent_id = s.agent_id where s.id = ${scheduleId}`;

        const db = drizzle(client);
        await migrate(db, { migrationsFolder: target });
        expect(await client`select agent_id from calendar_change_digests`).toEqual([]);
        await client`insert into calendar_change_digests (agent_id, authority, state, observed_at)
        values (${owner}, '{"fixture":"selected"}'::jsonb, '{"baseline":[],"changes":[]}'::jsonb, now())`;
        await migrate(db, { migrationsFolder: target });
        expect(
          await client`select count(*)::int as size from drizzle.__drizzle_migrations`,
        ).toEqual([{ size: 155 }]);
        expect(await client`select agent_id from calendar_change_digests`).toEqual([
          { agent_id: owner },
        ]);
        expect(
          await client`select s.enabled, s.cron, c.state as calendar, m.state as mail
        from schedules s join google_calendar_connections c on c.agent_id = s.agent_id
        join household_mail_consents m on m.agent_id = s.agent_id where s.id = ${scheduleId}`,
        ).toEqual(original);
      },
      { migrationsFolder: prefix },
    );
  } finally {
    await rm(prefix, { recursive: true, force: true });
  }
}, 60_000);
