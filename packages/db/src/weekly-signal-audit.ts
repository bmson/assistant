import {
  reportMatchesWeeklyAuthority,
  sameWeeklyAuditAuthority,
  WEEKLY_SIGNAL_AUDIT,
  type WeeklySignalAuditRepository,
  weeklyAuditAuthority,
  weeklyAuditNoticeMatches,
  weeklyAuditReport,
} from '@assistant/persistence';
import { and, desc, eq, inArray, like } from 'drizzle-orm';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import {
  conversations,
  improvementProposals,
  messages,
  proactiveMoments,
  schedules,
  tasks,
} from './schema.js';

export function createPostgresWeeklySignalAudit(db: Db): WeeklySignalAuditRepository {
  return {
    async authority(agentId, scheduleId) {
      const [row] = await db
        .select()
        .from(schedules)
        .where(and(eq(schedules.id, scheduleId), eq(schedules.agentId, agentId)));
      return weeklyAuditAuthority(row, agentId);
    },

    async receipts(agentId, links) {
      if (!links.length) return [];
      const moments = await db
        .select({
          id: proactiveMoments.id,
          key: proactiveMoments.momentKey,
          deliveredAt: proactiveMoments.deliveredAt,
        })
        .from(proactiveMoments)
        .where(
          and(
            eq(proactiveMoments.agentId, agentId),
            eq(proactiveMoments.kind, 'event-lead'),
            inArray(
              proactiveMoments.id,
              links.map((link) => link.momentId),
            ),
          ),
        );
      const notices = await db
        .select({
          id: messages.id,
          parts: messages.parts,
          createdAt: messages.createdAt,
        })
        .from(messages)
        .innerJoin(conversations, eq(messages.conversationId, conversations.id))
        .where(
          and(
            eq(conversations.agentId, agentId),
            eq(conversations.channel, 'chat'),
            eq(messages.role, 'assistant'),
            eq(messages.origin, 'assistant'),
            inArray(
              messages.id,
              links.map((link) => link.messageId),
            ),
          ),
        );
      const byMoment = new Map(moments.map((moment) => [moment.id, moment]));
      const byNotice = new Map(notices.map((notice) => [notice.id, notice]));
      return links.flatMap((link) => {
        const moment = byMoment.get(link.momentId);
        const notice = byNotice.get(link.messageId);
        return moment &&
          notice &&
          moment.deliveredAt.getTime() === notice.createdAt.getTime() &&
          weeklyAuditNoticeMatches(notice.parts, moment.key)
          ? [{ ...link, key: moment.key, deliveredAt: moment.deliveredAt }]
          : [];
      });
    },

    file(lease, authority, report) {
      return db.transaction(async (tx) => {
        await lockPostgresPrivacyObservationFence(tx, lease.agentId);
        const [schedule] = await tx
          .select()
          .from(schedules)
          .where(and(eq(schedules.id, authority.scheduleId), eq(schedules.agentId, lease.agentId)))
          .for('update');
        if (
          !sameWeeklyAuditAuthority(weeklyAuditAuthority(schedule, lease.agentId), authority) ||
          !reportMatchesWeeklyAuthority(report, lease.agentId, authority)
        )
          return false;
        const [task] = await tx
          .select({
            token: tasks.leaseToken,
            until: tasks.lockedUntil,
            status: tasks.status,
          })
          .from(tasks)
          .where(and(eq(tasks.id, lease.taskId), eq(tasks.agentId, lease.agentId)))
          .for('update');
        if (
          task?.status !== 'running' ||
          task.token !== lease.leaseToken ||
          !task.until ||
          task.until <= new Date()
        )
          return false;
        const inserted = await tx
          .insert(improvementProposals)
          .values({
            agentId: lease.agentId,
            kind: 'note',
            title: WEEKLY_SIGNAL_AUDIT.titlePrefix + report.startDate,
            change: { weeklyMissedSignalAudit: report },
            evidenceIds: [],
          })
          .onConflictDoNothing()
          .returning({ id: improvementProposals.id });
        return inserted.length === 1;
      });
    },

    listReports(agentId, accountKey) {
      return db.transaction(async (tx) => {
        await lockPostgresPrivacyObservationFence(tx, agentId);
        const [schedule] = await tx
          .select()
          .from(schedules)
          .where(and(eq(schedules.agentId, agentId), eq(schedules.name, WEEKLY_SIGNAL_AUDIT.name)))
          .for('share');
        const authority = weeklyAuditAuthority(schedule, agentId);
        if (
          !authority ||
          (accountKey !== undefined &&
            authority.grant.pulseScheduleId &&
            authority.grant.accountId !== accountKey)
        )
          return [];
        const rows = await tx
          .select({ change: improvementProposals.change })
          .from(improvementProposals)
          .where(
            and(
              eq(improvementProposals.agentId, agentId),
              eq(improvementProposals.kind, 'note'),
              eq(improvementProposals.status, 'open'),
              like(improvementProposals.title, `${WEEKLY_SIGNAL_AUDIT.titlePrefix}%`),
            ),
          )
          .orderBy(desc(improvementProposals.title))
          .limit(54);
        return rows.flatMap(({ change }) => {
          const report = weeklyAuditReport(change);
          return report && reportMatchesWeeklyAuthority(report, agentId, authority) ? [report] : [];
        });
      });
    },
  };
}
