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
  const prefix = journal.entries.slice(0, 171);
  expect(hash(Buffer.from(JSON.stringify({ ...journal, entries: prefix }, null, 2)))).toBe(
    'a1dc7f8d4120a475e22c7a9a1a9b9c48c57e223ff9f7c9fd53d2696f020660ae',
  );
  const predecessor = prefix.at(-1);
  if (!predecessor) throw new Error('Missing 0170 predecessor');
  const predecessorHash = hash(await readFile(join(migrationsFolder, `${predecessor.tag}.sql`)));
  const increments = journal.entries.slice(171, 178);
  expect(increments.map((entry) => entry.idx)).toEqual([171, 172, 173, 174, 175, 176, 177]);
  expect(increments.at(-1)?.tag).toBe(candidateTag);
  const receipts = await Promise.all(
    increments.map(async (entry) => ({
      hash: hash(await readFile(join(migrationsFolder, `${entry.tag}.sql`))),
      at: String(entry.when),
    })),
  );

  const folder = await mkdtemp(join(tmpdir(), 'assistant-e7-commitment-upgrade-'));
  const select = (entries: JournalEntry[]) =>
    writeFile(join(folder, journalPath), JSON.stringify({ ...journal, entries }));
  try {
    await mkdir(join(folder, 'meta'));
    await Promise.all(
      [...prefix, ...increments].map(({ tag }) =>
        copyFile(join(migrationsFolder, `${tag}.sql`), join(folder, `${tag}.sql`)),
      ),
    );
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
          (agent_id, quiet_start_min, quiet_end_min, ambient_daily_cap,
           disabled_pulse_kinds)
          values (${owner}, 480, 540, 3, array['weather-impact'])`;
        const receipt = {
          revision: 2,
          confirmed: {
            receiptKey: 'a'.repeat(64),
            numberBinding: 'b'.repeat(64),
            occurredAt: '2026-08-24T12:00:00.000Z',
          },
          exclusions: [{ receiptKey: 'c'.repeat(64), decision: 'withdrawn' }],
        };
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
        await select([...prefix, ...increments]);
        const upgrade = () => migrate(drizzle(client), { migrationsFolder: folder });
        const expected = [...previous, ...receipts];
        await upgrade();
        expect(await ledger()).toEqual(expected);
        const [defaults] = await client`select * from notification_prefs where agent_id = ${owner}`;
        expect(defaults).toMatchObject({
          quiet_start_min: 480,
          quiet_end_min: 540,
          ambient_daily_cap: 3,
          disabled_pulse_kinds: ['weather-impact'],
          sleep_start_min: null,
          sleep_end_min: null,
          wind_down_enabled: false,
          short_night_enabled: false,
        });
        await client`update notification_prefs set sleep_start_min = 1320, sleep_end_min = 420,
          wind_down_enabled = true, short_night_enabled = true where agent_id = ${owner}`;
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
          applied: receipts,
        });
      },
      { migrationsFolder: folder },
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 60_000);
