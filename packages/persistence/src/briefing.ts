import { createHash } from 'node:crypto';
import type { BriefingDelivery } from './briefing-delivery.js';
import type { OccasionToolRow } from './builtin-tools.js';
import { commitmentIsActive } from './commitment-maintenance.js';
import type { InvitationReminder, InvitationReminderSlot } from './invitation-reminder.js';
import { morningStackCandidateCounts, rankedMorningHeldCount } from './morning-stack-activity.js';
import { savedMorningStackParts } from './notifications.js';
import { ownerLocalDay } from './nudge-policy.js';
import {
  isOwnerContextFixtureConversationMetadata,
  isOwnerContextFixtureMessageSource,
} from './owner-context.js';
import type { Records } from './records.js';
import type { SchoolDeadlineEvidence } from './school-deadline-reminder.js';

export * from './briefing-delivery.js';

export type BriefingBookingOccurrence = Pick<
  Records['emailBookingOccurrences'],
  | 'bookingKey'
  | 'lifecycle'
  | 'dates'
  | 'sourceChannelMessageId'
  | 'sourceReceivedAt'
  | 'sourceAuthenticated'
  | 'version'
>;

/** Mail the briefing reads from the email-ingest pass. */
export interface BriefingMail {
  fromEmail: string;
  fromName: string | null;
  subject: string;
  category: string;
  importance: number;
  dates: unknown;
  channelMessageId: string;
  authenticated: boolean;
}

export interface BriefingInputs {
  /** Stored personal dates, including their trust and recurrence metadata. */
  occasions?: OccasionToolRow[];
  /** Source-eligible unresolved obligations, including those with no deadline. */
  commitments?: Records['commitments'][];
  /** Mail ingested inside the window, most important first. */
  mail: BriefingMail[];
  /** Latest authenticated, explicitly identified booking lifecycles. */
  bookings: BriefingBookingOccurrence[];
  /** Unarchived work that stopped for the owner inside the window, newest first. */
  attention: Array<{ title: string | null; progress: string }>;
  /** Unexpired approvals on unarchived work. */
  pending: Array<{ shortCode: string; summary: string }>;
  /** Goals changed inside the window, newest first. */
  goalDeltas: Array<{ title: string; status: string; nextAction: string; updatedAt: Date }>;
  /** Watch fires inside the window, newest first. */
  watchHits: Array<{ name: string; summary: string }>;
}

/** The `briefing.compose` job's reads. Composing and posting stay in core. */
export interface BriefingRepository {
  readonly kind: 'briefing-repository';
  bookings?(agentId: string): Promise<BriefingInputs['bookings']>;
  schoolDeadlines?(
    agentId: string,
    cutoffDate: string,
    now: Date,
    recentSince?: Date,
  ): Promise<SchoolDeadlineEvidence>;
  reconcileSchoolDeadlines?(agentId: string, now: Date): Promise<unknown>;
  schoolDeadlinePreference?(
    agentId: string,
  ): Promise<import('./school-deadline-reminder.js').SchoolDeadlinePreference | null>;
  invitationReminders?(
    owner: { id: string; email: string; timezone: string },
    slot: InvitationReminderSlot,
    now: Date,
  ): Promise<InvitationReminder[]>;
  shortNightEnabled?(agentId: string): Promise<boolean>;
  deliveries(agentId: string, now: Date, timeZone: string): Promise<BriefingDelivery[]>;
  eveningDeliveries?(agentId: string, now: Date, date: string): Promise<BriefingDelivery[]>;
  inputs(
    agentId: string,
    window: {
      since: Date;
      now: Date;
      attentionLimit: number;
      pendingLimit: number;
      goalLimit: number;
      watchLimit: number;
    },
  ): Promise<BriefingInputs>;
}

export type OwnerSchoolPickupAdjustment = {
  kind: 'owner-adjustment';
  calendarId: string;
  revision: string;
  dismissal: string;
};

