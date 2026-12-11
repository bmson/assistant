import { randomUUID } from 'node:crypto';
import {
  boundedWeeklyCommitmentFacts,
  collectorScheduleTemplate,
  sameWeeklyAuditAuthority,
  WEEKLY_SIGNAL_RETENTION_MS,
  type WeeklyAuditFamily,
  type WeeklySignalCollectionRepository,
  type WeeklySignalEvidence,
  weeklyAuditAuthority,
  weeklyAuditDefinition,
  weeklyAuditHash,
  weeklyAuditManagementRevision,
  weeklyCollectorDefinition,
  weeklyScheduleTemplate,
} from '@assistant/persistence';
import { and, asc, eq, gt, gte, inArray, lte } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import { commitments, schedules, tasks, weeklySignalEvidence } from './schema.js';

export function createPostgresWeeklySignalCollection(
  db: Db,
  family?: WeeklyAuditFamily,
): WeeklySignalCollectionRepository {
  const auditDefinition = weeklyAuditDefinition(family);
  const collectorDefinition = weeklyCollectorDefinition(family);
  const auditSchedule = (agentId: string) =>
    and(eq(schedules.agentId, agentId), eq(schedules.name, auditDefinition.name));
  return {
    readCommitments(lease, authority, from, until) {
      const { agentId } = lease;
      return db.transaction(async (tx) => {
        await lockPostgresPrivacyObservationFence(tx, agentId);
        const [schedule] = await tx
          .select()
          .from(schedules)
          .where(auditSchedule(agentId))
          .for('share');
        if (
          authority.grant.family !== 'commitment' ||
          !sameWeeklyAuditAuthority(weeklyAuditAuthority(schedule, agentId), authority)
        )
          return { complete: false, facts: [] };
        const [task] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, lease.taskId), eq(tasks.agentId, agentId)))
          .for('share');
        if (
          task?.status !== 'running' ||
          task.leaseToken !== lease.leaseToken ||
          !task.lockedUntil ||
          task.lockedUntil <= new Date()
        )
          return { complete: false, facts: [] };
        const rows = await tx
          .select({
            id: commitments.id,
            dueAt: commitments.dueAt,
            status: commitments.status,
            resolvedAt: commitments.resolvedAt,
            snoozedUntil: commitments.snoozedUntil,
          })
          .from(commitments)
          .where(
            and(
              eq(commitments.agentId, agentId),
              inArray(commitments.status, ['open', 'stale', 'snoozed']),
              gte(commitments.dueAt, from),
              lte(commitments.dueAt, until),
            ),
          )
          .orderBy(asc(commitments.dueAt), asc(commitments.id))
          .limit(31);
        return boundedWeeklyCommitmentFacts(rows);
      });
    },
    async current(agentId) {
      const [schedule] = await db.select().from(schedules).where(auditSchedule(agentId));
      return weeklyAuditAuthority(schedule, agentId);
    },
    async revision(agentId) {
      const [schedule] = await db.select().from(schedules).where(auditSchedule(agentId));
      return weeklyAuditManagementRevision(schedule);
    },
    async change(agentId, expectedRevision, grant, now) {
      if (grant && weeklyAuditDefinition(grant.family).name !== auditDefinition.name) return false;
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
            auditDefinition.name,
            auditDefinition.cron,
            weeklyScheduleTemplate(grant, grant?.revision ?? randomUUID()),
          ],
          [collectorDefinition.name, collectorDefinition.cron, collectorScheduleTemplate(grant)],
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
        const oldGrant = weeklyAuditAuthority(current, agentId);
        if (oldGrant) {
          await tx
            .delete(weeklySignalEvidence)
            .where(
              and(
                eq(weeklySignalEvidence.agentId, agentId),
                eq(weeklySignalEvidence.grantRevision, oldGrant.grant.revision),
              ),
            );
        }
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
          .limit(family === 'commitment' ? 2201 : 1701);
        return rows.length > (family === 'commitment' ? 2200 : 1700)
          ? []
          : rows.map((row) => row.evidence as WeeklySignalEvidence);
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
