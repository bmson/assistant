import {
  DAILY_BRIEFING,
  deliveryDayKey,
  type OwnerSchoolAuditFact,
  parseSignal,
  type Records,
  SCHOOL_DEADLINE_DAY_LIMIT,
  type SchoolDeadlineSignal,
  sameWeeklyAuditAuthority,
  schoolDeadlineDay,
  WEEKLY_SIGNAL_SLOT_MS,
  type WeeklyAuditAuthority,
  type WeeklyAuditLease,
  weeklyAuditAuthority,
  weeklyAuditHash,
  weeklyCollectorDefinition,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, documentKey, type InstallationStore } from './store.js';
import { createFirestoreWeeklySignalCollection } from './weekly-signal-collection.js';

/** Capture the typed owner source before the D−2 morning. This proves source
 * observation only. Producer eligibility and outcomes require separate receipts. */
export async function observeOwnerSchoolAuditSource(
  store: InstallationStore,
  lease: WeeklyAuditLease,
  authority: WeeklyAuditAuthority,
) {
  const { agentId, taskId, leaseToken } = lease;
  if (authority.grant.family !== 'school') return false;
  const now = store.now();
  const collection = createFirestoreWeeklySignalCollection(store, 'school');
  const observed = await store.db.runTransaction(async (tx) => {
    await assertPrivacyErasureInactiveInTransaction(tx, store, agentId);
    const [schedule, task, owner] = await tx.getAll(
      store.doc('schedules', authority.scheduleId),
      store.doc('tasks', taskId),
      store.doc('agents', agentId),
    );
    if (!schedule || !task || !owner) return null;
    const active = weeklyAuditAuthority(decodeRecord(schedule.data()), agentId);
    const row = decodeRecord<Records['tasks'] | undefined>(task.data());
    const trigger = row?.trigger as
      | {
          source?: string;
          payload?: {
            schedule?: string;
            scheduleId?: string;
            occurrenceId?: string;
            weeklyAuditGrantRevision?: string;
          };
        }
      | undefined;
    const slot = trigger?.payload;
    const collector = weeklyCollectorDefinition('school');
    const prefix = `schedule:${slot?.scheduleId}:`;
    const slotAt = slot?.occurrenceId?.slice(prefix.length) ?? '';
    const slotMs = Date.parse(slotAt);
    if (
      !sameWeeklyAuditAuthority(active, authority) ||
      row?.id !== taskId ||
      row.agentId !== agentId ||
      row.status !== 'running' ||
      row.type !== 'scheduled' ||
      row.trust !== 'assistant' ||
      row.leaseToken !== leaseToken ||
      !row.lockedUntil ||
      row.lockedUntil <= now ||
      trigger?.source !== 'schedule' ||
      slot?.schedule !== collector.name ||
      slot?.weeklyAuditGrantRevision !== authority.grant.revision ||
      !slot?.scheduleId ||
      slot.occurrenceId !== row.externalEventId ||
      !slot.occurrenceId?.startsWith(prefix) ||
      !Number.isFinite(slotMs) ||
      slotMs > +now ||
      +now - slotMs >= WEEKLY_SIGNAL_SLOT_MS ||
      slotMs < Date.parse(authority.grant.enrolledAt) ||
      owner.get('id') !== agentId ||
      owner.get('timezone') !== authority.grant.timeZone
    )
      return null;
    const issuer = owner.get('email');
    if (typeof issuer !== 'string' || !authority.grant.briefingScheduleId) return null;
    const [collectorRow, briefing] = await tx.getAll(
      store.doc('schedules', slot.scheduleId),
      store.doc('schedules', authority.grant.briefingScheduleId),
    );
    if (
      collectorRow?.get('id') !== slot.scheduleId ||
      collectorRow.get('agentId') !== agentId ||
      collectorRow.get('name') !== collector.name ||
      collectorRow.get('cron') !== collector.cron ||
      collectorRow.get('enabled') !== true ||
      collectorRow.get('taskTemplate.job') !== collector.job ||
      collectorRow.get('taskTemplate.weeklyAuditGrantRevision') !== authority.grant.revision ||
      briefing?.get('id') !== authority.grant.briefingScheduleId ||
      briefing.get('agentId') !== agentId ||
      briefing.get('name') !== DAILY_BRIEFING ||
      briefing.get('taskTemplate.job') !== 'briefing.compose'
    )
      return null;

    const cutoffDate = schoolDeadlineDay(authority.grant.timeZone, now, 3);
    const facts = await readOwnerSchoolAuditFacts(store, tx, agentId, issuer, cutoffDate, now);
    return facts.length ? { slot: slot.occurrenceId, slotMs, cutoffDate, facts } : null;
  });
  const receivedAt = store.now();
  if (
    !observed ||
    +receivedAt - observed.slotMs >= WEEKLY_SIGNAL_SLOT_MS ||
    schoolDeadlineDay(authority.grant.timeZone, receivedAt, 3) !== observed.cutoffDate
  )
    return false;
  // Recheck the grant and lease at the existing ledger's atomic append fence.
  return collection.append(
    lease,
    authority,
    observed.slot,
    {
      kind: 'owner-school-source',
      at: +receivedAt,
      cutoffDate: observed.cutoffDate,
      facts: observed.facts,
    },
    receivedAt,
  );
}

