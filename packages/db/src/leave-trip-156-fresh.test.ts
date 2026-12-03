import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  assertAllocatedTestDatabaseOwnership,
  assertAllocatedTestTargetMarker,
} from '../../../scripts/test-target.js';
import { createDb } from './client.js';
import { createPostgresLeaveTripRepository } from './leave-trips.js';
import { agents, leaveTrips } from './schema.js';

it('starts exact schema 156 with no route permission on a fresh installation', async () => {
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
    expect(ledger).toHaveLength(157);
    expect(ledger.at(-1)).toEqual({
      hash: 'f57fc7d44df2707ca08b5ce99f3e0ec574722bde3ec685df50f90cd877a88b4f',
      createdAt: '1795763903698',
    });
    const owners = await db.select({ id: agents.id }).from(agents);
    expect(owners).toHaveLength(1);
    const owner = owners[0];
    if (!owner) throw new Error('Fresh installation owner is missing');
    expect(await db.select().from(leaveTrips)).toEqual([]);
    const trip = await createPostgresLeaveTripRepository(db).read(owner.id);
    expect(trip).toEqual({ generation: null, record: null });
    const evidence = process.env.ASSISTANT_MEMORY_WITNESS_PROOF_DIR;
    if (evidence) {
      await writeFile(
        join(evidence, 'schema-156-fresh.json'),
        `${JSON.stringify({ ledgerRows: ledger.length, last: ledger.at(-1), trip }, null, 2)}\n`,
        { mode: 0o600 },
      );
    }
  } finally {
    await db.$client.end({ timeout: 5 });
  }
});