/** The selected-school read and the authority needed to publish one day's pickup. */
export interface BriefingSchoolPickup {
  ownerId: string;
  childId: string;
  childLabel: string;
  childRevision: string;
  schoolId: string;
  schoolRevision: string;
  timeZone: string;
  date: string;
  pickupAt: string;
  expiresAt: Date;
  source:
    | { kind?: never; calendarId: string; eventId: string; revision: string }
    | OwnerSchoolPickupAdjustment;
}

export type SchoolPickupAuthority = Pick<
  BriefingSchoolPickup,
  | 'ownerId'
  | 'childId'
  | 'childLabel'
  | 'childRevision'
  | 'schoolId'
  | 'schoolRevision'
  | 'timeZone'
> & {
  source: { kind?: never; calendarId: string } | OwnerSchoolPickupAdjustment;
  date?: string;
  pickupAt?: string;
};

export type BriefingSchoolPickupReader = (input: {
  ownerId: string;
  scheduledAt: Date;
  now: Date;
}) => Promise<BriefingSchoolPickup[]>;

export interface BriefingSchoolPickupPublication extends BriefingSchoolPickup {
  ownerDay: string;
  ownerTimeZone: string;
}

export function briefingSchoolPickupIsCurrent(
  source: BriefingSchoolPickupPublication,
  currentOwnerZone: unknown,
  at: Date,
) {
  return (
    source.ownerTimeZone === currentOwnerZone &&
    source.expiresAt > at &&
    Date.parse(source.pickupAt) > +at &&
    ownerLocalDay(source.ownerTimeZone, at) === source.ownerDay &&
    ownerLocalDay(source.timeZone, at) === source.date
  );
}

export interface BriefingSchoolCarePublication {
  plan: import('./weekly-care-plan.js').WeeklyCarePlanFence;
  caregiver?: import('./household-calendar-consent.js').ConfirmedCareFence;
  onCall?: SchoolCareOnCallFence;
  ownerDay: string;
  ownerTimeZone: string;
  schoolDay: string;
  schoolTimeZone: string;
  expiresAt: Date;
  endsAt: string;
}

export interface SchoolCareOnCallFence {
  binding: import('./google-calendar-connection.js').OnCallBinding;
  expiresAt: string;
}

export function briefingSchoolCareIsCurrent(
  source: BriefingSchoolCarePublication,
  currentOwnerZone: unknown,
  at: Date,
) {
  return (
    source.ownerTimeZone === currentOwnerZone &&
    source.expiresAt > at &&
    (!source.onCall || Date.parse(source.onCall.expiresAt) > +at) &&
    Date.parse(source.endsAt) > +at &&
    ownerLocalDay(source.ownerTimeZone, at) === source.ownerDay &&
    ownerLocalDay(source.schoolTimeZone, at) === source.schoolDay
  );
}

export type MorningCommitment = Pick<
  Records['commitments'],
  | 'id'
  | 'agentId'
  | 'conversationId'
  | 'sourceMessageId'
  | 'sourceOccurrenceKey'
  | 'kind'
  | 'status'
  | 'resolvedAt'
  | 'snoozedUntil'
  | 'dueAt'
  | 'title'
  | 'nextAction'
>;

export function morningCommitmentSourceIds(row: MorningCommitment): string[] {
  const prefix = `v1:${row.agentId}:${row.conversationId}:${row.kind}:`;
  if (!row.sourceMessageId || !row.sourceOccurrenceKey?.startsWith(prefix)) return [];
  const ids = row.sourceOccurrenceKey.slice(prefix.length).split(',');
  return ids.length <= 12 &&
    new Set(ids).size === ids.length &&
    ids.includes(row.sourceMessageId) &&
    ids.every((id) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))
    ? ids
    : [];
}

