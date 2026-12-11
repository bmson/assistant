import {
  hasSchoolFormDeadline,
  schoolDeadlineCheckpoint,
  schoolDeadlinePageSize,
  schoolDeadlineReconciliationKey,
  schoolDeadlineReconciliationSignals,
} from '@assistant/persistence';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import { assertPostgresInstallationOwner } from './installation-owner.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { agents, emailIngest, maintenanceCursors, signals } from './schema.js';
import { readPostgresSchoolDeadlineEvidence } from './school-deadline-briefing.js';
import { readPostgresSchoolDeadlinePreference } from './school-deadline-settings.js';

export async function reconcilePostgresSchoolDeadlines(
  db: Db,
  ownerId: string,
  options: { limit?: number; now?: Date } = {},
) {
  const limit = schoolDeadlinePageSize(options.limit);
  return db.transaction(async (tx) => {
    const generation = await lockPostgresPrivacyObservationFence(tx, ownerId);
    await assertPostgresInstallationOwner(tx, ownerId);
    const [owner] = await tx
      .select({ timeZone: agents.timezone })
      .from(agents)
      .where(eq(agents.id, ownerId));
    if (!owner) throw new Error('School deadline reconciliation owner is unavailable');
    const now = options.now ?? new Date();
    const preference = await readPostgresSchoolDeadlinePreference(tx, ownerId);
    if (!preference) return { examined: 0, indexed: 0, complete: false };
    const scope = JSON.stringify([generation, preference.revision]);
    const name = schoolDeadlineReconciliationKey(ownerId);
    const [saved] = await tx
      .select({ cursor: maintenanceCursors.cursor })
      .from(maintenanceCursors)
      .where(eq(maintenanceCursors.name, name));
    const checkpoint = schoolDeadlineCheckpoint(saved?.cursor, ownerId, scope, now);
    if (checkpoint.complete) return { examined: 0, indexed: 0, complete: true };
    const after = checkpoint.after;
    const page = await tx
      .select({
        row: emailIngest,
        at: sql<string>`to_char(${emailIngest.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || '000Z'`,
      })
      .from(emailIngest)
      .where(
        and(
          eq(emailIngest.agentId, ownerId),
          sql`${emailIngest.createdAt} <= ${checkpoint.through}::timestamptz`,
          after
            ? sql`(${emailIngest.createdAt}, ${emailIngest.id}) < (${after.at}::timestamptz, ${after.id}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(emailIngest.createdAt), desc(emailIngest.id))
      .limit(limit + 1)
      .for('share');
    const batch = page.slice(0, limit);
    const roots = batch.map(({ row }) => row).filter(({ dates }) => hasSchoolFormDeadline(dates));
    const evidence = await readPostgresSchoolDeadlineEvidence(
      tx as unknown as Db,
      ownerId,
      roots,
      now,
    );
    const projection = schoolDeadlineReconciliationSignals(
      evidence,
      ownerId,
      owner.timeZone,
      now,
      new Set(roots.map(({ id }) => id)),
    );
    const inserted = projection.length
      ? await tx
          .insert(signals)
          .values(projection.map((signal) => ({ ...signal, record: signal })))
          .onConflictDoNothing({ target: signals.id })
          .returning({ id: signals.id })
      : [];
    const last = batch.at(-1);
    const complete = page.length <= limit;
    const cursor = JSON.stringify({
      ...checkpoint,
      complete,
      after: !complete && last ? { at: last.at, id: last.row.id } : null,
    });
    await tx
      .insert(maintenanceCursors)
      .values({ name, cursor, updatedAt: now })
      .onConflictDoUpdate({ target: maintenanceCursors.name, set: { cursor, updatedAt: now } });
    return { examined: batch.length, indexed: inserted.length, complete };
  });
}
