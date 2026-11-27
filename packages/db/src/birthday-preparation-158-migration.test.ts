import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { expect, it } from 'vitest';
import { withDisposableTestDatabase } from './disposable-test-database.js';

const directory = fileURLToPath(new URL('../drizzle/', import.meta.url));
const migrateSource = promisify(execFile);

it('appends 0158 to a populated 0157 installation and retains the separate stage on repeat', async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'assistant-d6-157-158-'));
  try {
    const journal = JSON.parse(await readFile(join(directory, 'meta/_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; tag: string; when: number }>;
    };
    const entries = journal.entries.slice(0, 158);
    const next = journal.entries[158];
    expect(entries.at(-1)?.tag).toBe('0157_pulse_mail_feedback');
    expect(next?.tag).toBe('0158_birthday_preparation_receipt');
    if (!next) throw new Error('Missing day-before receipt migration');
    await mkdir(join(prefix, 'meta'));
    await writeFile(join(prefix, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
    await Promise.all(
      entries.map(({ tag }) => symlink(join(directory, `${tag}.sql`), join(prefix, `${tag}.sql`))),
    );
    await withDisposableTestDatabase(
      async (sql, databaseUrl) => {
        const owner = randomUUID();
        const contact = randomUUID();
        const birthday = randomUUID();
        const conversation = randomUUID();
        const message = randomUUID();
        const operation = randomUUID();
        const digestAuthority = { sourceId: 'fixture' };
        const digestState = { baseline: [], changes: [{ title: 'Fixture change' }] };
        await sql`insert into agents (id, name, email, workspace_prefix)
        values (${owner}, 'Synthetic owner', 'owner@example.test', 'fixture')`;
        await sql`insert into contacts (id, name, trust) values (${contact}, 'Fixture person', 'known')`;
        await sql`insert into occasions (id, agent_id, contact_id, kind, month, day, lead_days,
        shipping_lead_days, ship_reminder_occurrence, wish_reminder_occurrence, owner_confirmed)
        values (${birthday}, ${owner}, ${contact}, 'birthday', 1, 1, 7, 14, '2031-01-01', '2030-01-01', true)`;
        await sql`insert into conversations (id, agent_id, channel, trust)
        values (${conversation}, ${owner}, 'chat', 'owner')`;
        await sql`insert into messages (id, conversation_id, role, origin, text, parts)
        values (${message}, ${conversation}, 'assistant', 'assistant', 'Fixture', '[]'::jsonb)`;
        await sql`insert into pulse_mail_feedback (message_id, agent_id, card_id, reason, operation_id, saved_at)
        values (${message}, ${owner}, 'fixture-card', 'already_knew', ${operation}, '2030-12-30T12:00:00Z')`;
        await sql`insert into google_calendar_connections (agent_id, state) values (${owner}, '{}'::jsonb)`;
        await sql`insert into calendar_change_digests (agent_id, authority, state, observed_at)
        values (${owner}, ${JSON.stringify(digestAuthority)}::jsonb, ${JSON.stringify(digestState)}::jsonb, '2030-12-30T12:00:00Z')`;
        const ledger = async () => [
          ...(await sql<{ hash: string; createdAt: string }[]>`
        select hash, created_at::text as "createdAt" from drizzle.__drizzle_migrations order by id`),
        ];
        const readState = async () =>
          (
            await sql`
        select (select to_jsonb(o) from occasions o where o.id=${birthday}) as birthday,
               (select to_jsonb(f) from pulse_mail_feedback f where f.message_id=${message}) as feedback,
               (select to_jsonb(d) from calendar_change_digests d where d.agent_id=${owner}) as digest`
          )[0];
        const previousLedger = await ledger();
        expect(previousLedger).toEqual(
          readMigrationFiles({ migrationsFolder: prefix }).map(({ hash, folderMillis }) => ({
            hash,
            createdAt: String(folderMillis),
          })),
        );
        expect(previousLedger).toHaveLength(158);
        expect(previousLedger.at(-1)).toEqual({
          hash: 'd2a0bed198116af1eb1768a2013370a56228624673e6b7b7db10237067be9c6e',
          createdAt: '1795768399035',
        });
        const before = await readState();
        expect(before?.birthday).toMatchObject({ id: birthday, owner_confirmed: true });
        expect(before?.birthday).not.toHaveProperty('preparation_reminder_occurrence');
        expect(before?.feedback).toMatchObject({ operation_id: operation, reason: 'already_knew' });
        expect(before?.digest).toMatchObject({ authority: digestAuthority, state: digestState });
        const runMigrator = () =>
          migrateSource('pnpm', ['exec', 'tsx', 'src/migrate.ts'], {
            cwd: join(directory, '..'),
            env: { ...process.env, DATABASE_URL: databaseUrl, TEST_DATABASE_URL: databaseUrl },
            timeout: 45_000,
            maxBuffer: 2 * 1024 * 1024,
          });
        await runMigrator();
        const upgradedLedger = await ledger();
        const migration = {
          hash: createHash('sha256')
            .update(await readFile(join(directory, `${next.tag}.sql`)))
            .digest('hex'),
          createdAt: String(next.when),
        };
        expect(upgradedLedger.slice(0, 159)).toEqual([...previousLedger, migration]);
        expect(upgradedLedger).toEqual(
          readMigrationFiles({ migrationsFolder: directory }).map(({ hash, folderMillis }) => ({
            hash,
            createdAt: String(folderMillis),
          })),
        );
        const blank = await readState();
        expect(blank).toEqual({
          ...before,
          birthday: { ...before?.birthday, preparation_reminder_occurrence: null },
        });
        await sql`update occasions set preparation_reminder_occurrence='2031-01-01' where id=${birthday}`;
        const saved = await readState();
        expect(saved).toEqual({
          ...blank,
          birthday: { ...blank?.birthday, preparation_reminder_occurrence: '2031-01-01' },
        });
        await runMigrator();
        const repeatLedger = await ledger();
        expect(repeatLedger).toEqual(upgradedLedger);
        expect(await readState()).toEqual(saved);
        console.log(
          'D6_ADJACENT_SCHEMA_PROOF',
          JSON.stringify({
            previousRows: previousLedger.length,
            upgradedRows: upgradedLedger.length,
            previousLast: previousLedger.at(-1),
            appended: migration,
            repeatMatches: true,
            blank,
            saved,
          }),
        );
        const evidence = process.env.ASSISTANT_D6_ADJACENT_PROOF_DIR;
        if (evidence)
          await writeFile(
            join(evidence, 'adjacent-upgrade.json'),
            JSON.stringify(
              {
                previousLedger,
                upgradedLedger,
                repeatLedger,
                before,
                blank,
                saved,
              },
              null,
              2,
            ),
          );
      },
      { migrationsFolder: prefix },
    );
  } finally {
    await rm(prefix, { recursive: true, force: true });
  }
}, 90_000);