export function eligibleMorningPromise(
  row: MorningCommitment,
  now: Date,
  timeZone: string,
): row is MorningCommitment & { dueAt: Date } {
  return (
    eligibleRankedPromise(row, now) &&
    ownerLocalDay(timeZone, row.dueAt) === ownerLocalDay(timeZone, now)
  );
}

export function eligibleRankedPromise(
  row: MorningCommitment,
  now: Date,
): row is MorningCommitment & { dueAt: Date } {
  return (
    row.kind === 'promise' &&
    row.status !== 'stale' &&
    commitmentIsActive(row, now) &&
    (!row.snoozedUntil || row.snoozedUntil <= now) &&
    row.dueAt instanceof Date &&
    Number.isFinite(row.dueAt.getTime()) &&
    Boolean(row.title.trim()) &&
    Boolean(row.nextAction.trim()) &&
    morningCommitmentSourceIds(row).length > 0
  );
}

/** A Dream nomination only ranks the same source and due time it observed. */
export function morningPromiseRevision(row: MorningCommitment): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        row.id,
        row.agentId,
        row.conversationId,
        row.sourceMessageId,
        row.sourceOccurrenceKey,
        row.dueAt,
        row.title,
        row.nextAction,
      ]),
    )
    .digest('hex');
}

export function morningCommitmentIsCurrent(input: {
  expected: MorningCommitment;
  current: MorningCommitment | undefined;
  conversation: Records['conversations'] | undefined;
  messages: readonly Records['messages'][];
  agentId: string;
  now: Date;
}): boolean {
  const { expected, current, conversation, messages, agentId, now } = input;
  if (
    !current ||
    current.id !== expected.id ||
    current.agentId !== agentId ||
    current.conversationId !== expected.conversationId ||
    current.sourceMessageId !== expected.sourceMessageId ||
    current.sourceOccurrenceKey !== expected.sourceOccurrenceKey ||
    current.kind !== 'promise' ||
    current.status === 'stale' ||
    !commitmentIsActive(current, now) ||
    (current.snoozedUntil && current.snoozedUntil > now) ||
    current.dueAt?.getTime() !== expected.dueAt?.getTime() ||
    current.title !== expected.title ||
    current.nextAction !== expected.nextAction
  )
    return false;
  return morningCommitmentSourceIsVisible(current, agentId, conversation, messages);
}

export function morningCommitmentSourceIsVisible(
  current: MorningCommitment,
  agentId: string,
  conversation: Records['conversations'] | undefined,
  messages: readonly Records['messages'][],
): boolean {
  if (
    current.agentId !== agentId ||
    conversation?.id !== current.conversationId ||
    conversation.agentId !== agentId ||
    conversation.channel !== 'chat' ||
    conversation.trust !== 'owner' ||
    isOwnerContextFixtureConversationMetadata(conversation.metadata)
  )
    return false;
  const ids = morningCommitmentSourceIds(current);
  return (
    ids.length > 0 &&
    ids.every((id) =>
      messages.some(
        (message) =>
          message.id === id &&
          message.conversationId === conversation.id &&
          message.role === 'user' &&
          message.origin === 'owner' &&
          message.hiddenAt == null &&
          !isOwnerContextFixtureMessageSource(message.channelMessageId),
      ),
    )
  );
}

export type BriefingRunOutcome =
  | { kind: 'delivered'; messageId: string }
  | { kind: 'quiet' }
  | {
      kind: 'unavailable';
      reason: 'calendar_unavailable' | 'publication_unverified' | 'job_unavailable';
    }
  | { kind: 'aborted' };

export const DAILY_BRIEFING = 'daily-briefing';
export const BRIEFING_DEADLINE_MS = 26 * 60 * 60_000;

type ScheduledBriefingTask = Pick<Records['tasks'], 'id' | 'agentId' | 'trigger' | 'createdAt'>;

