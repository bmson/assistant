import {
  DAILY_BRIEFING,
  type OwnerSchoolAuditFact,
  ownerLocalDay,
  type Records,
  schoolDeadlineDay,
  TOMORROW_CHECK_SCHEDULE,
  WEEKLY_OWNER_SCHOOL_AUDIT,
  WEEKLY_SIGNAL_RETENTION_MS,
  type WeeklySignalEvidence,
  weeklyAuditAuthority,
  weeklyAuditHash,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { readOwnerSchoolAuditFacts } from './owner-school-audit-source.js';
import { assertPrivacyErasureInactiveInTransaction } from './privacy-erasure.js';
import { decodeRecord, documentKey, encodeRecord, type InstallationStore } from './store.js';
import { createFirestoreWeeklySignalCollection } from './weekly-signal-collection.js';

type PhaseEvidence = Extract<WeeklySignalEvidence, { kind: 'owner-school-phase' }>;
export async function schoolAuditPhase(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  taskId: string,
  phase: PhaseEvidence['phase'],
  attempt: string,
) {
  const result = await tx.get(
    store
      .collection('schedules')
      .where('agentId', '==', agentId)
      .where('name', '==', WEEKLY_OWNER_SCHOOL_AUDIT.name)
      .limit(2),
  );
  const [grantRow] = result.docs;
  if (result.size !== 1 || !grantRow) return null;
  const authority = weeklyAuditAuthority(decodeRecord(grantRow.data()), agentId);
  if (authority?.grant.family !== 'school' || documentKey(authority.scheduleId) !== grantRow.id)
    return null;
  const { grant } = authority;
  const scheduleId = phase === 'morning' ? grant.briefingScheduleId : grant.eveningScheduleId;
  if (!scheduleId || !grant.briefingScheduleId) return null;
  const [taskDoc, owner, schedule, briefing] = await tx.getAll(
    store.doc('tasks', taskId),
    store.doc('agents', agentId),
    store.doc('schedules', scheduleId),
    store.doc('schedules', grant.briefingScheduleId),
  );
  const task = decodeRecord<Records['tasks'] | undefined>(taskDoc?.data());
  const now = store.now();
  const event = task?.trigger as
    | {
        source?: string;
        payload?: {
          schedule?: string;
          scheduleId?: string;
          occurrenceId?: string;
          job?: string;
          eveningCommitmentCheck?: boolean;
        };
      }
    | undefined;
  const scheduleName = phase === 'morning' ? DAILY_BRIEFING : TOMORROW_CHECK_SCHEDULE.name;
  const prefix = `schedule:${scheduleId}:`;
  const occurrence = event?.payload?.occurrenceId;
  const due = new Date(occurrence?.slice(prefix.length) ?? '');
  if (
    task?.id !== taskId ||
    task.agentId !== agentId ||
    task.type !== 'scheduled' ||
    task.trust !== 'assistant' ||
    task.status !== 'running' ||
    !task.leaseToken ||
    !task.lockedUntil ||
    task.lockedUntil <= now ||
    event?.source !== 'schedule' ||
    event.payload?.scheduleId !== scheduleId ||
    event.payload.schedule !== scheduleName ||
    occurrence !== task.externalEventId ||
    !occurrence?.startsWith(prefix) ||
    !Number.isFinite(+due) ||
    due > now ||
    +due < Date.parse(grant.enrolledAt) ||
    ownerLocalDay(grant.timeZone, due) !== ownerLocalDay(grant.timeZone, now) ||
    (phase === 'morning'
      ? event.payload.job !== 'briefing.compose'
      : event.payload.eveningCommitmentCheck !== true) ||
    owner?.get('id') !== agentId ||
    owner.get('timezone') !== grant.timeZone ||
    schedule?.get('id') !== scheduleId ||
    schedule.get('agentId') !== agentId ||
    schedule.get('name') !== scheduleName ||
    schedule.get('enabled') !== true ||
    briefing?.get('id') !== grant.briefingScheduleId ||
    briefing.get('agentId') !== agentId ||
    briefing.get('name') !== DAILY_BRIEFING ||
    briefing.get('taskTemplate.job') !== 'briefing.compose'
  )
    return null;
  const email = owner.get('email');
  if (typeof email !== 'string') return null;
  return {
    authority,
    attempt,
    lease: { agentId, taskId, leaseToken: task.leaseToken },
    occurrence,
    phase,
    now,
    email: email.toLowerCase(),
    cutoffDate: schoolDeadlineDay(grant.timeZone, now, phase === 'morning' ? 2 : 1),
    explicitlyOff: briefing.get('taskTemplate.schoolDeadlineRevision') === null,
  };
}

export type SchoolAuditPhase = NonNullable<Awaited<ReturnType<typeof schoolAuditPhase>>>;

export function schoolAuditOutcome(
  phase: SchoolAuditPhase,
  facts: OwnerSchoolAuditFact[],
  verdict: PhaseEvidence['verdict'],
  now: Date,
  messageId?: string,
) {
  const receipt = `${phase.occurrence}:${phase.lease.leaseToken}:${verdict}`;
  const evidence: PhaseEvidence = {
    kind: 'owner-school-phase',
    cutoffDate: phase.cutoffDate,
    phase: phase.phase,
    verdict,
    attempt: weeklyAuditHash(phase.occurrence, phase.attempt),
    at: +now,
    facts,
    ...(messageId ? { noticeRef: weeklyAuditHash(phase.lease.agentId, messageId) } : {}),
  };
  return { receipt, evidence };
}

export function saveSchoolAuditOutcome(
  store: InstallationStore,
  tx: Transaction,
  phase: SchoolAuditPhase,
  outcome: ReturnType<typeof schoolAuditOutcome>,
) {
  const { agentId } = phase.lease;
  const grantRevision = phase.authority.grant.revision;
  const id = weeklyAuditHash(agentId, grantRevision, outcome.receipt);
  tx.set(
    store.doc('weeklySignalEvidence', id),
    encodeRecord({
      id,
      agentId,
      grantRevision,
      observedAt: new Date(outcome.evidence.at),
      expiresAt: new Date(outcome.evidence.at + WEEKLY_SIGNAL_RETENTION_MS),
      evidence: outcome.evidence,
    }),
  );
}

export function appendSchoolRollback(
  store: InstallationStore,
  phase: SchoolAuditPhase,
  facts: OwnerSchoolAuditFact[],
) {
  const now = store.now();
  if (
    schoolDeadlineDay(phase.authority.grant.timeZone, now, phase.phase === 'morning' ? 2 : 1) !==
    phase.cutoffDate
  )
    return;
  const { receipt, evidence } = schoolAuditOutcome(phase, facts, 'rollback', now);
  return createFirestoreWeeklySignalCollection(store, 'school').append(
    phase.lease,
    phase.authority,
    receipt,
    evidence,
    now,
  );
}

export async function observeOwnerSchoolPhase(
  store: InstallationStore,
  task: Pick<Records['tasks'], 'agentId' | 'id'>,
  phase: PhaseEvidence['phase'],
  verdict: 'attempt' | 'quiet',
  attempt: string,
) {
  await store.db.runTransaction(async (tx) => {
    await assertPrivacyErasureInactiveInTransaction(tx, store, task.agentId);
    const active = await schoolAuditPhase(store, tx, task.agentId, task.id, phase, attempt);
    if (!active || (verdict === 'quiet' && !active.explicitlyOff)) return;
    const facts = await readOwnerSchoolAuditFacts(
      store,
      tx,
      task.agentId,
      active.email,
      active.cutoffDate,
      active.now,
    );
    if (facts.length)
      saveSchoolAuditOutcome(
        store,
        tx,
        active,
        schoolAuditOutcome(active, facts, verdict, store.now()),
      );
  });
}
