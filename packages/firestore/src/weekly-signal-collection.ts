import { randomUUID } from 'node:crypto';
import {
  collectorScheduleTemplate,
  type Records,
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
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';

function scheduleId(agentId: string, name: string) {
  const hash = weeklyAuditHash(agentId, name);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function createFirestoreWeeklySignalCollection(
  store: InstallationStore,
): WeeklySignalCollectionRepository {
  const query = (agentId: string, name: string = WEEKLY_SIGNAL_AUDIT.name) =>
    store
      .collection('schedules')
      .where('agentId', '==', agentId)
      .where('name', '==', name)
      .limit(2);
  const authorityFor = (docs: { id: string; data(): unknown }[], agentId: string) => {
    if (docs.length !== 1 || !docs[0]) return null;
    const row = decodeRecord<Records['schedules']>(docs[0].data());
    return row.id && documentKey(row.id) === docs[0].id ? weeklyAuditAuthority(row, agentId) : null;
  };
  const ledger = store.collection('weeklySignalEvidence');
  return {
    async current(agentId) {
      return authorityFor((await query(agentId).get()).docs, agentId);
    },
    async revision(agentId) {
      const { docs } = await query(agentId).get();
      return weeklyAuditManagementRevision(
        docs[0] ? decodeRecord<Records['schedules']>(docs[0].data()) : undefined,
      );
    },
    change(agentId, expectedRevision, grant, now) {
      return store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
        const [audit, collector] = await Promise.all([
          tx.get(query(agentId)),
          tx.get(query(agentId, WEEKLY_SIGNAL_COLLECTOR.name)),
        ]);
        if (
          audit.size > 1 ||
          collector.size > 1 ||
          weeklyAuditManagementRevision(
            audit.docs[0] ? decodeRecord<Records['schedules']>(audit.docs[0].data()) : undefined,
          ) !== expectedRevision
        )
          return false;
        if (!grant && audit.empty) return true;
        for (const [rows, definition, taskTemplate] of [
          [
            audit,
            WEEKLY_SIGNAL_AUDIT,
            weeklyScheduleTemplate(grant, grant?.revision ?? randomUUID()),
          ],
          [collector, WEEKLY_SIGNAL_COLLECTOR, collectorScheduleTemplate(grant)],
        ] as const) {
          const doc = rows.docs[0];
          const patch = {
            cron: definition.cron,
            taskTemplate,
            enabled: Boolean(grant),
            nextRunAt: null,
            updatedAt: now,
          };
          if (doc) tx.update(doc.ref, encodeRecord(patch));
          else {
            const id = scheduleId(agentId, definition.name);
            tx.create(
              store.doc('schedules', id),
              encodeRecord({
                id,
                agentId,
                name: definition.name,
                ...patch,
                createdAt: now,
                lastRunAt: null,
                seedTemplateKey: null,
                seedTemplateRevision: null,
                seedDefinition: null,
                seedReviewRequired: false,
              }),
            );
          }
        }
        return true;
      });
    },
    append(lease, authority, id, evidence, now) {
      return store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, lease.agentId);
        const evidenceId = weeklyAuditHash(lease.agentId, authority.grant.revision, id);
        const ref = store.doc('weeklySignalEvidence', evidenceId);
        const [schedule, task, prior] = await tx.getAll(
          store.doc('schedules', authority.scheduleId),
          store.doc('tasks', lease.taskId),
          ref,
        );
        if (
          !schedule?.exists ||
          !sameWeeklyAuditAuthority(authorityFor([schedule], lease.agentId), authority) ||
          prior?.exists
        )
          return false;
        const row = decodeRecord<Records['tasks'] | undefined>(task?.data());
        if (
          row?.agentId !== lease.agentId ||
          row.status !== 'running' ||
          row.leaseToken !== lease.leaseToken ||
          !row.lockedUntil ||
          row.lockedUntil <= store.now()
        )
          return false;
        tx.create(
          ref,
          encodeRecord({
            id: evidenceId,
            agentId: lease.agentId,
            grantRevision: authority.grant.revision,
            observedAt: new Date(evidence.at),
            expiresAt: new Date(now.getTime() + WEEKLY_SIGNAL_RETENTION_MS),
            evidence,
          }),
        );
        return true;
      });
    },
    read(agentId, authority, from, until, now) {
      return store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
        const current = await tx.get(store.doc('schedules', authority.scheduleId));
        if (
          !current.exists ||
          !sameWeeklyAuditAuthority(authorityFor([current], agentId), authority)
        )
          return [];
        const snapshot = await tx.get(
          ledger
            .where('agentId', '==', agentId)
            .where('grantRevision', '==', authority.grant.revision)
            .where('observedAt', '>=', from)
            .where('observedAt', '<=', until)
            .limit(1701),
        );
        if (snapshot.size > 1700) return [];
        return snapshot.docs.flatMap((doc) => {
          const row = decodeRecord<{ expiresAt: Date; evidence: WeeklySignalEvidence }>(doc.data());
          return row.expiresAt > now ? [row.evidence] : [];
        });
      });
    },
    async prune(now) {
      const expired = await ledger.where('expiresAt', '<=', now).limit(250).get();
      if (!expired.size) return 0;
      const batch = store.db.batch();
      for (const doc of expired.docs) batch.delete(doc.ref);
      await batch.commit();
      return expired.size;
    },
  };
}