export function scheduledBriefingIdentity(task: ScheduledBriefingTask) {
  const trigger = task.trigger as {
    source?: unknown;
    payload?: { job?: unknown; schedule?: unknown; scheduleId?: unknown };
  } | null;
  const payload = trigger?.payload;
  if (
    trigger?.source !== 'schedule' ||
    payload?.job !== 'briefing.compose' ||
    payload?.schedule !== DAILY_BRIEFING ||
    typeof payload.scheduleId !== 'string' ||
    !payload.scheduleId ||
    payload.scheduleId.length > 200
  )
    return null;
  return { scheduleId: payload.scheduleId, agentId: task.agentId, taskId: task.id };
}

export function isScheduledMorningStackActivityTask(
  task: ScheduledBriefingTask &
    Pick<Records['tasks'], 'type' | 'trust' | 'parentTaskId' | 'externalEventId'>,
) {
  const run = scheduledBriefingIdentity(task);
  const trigger = task.trigger as {
    externalEventId?: unknown;
    payload?: { occurrenceId?: unknown };
  } | null;
  return Boolean(
    run &&
      task.type === 'scheduled' &&
      task.trust === 'assistant' &&
      !task.parentTaskId &&
      task.externalEventId?.startsWith(`schedule:${run.scheduleId}:`) &&
      task.externalEventId === trigger?.externalEventId &&
      task.externalEventId === trigger?.payload?.occurrenceId,
  );
}

export function savedMorningStackActivity(parts: unknown, taskId: string) {
  if (!Array.isArray(parts)) return undefined;
  const stack = savedMorningStackParts(parts, taskId);
  if (!stack || new Set(stack.cards.map(({ id }) => id)).size !== stack.cards.length)
    return undefined;
  const envelope = parts[stack.firstCardIndex - 1];
  const counts = morningStackCandidateCounts.safeParse(envelope?.data?.morningStackActivity);
  if (!counts.success) return undefined;
  const withoutNews = counts.data.filter((row) => row.kind !== 'news-digest');
  const ranked = withoutNews.filter((row) => 'capacityHeld' in row);
  const selected = ranked.reduce(
    (total, row) => total + row.produced - rankedMorningHeldCount(row),
    0,
  );
  if (selected !== envelope.data.morningStackCount) return undefined;
  const news = counts.data.find((row) => row.kind === 'news-digest');
  if (!news) return counts.data;
  if (!Array.isArray(stack.sections)) return withoutNews;
  const sections = stack.sections.filter((section) => section?.type === 'news');
  if (news.authorityHeld) return sections.length === 0 ? counts.data : withoutNews;
  const items: unknown = sections[0]?.items;
  return sections.length === 1 &&
    Array.isArray(items) &&
    items.length > 0 &&
    items.length <= 5 &&
    items.every(
      (item) =>
        typeof item?.title === 'string' &&
        item.title.trim() &&
        item.source === (news.source === 'query' ? 'query' : undefined),
    )
    ? counts.data
    : withoutNews;
}

export function briefingCursorName(agentId: string, scheduleId: string) {
  return `briefing-watchdog-v1:${agentId}:${scheduleId}`;
}

export function briefingMessageKey(taskId: string) {
  return `briefing:${taskId}`;
}

export function savedMorningStackCount(parts: unknown): number | undefined {
  if (!Array.isArray(parts)) return undefined;
  const envelope = parts.find(
    (part: { type?: unknown; data?: { kind?: unknown } } | null) =>
      part?.type === 'data-card' && part.data?.kind === 'briefing',
  );
  const value = envelope?.data?.morningStackCount;
  return Number.isInteger(value) && value >= 0 && value <= 7 ? value : undefined;
}

