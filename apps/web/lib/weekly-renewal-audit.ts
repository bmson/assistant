import { randomUUID } from 'node:crypto';
import { loadConfig, validateAgentPersistenceConfig } from '@assistant/config';
import {
  createFirestoreWeeklySignalCollection,
  FirestoreScheduleRepository,
} from '@assistant/firestore';
import {
  isWeeklyRenewalLeadSchedule,
  isWeeklyReviewSchedule,
  WEEKLY_RENEWAL_AUDIT_SOURCE,
  WEEKLY_RENEWAL_LEAD_SCHEDULE,
  WEEKLY_REVIEW_SCHEDULE,
  type WeeklyAuditGrant,
  weeklyRenewalGrantKey,
  weeklyRenewalGrantRevision,
} from '@assistant/persistence';
import { requireOwner } from '@/auth';
import { getFirestoreInstallationStore } from '@/lib/server';

async function settings() {
  const config = loadConfig();
  if (config.PERSISTENCE_DRIVER !== 'firestore' || validateAgentPersistenceConfig(config).length)
    return null;
  const agentId = config.FIRESTORE_AGENT_ID;
  const store = getFirestoreInstallationStore();
  const repository = createFirestoreWeeklySignalCollection(store, 'renewal');
  const schedules = new FirestoreScheduleRepository(store);
  const [revision, grant, lead, review, owner] = await Promise.all([
    repository.revision(agentId),
    repository.current(agentId),
    schedules.getByName(agentId, WEEKLY_RENEWAL_LEAD_SCHEDULE.name),
    schedules.getByName(agentId, WEEKLY_REVIEW_SCHEDULE.name),
    store.doc('agents', agentId).get(),
  ]);
  const writes = !config.RESTORE_REHEARSAL && !config.ASSISTANT_RELEASE_WRITES_PAUSED;
  const timeZone: unknown = owner.get('timezone');
  const optIn =
    review?.enabled && isWeeklyReviewSchedule(review)
      ? weeklyRenewalGrantRevision(
          (
            await store.doc('maintenanceCursors', weeklyRenewalGrantKey(agentId, review.id)).get()
          ).get('cursor'),
        )
      : null;
  const binding =
    writes &&
    config.EMAIL_INGEST_MODE === 'direct' &&
    owner.get('id') === agentId &&
    typeof timeZone === 'string' &&
    lead?.enabled &&
    isWeeklyRenewalLeadSchedule(lead) &&
    review &&
    optIn
      ? {
          renewalLeadScheduleId: lead.id,
          renewalReviewScheduleId: review.id,
          renewalGrantRevision: optIn,
          timeZone,
        }
      : null;
  return { agentId, repository, revision, grant, binding, writes };
}

export async function weeklyRenewalAuditSettings() {
  await requireOwner();
  const current = await settings();
  if (!current || (!current.binding && !current.grant)) return null;
  return { revision: current.revision, enabled: Boolean(current.grant), writes: current.writes };
}

export async function changeWeeklyRenewalAudit(form: FormData) {
  const current = await settings();
  const revision = form.get('revision');
  if (!current?.writes || typeof revision !== 'string' || (revision || null) !== current.revision)
    return false;
  const intent = form.get('intent');
  const now = new Date();
  let grant: WeeklyAuditGrant | null;
  if (intent === 'withdraw') grant = null;
  else if (intent === 'enroll' && current.binding && !current.grant) {
    grant = {
      ...current.binding,
      family: 'renewal',
      revision: randomUUID(),
      accountId: WEEKLY_RENEWAL_AUDIT_SOURCE,
      calendarId: WEEKLY_RENEWAL_AUDIT_SOURCE,
      enrolledAt: now.toISOString(),
    };
  } else return false;
  return current.repository.change(current.agentId, current.revision, grant, now);
}
