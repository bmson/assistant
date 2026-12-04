import { randomUUID } from 'node:crypto';
import { DAILY_BRIEFING, readSchoolDeadlinePreference } from '@assistant/persistence';
import { and, eq } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { schedules } from './schema.js';

async function schoolSchedule(db: Pick<Db, 'select'>, ownerId: string, lock: boolean) {
  const query = db
    .select()
    .from(schedules)
    .where(and(eq(schedules.agentId, ownerId), eq(schedules.name, DAILY_BRIEFING)))
    .limit(2);
  const rows = await (lock ? query.for('update') : query);
  return rows.length === 1 ? rows[0] : undefined;
}
export async function readPostgresSchoolDeadlinePreference(
  db: Pick<Db, 'select'>,
  ownerId: string,
) {
  return readSchoolDeadlinePreference(await schoolSchedule(db, ownerId, false));
}
export async function setPostgresSchoolDeadlinePreference(
  db: Db,
  ownerId: string,
  enabled: boolean,
) {
  return db.transaction(async (tx) => {
    await lockPostgresPrivacyObservationFence(tx, ownerId);
    const schedule = await schoolSchedule(tx, ownerId, true);
    const template = schedule?.taskTemplate as Record<string, unknown> | null;
    if (!schedule || template?.job !== 'briefing.compose') return false;
    const current = readSchoolDeadlinePreference(schedule);
    if (Boolean(current) === enabled) return true;
    await tx
      .update(schedules)
      .set({
        taskTemplate: { ...template, schoolDeadlineRevision: enabled ? randomUUID() : null },
        updatedAt: new Date(),
      })
      .where(and(eq(schedules.id, schedule.id), eq(schedules.agentId, ownerId)));
    return true;
  });
}