export function savedBriefingMatches(message: unknown, taskId: string): boolean {
  if (!message || typeof message !== 'object') return false;
  const { role, origin, parts, taskId: linkedTask } = message as Partial<Records['messages']>;
  return (
    role === 'assistant' &&
    origin === 'assistant' &&
    linkedTask === taskId &&
    Array.isArray(parts) &&
    parts.some((part: unknown) => {
      if (!part || typeof part !== 'object') return false;
      const record = part as { type?: unknown; data?: { kind?: unknown; id?: unknown } };
      return (
        record.type === 'data-card' &&
        record.data?.kind === 'briefing' &&
        record.data.id === `briefing-${taskId}`
      );
    })
  );
}

export interface BriefingWatchdogRecord {
  version: 1;
  scope: string;
  agentId: string;
  scheduleId: string;
  taskId: string;
  taskCreatedAtMs: number;
  recordedAtMs: number;
  outcome: BriefingRunOutcome;
}

export function createBriefingWatchdogRecord(
  scope: string,
  task: ScheduledBriefingTask,
  outcome: BriefingRunOutcome,
  now: Date,
): BriefingWatchdogRecord | null {
  const identity = scheduledBriefingIdentity(task);
  if (!identity) return null;
  return {
    version: 1,
    scope,
    ...identity,
    taskCreatedAtMs: task.createdAt.getTime(),
    recordedAtMs: now.getTime(),
    outcome,
  };
}

export function readBriefingWatchdogRecord(value: unknown): BriefingWatchdogRecord | null {
  if (typeof value !== 'string' || value.length > 5000) return null;
  try {
    const row = JSON.parse(value) as Partial<BriefingWatchdogRecord> | null;
    if (
      !row ||
      row.version !== 1 ||
      typeof row.scope !== 'string' ||
      typeof row.taskId !== 'string' ||
      typeof row.agentId !== 'string' ||
      typeof row.scheduleId !== 'string' ||
      typeof row.taskCreatedAtMs !== 'number' ||
      !Number.isSafeInteger(row.taskCreatedAtMs) ||
      typeof row.recordedAtMs !== 'number' ||
      !Number.isSafeInteger(row.recordedAtMs) ||
      row.taskCreatedAtMs > row.recordedAtMs
    )
      return null;
    const outcome = row.outcome;
    if (!outcome) return null;
    if (
      outcome.kind === 'delivered' &&
      (typeof outcome.messageId !== 'string' ||
        !outcome.messageId ||
        outcome.messageId.length > 200)
    )
      return null;
    if (
      outcome.kind === 'unavailable' &&
      !['calendar_unavailable', 'publication_unverified', 'job_unavailable'].includes(
        outcome.reason,
      )
    )
      return null;
    if (!['delivered', 'quiet', 'unavailable', 'aborted'].includes(outcome.kind)) return null;
    return row as BriefingWatchdogRecord;
  } catch {
    return null;
  }
}

export function shouldReplaceBriefingWatchdog(
  current: BriefingWatchdogRecord | null,
  next: BriefingWatchdogRecord,
): boolean {
  if (!current || current.scope !== next.scope) return true;
  if (current.taskCreatedAtMs !== next.taskCreatedAtMs)
    return current.taskCreatedAtMs < next.taskCreatedAtMs;
  if (current.taskId === next.taskId && current.outcome.kind === 'delivered') return false;
  return current.recordedAtMs <= next.recordedAtMs;
}

export function briefingActivationDate(
  schedule: Pick<Records['schedules'], 'createdAt' | 'taskTemplate'>,
): Date {
  const template = schedule.taskTemplate as { briefingWatchdogActivatedAt?: unknown } | null;
  const timestamp = template?.briefingWatchdogActivatedAt;
  if (typeof timestamp !== 'string') return schedule.createdAt;
  const activated = new Date(timestamp);
  return Number.isFinite(activated.getTime()) && activated >= schedule.createdAt
    ? activated
    : schedule.createdAt;
}

