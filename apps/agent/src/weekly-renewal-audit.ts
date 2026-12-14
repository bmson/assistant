import {
  assertPrivacyErasureInactiveInTransaction,
  decodeRecord,
  documentKey,
  firestoreRenewalAuditAllowed,
  type InstallationStore,
} from '@assistant/firestore';
import {
  ownerLocalDay,
  type Records,
  WEEKLY_RENEWAL_AUDIT,
  WEEKLY_SIGNAL_RETENTION_MS,
  WEEKLY_SIGNAL_SLOT_MS,
  type WeeklyRenewalAuditFact,
  type WeeklySignalEvidence,
  weeklyAuditAuthority,
  weeklyAuditHash,
  weeklyCollectorDefinition,
  weeklyRenewalGrantKey,
  weeklyRenewalReceiptName,
} from '@assistant/persistence';
import type { Transaction } from '@google-cloud/firestore';
import { firestoreWeeklyRenewals, type WeeklyRenewal } from './weekly-renewal-reminders.js';

type Task = Records['tasks'];
type Result = Extract<WeeklySignalEvidence, { kind: 'renewal-lead-result' }>;

function isRenewalAuditDay(day: string): boolean {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return weekday >= 2 && weekday <= 6;
}

export function renewalAuditFact(agentId: string, item: WeeklyRenewal): WeeklyRenewalAuditFact {
  return {
    key: weeklyAuditHash(agentId, item.key),
    receiptRef: documentKey(weeklyRenewalReceiptName(agentId, item.key)),
    revision: item.fence.revision,
    sourceRef: weeklyAuditHash(agentId, item.fence.sourceId, item.fence.providerMessageId),
  };
}

export async function renewalAuditContext(store: InstallationStore, tx: Transaction, task: Task) {
  const { agentId } = task;
  const grantRows = await tx.get(
    store
      .collection('schedules')
      .where('agentId', '==', agentId)
      .where('name', '==', WEEKLY_RENEWAL_AUDIT.name)
      .limit(2),
  );
  const [grantRow] = grantRows.docs;
  if (grantRows.size !== 1 || !grantRow) return null;
  const authority = weeklyAuditAuthority(decodeRecord(grantRow.data()), agentId);
  if (authority?.grant.family !== 'renewal' || documentKey(authority.scheduleId) !== grantRow.id)
    return null;
  const [storedTask] = await tx.getAll(store.doc('tasks', task.id));
  const live = decodeRecord<Task | undefined>(storedTask?.data());
  const now = store.now();
  if (
    live?.id !== task.id ||
    live.agentId !== agentId ||
    live.status !== 'running' ||
    !live.leaseToken ||
    live.leaseToken !== task.leaseToken ||
    !live.lockedUntil ||
    live.lockedUntil <= now ||
    live.type !== 'scheduled' ||
    live.trust !== 'assistant' ||
    !(await firestoreRenewalAuditAllowed(store, tx, agentId, authority.grant))
  )
    return null;
  return { authority, now, lease: { agentId, taskId: task.id, leaseToken: live.leaseToken } };
}
type Context = NonNullable<Awaited<ReturnType<typeof renewalAuditContext>>>;

export function appendRenewalAudit(
  store: InstallationStore,
  tx: Transaction,
  ctx: Context,
  key: string,
  evidence: WeeklySignalEvidence,
) {
  const { agentId } = ctx.lease;
  const grantRevision = ctx.authority.grant.revision;
  const id = weeklyAuditHash(agentId, grantRevision, key);
  tx.set(store.doc('weeklySignalEvidence', id), {
    id,
    agentId,
    grantRevision,
    observedAt: new Date(evidence.at),
    expiresAt: new Date(evidence.at + WEEKLY_SIGNAL_RETENTION_MS),
    evidence,
  });
}

