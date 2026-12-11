import {
  deliveryMorning,
  reportMatchesWeeklyAuthority,
  sameWeeklyAuditAuthority,
  savedBriefingMatches,
  scheduledBriefingIdentity,
  type WeeklySignalAuditRepository,
  weeklyAuditAuthority,
  weeklyAuditDefinition,
  weeklyAuditHash,
  weeklyAuditNoticeMatches,
  weeklyAuditReport,
  weeklyBriefingCommitmentKeys,
} from '@assistant/persistence';
import { and, desc, eq, gte, inArray, isNull, like, lt, notLike } from 'drizzle-orm';
import { readPostgresSavedBriefing } from './briefing-watchdog.js';
import type { Db } from './client.js';
import { lockPostgresPrivacyObservationFence } from './privacy-erasure-repository.js';
import {
  conversations,
  emailIngest,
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

    async commitmentBriefingReceipts(agentId, from, until) {
      const rows = await db
        .select({ message: messages, task: tasks })
        .from(messages)
        .innerJoin(tasks, eq(messages.taskId, tasks.id))
        .innerJoin(conversations, eq(messages.conversationId, conversations.id))
        .where(
          and(
            eq(conversations.agentId, agentId),
            eq(tasks.agentId, agentId),
            like(messages.channelMessageId, 'briefing:%'),
            isNull(messages.hiddenAt),
            gte(messages.createdAt, from),
            lt(messages.createdAt, until),
          ),
        )
        .limit(32);
      if (rows.length === 32) return [];
      const candidates = rows.flatMap(({ message, task }) =>
        scheduledBriefingIdentity(task) && savedBriefingMatches(message, task.id)
          ? weeklyBriefingCommitmentKeys(message.parts).map((key) => ({
              key,
              at: message.createdAt,
            }))
          : [],
      );
      if (!candidates.length) return [];
      const moments = await db
        .select({ key: proactiveMoments.momentKey, at: proactiveMoments.deliveredAt })
        .from(proactiveMoments)
        .where(
          and(
            eq(proactiveMoments.agentId, agentId),
            eq(proactiveMoments.kind, 'commitment-due'),
            eq(proactiveMoments.summary, 'Commitment due today'),
            inArray(
              proactiveMoments.momentKey,
              candidates.map(({ key }) => key),
            ),
          ),
        );
      const byKey = new Map(moments.map(({ key, at }) => [key, at]));
      return candidates.flatMap(({ key, at }) => {
        const ledgerAt = byKey.get(key);
        return ledgerAt && +ledgerAt <= +at && +at - +ledgerAt < 60_000
          ? [{ digest: weeklyAuditHash(key), at }]
          : [];
      });
    },

    async shipmentReceipt(agentId, taskId, ingestId, day, zone) {
      const [source] = await db
        .select({ channelMessageId: emailIngest.channelMessageId })
        .from(emailIngest)
        .where(and(eq(emailIngest.agentId, agentId), eq(emailIngest.id, ingestId)));
      if (!source) return 'unknown';
      const key = `delivery-today:${source.channelMessageId}`;
      const [moment] = await db
        .select({ deliveredAt: proactiveMoments.deliveredAt })
        .from(proactiveMoments)
        .where(
          and(
            eq(proactiveMoments.agentId, agentId),
            eq(proactiveMoments.kind, 'delivery-today'),
            eq(proactiveMoments.momentKey, key),
          ),
        );
      const saved = await readPostgresSavedBriefing(db, agentId, taskId);
      const [message] = saved
        ? await db
            .select({ parts: messages.parts, at: messages.createdAt, hiddenAt: messages.hiddenAt })
            .from(messages)
            .where(eq(messages.id, saved.messageId))
        : [];
      if (saved && (!message || message.hiddenAt)) return 'unknown';
      const hasCard = weeklyAuditNoticeMatches(message?.parts, key, 'shipment');
      if (!moment && !hasCard) return 'absent';
      return moment &&
        hasCard &&
        message &&
        deliveryMorning(moment.deliveredAt, zone)?.date === day &&
        deliveryMorning(message.at, zone)?.date === day
        ? 'delivered'
        : 'unknown';
    },

    async receipts(agentId, links, family) {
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
            eq(proactiveMoments.kind, family === 'commitment' ? 'commitment-due' : 'event-lead'),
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
          weeklyAuditNoticeMatches(notice.parts, moment.key, family)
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
        const title = weeklyAuditDefinition(report.family).titlePrefix + report.startDate;
        const [prior] = await tx
          .select({ id: improvementProposals.id })
          .from(improvementProposals)
          .where(
            and(
              eq(improvementProposals.agentId, lease.agentId),
              eq(improvementProposals.kind, 'note'),
              eq(improvementProposals.title, title),
            ),
          )
          .limit(1);
        if (prior) return false;
        const inserted = await tx
          .insert(improvementProposals)
          .values({
            agentId: lease.agentId,
            kind: 'note',
            title,
            change: { weeklyMissedSignalAudit: report },
            evidenceIds: [],
          })
          .onConflictDoNothing()
          .returning({ id: improvementProposals.id });
        return inserted.length === 1;
      });
    },

    listReports(agentId, accountKey, family) {
      return db.transaction(async (tx) => {
        await lockPostgresPrivacyObservationFence(tx, agentId);
        const [schedule] = await tx
          .select()
          .from(schedules)
          .where(
            and(
              eq(schedules.agentId, agentId),
              eq(schedules.name, weeklyAuditDefinition(family).name),
            ),
          )
          .for('share');
        const authority = weeklyAuditAuthority(schedule, agentId);
        if (
          !authority ||
          (accountKey !== undefined &&
            authority.grant.family !== 'commitment' &&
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
              like(improvementProposals.title, `${weeklyAuditDefinition(family).titlePrefix}%`),
              ...(family
                ? []
                : [
                    notLike(
                      improvementProposals.title,
                      `${weeklyAuditDefinition('shipment').titlePrefix}%`,
                    ),
                    notLike(
                      improvementProposals.title,
                      `${weeklyAuditDefinition('commitment').titlePrefix}%`,
                    ),
                  ]),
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