export function ownerSchoolAuditFact(
  agentId: string,
  source: Pick<SchoolDeadlineSignal, 'id' | 'formIdentity' | 'validFrom'>,
  messageId: string,
  cutoffDate: string,
): OwnerSchoolAuditFact {
  return {
    key: weeklyAuditHash(agentId, source.formIdentity, cutoffDate),
    revision: weeklyAuditHash(source.id, messageId, source.validFrom),
    sourceRef: weeklyAuditHash(agentId, messageId),
  };
}

export async function readOwnerSchoolAuditFacts(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  issuer: string,
  cutoffDate: string,
  now: Date,
) {
  // Read only the installation's admitted date projection. No provider or
  // general mail read is needed for an independent source observation.
  const rows = await tx.get(
    store
      .collection('signals')
      .where('agentId', '==', agentId)
      .where('kind', '==', 'school-form-deadline')
      .where('at', '==', deliveryDayKey(cutoffDate))
      .orderBy('at')
      .limit(SCHOOL_DEADLINE_DAY_LIMIT + 1),
  );
  if (rows.size > SCHOOL_DEADLINE_DAY_LIMIT) return [];
  const candidates = rows.docs.flatMap((doc) => {
    const source = parseSignal(decodeRecord(doc.data()));
    return source.kind === 'school-form-deadline' &&
      source.agentId === agentId &&
      documentKey(source.id) === doc.id &&
      source.authority === 'owner' &&
      source.issuer === issuer.toLowerCase() &&
      source.status === 'active' &&
      source.validTo === null &&
      source.supersededBy === null &&
      source.validFrom <= now.toISOString() &&
      source.cutoffDate === cutoffDate
      ? [source]
      : [];
  });
  const facts = [];
  for (const source of candidates) {
    const messageId = source.sourceRefs[0].id;
    const [message] = await tx.getAll(store.doc('messages', messageId), {
      fieldMask: ['id', 'conversationId', 'origin', 'role', 'channelMessageId', 'hiddenAt'],
    });
    const conversationId = message?.get('conversationId');
    if (
      message?.get('id') !== messageId ||
      message.get('role') !== 'user' ||
      message.get('origin') !== 'owner' ||
      message.get('hiddenAt') ||
      message.get('channelMessageId') !== `gmail:${source.providerMessageId}` ||
      typeof conversationId !== 'string'
    )
      continue;
    const [conversation] = await tx.getAll(store.doc('conversations', conversationId), {
      fieldMask: ['id', 'agentId'],
    });
    if (conversation?.get('id') !== conversationId || conversation.get('agentId') !== agentId)
      continue;
    facts.push(ownerSchoolAuditFact(agentId, source, messageId, cutoffDate));
  }
  return facts;
}