export async function collectWeeklyRenewalAudit(store: InstallationStore, task: Task) {
  return store.db.runTransaction(async (tx) => {
    await assertPrivacyErasureInactiveInTransaction(tx, store, task.agentId);
    const ctx = await renewalAuditContext(store, tx, task);
    if (!ctx) return false;
    const { grant } = ctx.authority;
    const trigger = task.trigger as {
      source?: string;
      payload?: {
        schedule?: string;
        scheduleId?: string;
        occurrenceId?: string;
        weeklyAuditGrantRevision?: string;
      };
    } | null;
    const slot = trigger?.payload;
    const prefix = `schedule:${slot?.scheduleId}:`;
    const stamp = slot?.occurrenceId;
    const at = Date.parse(stamp?.slice(prefix.length) ?? '');
    const day = ownerLocalDay(grant.timeZone, ctx.now);
    const hour = new Intl.DateTimeFormat('en', {
      timeZone: grant.timeZone,
      hour: 'numeric',
      hourCycle: 'h23',
    }).format(ctx.now);
    if (
      !slot?.scheduleId ||
      !stamp ||
      trigger?.source !== 'schedule' ||
      !stamp.startsWith(prefix) ||
      slot?.schedule !== weeklyCollectorDefinition('renewal').name ||
      slot.weeklyAuditGrantRevision !== grant.revision ||
      stamp !== task.externalEventId ||
      !Number.isFinite(at) ||
      +ctx.now < at ||
      +ctx.now - at >= WEEKLY_SIGNAL_SLOT_MS ||
      at < Date.parse(grant.enrolledAt) ||
      Number(hour) >= 18 ||
      !isRenewalAuditDay(day) ||
      !grant.renewalReviewScheduleId
    )
      return false;
    const definition = weeklyCollectorDefinition('renewal');
    const scheduled = decodeRecord<Records['schedules'] | undefined>(
      (await tx.get(store.doc('schedules', slot.scheduleId ?? ''))).data(),
    );
    const template = scheduled?.taskTemplate as {
      job?: string;
      weeklyAuditGrantRevision?: string;
    } | null;
    if (
      !scheduled ||
      scheduled.id !== slot.scheduleId ||
      scheduled.agentId !== task.agentId ||
      !scheduled.enabled ||
      scheduled.name !== definition.name ||
      scheduled.cron !== definition.cron ||
      template?.job !== definition.job ||
      template.weeklyAuditGrantRevision !== grant.revision ||
      scheduled.lastRunAt?.getTime() !== at
    )
      return false;
    const { items } = await firestoreWeeklyRenewals(
      store,
      { agentId: task.agentId, timeZone: grant.timeZone },
      weeklyRenewalGrantKey(task.agentId, grant.renewalReviewScheduleId),
      ctx.now,
      tx,
      grant.renewalGrantRevision,
      30,
    );
    const received = store.now();
    if (
      !items.length ||
      +received - at >= WEEKLY_SIGNAL_SLOT_MS ||
      ownerLocalDay(grant.timeZone, received) !== day
    )
      return false;
    appendRenewalAudit(store, tx, ctx, stamp, {
      kind: 'renewal-lead-source',
      at: +received,
      day,
      facts: items.map((item) => renewalAuditFact(task.agentId, item)),
    });
    return true;
  });
}

export function renewalPublicationContext(
  ctx: Context | null,
  scheduleId: string,
  grantKey: string,
  day: string,
) {
  if (!ctx) return null;
  const g = ctx.authority.grant;
  if (
    g.renewalLeadScheduleId !== scheduleId ||
    !g.renewalReviewScheduleId ||
    grantKey !== weeklyRenewalGrantKey(ctx.lease.agentId, g.renewalReviewScheduleId) ||
    !isRenewalAuditDay(day) ||
    ownerLocalDay(g.timeZone, ctx.now) !== day ||
    Date.parse(g.enrolledAt) > +ctx.now
  )
    return null;
  return ctx;
}

export function renewalAuditResult(
  ctx: Context,
  day: string,
  attempt: string,
  verdict: Result['verdict'],
  at: Date,
  items: readonly WeeklyRenewal[],
  messageId?: string,
) {
  const evidence: Result = {
    kind: 'renewal-lead-result',
    at: +at,
    day,
    attempt,
    verdict,
    facts: items.map((item) => renewalAuditFact(ctx.lease.agentId, item)),
    ...(messageId ? { noticeRef: weeklyAuditHash(ctx.lease.agentId, messageId) } : {}),
  };
  return { key: `${attempt}:${verdict}`, evidence };
}

export async function appendRenewalAuditRollback(
  store: InstallationStore,
  task: Task,
  context: Context,
  day: string,
  attempt: string,
  items: readonly WeeklyRenewal[],
) {
  await store.db.runTransaction(async (tx) => {
    await assertPrivacyErasureInactiveInTransaction(tx, store, task.agentId);
    const ctx = await renewalAuditContext(store, tx, task);
    if (
      !ctx ||
      ctx.authority.grant.revision !== context.authority.grant.revision ||
      ownerLocalDay(ctx.authority.grant.timeZone, ctx.now) !== day
    )
      return;
    const { key, evidence } = renewalAuditResult(ctx, day, attempt, 'rollback', ctx.now, items);
    appendRenewalAudit(store, tx, ctx, key, evidence);
  });
}

export async function startRenewalAudit(
  store: InstallationStore,
  task: Task,
  scheduleId: string,
  grantKey: string,
  day: string,
) {
  // Enrollment only covers Tuesday through Saturday. In particular, the
  // Monday publisher has a broader reminder grant than the optional audit.
  if (!isRenewalAuditDay(day)) return null;
  return store.db.runTransaction(async (tx) => {
    await assertPrivacyErasureInactiveInTransaction(tx, store, task.agentId);
    const ctx = renewalPublicationContext(
      await renewalAuditContext(store, tx, task),
      scheduleId,
      grantKey,
      day,
    );
    if (!ctx) return null;
    const attempt = weeklyAuditHash(task.id, ctx.lease.leaseToken);
    const { key, evidence } = renewalAuditResult(ctx, day, attempt, 'attempt', ctx.now, []);
    appendRenewalAudit(store, tx, ctx, key, evidence);
    return { context: ctx, attempt };
  });
}
