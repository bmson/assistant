import {
  DAILY_BRIEFING,
  deliveryMorning,
  isWeeklyAuditProposal,
  type Records,
  reportMatchesWeeklyAuthority,
  sameWeeklyAuditAuthority,
  scheduledBriefingIdentity,
  type WeeklySignalAuditRepository,
  weeklyAuditAuthority,
  weeklyAuditDefinition,
  weeklyAuditHash,
  weeklyAuditNoticeMatches,
  weeklyAuditReport,
  weeklyBriefingCommitmentKeys,
} from '@assistant/persistence';
import { readFirestoreSavedBriefing } from './briefing-watchdog.js';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { firestoreRenewalAuditAllowed } from './renewal-audit-authority.js';
import { FirestoreScheduleRepository } from './schedules.js';
import {
  decodeRecord,
  documentKey,
  encodeRecord,
  type InstallationStore,
  proactiveMomentDocumentId,
} from './store.js';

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

    async commitmentBriefingReceipts(agentId, from, until) {
      const schedule = await new FirestoreScheduleRepository(store).getByName(
        agentId,
        DAILY_BRIEFING,
      );
      if (!schedule) return [];
      const prefix = `schedule:${schedule.id}:`;
      const rows = await store
        .collection('tasks')
        .where('externalEventId', '>=', prefix + new Date(+from - 86_400_000).toISOString())
        .where('externalEventId', '<', prefix + until.toISOString())
        .limit(32)
        .get();
      if (rows.size === 32) return [];
      const saved = await Promise.all(
        rows.docs.flatMap((row) => {
          const task = decodeRecord<Records['tasks']>(row.data());
          return task.agentId === agentId && scheduledBriefingIdentity(task)
            ? [readFirestoreSavedBriefing(store, agentId, task.id)]
            : [];
        }),
      );
      const candidates = await Promise.all(
        saved
          .flatMap((receipt) =>
            receipt && receipt.createdAt >= from && receipt.createdAt < until ? [receipt] : [],
          )
          .map(async (receipt) => {
            const notice = await store.doc('messages', receipt.messageId).get();
            return notice.get('hiddenAt')
              ? []
              : weeklyBriefingCommitmentKeys(decodeRecord(notice.get('parts'))).map((key) => ({
                  key,
                  at: receipt.createdAt,
                }));
          }),
      );
      const facts = candidates.flat();
      const refs = [
        ...new Map(
          facts.map(({ key }) => [
            key,
            store.doc('proactiveMoments', proactiveMomentDocumentId(agentId, key)),
          ]),
        ).values(),
      ];
      if (!refs.length) return [];
      const byPath = new Map(
        (await store.db.getAll(...refs)).map((moment) => [moment.ref.path, moment]),
      );
      return facts.flatMap(({ key, at }) => {
        const moment = byPath.get(
          store.doc('proactiveMoments', proactiveMomentDocumentId(agentId, key)).path,
        );
        const deliveredAt = moment?.get('deliveredAt')?.toDate();
        return moment?.get('agentId') === agentId &&
          moment.get('momentKey') === key &&
          moment.get('kind') === 'commitment-due' &&
          moment.get('summary') === 'Commitment due today' &&
          deliveredAt &&
          +deliveredAt === +at
          ? [{ digest: weeklyAuditHash(key), at }]
          : [];
      });
    },

    async shipmentReceipt(agentId, taskId, ingestId, day, zone) {
      const source = await store.doc('emailIngest', ingestId).get();
      if (
        !source.exists ||
        source.get('agentId') !== agentId ||
        typeof source.get('channelMessageId') !== 'string'
      )
        return 'unknown';
      const key = `delivery-today:${source.get('channelMessageId')}`;
      const id = proactiveMomentDocumentId(agentId, key);
      const [moment, saved] = await Promise.all([
        store.doc('proactiveMoments', id).get(),
        readFirestoreSavedBriefing(store, agentId, taskId),
      ]);
      const notice = saved ? await store.doc('messages', saved.messageId).get() : undefined;
      if (saved && (!notice?.exists || notice.get('hiddenAt'))) return 'unknown';
      const hasCard = weeklyAuditNoticeMatches(decodeRecord(notice?.get('parts')), key, 'shipment');
      if (!moment.exists && !hasCard) return 'absent';
      const deliveredAt = moment.get('deliveredAt')?.toDate();
      const createdAt = notice?.get('createdAt')?.toDate();
      return moment.get('agentId') === agentId &&
        moment.get('kind') === 'delivery-today' &&
        moment.get('momentKey') === key &&
        hasCard &&
        deliveredAt &&
        createdAt &&
        deliveryMorning(deliveredAt, zone)?.date === day &&
        deliveryMorning(createdAt, zone)?.date === day
        ? 'delivered'
        : 'unknown';
    },

    async receipts(agentId, links, family) {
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
            moment.kind !== (family === 'commitment' ? 'commitment-due' : 'event-lead') ||
            notice.id !== link.messageId ||
            notice.role !== 'assistant' ||
            notice.origin !== 'assistant' ||
            moment.deliveredAt.getTime() !== notice.createdAt.getTime() ||
            !weeklyAuditNoticeMatches(notice.parts, moment.momentKey, family)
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
        if (
          report.family === 'renewal' &&
          !(await firestoreRenewalAuditAllowed(store, tx, lease.agentId, authority.grant))
        )
          return false;
        const title = weeklyAuditDefinition(report.family).titlePrefix + report.startDate;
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
        const hash = weeklyAuditHash(
          'weekly-audit-report',
          lease.agentId,
          report.startDate,
          ...(report.family ? [report.family] : []),
        );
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

    listReports(agentId, accountKey, family) {
      return store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
        const schedules = await tx.get(
          store
            .collection('schedules')
            .where('agentId', '==', agentId)
            .where('name', '==', weeklyAuditDefinition(family).name)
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
            authority.grant.family !== 'commitment' &&
            authority.grant.pulseScheduleId &&
            authority.grant.accountId !== accountKey)
        )
          return [];
        if (
          family === 'renewal' &&
          !(await firestoreRenewalAuditAllowed(store, tx, agentId, authority.grant))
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
