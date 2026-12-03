import { randomUUID } from 'node:crypto';
import {
  collectorScheduleTemplate,
  sameWeeklyAuditAuthority,
  WEEKLY_SIGNAL_AUDIT,
  WEEKLY_SIGNAL_COLLECTOR,
  WEEKLY_SIGNAL_RETENTION_MS,
  type WeeklySignalCollectionRepository,
  type WeeklySignalEvidence,
  weeklyAuditAuthority,
  weeklyAuditHash,
  weeklyAuditManagementRevision,
  weeklyScheduleTemplate,
} from '@assistant/persistence';
import { and, eq, gt, gte, inArray, lte } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { schedules, tasks, weeklySignalEvidence } from './schema.js';

export function createPostgresWeeklySignalCollection(db: Db): WeeklySignalCollectionRepository {
  const auditSchedule = (agentId: string) =>
    and(eq(schedules.agentId, agentId), eq(schedules.name, WEEKLY_SIGNAL_AUDIT.name));
  return {
    async current(agentId) {
      const [schedule] = await db.select().from(schedules).where(auditSchedule(agentId));
      return weeklyAuditAuthority(schedule, agentId);
    },
    async revision(agentId) {
      const [schedule] = await db.select().from(schedules).where(auditSchedule(agentId));
      return weeklyAuditManagementRevision(schedule);
    },
    change(agentId, expectedRevision, grant, now) {
      return db.transaction(async (tx) => {
        await lockPostgresPrivacyObservationFence(tx, agentId);
        const [current] = await tx
          .select()
          .from(schedules)
          .where(auditSchedule(agentId))
          .for('update');
        const currentRevision = weeklyAuditManagementRevision(current);
        if (currentRevision !== expectedRevision) return false;
        if (!current && !grant) return true;
        for (const [name, cron, taskTemplate] of [
          [
            WEEKLY_SIGNAL_AUDIT.name,
            WEEKLY_SIGNAL_AUDIT.cron,
            weeklyScheduleTemplate(grant, grant?.revision ?? randomUUID()),
          ],
          [
            WEEKLY_SIGNAL_COLLECTOR.name,
            WEEKLY_SIGNAL_COLLECTOR.cron,
            collectorScheduleTemplate(grant),
          ],
        ] as const) {
          const patch = {
            cron,
            taskTemplate,
            enabled: Boolean(grant),
            nextRunAt: null,
            updatedAt: now,
          };
          await tx
            .insert(schedules)
            .values({ agentId, name, ...patch })
            .onConflictDoUpdate({
              target: [schedules.agentId, schedules.name],
              set: patch,
            });
        }
        await tx.delete(weeklySignalEvidence).where(eq(weeklySignalEvidence.agentId, agentId));
        return true;
      });
    },
    append(lease, authority, id, evidence, now) {
      return db.transaction(async (tx) => {
        await lockPostgresPrivacyObservationFence(tx, lease.agentId);
        const [schedule] = await tx
          .select()
          .from(schedules)
          .where(auditSchedule(lease.agentId))
          .for('share');
        if (!sameWeeklyAuditAuthority(weeklyAuditAuthority(schedule, lease.agentId), authority))
          return false;
        const [task] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, lease.taskId), eq(tasks.agentId, lease.agentId)))
          .for('share');
        if (
          task?.status !== 'running' ||
          task.leaseToken !== lease.leaseToken ||
          !task.lockedUntil ||
          task.lockedUntil <= new Date()
        )
          return false;
        const inserted = await tx
          .insert(weeklySignalEvidence)
          .values({
            id: weeklyAuditHash(lease.agentId, authority.grant.revision, id),
            agentId: lease.agentId,
            grantRevision: authority.grant.revision,
            observedAt: new Date(evidence.at),
            expiresAt: new Date(now.getTime() + WEEKLY_SIGNAL_RETENTION_MS),
            evidence,
          })
          .onConflictDoNothing()
          .returning({ id: weeklySignalEvidence.id });
        return inserted.length === 1;
      });
    },
    read(agentId, authority, from, until, now) {
      return db.transaction(async (tx) => {
        await lockPostgresPrivacyObservationFence(tx, agentId);
        const [schedule] = await tx
          .select()
          .from(schedules)
          .where(auditSchedule(agentId))
          .for('share');
        if (!sameWeeklyAuditAuthority(weeklyAuditAuthority(schedule, agentId), authority))
          return [];
        const rows = await tx
          .select({ evidence: weeklySignalEvidence.evidence })
          .from(weeklySignalEvidence)
          .where(
            and(
              eq(weeklySignalEvidence.agentId, agentId),
              eq(weeklySignalEvidence.grantRevision, authority.grant.revision),
              gte(weeklySignalEvidence.observedAt, from),
              lte(weeklySignalEvidence.observedAt, until),
              gt(weeklySignalEvidence.expiresAt, now),
            ),
          )
          .limit(1701);
        return rows.length > 1700 ? [] : rows.map((row) => row.evidence as WeeklySignalEvidence);
      });
    },
    async prune(now) {
      const expired = db
        .select({ id: weeklySignalEvidence.id })
        .from(weeklySignalEvidence)
        .where(lte(weeklySignalEvidence.expiresAt, now))
        .limit(500);
      return (
        await db
          .delete(weeklySignalEvidence)
          .where(inArray(weeklySignalEvidence.id, expired))
          .returning({ id: weeklySignalEvidence.id })
      ).length;
    },
  };
}
