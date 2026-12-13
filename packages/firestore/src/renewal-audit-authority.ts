import {
  isWeeklyRenewalLeadSchedule,
  isWeeklyReviewSchedule,
  type Records,
  type WeeklyAuditGrant,
  weeklyRenewalGrantKey,
  weeklyRenewalGrantRevision,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { decodeRecord, type InstallationStore } from './store.js';

export async function firestoreRenewalAuditAllowed(
  store: InstallationStore,
  tx: Transaction,
  agentId: string,
  grant: WeeklyAuditGrant,
) {
  if (grant.family !== 'renewal' || !grant.renewalReviewScheduleId || !grant.renewalLeadScheduleId)
    return false;
  const [owner, lead, review, optIn] = await tx.getAll(
    store.doc('agents', agentId),
    store.doc('schedules', grant.renewalLeadScheduleId),
    store.doc('schedules', grant.renewalReviewScheduleId),
    store.doc('maintenanceCursors', weeklyRenewalGrantKey(agentId, grant.renewalReviewScheduleId)),
  );
  const leadRow = decodeRecord<Records['schedules'] | undefined>(lead?.data());
  const reviewRow = decodeRecord<Records['schedules'] | undefined>(review?.data());
  return (
    owner?.get('id') === agentId &&
    owner.get('timezone') === grant.timeZone &&
    leadRow?.id === grant.renewalLeadScheduleId &&
    leadRow.agentId === agentId &&
    leadRow.enabled &&
    isWeeklyRenewalLeadSchedule(leadRow) &&
    reviewRow?.id === grant.renewalReviewScheduleId &&
    reviewRow.agentId === agentId &&
    reviewRow.enabled &&
    isWeeklyReviewSchedule(reviewRow) &&
    weeklyRenewalGrantRevision(optIn?.get('cursor')) === grant.renewalGrantRevision
  );
}
