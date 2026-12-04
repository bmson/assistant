import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { expect, it } from 'vitest';
import { withDisposableTestDatabase } from './disposable-test-database.js';

const folder = fileURLToPath(new URL('../drizzle/', import.meta.url));
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

it('appends only 0163 to populated 0162, preserves legacy rows and repeats identically', async () => {
  const prefix = await mkdtemp(join(tmpdir(), 'assistant-h3-162-163-'));
  try {
    const journal = JSON.parse(await readFile(join(folder, 'meta/_journal.json'), 'utf8')) as {
      entries: Array<{ tag: string; when: number }>;
    };
    const entries = journal.entries.slice(0, 163);
    expect(entries.at(-1)?.tag).toBe('0162_weekly_signal_evidence');
    expect(journal.entries[163]?.tag).toBe('0163_pulse_card_ratings');
    await mkdir(join(prefix, 'meta'));
    await writeFile(join(prefix, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
    await Promise.all(
      entries.map(({ tag }) => symlink(join(folder, `${tag}.sql`), join(prefix, `${tag}.sql`))),
    );

    const candidate = join(prefix, 'schema-0163');
    const candidateEntries = journal.entries.slice(0, 164);
    await mkdir(join(candidate, 'meta'), { recursive: true });
    await writeFile(
      join(candidate, 'meta/_journal.json'),
      JSON.stringify({ ...journal, entries: candidateEntries }),
    );
    await Promise.all(
      candidateEntries.map(({ tag }) =>
        symlink(join(folder, `${tag}.sql`), join(candidate, `${tag}.sql`)),
      ),
    );

    await withDisposableTestDatabase(
      async (sql) => {
        const owner = randomUUID();
        const moment = randomUUID();
        const conversation = randomUUID();
        const message = randomUUID();
        const stamp = '2026-11-27T12:00:00Z';
        await sql`INSERT INTO agents(id,name,email,workspace_prefix)
        VALUES (${owner},'Fixture','fixture@example.test','synthetic')`;
        await sql`INSERT INTO conversations(id,agent_id,channel,trust)
        VALUES (${conversation},${owner},'chat','owner')`;
        await sql`INSERT INTO messages(id,conversation_id,role,origin,text,created_at,parts)
        VALUES (${message},${conversation},'assistant','assistant','Legacy card',${stamp},
          '[{"type":"data-card","data":{"kind":"proactive-alert","id":"event-lead:legacy","category":"event","title":"Legacy"}}]')`;
        await sql`INSERT INTO proactive_moments(id,agent_id,kind,moment_key,delivered_at)
        VALUES (${moment},${owner},'event-lead','event-lead:legacy',${stamp})`;
        await sql`INSERT INTO proactive_pings(agent_id,urgency,channel,delivered,pulse_moment_id,reason,created_at)
        VALUES (${owner},'ambient','out-of-band',false,${moment},'quiet-hours',${stamp})`;
        await sql`INSERT INTO weekly_signal_evidence(id,agent_id,grant_revision,observed_at,expires_at,evidence)
        VALUES ('fixture',${owner},${randomUUID()},${stamp},'2026-12-18T12:00:00Z','{}')`;

        const read = () => sql`SELECT
        (SELECT jsonb_agg(to_jsonb(m)) FROM proactive_moments m) AS moments,
        (SELECT jsonb_agg(to_jsonb(p)) FROM proactive_pings p) AS pings,
        (SELECT jsonb_agg(to_jsonb(m)) FROM messages m) AS messages,
        (SELECT jsonb_agg(to_jsonb(e)) FROM weekly_signal_evidence e) AS evidence`;
        const ledger = () => sql`SELECT id, hash, created_at::text AS "createdAt"
        FROM drizzle.__drizzle_migrations ORDER BY id`;
        const priorLedger = [...(await ledger())];
        const priorRecords = await read();
        expect(priorLedger).toHaveLength(163);
        expect(
          (await sql`select to_regclass('public.pulse_card_ratings') as relation`)[0]?.relation,
        ).toBeNull();
        await migrate(drizzle(sql), { migrationsFolder: candidate });
        const firstLedger = [...(await ledger())];
        expect(firstLedger.slice(0, 163)).toEqual(priorLedger);
        expect(firstLedger.map(({ hash, createdAt }) => ({ hash, createdAt }))).toEqual(
          readMigrationFiles({ migrationsFolder: candidate }).map(({ hash, folderMillis }) => ({
            hash,
            createdAt: String(folderMillis),
          })),
        );
        expect(firstLedger).toHaveLength(164);
        expect(firstLedger.at(-1)?.hash).toBe(
          hash(await readFile(join(folder, '0163_pulse_card_ratings.sql'))),
        );
        expect(await read()).toEqual(priorRecords);
        expect(await sql`SELECT * FROM pulse_card_ratings`).toEqual([]);
        await migrate(drizzle(sql), { migrationsFolder: candidate });
        expect([...(await ledger())]).toEqual(firstLedger);
        expect(await read()).toEqual(priorRecords);
      },
      { migrationsFolder: prefix },
    );
  } finally {
    await rm(prefix, { recursive: true, force: true });
  }
}, 90_000);
