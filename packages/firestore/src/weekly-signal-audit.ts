import {
  isWeeklyAuditProposal,
  type Records,
  reportMatchesWeeklyAuthority,
  sameWeeklyAuditAuthority,
  WEEKLY_SIGNAL_AUDIT,
  type WeeklySignalAuditRepository,
  weeklyAuditAuthority,
  weeklyAuditHash,
  weeklyAuditNoticeMatches,
  weeklyAuditReport,
} from '@assistant/persistence';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';

export function createFirestoreWeeklySignalAudit(
  store: InstallationStore,
): WeeklySignalAuditRepository {
  return {
    async authority(agentId, scheduleId) {
      const row = await store.doc('schedules', scheduleId).get();
      return row.get('id') === scheduleId
        ? weeklyAuditAuthority(decodeRecord<Records['schedules']>(row.data()), agentId)
        : null;
    },

    async receipts(agentId, links) {
      if (!links.length) return [];
      const refs = new Map(
        links
          .flatMap((link) => [
            store.doc('proactiveMoments', link.momentId),
            store.doc('messages', link.messageId),
          ])
          .map((ref) => [ref.path, ref]),
      );
      const rows = await store.db.getAll(...refs.values());
      const byPath = new Map(rows.map((row) => [row.ref.path, row]));
      const results = await Promise.all(
        links.map(async (link) => {
          const momentRow = byPath.get(store.doc('proactiveMoments', link.momentId).path);
          const noticeRow = byPath.get(store.doc('messages', link.messageId).path);
          if (!momentRow?.exists || !noticeRow?.exists) return null;
          const moment = decodeRecord<Records['proactiveMoments']>(momentRow.data());
          const notice = decodeRecord<Records['messages']>(noticeRow.data());
          if (
            moment.id !== link.momentId ||
            moment.agentId !== agentId ||
            moment.kind !== 'event-lead' ||
            notice.id !== link.messageId ||
            notice.role !== 'assistant' ||
            notice.origin !== 'assistant' ||
            moment.deliveredAt.getTime() !== notice.createdAt.getTime() ||
            !weeklyAuditNoticeMatches(notice.parts, moment.momentKey)
          )
            return null;
          const conversation = await store.doc('conversations', notice.conversationId).get();
          if (conversation.get('agentId') !== agentId || conversation.get('channel') !== 'chat')
            return null;
          return { ...link, key: moment.momentKey, deliveredAt: moment.deliveredAt };
        }),
      );
      return results.filter((result) => result !== null);
    },

    file(lease, authority, report) {
      return store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, lease.agentId);
        const [schedule, task] = await tx.getAll(
          store.doc('schedules', authority.scheduleId),
          store.doc('tasks', lease.taskId),
        );
        if (
          !schedule?.exists ||
          schedule.get('id') !== authority.scheduleId ||
          !sameWeeklyAuditAuthority(
            weeklyAuditAuthority(
              decodeRecord<Records['schedules']>(schedule.data()),
              lease.agentId,
            ),
            authority,
          ) ||
          !reportMatchesWeeklyAuthority(report, lease.agentId, authority)
        )
          return false;
        if (
          !task?.exists ||
          task.get('agentId') !== lease.agentId ||
          task.get('status') !== 'running' ||
          task.get('leaseToken') !== lease.leaseToken ||
          !(task.get('lockedUntil')?.toMillis() > store.now().getTime())
        )
          return false;
        const title = WEEKLY_SIGNAL_AUDIT.titlePrefix + report.startDate;
        const existing = await tx.get(
          store
            .collection('improvementProposals')
            .where('agentId', '==', lease.agentId)
            .where('kind', '==', 'note')
            .where('title', '==', title)
            .limit(1),
        );
        if (!existing.empty) return false;
        const now = store.now();
        const hash = weeklyAuditHash('weekly-audit-report', lease.agentId, report.startDate);
        const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
        const row: Records['improvementProposals'] = {
          id,
          agentId: lease.agentId,
          kind: 'note',
          title,
          status: 'open',
          rationale: '',
          change: { weeklyMissedSignalAudit: report },
          evidenceIds: [],
          createdAt: now,
          updatedAt: now,
        };
        tx.create(store.doc('improvementProposals', id), encodeRecord(row));
        return true;
      });
    },

    listReports(agentId, accountKey) {
      return store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
        const schedules = await tx.get(
          store
            .collection('schedules')
            .where('agentId', '==', agentId)
            .where('name', '==', WEEKLY_SIGNAL_AUDIT.name)
            .limit(2),
        );
        const schedule = schedules.docs[0];
        const scheduleId = schedule?.get('id');
        if (
          schedules.size !== 1 ||
          !schedule ||
          typeof scheduleId !== 'string' ||
          documentKey(scheduleId) !== schedule.id
        )
          return [];
        const authority = weeklyAuditAuthority(
          decodeRecord<Records['schedules']>(schedule.data()),
          agentId,
        );
        if (
          !authority ||
          (accountKey !== undefined &&
            authority.grant.pulseScheduleId &&
            authority.grant.accountId !== accountKey)
        )
          return [];
        const reports = await tx.get(
          store
            .collection('improvementProposals')
            .where('agentId', '==', agentId)
            .where('status', '==', 'open')
            .select('kind', 'title', 'change')
            .limit(2_001),
        );
        if (reports.size > 2_000)
          throw new Error('Weekly audit read exceeds the owner proposal limit');
        return reports.docs
          .flatMap((row) => {
            if (!isWeeklyAuditProposal({ kind: row.get('kind'), title: row.get('title') }))
              return [];
            const report = weeklyAuditReport(decodeRecord(row.get('change')));
            return report && reportMatchesWeeklyAuthority(report, agentId, authority)
              ? [report]
              : [];
          })
          .sort((a, b) => b.startDate.localeCompare(a.startDate))
          .slice(0, 54);
      });
    },
  };
}
