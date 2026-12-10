import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { expect, it } from 'vitest';
import { withDisposableTestDatabase } from './disposable-test-database.js';

const migrationsFolder = fileURLToPath(new URL('../drizzle/', import.meta.url));
const journalPath = 'meta/_journal.json';
const candidateTag = '0177_e7_commitment_person';
type JournalEntry = {
  idx: number;
  tag: string;
  when: number;
  version: string;
  breakpoints: boolean;
};

function hash(sql: Buffer) {
  return createHash('sha256').update(sql).digest('hex');
}

it('upgrades populated commitments once and preserves links across a repeated migration', async () => {
  const journal: { version: string; dialect: string; entries: JournalEntry[] } = JSON.parse(
    await readFile(join(migrationsFolder, journalPath), 'utf8'),
  );
  const prefix = journal.entries.slice(0, 177);
  expect(hash(Buffer.from(JSON.stringify({ ...journal, entries: prefix }, null, 2) + '\n'))).toBe(
    'c4f0fa11e025f4b2120ebdaa6da97aeec06119f6108d5f45a54260e853312da3',
  );
  const predecessor = prefix.at(-1);
  expect(predecessor).toEqual({
    idx: 176,
    tag: '0176_sleep_delivery_options',
    when: 1796334658247,
    version: '7',
    breakpoints: true,
  });
  if (!predecessor) throw new Error('Missing frozen D12 predecessor');
  const predecessorHash = hash(await readFile(join(migrationsFolder, `${predecessor.tag}.sql`)));
  expect(predecessorHash).toBe('cef0db7112d4dee9020d13d52af5347e75f3cd6ddea353bc67b2db853c04f1f1');
  const c8 = await readFile(join(migrationsFolder, '0175_relationship_text_receipt.sql'));
  expect(hash(c8)).toBe('e05e7ad6bc4fb88549601c331190fbdacc1ba820495ac51475bf4e70df70f5c0');
  const sql = await readFile(join(migrationsFolder, `${candidateTag}.sql`));
  const candidate = journal.entries[177];
  expect(candidate).toEqual({
    idx: 177,
    tag: candidateTag,
    when: 1796334658248,
    version: '7',
    breakpoints: true,
  });
  if (!candidate) throw new Error('Missing E7 migration journal entry');

  const folder = await mkdtemp(join(tmpdir(), 'assistant-e7-commitment-upgrade-'));
  const select = (entries: JournalEntry[]) =>
    writeFile(join(folder, journalPath), JSON.stringify({ ...journal, entries }));
  try {
    await mkdir(join(folder, 'meta'));
    await Promise.all(
      prefix.map(({ tag }) =>
        copyFile(join(migrationsFolder, `${tag}.sql`), join(folder, `${tag}.sql`)),
      ),
    );
    await writeFile(join(folder, `${candidate.tag}.sql`), sql);
    await select(prefix);
    await withDisposableTestDatabase(
      async (client) => {
        const owner = randomUUID();
        const conversation = randomUUID();
        const sibling = randomUUID();
        const cousin = randomUUID();
        const open = randomUUID();
        const closed = randomUUID();
        await client`insert into agents (id, name, email, workspace_prefix)
        values (${owner}, 'Synthetic owner', 'e7-owner@example.test', 'synthetic')`;
        await client`insert into contacts (id, name, trust, relationship) values
        (${sibling}, 'Alex Rivera', 'known', 'sibling'),
        (${cousin}, 'Alex Rivera', 'known', 'cousin')`;
        await client`insert into notification_prefs
          (agent_id, quiet_start_min, quiet_end_min, sleep_start_min, sleep_end_min, ambient_daily_cap,
           disabled_pulse_kinds, wind_down_enabled, short_night_enabled)
          values (${owner}, 480, 540, 1320, 420, 3, array['weather-impact'], true, true)`;
        const receipt = {
          revision: 2,
          confirmed: {
            receiptKey: 'a'.repeat(64),
            numberBinding: 'b'.repeat(64),
            occurredAt: '2026-08-24T12:00:00.000Z',
          },
          exclusions: [{ receiptKey: 'c'.repeat(64), decision: 'withdrawn' }],
        };
        await client`update contacts set relationship_text_receipt = ${JSON.stringify(receipt)}::jsonb
          where id = ${sibling}`;
        const savedPreferences = async () =>
          (await client`select * from notification_prefs where agent_id = ${owner}`)[0];
        const savedReceipt = async () =>
          (await client`select relationship_text_receipt from contacts where id = ${sibling}`)[0]
            ?.relationship_text_receipt;
        const preferences = await savedPreferences();
        expect(preferences).toMatchObject({ wind_down_enabled: true, short_night_enabled: true });
        expect(await savedReceipt()).toEqual(receipt);
        await client`insert into conversations (id, agent_id, channel) values
        (${conversation}, ${owner}, 'chat')`;
        await client`insert into commitments (id, agent_id, conversation_id, kind, title, status, content_hash) values
        (${open}, ${owner}, ${conversation}, 'promise', 'Return the library guide to Alex', 'open', 'e7-open'),
        (${closed}, ${owner}, ${conversation}, 'promise', 'Send the map to Alex', 'resolved', 'e7-closed')`;

        const ledger = () =>
          client`select hash, created_at::text as "at" from drizzle.__drizzle_migrations order by id`;
        const legacyRows = () =>
          client`select to_jsonb(c)-'person_contact_id' as commitment from commitments c order by id`;
        const links = () => client`select id, person_contact_id from commitments`;
        const previous = await ledger();
        const previousRows = await legacyRows();
        expect(previous).toHaveLength(prefix.length);
        expect(previous.at(-1)).toEqual({ hash: predecessorHash, at: String(predecessor.when) });
        await select([...prefix, candidate]);
        const upgrade = () => migrate(drizzle(client), { migrationsFolder: folder });
        const expected = [...previous, { hash: hash(sql), at: String(candidate.when) }];
        await upgrade();
        expect(await ledger()).toEqual(expected);
        expect(await savedPreferences()).toEqual(preferences);
        expect(await savedReceipt()).toEqual(receipt);
        expect(await legacyRows()).toEqual(previousRows);
        expect(await links()).toEqual(
          expect.arrayContaining([
            { id: open, person_contact_id: null },
            { id: closed, person_contact_id: null },
          ]),
        );
        const [index] = await client`select indexdef from pg_indexes
        where schemaname = 'public' and tablename = 'commitments'
        and indexname = 'commitments_agent_person_idx'`;
        expect(index?.indexdef).toMatch(
          /\(agent_id, person_contact_id, updated_at\).*WHERE.*person_contact_id IS NOT NULL/,
        );
        await expect(
          client`update commitments set person_contact_id = ${randomUUID()} where id = ${open}`,
        ).rejects.toMatchObject({ code: '23503' });
        await client`update commitments set person_contact_id = ${sibling} where id = ${open}`;
        await upgrade();
        expect(await ledger()).toEqual(expected);
        expect(await savedPreferences()).toEqual(preferences);
        expect(await savedReceipt()).toEqual(receipt);
        expect(await links()).toContainEqual({ id: open, person_contact_id: sibling });
        await client`update commitments set person_contact_id = ${cousin} where id = ${open}`;
        await client`delete from contacts where id = ${sibling}`;
        expect(await links()).toContainEqual({ id: open, person_contact_id: cousin });
        await client`delete from contacts where id = ${cousin}`;
        expect(await links()).toContainEqual({ id: open, person_contact_id: null });
        expect(await legacyRows()).toEqual(previousRows);
        console.log('E7_COMMITMENT_MIGRATION', {
          proof: 'frozen predecessor',
          predecessor: predecessor.tag,
          predecessorHash,
          priorEntries: previous.length,
          finalEntries: expected.length,
          candidateHash: hash(sql),
        });
      },
      { migrationsFolder: folder },
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 60_000);
