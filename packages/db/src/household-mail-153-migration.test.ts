import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { expect, it } from 'vitest';
import { withDisposableTestDatabase } from './disposable-test-database.js';

it('upgrades populated 0152 to 0153 and repeats without changing authority or the prior ledger', async () => {
  const source = fileURLToPath(new URL('../drizzle/', import.meta.url));
  const journal: { entries: { idx: number; tag: string; when: number }[] } = JSON.parse(
    await readFile(join(source, 'meta/_journal.json'), 'utf8'),
  );
  const entries = journal.entries.filter(({ idx }) => idx <= 153);
  const next = entries.at(-1);
  if (next?.tag !== '0153_household_mail_consents') throw new Error('Expected 0153.');
  const folder = await mkdtemp(join(tmpdir(), 'assistant-g4-mail-152-153-'));
  const selectThrough = (index: number) =>
    writeFile(
      join(folder, 'meta/_journal.json'),
      JSON.stringify({
        ...journal,
        entries: entries.filter(({ idx }) => idx <= index),
      }),
    );
  try {
    await mkdir(join(folder, 'meta'));
    await Promise.all(
      entries.map(({ tag }) => copyFile(join(source, `${tag}.sql`), join(folder, `${tag}.sql`))),
    );
    await selectThrough(152);
    await withDisposableTestDatabase(
      async (client) => {
        const owner = randomUUID();
        const calendarId = randomUUID();
        const schoolRevision = randomUUID();
        const weeklyRevision = randomUUID();
        const calendarState = { revision: calendarId, synthetic: 'prior-calendar-authority' };
        const school = { fixture: 'school-settings' };
        const weekly = { fixture: 'weekly-care' };
        await client`INSERT INTO agents (id, name, email, workspace_prefix)
        VALUES (${owner}, 'Synthetic owner', 'adult-a@example.test', 'synthetic-mail-upgrade')`;
        await client`INSERT INTO household_calendar_consents (agent_id, state)
        VALUES (${owner}, ${JSON.stringify(calendarState)}::text::jsonb)`;
        await client`INSERT INTO school_rhythms (id, agent_id, revision, record)
        VALUES ('synthetic-school', ${owner}, ${schoolRevision}, ${JSON.stringify(school)}::text::jsonb)`;
        await client`INSERT INTO commitment_digest_mentions (id, agent_id, moment_key, message_id, delivered_at)
        VALUES ('synthetic-receipt', ${owner}, 'moment-a', 'message-a', '2030-01-01T12:00:00Z')`;
        await client`INSERT INTO weekly_care_plans (id, agent_id, revision, record)
        VALUES ('synthetic-care', ${owner}, ${weeklyRevision}, ${JSON.stringify(weekly)}::text::jsonb)`;
        const ledger = () =>
          client`SELECT hash, created_at::text AS "at" FROM drizzle.__drizzle_migrations ORDER BY id`;
        const before = await ledger();
        expect(before).toHaveLength(153);
        const [catalog] =
          await client`SELECT to_regclass('public.household_mail_consents') AS relation`;
        expect(catalog?.relation).toBeNull();
        await selectThrough(153);
        await migrate(drizzle(client), { migrationsFolder: folder });
        expect(await client`SELECT state FROM household_mail_consents`).toEqual([]);
        const mail = {
          epoch: randomUUID(),
          revision: randomUUID(),
          invitation: null,
          participant: null,
        };
        await client`INSERT INTO household_mail_consents (agent_id, state)
        VALUES (${owner}, ${JSON.stringify(mail)}::text::jsonb)`;
        await migrate(drizzle(client), { migrationsFolder: folder });
        const hash = createHash('sha256')
          .update(await readFile(join(folder, `${next.tag}.sql`)))
          .digest('hex');
        expect(await ledger()).toEqual([...before, { hash, at: String(next.when) }]);
        expect(await client`SELECT state FROM household_calendar_consents`).toEqual([
          { state: calendarState },
        ]);
        expect(await client`SELECT revision, record FROM school_rhythms`).toEqual([
          { revision: schoolRevision, record: school },
        ]);
        expect(await client`SELECT message_id FROM commitment_digest_mentions`).toEqual([
          { message_id: 'message-a' },
        ]);
        expect(await client`SELECT revision, record FROM weekly_care_plans`).toEqual([
          { revision: weeklyRevision, record: weekly },
        ]);
        expect(await client`SELECT state FROM household_mail_consents`).toEqual([{ state: mail }]);
      },
      { migrationsFolder: folder },
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 60_000);
