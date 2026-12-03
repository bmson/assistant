import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { expect, it } from 'vitest';
import {
  assertAllocatedTestDatabaseOwnership,
  assertAllocatedTestTargetMarker,
} from '../../../scripts/test-target.js';
import { createDb } from './client.js';
import { createPostgresLeaveTripRepository } from './leave-trips.js';
import { agents, leaveTrips, pulseMailFeedback } from './schema.js';

it('starts a fresh installation with the complete migration ledger, no route grant and no feedback', async () => {
  const target = assertAllocatedTestTargetMarker({
    databaseUrl: process.env.DATABASE_URL,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
  });
  const db = createDb(target.databaseUrl);
  try {
    await assertAllocatedTestDatabaseOwnership(db, target);
    const ledger = await db.$client<{ hash: string; createdAt: string }[]>`
      SELECT hash, created_at::text AS "createdAt" FROM drizzle.__drizzle_migrations ORDER BY id`;
    const migrations = readMigrationFiles({
      migrationsFolder: fileURLToPath(new URL('../drizzle/', import.meta.url)),
    });
    expect(ledger).toEqual(
      migrations.map(({ hash, folderMillis }) => ({ hash, createdAt: String(folderMillis) })),
    );
    expect(ledger.slice(156, 158)).toEqual([
      {
        hash: 'f57fc7d44df2707ca08b5ce99f3e0ec574722bde3ec685df50f90cd877a88b4f',
        createdAt: '1795763903698',
      },
      {
        hash: 'd2a0bed198116af1eb1768a2013370a56228624673e6b7b7db10237067be9c6e',
        createdAt: '1795768399035',
      },
    ]);
    const owners = await db.select({ id: agents.id }).from(agents);
    expect(owners).toHaveLength(1);
    const owner = owners[0];
    if (!owner) throw new Error('Fresh installation owner is missing');
    expect(await db.select().from(leaveTrips)).toEqual([]);
    const trip = await createPostgresLeaveTripRepository(db).read(owner.id);
    expect(trip).toEqual({ generation: null, record: null });
    const feedback = await db.select().from(pulseMailFeedback);
    expect(feedback).toEqual([]);
    const evidence = process.env.ASSISTANT_MEMORY_WITNESS_PROOF_DIR;
    if (evidence) {
      await writeFile(
        join(evidence, 'schema-current-fresh.json'),
        `${JSON.stringify({ ledgerRows: ledger.length, last: ledger.at(-1), trip, feedback }, null, 2)}\n`,
        { mode: 0o600 },
      );
    }
  } finally {
    await db.$client.end({ timeout: 5 });
  }
});
