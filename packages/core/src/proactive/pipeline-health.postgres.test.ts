import { randomUUID } from 'node:crypto';
import { agents, createDb, type Db, emailIngest } from '@assistant/db';
import { assertAllocatedTestTarget } from '@assistant/db/test-target';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { assessProactiveHealth } from './pipeline-health.js';

async function withMailOwner(check: (db: Db, ownerId: string) => Promise<void>) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('Allocated test database required');
  assertAllocatedTestTarget({
    databaseUrl,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    token: process.env.ASSISTANT_TEST_TARGET_TOKEN,
  });
  const db = createDb(databaseUrl);
  const ownerId = randomUUID();
  // Keep the synthetic owner invisible to other installation-level suites.
  try {
    await db.transaction(async (tx) => {
      await tx.insert(agents).values({
        id: ownerId,
        name: 'Test',
        email: `${ownerId}@example.test`,
        workspacePrefix: ownerId,
      });

      await check(tx as unknown as Db, ownerId);
      // Remove the fixture within the same transaction.
      await tx.delete(emailIngest).where(eq(emailIngest.agentId, ownerId));
      await tx.delete(agents).where(eq(agents.id, ownerId));
    });
  } finally {
    await db.$client.end();
  }
}

it('counts only the owner’s admitted mail, completed processing and six-hour backlog', async () => {
  await withMailOwner(async (tx, ownerId) => {
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const rows = ids.map((id, i) => ({
      id,
      agentId: ownerId,
      channelMessageId: id,
      category: 'event',
      importance: 4,
      fromEmail: 'school@example.test',
      subject: 'Private fixture subject',
      createdAt: new Date(Date.now() - 8 * 3600_000),
      extractedAt: i === 1 ? new Date() : null,
      pipelineStage: i === 2 ? 'pending_score' : 'complete',
    }));
    await tx.insert(emailIngest).values(rows);
    const health = await assessProactiveHealth(tx, ownerId, {
      ingestMode: 'direct',
      googleEnabled: true,
    });
    expect(health).toMatchObject({
      mailReceived7d: 3,
      mailScored7d: 2,
      mailProcessed7d: 1,
      mailAwaitingAdmissionOver6h7d: 1,
      mailPendingOver6h7d: 1,
    });
    expect(JSON.stringify(health)).not.toContain(rows[0]?.subject);
  });
});

it('requires valid extraction chronology even with a confirmed score', async () => {
  await withMailOwner(async (db, agentId) => {
    const now = new Date('2031-01-15T12:00:00Z');
    const createdAt = new Date(+now - 7 * 3_600_000);
    const add = (extractedAt: Date) =>
      db.insert(emailIngest).values({
        agentId,
        channelMessageId: randomUUID(),
        category: 'travel',
        importance: 2,
        fromEmail: 'travel@example.test',
        subject: 'Fixture',
        pipelineStage: 'complete',
        createdAt,
        extractedAt,
      });
    const read = () =>
      assessProactiveHealth(db, agentId, { ingestMode: 'forwarded', googleEnabled: true, now });
    await add(createdAt);
    expect(await read()).toMatchObject({
      mailExtraction24hState: 'processed',
      mailProcessed7d: 1,
      mailExtractionCompleted24h: 1,
    });
    await add(new Date(+createdAt - 1));
    expect(await read()).toMatchObject({
      mailScored24h: 2,
      mailEligibleIntake24h: 2,
      mailProcessed7d: 1,
      mailPendingOver6h7d: 0,
      mailExtractionCompleted24h: null,
      mailExtraction24hState: 'unavailable',
    });
  });
});

it('measures mail arrival and extraction through the same inclusive observation time', async () => {
  await withMailOwner(async (db, agentId) => {
    const now = new Date('2031-01-15T12:00:00Z');
    const next = new Date(+now + 1);
    const ago = (hours: number) => new Date(+now - hours * 3_600_000);
    const add = (createdAt: Date, extractedAt: Date | null) =>
      db.insert(emailIngest).values({
        id: randomUUID(),
        agentId,
        channelMessageId: randomUUID(),
        category: 'travel',
        importance: 2,
        fromEmail: 'travel@example.test',
        subject: 'Fixture',
        pipelineStage: 'complete',
        createdAt,
        extractedAt,
      });
    const read = (at: Date) =>
      assessProactiveHealth(db, agentId, {
        ingestMode: 'forwarded',
        googleEnabled: true,
        now: at,
      });

    await add(next, null);
    const empty = await read(now);
    expect.soft(empty).toMatchObject({
      mailReceived7d: 0,
      mailScored24h: 0,
      mailScored7d: 0,
      lastMailAt: null,
      mailExtraction24hState: 'no_eligible_mail',
    });
    expect.soft(empty.warnings).toContainEqual(expect.stringContaining('No mail has been scored'));

    await add(ago(10), next);
    await add(ago(8 * 24), next);
    expect(await read(now)).toMatchObject({
      mailReceived7d: 1,
      mailScored24h: 1,
      mailScored7d: 1,
      lastMailAt: ago(10),
      mailEligibleIntake24h: 1,
      mailExtractionCompleted24h: 0,
      mailProcessed7d: 0,
      mailPendingOver6h7d: 1,
      mailExtraction24hState: 'stalled',
    });
    // Both completions count at the cutoff, including one from before the arrival window.
    expect(await read(next)).toMatchObject({
      mailReceived7d: 2,
      mailScored24h: 2,
      mailScored7d: 2,
      lastMailAt: next,
      mailEligibleIntake24h: 2,
      mailExtractionCompleted24h: 2,
      mailProcessed7d: 1,
      mailPendingOver6h7d: 0,
      mailExtraction24hState: 'processed',
    });
  });
});

it('separates unconfirmed scoring and old processing from recent intake', async () => {
  await withMailOwner(async (db, agentId) => {
    const now = new Date('2031-01-15T12:00:00Z');
    const ago = (hours: number) => new Date(+now - hours * 3_600_000);
    const row = () => ({
      agentId,
      channelMessageId: randomUUID(),
      category: 'travel',
      importance: 2,
      fromEmail: 'travel@example.test',
      subject: 'Fixture',
      pipelineStage: 'complete',
      ingestMode: 'forwarded',
      createdAt: ago(25),
      extractedAt: ago(1),
    });
    const read = () =>
      assessProactiveHealth(db, agentId, { ingestMode: 'forwarded', googleEnabled: true, now });
    await db
      .insert(emailIngest)
      .values({ ...row(), scoreStatus: 'unknown', scoreOutcome: 'fallback_committed_unknown' });
    const fallback = await read();
    expect(fallback).toMatchObject({
      mailScored24h: 0,
      mailScored7d: 0,
      mailUnconfirmedScores7d: 1,
      mailProcessed7d: 1,
      mailEligibleIntake24h: 0,
      mailExtractionCompleted24h: 1,
      mailExtraction24hState: 'no_eligible_mail',
    });
    expect(fallback.warnings).toContain(
      'Scoring could not be confirmed for 1 available message in the last week.',
    );
    expect(fallback.warnings.join(' ')).not.toContain('GMAIL_SYNC_ENABLED');
    await db.insert(emailIngest).values({
      ...row(),
      createdAt: ago(7),
      extractedAt: null,
      scoreOutcome: 'deterministic_no_model',
    });
    expect(await read()).toMatchObject({
      mailScored24h: 1,
      mailScored7d: 1,
      mailUnconfirmedScores7d: 1,
      mailProcessed7d: 1,
      mailEligibleIntake24h: 1,
      mailExtractionCompleted24h: 1,
      mailExtraction24hState: 'stalled',
    });
  });
});