export function reactivatedBriefingTemplate(
  schedule: Pick<Records['schedules'], 'name' | 'enabled' | 'taskTemplate'>,
  enabled: boolean,
  now: Date,
) {
  const template = schedule.taskTemplate as Record<string, unknown> | null;
  return enabled &&
    !schedule.enabled &&
    schedule.name === DAILY_BRIEFING &&
    template?.job === 'briefing.compose'
    ? { ...template, briefingWatchdogActivatedAt: now.toISOString() }
    : undefined;
}

type Task = Pick<Records['tasks'], 'id' | 'agentId' | 'createdAt' | 'trigger' | 'status'>;

export async function evaluateBriefingWatchdog(input: {
  scope: string;
  owner: string;
  schedule: Records['schedules'] | null;
  clock: Date;
  cursor(name: string): Promise<unknown>;
  task(id: string): Promise<Task | null>;
  saved(taskId: string, receipt: string): Promise<{ createdAt: Date } | null>;
}) {
  const schedule = input.schedule;
  if (!schedule) return { ok: false, state: 'missing' } as const;
  if (!schedule.enabled) return { ok: true, state: 'disabled' } as const;
  if (
    schedule.agentId !== input.owner ||
    (schedule.taskTemplate as { job?: unknown } | null)?.job !== 'briefing.compose'
  )
    return { ok: false, state: 'unavailable' } as const;
  const now = input.clock.getTime();
  const activated = briefingActivationDate(schedule).getTime();
  if (!Number.isFinite(now) || !Number.isFinite(activated) || now < activated)
    return { ok: false, state: 'unavailable' } as const;
  const raw = await input.cursor(briefingCursorName(input.owner, schedule.id));
  const cursor = readBriefingWatchdogRecord(raw);
  if (raw != null && !cursor) return { ok: false, state: 'unavailable' } as const;
  if (cursor?.scope !== input.scope || cursor.taskCreatedAtMs < activated) {
    const ageMs = now - activated;
    return ageMs >= BRIEFING_DEADLINE_MS
      ? ({ ok: false, state: 'stale', ageMs } as const)
      : ({ ok: true, state: 'awaiting_first_run', ageMs } as const);
  }
  if (
    cursor.agentId !== input.owner ||
    cursor.scheduleId !== schedule.id ||
    cursor.recordedAtMs > now
  )
    return { ok: false, state: 'unavailable' } as const;
  const ageMs = now - cursor.recordedAtMs;
  const recordedAt = new Date(cursor.recordedAtMs).toISOString();
  const { outcome } = cursor;
  if (outcome.kind === 'aborted' || outcome.kind === 'unavailable')
    return { ok: false, state: outcome.kind, ageMs, recordedAt } as const;
  const task = await input.task(cursor.taskId);
  const legal = task && scheduledBriefingIdentity(task);
  if (
    !task ||
    task.status !== 'done' ||
    legal?.scheduleId !== schedule.id ||
    legal.agentId !== input.owner ||
    legal.taskId !== cursor.taskId ||
    task.createdAt.getTime() !== cursor.taskCreatedAtMs
  )
    return { ok: false, state: 'unavailable', ageMs, recordedAt } as const;
  const saved = outcome.kind === 'delivered' ? await input.saved(task.id, outcome.messageId) : null;
  const completedAt = saved ? saved.createdAt.getTime() : cursor.recordedAtMs;
  if (
    (outcome.kind === 'delivered' && !saved) ||
    !Number.isFinite(completedAt) ||
    completedAt < cursor.taskCreatedAtMs ||
    completedAt > now
  )
    return { ok: false, state: 'unavailable', ageMs, recordedAt } as const;
  const completionAgeMs = now - completedAt;
  return completionAgeMs >= BRIEFING_DEADLINE_MS
    ? ({
        ok: false,
        state: 'stale',
        lastOutcome: outcome.kind,
        ageMs: completionAgeMs,
        recordedAt,
      } as const)
    : ({ ok: true, state: outcome.kind, ageMs: completionAgeMs, recordedAt } as const);
}
