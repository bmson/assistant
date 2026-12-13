import { randomUUID } from 'node:crypto';
import {
  boundedWeeklyCommitmentFacts,
  collectorScheduleTemplate,
  type Records,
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
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { firestoreRenewalAuditAllowed } from './renewal-audit-authority.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';

function scheduleId(agentId: string, name: string) {
  const hash = weeklyAuditHash(agentId, name);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function createFirestoreWeeklySignalCollection(
  store: InstallationStore,
  family?: WeeklyAuditFamily,
): WeeklySignalCollectionRepository {
  const auditDefinition = weeklyAuditDefinition(family);
  const collectorDefinition = weeklyCollectorDefinition(family);
  const query = (agentId: string, name: string = auditDefinition.name) =>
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
  // Resolved on use, so composing the runtime touches no collection.
  const ledger = () => store.collection('weeklySignalEvidence');
  return {
    readCommitments(lease, authority, from, until) {
      const { agentId } = lease;
      return store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
        const [schedule, task] = await tx.getAll(
          store.doc('schedules', authority.scheduleId),
          store.doc('tasks', lease.taskId),
        );
        if (
          authority.grant.family !== 'commitment' ||
          !schedule?.exists ||
          !sameWeeklyAuditAuthority(authorityFor([schedule], agentId), authority) ||
          task?.get('agentId') !== agentId ||
          task.get('status') !== 'running' ||
          task.get('leaseToken') !== lease.leaseToken ||
          !(task.get('lockedUntil')?.toMillis() > store.now().getTime())
        )
          return { complete: false, facts: [] };
        const snapshot = await tx.get(
          store
            .collection('commitments')
            .where('agentId', '==', agentId)
            .where('status', 'in', ['open', 'stale', 'snoozed'])
            .where('dueAt', '>=', from)
            .where('dueAt', '<=', until)
            .orderBy('dueAt')
            .orderBy('id')
            .select('id', 'agentId', 'dueAt', 'status', 'resolvedAt', 'snoozedUntil')
            .limit(31),
        );
        const rows = snapshot.docs.map((doc) => {
          const row = decodeRecord<Records['commitments']>(doc.data());
          if (
            typeof row.id !== 'string' ||
            documentKey(row.id) !== doc.id ||
            row.agentId !== agentId
          )
            throw new Error('Commitment audit source identity mismatch');
          return row;
        });
        return boundedWeeklyCommitmentFacts(rows);
      });
    },
    async current(agentId) {
      return authorityFor((await query(agentId).get()).docs, agentId);
    },
    async revision(agentId) {
      const { docs } = await query(agentId).get();
      return weeklyAuditManagementRevision(
        docs[0] ? decodeRecord<Records['schedules']>(docs[0].data()) : undefined,
      );
    },
    async change(agentId, expectedRevision, grant, now) {
      if (grant && weeklyAuditDefinition(grant.family).name !== auditDefinition.name) return false;
      return store.db.runTransaction(async (tx) => {
        await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
        const [audit, collector] = await Promise.all([
          tx.get(query(agentId)),
          tx.get(query(agentId, collectorDefinition.name)),
        ]);
        if (
          audit.size > 1 ||
          collector.size > 1 ||
          weeklyAuditManagementRevision(
            audit.docs[0] ? decodeRecord<Records['schedules']>(audit.docs[0].data()) : undefined,
          ) !== expectedRevision
        )
          return false;
        if (
          grant?.family === 'renewal' &&
          !(await firestoreRenewalAuditAllowed(store, tx, agentId, grant))
        )
          return false;
        if (!grant && audit.empty) return true;
        for (const [rows, definition, taskTemplate] of [
          [audit, auditDefinition, weeklyScheduleTemplate(grant, grant?.revision ?? randomUUID())],
          [collector, collectorDefinition, collectorScheduleTemplate(grant)],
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
          !sameWeeklyAuditAuthority(authorityFor([current], agentId), authority) ||
          (family === 'renewal' &&
            !(await firestoreRenewalAuditAllowed(store, tx, agentId, authority.grant)))
        )
          return [];
        const snapshot = await tx.get(
          ledger()
            .where('agentId', '==', agentId)
            .where('grantRevision', '==', authority.grant.revision)
            .where('observedAt', '>=', from)
            .where('observedAt', '<=', until)
            .limit(family === 'commitment' ? 2201 : 1701),
        );
        if (snapshot.size > (family === 'commitment' ? 2200 : 1700)) return [];
        const evidence = snapshot.docs.flatMap((doc) => {
          const row = decodeRecord<{ expiresAt: Date; evidence: WeeklySignalEvidence }>(doc.data());
          return row.expiresAt > now ? [row.evidence] : [];
        });
        if (family !== 'renewal') return evidence;
        // An ordinary receipt without an exact audit revision cannot clear a miss as delivered,
        // but it rules out a definitive claim that publication failed.
        const refs = [
          ...new Set(
            evidence.flatMap((item) =>
              item.kind === 'renewal-lead-source' ? item.facts.map((fact) => fact.receiptRef) : [],
            ),
          ),
        ];
        if (refs.length > 150) return [];
        if (refs.length) {
          const receipts = await tx.getAll(
            ...refs.map((ref) => store.collection('maintenanceCursors').doc(ref)),
          );
          for (const receipt of receipts) {
            if (receipt.exists)
              evidence.push({
                kind: 'renewal-lead-unbound-receipt',
                at: +now,
                receiptRef: receipt.id,
              });
          }
        }
        return evidence;
      });
    },
    async prune(now) {
      const expired = await ledger().where('expiresAt', '<=', now).limit(250).get();
      if (!expired.size) return 0;
      const batch = store.db.batch();
      for (const doc of expired.docs) batch.delete(doc.ref);
      await batch.commit();
      return expired.size;
    },
  };
}
